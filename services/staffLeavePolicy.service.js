'use strict';

/**
 * Brings an existing database in line with HR's staff leave sheet:
 *   1. leave policy  -> the sheet's figures (annual by category; casual, exam, compassionate, maternity)
 *   2. 'Emergency'   -> 'Casual' on old requests and balances (the type was renamed)
 *   3. staff names   -> users.leaveCategory, matched by name; anything not certain is reported, not guessed
 *   4. this year's balances re-synced, and anyone already over their new entitlement reported
 *
 * Used by migrationScripts/applyStaffLeavePolicy.js. Nothing is written unless `apply` is true.
 */

const User = require('../models/users_');
const LeavePolicy = require('../models/LeavePolicy');
const LeaveRequest = require('../models/LeaveRequest');
const LeaveBalance = require('../models/LeaveBalance');
const leaveRepository = require('../repositories/leave.repository');
const {
  LEAVE_CATEGORIES,
  CATEGORY_LABELS,
  DEFAULT_ANNUAL_BY_CATEGORY,
  DEFAULT_FLAT_ENTITLEMENTS,
} = require('../constants/leave.constants');

// ── Parsing ──────────────────────────────────────────────────────────────────

// How the sheet writes each category
const CATEGORY_ALIASES = {
  'MANAGER': 'MANAGER',
  'MGR': 'MANAGER',
  'ASS. MGR': 'ASSISTANT_MANAGER',
  'ASS MGR': 'ASSISTANT_MANAGER',
  'ASST. MGR': 'ASSISTANT_MANAGER',
  'ASST MGR': 'ASSISTANT_MANAGER',
  'ASSISTANT MANAGER': 'ASSISTANT_MANAGER',
  'ASSISTANT_MANAGER': 'ASSISTANT_MANAGER',
  'SENIOR': 'SENIOR',
  'JUNIOR': 'JUNIOR',
};

function parseCategory(raw) {
  const key = String(raw || '').trim().toUpperCase().replace(/\s+/g, ' ');
  return CATEGORY_ALIASES[key] || null;
}

/** CSV with a header row containing `name` and `category` columns. */
function parseStaffCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length === 0) return { rows: [], errors: ['The file is empty'] };

  const header = lines[0].split(',').map((h) => h.trim().toLowerCase());
  const nameCol = header.indexOf('name');
  const catCol = header.indexOf('category');
  if (nameCol === -1 || catCol === -1) {
    return { rows: [], errors: ['The first line must be a header with "name" and "category" columns'] };
  }

  const rows = [];
  const errors = [];
  lines.slice(1).forEach((line, i) => {
    const cells = line.split(',').map((c) => c.trim());
    const lineNo = i + 2;
    const name = cells[nameCol];
    const category = parseCategory(cells[catCol]);
    if (!name) errors.push(`Line ${lineNo}: no name`);
    else if (!category) errors.push(`Line ${lineNo}: "${cells[catCol]}" is not a known category (${name})`);
    else rows.push({ line: lineNo, name, category });
  });
  return { rows, errors };
}

// ── Name matching ────────────────────────────────────────────────────────────

const tokens = (name) =>
  String(name || '')
    .toLowerCase()
    .replace(/[^a-z\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter(Boolean);

const sameWords = (a, b) => a.length === b.length && [...a].sort().join(' ') === [...b].sort().join(' ');

/**
 * Matches sheet rows to users by name.
 *  - exact:     same words in the same order (case and punctuation ignored)
 *  - reordered: same words, different order ("Umunna David" = "David Umunna")
 * Only those two are applied. A partial match (all of one name's words, at least two, appear in
 * the other — e.g. a middle name missing) is only *suggested*, never applied. More than one
 * candidate, or one user claimed by two rows, is reported and nothing is applied for it.
 */
function matchStaff(rows, users) {
  const userTokens = users.map((u) => ({ user: u, words: tokens(u.name) }));
  const result = { matched: [], suggestions: [], unmatched: [], ambiguous: [], conflicts: [] };

  for (const row of rows) {
    const words = tokens(row.name);
    const exact = userTokens.filter((u) => u.words.join(' ') === words.join(' '));
    const reordered = exact.length ? [] : userTokens.filter((u) => sameWords(u.words, words));
    const found = exact.length ? exact : reordered;

    if (found.length === 1) {
      result.matched.push({ row, user: found[0].user, how: exact.length ? 'exact' : 'reordered' });
      continue;
    }
    if (found.length > 1) {
      result.ambiguous.push({ row, candidates: found.map((u) => u.user) });
      continue;
    }

    const partial = userTokens.filter((u) => {
      const shared = u.words.filter((w) => words.includes(w)).length;
      const smaller = Math.min(u.words.length, words.length);
      return shared >= 2 && shared === smaller;
    });
    if (partial.length) result.suggestions.push({ row, candidates: partial.map((u) => u.user) });
    else result.unmatched.push(row);
  }

  // The same account claimed by two different sheet rows: apply neither.
  const byUser = new Map();
  for (const m of result.matched) {
    const id = String(m.user._id);
    byUser.set(id, [...(byUser.get(id) || []), m]);
  }
  for (const [, claims] of byUser) {
    if (claims.length > 1) {
      result.conflicts.push({ user: claims[0].user, rows: claims.map((c) => c.row) });
      result.matched = result.matched.filter((m) => !claims.includes(m));
    }
  }
  return result;
}

// ── Database steps ───────────────────────────────────────────────────────────

const SHEET_POLICY = { AnnualByCategory: DEFAULT_ANNUAL_BY_CATEGORY, ...DEFAULT_FLAT_ENTITLEMENTS };

async function planPolicy(apply) {
  const current = (await LeavePolicy.collection.findOne({})) || {};
  const changes = [];
  for (const c of LEAVE_CATEGORIES) {
    const from = current.AnnualByCategory?.[c];
    const to = DEFAULT_ANNUAL_BY_CATEGORY[c];
    if (from !== to) changes.push({ field: `Annual (${CATEGORY_LABELS[c]})`, from: from ?? 'not set', to });
  }
  for (const [type, to] of Object.entries(DEFAULT_FLAT_ENTITLEMENTS)) {
    if (current[type] !== to) changes.push({ field: type, from: current[type] ?? 'not set', to });
  }
  const retired = ['Annual', 'Emergency', 'Paternity', 'Sick'].filter((f) => f in current);

  if (apply && (changes.length || retired.length || !current._id)) {
    await LeavePolicy.collection.updateOne(
      {},
      {
        $set: { ...SHEET_POLICY, updatedAt: new Date() },
        ...(retired.length ? { $unset: Object.fromEntries(retired.map((f) => [f, ''])) } : {}),
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true }
    );
  }
  return { changes, retiredFields: retired };
}

async function migrateEmergencyToCasual(apply) {
  const requests = await LeaveRequest.collection.countDocuments({ leaveType: 'Emergency' });
  const balances = await LeaveBalance.collection
    .find({ Emergency: { $exists: true } })
    .project({ 'Emergency.taken': 1 })
    .toArray();
  const daysMoved = balances.reduce((s, b) => s + (b.Emergency?.taken || 0), 0);

  if (apply) {
    if (requests) {
      await LeaveRequest.collection.updateMany({ leaveType: 'Emergency' }, { $set: { leaveType: 'Casual' } });
    }
    for (const b of balances) {
      await LeaveBalance.collection.updateOne(
        { _id: b._id },
        { $inc: { 'Casual.taken': b.Emergency?.taken || 0 }, $unset: { Emergency: '' } }
      );
    }
  }
  return { requests, balances: balances.length, daysMoved };
}

async function assignCategories(rows, apply) {
  const users = await User.find().select('name email role leaveCategory').lean();
  const match = matchStaff(rows, users);

  const changes = match.matched
    .filter((m) => m.user.leaveCategory !== m.row.category)
    .map((m) => ({ ...m, from: m.user.leaveCategory || null, to: m.row.category }));

  if (apply) {
    for (const c of changes) {
      await User.updateOne({ _id: c.user._id }, { $set: { leaveCategory: c.to } });
    }
  }

  const finalCategory = new Map(users.map((u) => [String(u._id), u.leaveCategory || null]));
  for (const c of changes) finalCategory.set(String(c.user._id), c.to);
  const withoutCategory = users.filter((u) => !finalCategory.get(String(u._id)) && u.role !== 'Visitor');

  return { match, changes, withoutCategory, finalCategory, users };
}

/**
 * Current-year balances whose `taken` is already above the entitlement they'll have after
 * this run (e.g. someone who took 18 days under the old 21-day rule and is now Junior: 10).
 * In apply mode balances are re-synced first, so the numbers are the real stored ones.
 */
async function overEntitlement(users, finalCategory, apply) {
  const year = new Date().getFullYear();
  if (apply) {
    for (const u of users) await leaveRepository.getOrCreateBalance(u._id, year);
  }
  const balances = await LeaveBalance.collection.find({ year }).toArray();
  const names = new Map(users.map((u) => [String(u._id), u.name]));
  const out = [];
  for (const b of balances) {
    const target = leaveRepository.entitlementsFor(SHEET_POLICY, finalCategory.get(String(b.user)));
    for (const type of Object.keys(target)) {
      if (type === 'Unpaid') continue;
      const block = b[type] || {};
      const entitlement = block.override ? block.entitlement : target[type];
      // In a dry run, Emergency days haven't moved to Casual yet; count them there.
      const taken = (block.taken || 0) + (type === 'Casual' ? b.Emergency?.taken || 0 : 0);
      if (taken > entitlement) {
        out.push({ name: names.get(String(b.user)) || String(b.user), type, taken, entitlement });
      }
    }
  }
  return out;
}

/**
 * The startup version: fills in only what is missing, so it is safe on every server start
 * and never undoes HR's later changes.
 *   - policy: set to the sheet only if there is none, or it's still the old flat-Annual shape
 *   - Emergency -> Casual: only while old Emergency records exist
 *   - categories: only for people who have none yet (new accounts pick theirs up on a restart)
 * Balances aren't touched here; each one follows its owner's category the next time it's read.
 * Returns what it did, or null when there was nothing to do.
 */
async function seedStaffLeaveSheet(rows) {
  const done = {};

  const policy = await LeavePolicy.collection.findOne({});
  if (!policy || !policy.AnnualByCategory) {
    await planPolicy(true);
    done.policy = policy ? 'updated to the staff sheet' : 'created from the staff sheet';
  }

  if (await LeaveRequest.collection.countDocuments({ leaveType: 'Emergency' }, { limit: 1 })
      || await LeaveBalance.collection.countDocuments({ Emergency: { $exists: true } }, { limit: 1 })) {
    const moved = await migrateEmergencyToCasual(true);
    done.emergency = `${moved.requests} request(s) and ${moved.balances} balance(s) moved to Casual`;
  }

  const users = await User.find().select('name email role leaveCategory').lean();
  const { matched } = matchStaff(rows, users);
  const missing = matched.filter((m) => !m.user.leaveCategory);
  for (const m of missing) {
    // Conditional, so an HR change made since we read the users is never overwritten
    await User.updateOne({ _id: m.user._id, leaveCategory: null }, { $set: { leaveCategory: m.row.category } });
  }
  if (missing.length) done.categories = `${missing.length} staff given their category`;

  return Object.keys(done).length ? done : null;
}

async function applyStaffLeavePolicy({ rows, apply = false }) {
  const policy = await planPolicy(apply);
  const emergency = await migrateEmergencyToCasual(apply);
  const categories = await assignCategories(rows, apply);
  const over = await overEntitlement(categories.users, categories.finalCategory, apply);
  return { applied: apply, policy, emergency, categories, overEntitlement: over };
}

module.exports = {
  parseCategory,
  parseStaffCsv,
  matchStaff,
  applyStaffLeavePolicy,
  seedStaffLeaveSheet,
  SHEET_POLICY,
};

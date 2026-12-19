'use strict';

// Approval settings page (global admins): who approves purchase requests per department,
// the company-wide Level 2 reviewers, and moving someone's pending approvals to another person.
// Routing itself reads these rules in services/approverRouting.service.js (computeApprovers).
// Changing a rule also updates the open requests it covers (applyToOpenRequests).

const mongoose = require('mongoose');
const ApprovalRule = require('../models/ApprovalRule');
const PurchaseOrder = require('../models/PurchaseOrder');
const User = require('../models/users_');
const { computeApprovers, MANAGER_ROLES, SECOND_LEVEL_ROLES } = require('./approverRouting.service');
const { FIRST_ANY_ONE_LEVEL, MAX_STEPS, MAX_EXTRA_STEPS } = require('./approvalSteps.service');

const { LEVEL2_KEY, HISTORY_LIMIT } = ApprovalRule;
const OPEN_STATUSES = ['Pending', 'More Information'];
const ON_LEAVE = 'On-Leave';
const APPROVER_FIELDS = 'name role Department WorkStatus canApprove';
const LEGACY_EXCEPTION = { requesterRole: 'Waste Management Manager', approverRole: 'Facility Manager' };

const fail = (status, message, details) => Object.assign(new Error(message), { status, details });
const ids = (list) => (list || []).map(String);
const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// Departments that raise requests (every department a user can belong to, except visitors)
const departments = () => User.schema.path('Department').enumValues.filter((d) => d !== 'Visitor');
const userRoles = () => User.schema.path('role').enumValues;

const approverView = (u) => ({
  _id: String(u._id), name: u.name, role: u.role, Department: u.Department,
  onLeave: u.WorkStatus === ON_LEAVE, canApprove: Boolean(u.canApprove),
});

// Open requests that belong to a department: its targetDepartment, or the requester's department
async function openOrdersFilter(department) {
  const members = await User.find({ Department: department }).select('_id').lean();
  return {
    status: { $in: OPEN_STATUSES },
    $or: [
      { targetDepartment: department },
      { targetDepartment: { $in: [null, ''] }, staff: { $in: members.map((u) => u._id) } },
    ],
  };
}

function warningsFor(approvers, missingCount, { hasRule, isLevel2 }) {
  const warnings = [];
  if (!hasRule) warnings.push(isLevel2 ? 'Uses the role-based list (HR and internal audit)' : 'Uses role-based routing (not set here yet)');
  if (missingCount) warnings.push(`${missingCount} approver(s) no longer exist`);
  const lost = approvers.filter((a) => !a.canApprove);
  if (lost.length) warnings.push(`No longer allowed to approve: ${lost.map((a) => a.name).join(', ')}`);
  const active = approvers.filter((a) => a.canApprove);
  if (hasRule && !active.length) {
    warnings.push(isLevel2 ? 'No Level 2 reviewers' : 'No approvers: requests go to the company-wide fallback');
  } else if (active.length && active.every((a) => a.onLeave)) {
    warnings.push('Everyone on this list is on leave');
  }
  return warnings;
}

const ruleHistory = (rule) => (rule?.history || []).slice(-5).reverse();

// ── Reading ──────────────────────────────────────────────────────────────────

async function getSettings() {
  const [rules, canApproveUsers] = await Promise.all([
    ApprovalRule.find().lean(),
    User.find({ canApprove: true }).select(APPROVER_FIELDS).lean(),
  ]);
  const byKey = new Map(rules.map((r) => [r.key, r]));
  const allIds = [...new Set(rules.flatMap((r) => [...ids(r.approvers), ...(r.extraSteps || []).flatMap((s) => ids(s.approvers))]))];
  const ruleUsers = await User.find({ _id: { $in: allIds } }).select(APPROVER_FIELDS).lean();
  const userById = new Map(ruleUsers.map((u) => [String(u._id), u]));

  const view = (rule, fallbackUsers, opts) => {
    const listedIds = rule ? ids(rule.approvers) : null;
    const approvers = rule
      ? listedIds.filter((id) => userById.has(id)).map((id) => approverView(userById.get(id)))
      : fallbackUsers.map(approverView);
    const missing = rule ? listedIds.length - approvers.length : 0;
    // Extra steps (Levels 3-6, departments only): one approval from anyone listed completes a step
    const extraSteps = opts.isLevel2 ? [] : (rule?.extraSteps || []).map((step, i) => ({
      level: FIRST_ANY_ONE_LEVEL + i,
      approvers: ids(step.approvers).filter((id) => userById.has(id)).map((id) => approverView(userById.get(id))),
    }));
    const stepWarnings = extraSteps.flatMap((step) => {
      const active = step.approvers.filter((a) => a.canApprove);
      if (!active.length) return [`Step ${step.level}: nobody can approve, so it is skipped`];
      if (active.every((a) => a.onLeave)) return [`Step ${step.level}: everyone is on leave, so it is skipped`];
      return [];
    });
    return {
      hasRule: Boolean(rule),
      approvers,
      extraSteps,
      maxExtraSteps: opts.isLevel2 ? 0 : MAX_EXTRA_STEPS,
      exceptions: rule ? (rule.exceptions || []) : (opts.isLevel2 ? [] : [LEGACY_EXCEPTION]),
      warnings: [...warningsFor(approvers, missing, opts), ...stepWarnings],
      updatedAt: rule?.updatedAt || null,
      history: ruleHistory(rule),
    };
  };

  const departmentViews = await Promise.all(departments().map(async (department) => {
    const roleBased = canApproveUsers.filter((u) => u.Department === department && MANAGER_ROLES.includes(u.role));
    const openRequests = await PurchaseOrder.countDocuments(await openOrdersFilter(department));
    return { department, openRequests, ...view(byKey.get(department), roleBased, { hasRule: byKey.has(department), isLevel2: false }) };
  }));

  const level2RoleBased = canApproveUsers.filter((u) => SECOND_LEVEL_ROLES.includes(u.role));
  return {
    departments: departmentViews,
    level2: view(byKey.get(LEVEL2_KEY), level2RoleBased, { hasRule: byKey.has(LEVEL2_KEY), isLevel2: true }),
    roles: userRoles(),
  };
}

// People who may be picked as approvers: only those who already have approval rights
async function eligibleApprovers(search) {
  const filter = { canApprove: true };
  const term = typeof search === 'string' ? search.trim().slice(0, 100) : '';
  if (term) filter.name = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const users = await User.find(filter).select(APPROVER_FIELDS).sort({ name: 1 }).limit(50).lean();
  return users.map(approverView);
}

// Who a request from this department would go to right now (leave and exceptions applied)
async function preview(department, requesterId) {
  if (!departments().includes(department)) throw fail(404, 'Unknown department');
  let requester = { _id: new mongoose.Types.ObjectId(), role: 'staff', Department: department };
  if (requesterId) {
    if (!mongoose.Types.ObjectId.isValid(requesterId)) throw fail(400, 'requesterId is not a valid user ID');
    const found = await User.findById(requesterId).select('_id role Department').lean();
    if (!found) throw fail(404, 'Requester not found');
    requester = found;
  }
  try {
    const { pendingApprovals, route } = await computeApprovers({ requester, targetDepartment: department });
    const users = await User.find({ _id: { $in: pendingApprovals.map((p) => p.Reviewer) } }).select(APPROVER_FIELDS).lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    return {
      route,
      approvers: pendingApprovals.map((p) => ({ ...approverView(byId.get(String(p.Reviewer))), level: p.Level })),
    };
  } catch (err) {
    if (err.code === 'NO_APPROVERS') return { route: 'none', approvers: [], warning: err.message };
    throw err;
  }
}

// ── Changing rules ───────────────────────────────────────────────────────────

async function validateApprovers(approverIds) {
  if (!Array.isArray(approverIds)) throw fail(400, 'approvers must be a list of user IDs');
  const unique = [...new Set(approverIds.map(String))];
  const bad = unique.filter((id) => !mongoose.Types.ObjectId.isValid(id));
  if (bad.length) throw fail(400, 'Some approver IDs are not valid', { invalid: bad });
  const users = await User.find({ _id: { $in: unique } }).select('name canApprove').lean();
  const found = new Map(users.map((u) => [String(u._id), u]));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length) throw fail(400, 'Some approvers do not exist', { missing });
  const notAllowed = users.filter((u) => !u.canApprove);
  if (notAllowed.length) {
    throw fail(400, `Only people with approval rights can be approvers: ${notAllowed.map((u) => u.name).join(', ')}`);
  }
  return { ids: unique, names: new Map(users.map((u) => [String(u._id), u.name])) };
}

function validateExceptions(exceptions) {
  if (exceptions === undefined) return undefined;
  if (!Array.isArray(exceptions)) throw fail(400, 'exceptions must be a list');
  const roles = userRoles();
  const seen = new Set();
  return exceptions.map((e) => {
    if (!e || !roles.includes(e.requesterRole) || !roles.includes(e.approverRole)) {
      throw fail(400, `Each exception needs a requesterRole and approverRole from: ${roles.join(', ')}`);
    }
    return { requesterRole: e.requesterRole, approverRole: e.approverRole };
  }).filter((e) => {
    const k = `${e.requesterRole}>${e.approverRole}`;
    return seen.has(k) ? false : seen.add(k);
  });
}

async function describeChange(before, afterIds, names, exceptionsChanged) {
  const beforeIds = ids(before?.approvers);
  const added = afterIds.filter((id) => !beforeIds.includes(id));
  const removed = beforeIds.filter((id) => !afterIds.includes(id));
  const removedUsers = await User.find({ _id: { $in: removed } }).select('name').lean();
  const removedNames = new Map(removedUsers.map((u) => [String(u._id), u.name]));
  const parts = [];
  if (!before) parts.push('Set up');
  if (added.length) parts.push(`added ${added.map((id) => names.get(id)).join(', ')}`);
  if (removed.length) parts.push(`removed ${removed.map((id) => removedNames.get(id) || 'a deleted user').join(', ')}`);
  if (exceptionsChanged) parts.push('changed exceptions');
  return parts.length ? parts.join('; ') : 'No change';
}

// Extra steps after Level 2. Left out of the request = keep the saved ones unchanged.
async function validateExtraSteps(extraSteps) {
  if (extraSteps === undefined) return undefined;
  if (!Array.isArray(extraSteps)) throw fail(400, 'extraSteps must be a list of steps');
  if (extraSteps.length > MAX_EXTRA_STEPS) {
    throw fail(400, `At most ${MAX_STEPS} steps in total: up to ${MAX_EXTRA_STEPS} after Level 2`);
  }
  const steps = [];
  for (const [i, step] of extraSteps.entries()) {
    const list = step && step.approvers;
    if (!Array.isArray(list) || !list.length) throw fail(400, `Step ${FIRST_ANY_ONE_LEVEL + i} has no approvers`);
    const { ids: stepIds } = await validateApprovers(list);
    steps.push({ approvers: stepIds });
  }
  return steps;
}

async function saveRule(key, { approvers, exceptions, extraSteps }, actor) {
  const { ids: approverIds, names } = await validateApprovers(approvers);
  const cleanExceptions = validateExceptions(exceptions);
  const cleanSteps = await validateExtraSteps(extraSteps);
  const before = await ApprovalRule.findOne({ key }).lean();
  const beforeExceptions = (before?.exceptions || []).map(({ requesterRole, approverRole }) => ({ requesterRole, approverRole }));
  const exceptionsChanged = cleanExceptions !== undefined && JSON.stringify(cleanExceptions) !== JSON.stringify(beforeExceptions);
  const beforeSteps = (before?.extraSteps || []).map((s) => ({ approvers: ids(s.approvers) }));
  const stepsChanged = cleanSteps !== undefined && JSON.stringify(cleanSteps) !== JSON.stringify(beforeSteps);
  let change = await describeChange(before, approverIds, names, exceptionsChanged);
  if (stepsChanged) {
    const note = `extra steps: ${cleanSteps.length ? `${cleanSteps.length} after Level 2` : 'none'}`;
    change = change === 'No change' ? `Changed ${note}` : `${change}; ${note}`;
  }

  const set = { approvers: approverIds };
  if (cleanExceptions !== undefined) set.exceptions = cleanExceptions;
  if (cleanSteps !== undefined) set.extraSteps = cleanSteps;
  await ApprovalRule.updateOne(
    { key },
    {
      $set: set,
      $push: { history: { $each: [{ at: new Date(), by: actor.userId, byName: actor.name || actor.email, change }], $slice: -HISTORY_LIMIT } },
    },
    { upsert: true }
  );
  return change;
}

// Saving a rule also updates the open requests it covers
async function saveDepartmentRule(department, body, actor) {
  if (!departments().includes(department)) throw fail(404, 'Unknown department');
  const change = await saveRule(department, body, actor);
  return { change, openRequests: await applyToOpenRequests([department]) };
}

async function saveLevel2(body, actor) {
  const change = await saveRule(LEVEL2_KEY, { approvers: body.approvers }, actor);
  return { change, openRequests: await applyToOpenRequests(departments()) };
}

// Back to role-based routing for this department (or for Level 2); open requests follow
async function removeRule(key) {
  if (key !== LEVEL2_KEY && !departments().includes(key)) throw fail(404, 'Unknown department');
  const res = await ApprovalRule.deleteOne({ key });
  const openRequests = res.deletedCount
    ? await applyToOpenRequests(key === LEVEL2_KEY ? departments() : [key])
    : null;
  return { removed: res.deletedCount === 1, openRequests };
}

// Fills every department without a rule (and Level 2) from today's role-based routing,
// so switching to these settings changes nothing until someone edits a rule.
async function importCurrentSetup(actor) {
  const existing = new Set((await ApprovalRule.find().select('key').lean()).map((r) => r.key));
  const canApprove = await User.find({ canApprove: true }).select('_id role Department').lean();
  const entry = { at: new Date(), by: actor.userId, byName: actor.name || actor.email, change: 'Imported from role-based routing' };
  const created = [];

  for (const department of departments()) {
    if (existing.has(department)) continue;
    await ApprovalRule.create({
      key: department,
      approvers: canApprove.filter((u) => u.Department === department && MANAGER_ROLES.includes(u.role)).map((u) => u._id),
      exceptions: [LEGACY_EXCEPTION],
      history: [entry],
    });
    created.push(department);
  }
  if (!existing.has(LEVEL2_KEY)) {
    await ApprovalRule.create({
      key: LEVEL2_KEY,
      approvers: canApprove.filter((u) => SECOND_LEVEL_ROLES.includes(u.role)).map((u) => u._id),
      history: [entry],
    });
    created.push(LEVEL2_KEY);
  }
  return { created };
}

/**
 * Brings the open requests of these departments in line with the current rules.
 * Approvals already given are kept: the new chain is everyone the rules now name, minus anyone who
 * has already approved this request. If that leaves nobody, the request keeps its chain and is
 * listed (it is never approved without an approver). An update only applies if nobody acted on the
 * request while it was being worked out.
 */
async function applyToOpenRequests(departmentList) {
  const result = { updated: 0, unchanged: 0, skipped: [], failed: [] };
  const seen = new Set();
  for (const department of departmentList) {
    const orders = await PurchaseOrder.find(await openOrdersFilter(department))
      .select('orderNumber staff targetDepartment PendingApprovals Approvals')
      .populate('staff', '_id role Department');
    for (const order of orders) {
      if (seen.has(String(order._id))) continue;
      seen.add(String(order._id));
      try {
        if (!order.staff) throw new Error('requester no longer exists');
        const { pendingApprovals } = await computeApprovers({ requester: order.staff, targetDepartment: order.targetDepartment });

        const approvedNames = (order.Approvals || []).filter((a) => a.status === 'Approved').map((a) => a.admin);
        const people = await User.find({ _id: { $in: pendingApprovals.map((p) => p.Reviewer) } }).select('name').lean();
        const nameOf = new Map(people.map((u) => [String(u._id), u.name]));
        const hasApproved = (p) => approvedNames.some((n) => sameName(n, nameOf.get(String(p.Reviewer))));
        // In an extra step (3-6) one approval completes it, so nobody else in that step is asked
        const doneSteps = new Set(pendingApprovals.filter((p) => p.Level >= FIRST_ANY_ONE_LEVEL && hasApproved(p)).map((p) => p.Level));
        const next = pendingApprovals.filter((p) => !hasApproved(p) && !doneSteps.has(p.Level));

        if (!next.length) {
          result.skipped.push({ orderNumber: order.orderNumber, reason: 'everyone the rules name has already approved it; chain left as is' });
          continue;
        }
        const key = (list) => list.map((p) => `${p.Reviewer}:${p.Level}`).sort().join(',');
        if (key(next) === key(order.PendingApprovals)) {
          result.unchanged += 1;
          continue;
        }
        const res = await PurchaseOrder.updateOne(
          { _id: order._id, status: { $in: OPEN_STATUSES }, Approvals: { $size: (order.Approvals || []).length } },
          { $set: { PendingApprovals: next } }
        );
        if (res.modifiedCount) result.updated += 1;
        else result.skipped.push({ orderNumber: order.orderNumber, reason: 'someone acted on it while updating; try again' });
      } catch (err) {
        result.failed.push({ orderNumber: order.orderNumber, error: err.message });
      }
    }
  }
  return result;
}

// ── Approvers tab ────────────────────────────────────────────────────────────

async function approversOverview() {
  const [users, counts, rules] = await Promise.all([
    User.find({ canApprove: true }).select(APPROVER_FIELDS).sort({ name: 1 }).lean(),
    PurchaseOrder.aggregate([
      { $match: { status: { $in: OPEN_STATUSES } } },
      { $unwind: '$PendingApprovals' },
      { $group: { _id: '$PendingApprovals.Reviewer', pending: { $sum: 1 } } },
    ]),
    ApprovalRule.find().select('key approvers extraSteps').lean(),
  ]);
  const pendingBy = new Map(counts.map((c) => [String(c._id), c.pending]));
  return users.map((u) => {
    const id = String(u._id);
    const inRule = (r) => ids(r.approvers).includes(id) || (r.extraSteps || []).some((s) => ids(s.approvers).includes(id));
    const inRules = rules.filter(inRule).map((r) => r.key);
    return {
      ...approverView(u),
      pendingApprovals: pendingBy.get(id) || 0,
      departments: inRules.filter((k) => k !== LEVEL2_KEY),
      level2: inRules.includes(LEVEL2_KEY),
    };
  });
}

/**
 * Moves every open request waiting on `fromId` to `toId` (same level). If `toId` is already in a
 * request's chain, `fromId` is just taken off it. Requests raised by `toId` are skipped and listed.
 */
async function reassignPending(fromId, toId) {
  for (const id of [fromId, toId]) {
    if (!mongoose.Types.ObjectId.isValid(id)) throw fail(400, 'Not a valid user ID');
  }
  if (String(fromId) === String(toId)) throw fail(400, 'Pick a different person to reassign to');
  const to = await User.findById(toId).select('name canApprove').lean();
  if (!to) throw fail(404, 'The person to reassign to was not found');
  if (!to.canApprove) throw fail(400, `${to.name} does not have approval rights`);

  const orders = await PurchaseOrder.find({ status: { $in: OPEN_STATUSES }, 'PendingApprovals.Reviewer': fromId })
    .select('orderNumber staff PendingApprovals').lean();
  const result = { reassigned: 0, removedDuplicate: 0, skipped: [] };

  for (const order of orders) {
    if (String(order.staff) === String(toId)) {
      result.skipped.push({ orderNumber: order.orderNumber, reason: `${to.name} raised this request` });
      continue;
    }
    const alreadyIn = order.PendingApprovals.some((p) => String(p.Reviewer) === String(toId));
    // Conditional updates: nothing happens if the chain changed (e.g. someone approved) meanwhile
    const res = alreadyIn
      ? await PurchaseOrder.updateOne(
        { _id: order._id, status: { $in: OPEN_STATUSES }, 'PendingApprovals.Reviewer': { $all: [fromId, toId] } },
        { $pull: { PendingApprovals: { Reviewer: fromId } } }
      )
      : await PurchaseOrder.updateOne(
        { _id: order._id, status: { $in: OPEN_STATUSES }, 'PendingApprovals.Reviewer': fromId },
        { $set: { 'PendingApprovals.$.Reviewer': toId } }
      );
    if (res.modifiedCount) result[alreadyIn ? 'removedDuplicate' : 'reassigned'] += 1;
    else result.skipped.push({ orderNumber: order.orderNumber, reason: 'changed while reassigning' });
  }
  return result;
}

module.exports = {
  getSettings,
  eligibleApprovers,
  preview,
  saveDepartmentRule,
  saveLevel2,
  removeRule,
  importCurrentSetup,
  applyToOpenRequests,
  approversOverview,
  reassignPending,
  departments,
  LEVEL2_KEY,
};

/**
 * Adds everyone on HR's staff leave sheet who has no account yet.
 *
 * New people are created as staff without an app login (hasLogin: false, no email/password),
 * with their leave category from the sheet. Employee IDs are assigned by the User model.
 * Admins can give someone a login later from the Users panel.
 *
 * A sheet name is treated as ALREADY IN THE DATABASE (and skipped) when it:
 *   - matches exactly or with words reordered            ("Umunna David" = "David Umunna")
 *   - partially matches (a middle name missing)           ("Victor Chigozie Okwara" ~ "Okwara Victor")
 *   - matches every word allowing a small typo            ("Chukwuemeziem" ~ "Chukwuemezeim")
 * Those are listed so HR can check them; only names with no likely account are created.
 *
 * DRY RUN by default — prints what would be created and writes nothing.
 *
 *   node migrationScripts/addMissingLeaveStaff.js              # dry run
 *   node migrationScripts/addMissingLeaveStaff.js --apply      # create the users
 *   node migrationScripts/addMissingLeaveStaff.js --file other.csv
 *
 * Safe to re-run: people created on a previous run now match and are skipped.
 */
'use strict';

const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const User = require('../models/users_');
const { parseStaffCsv, matchStaff } = require('../services/staffLeavePolicy.service');
const { CATEGORY_LABELS } = require('../constants/leave.constants');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const fileArg = args.indexOf('--file');
const file = fileArg !== -1 ? path.resolve(args[fileArg + 1]) : path.join(__dirname, 'data', 'staff-leave-categories.csv');

const words = (name) =>
  String(name || '').toLowerCase().replace(/[^a-z\s-]/g, ' ').split(/[\s-]+/).filter(Boolean);

function editDistance(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length];
}

// Same number of words, and each sheet word pairs with a distinct account word within a small typo
const closeWord = (a, b) => a === b || (Math.min(a.length, b.length) >= 5 && editDistance(a, b) <= 2);
function typoMatch(name, user) {
  const a = words(name);
  const pool = words(user.name);
  if (a.length < 2 || a.length !== pool.length) return false;
  for (const w of a) {
    const i = pool.findIndex((p) => closeWord(w, p));
    if (i === -1) return false;
    pool.splice(i, 1);
  }
  return true;
}

(async () => {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is not set (looked in the backend .env).');
    process.exit(1);
  }
  const { rows, errors } = parseStaffCsv(fs.readFileSync(file, 'utf8'));
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const users = await User.find().select('name email').lean();
    const match = matchStaff(rows, users);

    const likely = [];
    const toCreate = [];
    for (const row of match.unmatched) {
      const typo = users.filter((u) => typoMatch(row.name, u));
      if (typo.length) likely.push({ row, candidates: typo });
      else toCreate.push(row);
    }

    const line = (s = '') => console.log(s);
    line(`\n=== ${apply ? 'APPLIED' : 'DRY RUN (nothing written) — add --apply to create the users'} ===\n`);
    if (errors.length) {
      line('Rows in the CSV that were skipped:');
      errors.forEach((e) => line(`  ! ${e}`));
      line();
    }
    line(`Sheet rows: ${rows.length}   Accounts in database: ${users.length}`);
    line(`Already have an account: ${match.matched.length}`);

    const probable = [...match.suggestions, ...match.ambiguous, ...likely];
    if (probable.length) {
      line(`\nProbably already have an account (NOT created — check the name in the Users panel):`);
      probable.forEach((s) => line(`  ? "${s.row.name}" ~ ${s.candidates.map((c) => `"${c.name}"`).join(' | ')}`));
    }

    line(`\n${apply ? 'Created' : 'Would create'} ${toCreate.length} staff (no login):`);
    for (const row of toCreate) {
      if (apply) {
        const u = await User.create({ name: row.name, hasLogin: false, leaveCategory: row.category });
        line(`  + ${row.name} (${CATEGORY_LABELS[row.category]})  ${u.employeeId}`);
      } else {
        line(`  + ${row.name} (${CATEGORY_LABELS[row.category]})`);
      }
    }
    line();
  } finally {
    await mongoose.disconnect();
  }
})().catch((err) => {
  console.error('Failed:', err);
  process.exit(1);
});

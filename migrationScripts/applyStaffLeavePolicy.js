/**
 * Applies HR's staff leave sheet to the database:
 *   - leave policy set to the sheet (annual 20/20/15/10 working days by category;
 *     casual 3, exam 5, compassionate 5, maternity 60 for everyone)
 *   - old 'Emergency' requests/balances renamed to 'Casual'
 *   - each person's category set from the sheet, matched by name
 *   - this year's balances re-synced
 *
 * DRY RUN by default — prints what would change and writes nothing.
 *
 *   node migrationScripts/applyStaffLeavePolicy.js                 # dry run
 *   node migrationScripts/applyStaffLeavePolicy.js --apply         # write the changes
 *   node migrationScripts/applyStaffLeavePolicy.js --file other.csv
 *
 * CSV columns: name,category  (category as on the sheet: MANAGER, ASS. MGR, SENIOR, JUNIOR)
 * Safe to re-run. Names it can't match with certainty are listed for HR to set by hand
 * in Leave → Admin → Entitlements; it never guesses.
 */
'use strict';

const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const { parseStaffCsv, applyStaffLeavePolicy } = require('../services/staffLeavePolicy.service');
const { CATEGORY_LABELS } = require('../constants/leave.constants');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const fileArg = args.indexOf('--file');
const file = fileArg !== -1 ? path.resolve(args[fileArg + 1]) : path.join(__dirname, 'data', 'staff-leave-categories.csv');

const label = (c) => (c ? CATEGORY_LABELS[c] : 'none');
const who = (u) => `${u.name}${u.email ? ` <${u.email}>` : ''}`;

function print(report, csvErrors) {
  const { policy, emergency, categories: cat, overEntitlement } = report;
  const verb = report.applied ? 'Changed' : 'Would change';
  const line = (s = '') => console.log(s);

  line(`\n=== ${report.applied ? 'APPLIED' : 'DRY RUN (nothing written) — add --apply to write'} ===\n`);

  if (csvErrors.length) {
    line('Rows in the CSV that were skipped:');
    csvErrors.forEach((e) => line(`  ! ${e}`));
    line();
  }

  line('1. Leave policy (working days)');
  if (!policy.changes.length) line('   already matches the sheet');
  policy.changes.forEach((c) => line(`   ${verb}: ${c.field}: ${c.from} -> ${c.to}`));
  if (policy.retiredFields.length) line(`   Old fields removed: ${policy.retiredFields.join(', ')}`);

  line('\n2. Emergency -> Casual');
  line(`   ${emergency.requests} request(s), ${emergency.balances} balance(s), ${emergency.daysMoved} day(s) taken moved`);

  line('\n3. Staff categories');
  line(`   Matched: ${cat.match.matched.length}   ${verb}: ${cat.changes.length}`);
  cat.changes.forEach((c) =>
    line(`   ${verb}: ${c.user.name}: ${label(c.from)} -> ${label(c.to)}${c.how === 'reordered' ? `  (sheet: "${c.row.name}")` : ''}`)
  );
  if (cat.match.suggestions.length) {
    line('\n   NOT SET — possible match, please confirm and set by hand:');
    cat.match.suggestions.forEach((s) =>
      line(`   ? "${s.row.name}" (${label(s.row.category)}) might be: ${s.candidates.map(who).join(' | ')}`)
    );
  }
  if (cat.match.ambiguous.length) {
    line('\n   NOT SET — more than one account has this name:');
    cat.match.ambiguous.forEach((a) => line(`   ? "${a.row.name}": ${a.candidates.map(who).join(' | ')}`));
  }
  if (cat.match.conflicts.length) {
    line('\n   NOT SET — one account matched by two sheet rows:');
    cat.match.conflicts.forEach((c) => line(`   ? ${who(c.user)}: ${c.rows.map((r) => `"${r.name}"`).join(' and ')}`));
  }
  if (cat.match.unmatched.length) {
    line('\n   NOT SET — no account found for:');
    cat.match.unmatched.forEach((r) => line(`   - ${r.name} (${label(r.category)})`));
  }
  line(`\n   Accounts with no category (can't request annual leave until set): ${cat.withoutCategory.length}`);
  cat.withoutCategory.forEach((u) => line(`   - ${who(u)} [${u.role}]`));

  line('\n4. Already over their new entitlement this year (check with HR):');
  if (!overEntitlement.length) line('   nobody');
  overEntitlement.forEach((o) => line(`   - ${o.name}: ${o.type} ${o.taken} taken, entitlement ${o.entitlement}`));
  line();
}

(async () => {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is not set (looked in the backend .env).');
    process.exit(1);
  }
  const { rows, errors } = parseStaffCsv(fs.readFileSync(file, 'utf8'));
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const report = await applyStaffLeavePolicy({ rows, apply });
    print(report, errors);
  } finally {
    await mongoose.disconnect();
  }
})().catch((err) => {
  console.error('Failed:', err);
  process.exit(1);
});

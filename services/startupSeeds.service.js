'use strict';

// Reference data the app needs to work, inserted on server start only when it
// is missing. Changes HR makes through the API survive restarts: the staff leave
// sheet only fills in a missing/old-style leave policy and categories nobody has set.
//
// Deliberately NOT run here: migrationScripts/seedAdmin.js (privileged account),
// maintenanceScripts/seedSiteApprover.js (test login) and
// maintenanceScripts/seedDemoData.js (demo records). Run those by hand.

const fs = require('fs');
const path = require('path');
const KpiTemplate = require('../models/KpiTemplate');
const LeavePolicy = require('../models/LeavePolicy');
const { parseStaffCsv, seedStaffLeaveSheet } = require('./staffLeavePolicy.service');
const { runOnce } = require('./oneTimeJobs.service');
const { repairMissingApprovals } = require('./approvalRepair.service');

// HR's "Staff list for leave management" sheet: name -> leave category
const STAFF_SHEET = path.join(__dirname, '..', 'migrationScripts', 'data', 'staff-leave-categories.csv');

const DEFAULT_KPI_BANDS = [
  { label: 'Needs Improvement', min: 0,  max: 64  },
  { label: 'Satisfactory',      min: 65, max: 84  },
  { label: 'Outstanding',       min: 85, max: 100 },
];

const DEFAULT_KPI_TEMPLATES = [
  {
    role: 'procurement_officer',
    metrics: [
      { name: 'On-Time Delivery Rate',      unit: '%',     target: 95, direction: 'higher', weight: 2 },
      { name: 'PO Accuracy Rate',           unit: '%',     target: 98, direction: 'higher', weight: 2 },
      { name: 'Supplier Lead Time',         unit: 'days',  target: 7,  direction: 'lower',  weight: 1 },
      { name: 'Cost Savings Achieved',      unit: '%',     target: 5,  direction: 'higher', weight: 2 },
      { name: 'PO Processing Time',         unit: 'days',  target: 2,  direction: 'lower',  weight: 1 },
    ],
  },
  {
    role: 'Waste Management Manager',
    metrics: [
      { name: 'Waste Diversion Rate',       unit: '%',     target: 80,  direction: 'higher', weight: 2 },
      { name: 'Incident Reports Filed',     unit: 'count', target: 0,   direction: 'lower',  weight: 2 },
      { name: 'Compliance Checks Passed',   unit: '%',     target: 100, direction: 'higher', weight: 3 },
      { name: 'Collection Route Adherence', unit: '%',     target: 95,  direction: 'higher', weight: 1 },
    ],
  },
  {
    role: 'staff',
    metrics: [
      { name: 'Task Completion Rate',       unit: '%',     target: 90, direction: 'higher', weight: 3 },
      { name: 'On-Time Task Rate',          unit: '%',     target: 85, direction: 'higher', weight: 2 },
      { name: 'Average Task Score',         unit: 'pts',   target: 75, direction: 'higher', weight: 3 },
    ],
  },
];

// Inserts a template for each default role that has none. Returns the roles added.
async function seedKpiTemplates() {
  const added = [];
  for (const tmpl of DEFAULT_KPI_TEMPLATES) {
    try {
      const res = await KpiTemplate.updateOne(
        { role: tmpl.role },
        { $setOnInsert: { role: tmpl.role, metrics: tmpl.metrics, bands: DEFAULT_KPI_BANDS } },
        { upsert: true }
      );
      if (res.upsertedCount > 0) added.push(tmpl.role);
    } catch (err) {
      // Another instance inserted the same role at the same moment (unique index).
      if (err.code !== 11000) throw err;
    }
  }
  return added;
}

// Creates the organisation's single leave policy with schema defaults if none exists.
async function seedLeavePolicy() {
  if (await LeavePolicy.exists({})) return false;
  await LeavePolicy.create({});
  return true;
}

// Applies the staff sheet where the database doesn't have its data yet (see seedStaffLeaveSheet).
async function seedStaffSheet(file = STAFF_SHEET) {
  const { rows, errors } = parseStaffCsv(fs.readFileSync(file, 'utf8'));
  if (errors.length) console.warn(`⚠️  Staff sheet: ${errors.length} row(s) skipped:`, errors.join('; '));
  const done = await seedStaffLeaveSheet(rows);
  return done ? Object.values(done).join('; ') : null;
}

// One-time: give an approval chain to orders the old create flow left without one.
// Runs on the first start after deploy only; the result is kept in the onetimejobs collection.
const REPAIR_APPROVALS_JOB = 'repair-missing-approval-chains-v1';

async function repairApprovalChainsOnce() {
  const { ran, result } = await runOnce(REPAIR_APPROVALS_JOB, () =>
    repairMissingApprovals({ apply: true, log: (line) => console.log(`[po-approvals] ${line}`) })
  );
  if (!ran) return null;
  if (result.failed.length) {
    console.error(`[po-approvals] ${result.failed.length} order(s) still have no approvers:`, JSON.stringify(result.failed));
  }
  return `checked ${result.found} order(s), repaired ${result.fixed}, ${result.failed.length} need attention`;
}

// Runs every startup seed. Never throws: a seed failure is logged, not fatal.
async function runStartupSeeds() {
  const seeds = [
    ['KPI templates', async () => {
      const added = await seedKpiTemplates();
      return added.length ? `added ${added.join(', ')}` : null;
    }],
    // Before 'leave policy', so a missing or old-style policy comes from the sheet
    ['staff leave sheet', () => seedStaffSheet()],
    ['leave policy', async () => ((await seedLeavePolicy()) ? 'created defaults' : null)],
    ['missing approval chains (one-time)', repairApprovalChainsOnce],
  ];

  for (const [name, seed] of seeds) {
    try {
      const result = await seed();
      if (result) console.log(`🌱 Seeded ${name}: ${result}`);
    } catch (err) {
      console.error(`❌ Startup seed "${name}" failed:`, err.message);
    }
  }
}

module.exports = {
  DEFAULT_KPI_BANDS,
  DEFAULT_KPI_TEMPLATES,
  seedKpiTemplates,
  seedLeavePolicy,
  seedStaffSheet,
  repairApprovalChainsOnce,
  REPAIR_APPROVALS_JOB,
  runStartupSeeds,
};

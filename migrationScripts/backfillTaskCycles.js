/**
 * Links existing tasks that have no review cycle to the cycle they fall in.
 * Dry-run by default. Pass --run to apply.
 *
 * A task is matched on its reference date: acceptedAt if it has been accepted,
 * otherwise dueDate. A cycle matches when that date falls inside
 * [startDate, endDate] and the cycle covers the task's department (a cycle with
 * no departments listed covers all of them). Closed cycles are included, since
 * older work belongs to older cycles.
 *
 * Tasks with no matching cycle, or with more than one (overlapping cycles), are
 * left alone and listed so they can be fixed by hand.
 *
 * Usage:
 *   node migrationScripts/backfillTaskCycles.js          # dry run
 *   node migrationScripts/backfillTaskCycles.js --run    # apply
 */
'use strict';

require('dotenv').config();
const mongoose    = require('mongoose');
const Task        = require('../models/tasks');
const ReviewCycle = require('../models/ReviewCycle');

const DRY_RUN = !process.argv.includes('--run');
const NO_CYCLE = { $or: [{ cycle: { $exists: false } }, { cycle: null }] };

function endOfDay(date) {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
}

function matchingCycles(task, cycles) {
  const ref = new Date(task.acceptedAt || task.dueDate);
  if (Number.isNaN(ref.getTime())) return [];
  return cycles.filter(c =>
    new Date(c.startDate) <= ref &&
    ref <= endOfDay(c.endDate) &&
    (!(c.departments || []).length ||
      c.departments.some(id => String(id) === String(task.department)))
  );
}

async function run() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected. Mode: ${DRY_RUN ? 'DRY RUN' : 'APPLY'}`);

  const [tasks, cycles] = await Promise.all([
    Task.find(NO_CYCLE).select('_id title department dueDate acceptedAt status').lean(),
    ReviewCycle.find().lean(),
  ]);
  console.log(`Found ${tasks.length} task(s) without a cycle; ${cycles.length} cycle(s) defined.`);

  const assign = [];
  const unmatched = [];
  const ambiguous = [];

  for (const t of tasks) {
    const matches = matchingCycles(t, cycles);
    if (matches.length === 1) assign.push({ task: t, cycle: matches[0] });
    else if (matches.length === 0) unmatched.push(t);
    else ambiguous.push({ task: t, cycles: matches });
  }

  for (const { task, cycle } of assign) {
    console.log(`  ${DRY_RUN ? '[dry] ' : ''}${task._id}  "${task.title}"  (${task.status}) → ${cycle.name}`);
    if (!DRY_RUN) {
      // Re-check "no cycle" so a task linked since the read is not overwritten
      await Task.updateOne({ _id: task._id, ...NO_CYCLE }, { $set: { cycle: cycle._id } });
    }
  }

  if (ambiguous.length) {
    console.log(`\n${ambiguous.length} task(s) fall in more than one cycle — skipped:`);
    for (const { task, cycles: cs } of ambiguous) {
      console.log(`  ${task._id}  "${task.title}"  → ${cs.map(c => c.name).join(' | ')}`);
    }
  }
  if (unmatched.length) {
    console.log(`\n${unmatched.length} task(s) fall in no cycle — skipped:`);
    for (const t of unmatched) {
      console.log(`  ${t._id}  "${t.title}"  date=${t.acceptedAt || t.dueDate || 'none'}`);
    }
  }

  console.log(`\n${DRY_RUN ? 'Would assign' : 'Assigned'} ${assign.length}, ambiguous ${ambiguous.length}, unmatched ${unmatched.length}.`);
  if (DRY_RUN && assign.length) console.log('Pass --run to apply these changes.');

  await mongoose.disconnect();
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});

/**
 * Marks legacy Task documents: tasks finished under v1 (status "Completed") get
 * legacy: true and a completedAt. Their status stays "Completed" on purpose:
 * v1 clients still filter on it, department stats count both "Completed" and
 * "Accepted" as done, and scoring ignores legacy tasks (they were never reviewed),
 * so renaming them to "Accepted" would only break v1 consumers.
 * Safe to re-run: already-marked tasks are skipped.
 * Dry-run by default. Pass --run to apply.
 *
 * Usage:
 *   node migrationScripts/migrateTasksV2.js          # dry run
 *   node migrationScripts/migrateTasksV2.js --run    # apply
 */
'use strict';

require('dotenv').config();
const mongoose = require('mongoose');
const Task = require('../models/tasks');

const DRY_RUN = !process.argv.includes('--run');

async function run() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected. Mode: ${DRY_RUN ? 'DRY RUN' : 'APPLY'}`);

  const candidates = await Task.find({ status: 'Completed', legacy: { $ne: true } }).lean();
  console.log(`Found ${candidates.length} unmarked Completed task(s).`);

  if (candidates.length === 0) {
    console.log('Nothing to do.');
    await mongoose.disconnect();
    return;
  }

  if (DRY_RUN) {
    for (const t of candidates) {
      console.log(`  [dry] ${t._id}  "${t.title}"  completedAt=${t.completedAt || t.updatedAt}`);
    }
    console.log('Pass --run to apply these changes.');
  } else {
    for (const t of candidates) {
      await Task.updateOne(
        { _id: t._id },
        {
          $set: {
            legacy:      true,
            completedAt: t.completedAt || t.updatedAt,
          },
        }
      );
      console.log(`  marked ${t._id}  "${t.title}"`);
    }
    console.log(`Done. ${candidates.length} task(s) marked legacy.`);
  }

  await mongoose.disconnect();
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});

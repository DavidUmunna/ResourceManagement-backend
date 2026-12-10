/**
 * Migrates legacy Task documents: status "Completed" → "Accepted", legacy: true.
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

  // Use the raw model so the new required fields don't block the query
  const candidates = await Task.find({ status: 'Completed' }).lean();
  console.log(`Found ${candidates.length} Completed task(s) to migrate.`);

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
            status:      'Accepted',
            legacy:      true,
            completedAt: t.completedAt || t.updatedAt,
            acceptedAt:  t.completedAt || t.updatedAt,
          },
        }
      );
      console.log(`  migrated ${t._id}  "${t.title}"`);
    }
    console.log(`Done. ${candidates.length} task(s) migrated.`);
  }

  await mongoose.disconnect();
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});

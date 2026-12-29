/**
 * Reset the default KPI templates to their shipped values (overwrites edits).
 * The server already inserts missing templates on launch without overwriting;
 * use this only to restore defaults. Safe to re-run — uses upsert.
 *
 * Usage: node maintenanceScripts/seedKpiTemplates.js
 */
'use strict';

require('dotenv').config();
const mongoose    = require('mongoose');
const KpiTemplate = require('../models/KpiTemplate');

const { DEFAULT_KPI_BANDS: DEFAULT_BANDS, DEFAULT_KPI_TEMPLATES: TEMPLATES } = require('../services/startupSeeds.service');

async function run() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log('Connected.');

  for (const tmpl of TEMPLATES) {
    await KpiTemplate.findOneAndUpdate(
      { role: tmpl.role },
      { $set: { metrics: tmpl.metrics, bands: DEFAULT_BANDS } },
      { upsert: true, new: true, runValidators: true }
    );
    console.log(`  upserted: ${tmpl.role}`);
  }

  console.log('Done.');
  await mongoose.disconnect();
}

run().catch(err => { console.error(err); process.exit(1); });

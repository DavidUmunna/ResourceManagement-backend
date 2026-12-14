/**
 * Repairs purchase orders that were created without an approval chain (the old
 * create flow saved the order first and assigned approvers afterwards, silently
 * giving up on any error). Such an order can never be approved: the approve
 * route only accepts people listed in PendingApprovals.
 *
 * Only touches orders nobody has acted on yet: status "Pending", no approvals
 * recorded, and an empty or malformed PendingApprovals. A fully approved order
 * also has an empty PendingApprovals, so status/Approvals are what keep this
 * from re-opening finished orders.
 *
 * Dry run by default. Pass --run to apply. Uses MONGO_URI from .env.
 *
 *   node migrationScripts/MigratePendingApprovals.js          # dry run
 *   node migrationScripts/MigratePendingApprovals.js --run    # apply
 */
'use strict';

require('dotenv').config();
const mongoose = require('mongoose');
const PurchaseOrder = require('../models/PurchaseOrder');
const { ValidatePendingApprovals } = require('../controllers/v1.controllers/RequestController');

const STUCK_ORDERS = {
  status: 'Pending',
  $and: [
    { $or: [{ Approvals: { $exists: false } }, { Approvals: { $size: 0 } }] },
    {
      $or: [
        { PendingApprovals: { $exists: false } },
        { PendingApprovals: { $size: 0 } },
        { 'PendingApprovals.0.Reviewer': { $exists: false } },
        { 'PendingApprovals.0.Level': { $exists: false } },
      ],
    },
  ],
};

/**
 * @param {{ apply?: boolean, log?: Function }} [options]
 * @returns {Promise<{ found: number, fixed: number, failed: Array<{ id, orderNumber, error }> }>}
 */
async function repairMissingApprovals({ apply = false, log = console.log } = {}) {
  const orders = await PurchaseOrder.find(STUCK_ORDERS).select('_id orderNumber createdAt').lean();
  log(`Found ${orders.length} pending order(s) with no approval chain.`);

  const failed = [];
  let fixed = 0;
  for (const o of orders) {
    const label = `${o.orderNumber || o._id} (created ${o.createdAt ? new Date(o.createdAt).toISOString() : 'unknown'})`;
    if (!apply) {
      log(`  would repair: ${label}`);
      continue;
    }
    try {
      const { pendingApprovals, route } = await ValidatePendingApprovals(o._id);
      fixed++;
      log(`  repaired: ${label} -> ${pendingApprovals.length} approver(s) via ${route}`);
    } catch (err) {
      failed.push({ id: String(o._id), orderNumber: o.orderNumber, error: err.message });
      log(`  FAILED:   ${label} -> ${err.message}`);
    }
  }
  return { found: orders.length, fixed, failed };
}

module.exports = { repairMissingApprovals, STUCK_ORDERS };

if (require.main === module) {
  const apply = process.argv.includes('--run');
  (async () => {
    await mongoose.connect(process.env.MONGO_URI);
    console.log(`Connected. Mode: ${apply ? 'APPLY' : 'DRY RUN (pass --run to apply)'}`);
    const { found, fixed, failed } = await repairMissingApprovals({ apply });
    console.log(apply ? `Done: ${fixed}/${found} repaired, ${failed.length} failed.` : 'Dry run complete, nothing changed.');
    process.exitCode = failed.length ? 1 : 0;
  })()
    .catch((err) => { console.error('Repair failed:', err); process.exitCode = 1; })
    .finally(() => mongoose.disconnect());
}

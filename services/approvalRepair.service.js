'use strict';

/**
 * Finds purchase orders that have no approval chain and gives them one.
 *
 * The old create flow saved the order first and assigned approvers afterwards,
 * silently giving up on any error. Such an order can never be approved: the
 * approve route only accepts people listed in PendingApprovals.
 *
 * Only orders nobody has acted on are touched: status "Pending", no approvals
 * recorded, and an empty or malformed PendingApprovals. A fully approved order
 * also has an empty PendingApprovals, so status/Approvals are what keep this
 * from re-opening finished orders.
 *
 * Used by the one-time startup job (services/startupSeeds.service.js) and by
 * migrationScripts/MigratePendingApprovals.js for runs by hand.
 */

const PurchaseOrder = require('../models/PurchaseOrder');
const { computeApprovers } = require('./approverRouting.service');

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
 * @param {{ apply?: boolean, log?: Function }} [options] apply: false only reports.
 * @returns {Promise<{ found: number, fixed: number, failed: Array<{ id, orderNumber, error }> }>}
 *   Orders that cannot be given an approver (e.g. nobody can approve) are in `failed`;
 *   database errors are thrown.
 */
async function repairMissingApprovals({ apply = false, log = console.log } = {}) {
  const orders = await PurchaseOrder.find(STUCK_ORDERS)
    .select('_id orderNumber createdAt staff targetDepartment')
    .populate('staff', '_id role Department');
  log(`Found ${orders.length} pending order(s) with no approval chain.`);

  const failed = [];
  let fixed = 0;
  for (const order of orders) {
    const label = `${order.orderNumber || order._id} (created ${order.createdAt ? order.createdAt.toISOString() : 'unknown'})`;
    if (!apply) {
      log(`  would repair: ${label}`);
      continue;
    }
    if (!order.staff) {
      failed.push({ id: String(order._id), orderNumber: order.orderNumber, error: 'requester no longer exists' });
      log(`  FAILED:   ${label} -> requester no longer exists`);
      continue;
    }

    let routing;
    try {
      routing = await computeApprovers({ requester: order.staff, targetDepartment: order.targetDepartment });
    } catch (err) {
      if (err.code !== 'NO_APPROVERS') throw err;
      failed.push({ id: String(order._id), orderNumber: order.orderNumber, error: err.message });
      log(`  FAILED:   ${label} -> ${err.message}`);
      continue;
    }

    // Only fill a chain that is still missing, in case the order changed meanwhile.
    const res = await PurchaseOrder.updateOne(
      { _id: order._id, ...STUCK_ORDERS },
      { $set: { PendingApprovals: routing.pendingApprovals } }
    );
    if (res.modifiedCount) {
      fixed++;
      log(`  repaired: ${label} -> ${routing.pendingApprovals.length} approver(s) via ${routing.route}`);
    }
  }
  return { found: orders.length, fixed, failed };
}

module.exports = { repairMissingApprovals, STUCK_ORDERS };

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
 * The logic lives in services/approvalRepair.service.js.
 * Dry run by default. Pass --run to apply. Uses MONGO_URI from .env.
 *
 *   node migrationScripts/MigratePendingApprovals.js          # dry run
 *   node migrationScripts/MigratePendingApprovals.js --run    # apply
 */
'use strict';

require('dotenv').config();
const mongoose = require('mongoose');
const { repairMissingApprovals, STUCK_ORDERS } = require('../services/approvalRepair.service');

// The server also runs this once by itself on its first start after deploy
// (one-time job "repair-missing-approval-chains-v1"); use this script to check or re-run by hand.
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

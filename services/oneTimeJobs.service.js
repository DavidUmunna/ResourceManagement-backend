'use strict';

const OneTimeJob = require('../models/OneTimeJob');

// A run left "running" this long ago was interrupted (crash, redeploy): let the next start retry it.
const STALE_AFTER_MS = 30 * 60 * 1000;

const isDuplicateKey = (err) => err && err.code === 11000;

/**
 * Run `fn` once ever for this `name`, across restarts and across servers.
 * - Done before (or running right now on another server): skipped.
 * - `fn` throws: the record is removed, so the next restart tries again.
 * - `fn` returns: its result is stored with the record.
 * @returns {Promise<{ ran: boolean, result?: any }>}
 */
async function runOnce(name, fn) {
  // The unique index must exist before claiming, or two servers could both claim.
  await OneTimeJob.init();

  let claimed;
  try {
    claimed = await OneTimeJob.create({ name });
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    // Already claimed. Take it over only if an earlier run was interrupted.
    claimed = await OneTimeJob.findOneAndUpdate(
      { name, status: 'running', startedAt: { $lt: new Date(Date.now() - STALE_AFTER_MS) } },
      { $set: { startedAt: new Date() } },
      { new: true }
    );
    if (!claimed) return { ran: false };
  }

  let result;
  try {
    result = await fn();
  } catch (err) {
    await OneTimeJob.deleteOne({ _id: claimed._id }).catch(() => {});
    throw err;
  }
  await OneTimeJob.updateOne(
    { _id: claimed._id },
    { $set: { status: 'done', finishedAt: new Date(), result: result === undefined ? null : result } }
  );
  return { ran: true, result };
}

module.exports = { runOnce, STALE_AFTER_MS };

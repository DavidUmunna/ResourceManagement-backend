'use strict';

/**
 * Approval steps on a purchase order (PendingApprovals [{ Reviewer, Level }]).
 *
 *   Level 1  department approvers         everyone listed must approve (unchanged)
 *   Level 2  company-wide reviewers       everyone listed must approve (unchanged)
 *   Level 3-6  extra steps a global admin adds per department on the Approval settings page:
 *            ONE approval from anyone in the step completes it, and they act in order
 *            (nobody in step 4 can act while step 3 is still pending).
 */

const FIRST_ANY_ONE_LEVEL = 3;
const MAX_STEPS = 6;
const MAX_EXTRA_STEPS = MAX_STEPS - 2; // after Level 1 and Level 2
const LEVELS = Array.from({ length: MAX_STEPS }, (_, i) => i + 1);

const same = (a, b) => String(a) === String(b);
const reviewerOf = (p) => p?.Reviewer?._id || p?.Reviewer;

/**
 * True when `userId` is only in extra steps (3+) and an earlier step is still pending,
 * i.e. it is not their turn yet. Levels 1 and 2 are never blocked (as before).
 */
function waitingForEarlierSteps(pendingApprovals, userId) {
  const pending = pendingApprovals || [];
  const mine = pending.filter((p) => same(reviewerOf(p), userId)).map((p) => p.Level || 1);
  if (!mine.length) return false;
  const myLevel = Math.min(...mine);
  if (myLevel < FIRST_ANY_ONE_LEVEL) return false;
  const lowest = Math.min(...pending.map((p) => p.Level || 1));
  return myLevel > lowest;
}

/**
 * The chain after `userId` approves: they come off it, and any extra step (3+) they were in
 * is complete, so everyone else in that step comes off too.
 */
function afterApproval(pendingApprovals, userId) {
  const pending = pendingApprovals || [];
  const completed = new Set(
    pending.filter((p) => same(reviewerOf(p), userId) && p.Level >= FIRST_ANY_ONE_LEVEL).map((p) => p.Level)
  );
  return pending.filter((p) => !same(reviewerOf(p), userId) && !completed.has(p.Level));
}

module.exports = {
  FIRST_ANY_ONE_LEVEL, MAX_STEPS, MAX_EXTRA_STEPS, LEVELS,
  waitingForEarlierSteps, afterApproval,
};

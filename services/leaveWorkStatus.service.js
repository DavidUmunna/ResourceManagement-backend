const User = require('../models/users_');
const LeaveRequest = require('../models/LeaveRequest');
const { LeaveStatus } = require('../constants/leave.constants');

// Keeps users.WorkStatus in step with approved leave:
//   On-Leave from the first day of an approved leave to the last,
//   back to On-Site the day after it ends (or when it is cancelled/deleted).
// WorkStatus is what the purchase-order approver selection reads to skip people on leave.
//
// Only statuses the leave system set are undone: someone an admin marked On-Leave by hand
// (WorkStatusSetBy: "admin", set by the users panel) is left alone, even after an earlier
// leave of theirs has ended.

const ON_LEAVE = 'On-Leave';
const ON_SITE = 'On-Site';
const BY_LEAVE = 'leave';
const NOT_SET_BY_ADMIN = { WorkStatusSetBy: { $ne: 'admin' } };
const DAY_MS = 24 * 60 * 60 * 1000;

// Leave dates are stored as calendar days at UTC midnight ("2027-03-01" -> 2027-03-01T00:00Z).
// Today's calendar day on the server, in the same form.
function dayBounds(now) {
  const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  return { today, tomorrow: new Date(today.getTime() + DAY_MS) };
}

// Approved leave that includes today
function coveringToday(now) {
  const { today, tomorrow } = dayBounds(now);
  return { status: LeaveStatus.APPROVED, startDate: { $lt: tomorrow }, endDate: { $gte: today } };
}

function covers(request, now) {
  const { today, tomorrow } = dayBounds(now);
  return new Date(request.startDate) < tomorrow && new Date(request.endDate) >= today;
}

/**
 * Daily sweep (and on startup). Puts everyone whose approved leave includes today On-Leave,
 * and returns to On-Site anyone still On-Leave whose approved leave has ended.
 * @returns {{ onLeave: number, returned: number }} how many users were changed each way
 */
async function syncLeaveWorkStatus(now = new Date()) {
  const away = await LeaveRequest.distinct('user', coveringToday(now));

  const started = await User.updateMany(
    { _id: { $in: away }, WorkStatus: { $ne: ON_LEAVE } },
    { $set: { WorkStatus: ON_LEAVE, WorkStatusSetBy: BY_LEAVE } },
  );

  // Back from leave: On-Leave, not away today, and an approved leave of theirs has ended.
  const { today } = dayBounds(now);
  const ended = await LeaveRequest.distinct('user', {
    status: LeaveStatus.APPROVED,
    endDate: { $lt: today },
    user: { $nin: away },
  });
  const returned = await User.updateMany(
    { _id: { $in: ended }, WorkStatus: ON_LEAVE, ...NOT_SET_BY_ADMIN },
    { $set: { WorkStatus: ON_SITE, WorkStatusSetBy: BY_LEAVE } },
  );

  return { onLeave: started.modifiedCount || 0, returned: returned.modifiedCount || 0 };
}

/**
 * One user, after their leave changed.
 * - Approved leave includes today -> On-Leave (future leave changes nothing until it starts).
 * - `released` is a request that just stopped counting (cancelled or deleted). If it was the
 *   reason they're On-Leave today and no other leave covers today, they go back On-Site.
 */
async function syncUserWorkStatus(userId, { released = null, now = new Date() } = {}) {
  const away = await LeaveRequest.exists({ ...coveringToday(now), user: userId });
  if (away) {
    await User.updateOne({ _id: userId, WorkStatus: { $ne: ON_LEAVE } }, { $set: { WorkStatus: ON_LEAVE, WorkStatusSetBy: BY_LEAVE } });
    return ON_LEAVE;
  }
  if (released && released.status === LeaveStatus.APPROVED && covers(released, now)) {
    await User.updateOne({ _id: userId, WorkStatus: ON_LEAVE, ...NOT_SET_BY_ADMIN }, { $set: { WorkStatus: ON_SITE, WorkStatusSetBy: BY_LEAVE } });
    return ON_SITE;
  }
  return null;
}

module.exports = { syncLeaveWorkStatus, syncUserWorkStatus };

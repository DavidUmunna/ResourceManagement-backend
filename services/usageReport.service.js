'use strict';

// The App Usage report for global admins: who uses the app, how often, and what they do in it.
// Activity and sign-ins come from SignIn and UsageDay (services/usageTracking.service.js); the
// "key actions" are counted from data the app already stores, so they go back further than tracking.

const User = require('../models/users_');
const SignIn = require('../models/SignIn');
const UsageDay = require('../models/UsageDay');
const PurchaseOrder = require('../models/PurchaseOrder');
const LeaveRequest = require('../models/LeaveRequest');
const Activity = require('../models/Activity');
const { dayOf } = require('./usageTracking.service');
const { REPORT_PERIODS, TIME_ZONE } = require('../constants/usage.constants');

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIONS = ['ordersRaised', 'approvalDecisions', 'leaveRequests', 'inventoryChanges'];

const fail = (status, message) => Object.assign(new Error(message), { status });

// Midnight Nigerian time (UTC+1 all year) at the start of a 'YYYY-MM-DD' day
const startOfDay = (day) => new Date(`${day}T00:00:00+01:00`);

// The period's days, oldest first, ending today
const daysEndingToday = (count, now) =>
  Array.from({ length: count }, (_, i) => dayOf(new Date(now.getTime() - (count - 1 - i) * DAY_MS)));

// [{ _id, count }] -> Map(String(_id) -> count)
const toMap = (rows, value = 'count') => new Map(rows.map((r) => [String(r._id), r[value]]));
const sum = (values) => values.reduce((total, n) => total + n, 0);

/**
 * Some records name the person instead of linking to them (approvals, new inventory items).
 * They are credited to that person only when exactly one user has the name; otherwise they're
 * counted as unattributed rather than guessed.
 */
function creditByName(rows, idsByName, credit) {
  let unattributed = 0;
  for (const { name, count } of rows) {
    const ids = idsByName.get(String(name || '').trim().toLowerCase()) || [];
    if (ids.length === 1) credit(ids[0], count);
    else unattributed += count;
  }
  return unattributed;
}

/**
 * @param {{ days?: number|string }} [options]  7, 30 or 90 (REPORT_PERIODS)
 * @param {Date} [now]
 */
async function getUsageReport({ days = 30 } = {}, now = new Date()) {
  const period = Number(days);
  if (!REPORT_PERIODS.includes(period)) throw fail(400, `days must be one of: ${REPORT_PERIODS.join(', ')}`);

  const dayList = daysEndingToday(period, now);
  const fromDay = dayList[0];
  const today = dayList[dayList.length - 1];
  const from = startOfDay(fromDay);

  // People who can use the app (staff without an app login can never sign in)
  const users = await User.find({ hasLogin: { $ne: false } }).select('name email role Department').lean();

  const [
    activeDayRows, lastSeenRows, signInRows, dailyActiveRows, dailySignInRows, firstRecord,
    orderRows, approvalRows, leaveRows, inventoryRows,
  ] = await Promise.all([
    UsageDay.aggregate([{ $match: { day: { $gte: fromDay } } }, { $group: { _id: '$user', count: { $sum: 1 } } }]),
    // Last active is shown even when it falls before the period (anything still on record)
    UsageDay.aggregate([{ $group: { _id: '$user', lastSeenAt: { $max: '$lastSeenAt' } } }]),
    SignIn.aggregate([{ $match: { at: { $gte: from } } }, { $group: { _id: '$user', count: { $sum: 1 } } }]),
    UsageDay.aggregate([{ $match: { day: { $gte: fromDay } } }, { $group: { _id: '$day', count: { $sum: 1 } } }]),
    SignIn.aggregate([
      { $match: { at: { $gte: from } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$at', timezone: TIME_ZONE } }, count: { $sum: 1 } } },
    ]),
    UsageDay.findOne().sort({ firstSeenAt: 1 }).select('firstSeenAt').lean(),
    PurchaseOrder.aggregate([{ $match: { createdAt: { $gte: from } } }, { $group: { _id: '$staff', count: { $sum: 1 } } }]),
    // Every decision on a request: approved, rejected, sent back, awaiting funding. Approvers are stored by name.
    PurchaseOrder.aggregate([
      { $match: { 'Approvals.timestamp': { $gte: from } } },
      { $unwind: '$Approvals' },
      { $match: { 'Approvals.timestamp': { $gte: from } } },
      { $group: { _id: '$Approvals.admin', count: { $sum: 1 } } },
    ]),
    // Credited to whoever filed it: an admin filing for someone else counts as the admin's action
    LeaveRequest.aggregate([
      { $match: { createdAt: { $gte: from } } },
      { $group: { _id: { $ifNull: ['$enteredBy', '$user'] }, count: { $sum: 1 } } },
    ]),
    Activity.aggregate([
      { $match: { timestamp: { $gte: from } } },
      { $group: { _id: { user: '$user', name: '$userName' }, count: { $sum: 1 } } },
    ]),
  ]);

  const activeDays = toMap(activeDayRows);
  const lastSeen = toMap(lastSeenRows, 'lastSeenAt');
  const signIns = toMap(signInRows);
  const dailyActive = toMap(dailyActiveRows);
  const dailySignIns = toMap(dailySignInRows);

  // Per-person action counts
  const actions = new Map(users.map((u) => [String(u._id), { ordersRaised: 0, approvalDecisions: 0, leaveRequests: 0, inventoryChanges: 0 }]));
  const credit = (field) => (userId, count) => {
    const entry = actions.get(String(userId));
    if (entry) entry[field] += count;
  };
  const idsByName = new Map();
  for (const u of users) {
    const key = String(u.name || '').trim().toLowerCase();
    if (key) idsByName.set(key, [...(idsByName.get(key) || []), String(u._id)]);
  }

  orderRows.forEach((r) => credit('ordersRaised')(r._id, r.count));
  leaveRows.forEach((r) => credit('leaveRequests')(r._id, r.count));
  const unattributed = {
    approvalDecisions: creditByName(approvalRows.map((r) => ({ name: r._id, count: r.count })), idsByName, credit('approvalDecisions')),
    inventoryChanges: 0,
  };
  const inventoryByName = [];
  for (const r of inventoryRows) {
    if (r._id.user && actions.has(String(r._id.user))) credit('inventoryChanges')(r._id.user, r.count);
    else inventoryByName.push({ name: r._id.name, count: r.count });
  }
  unattributed.inventoryChanges = creditByName(inventoryByName, idsByName, credit('inventoryChanges'));

  const people = users
    .map((u) => {
      const id = String(u._id);
      return {
        userId: id,
        name: u.name || '',
        email: u.email || '',
        role: u.role || '',
        department: u.Department || '',
        lastActiveAt: lastSeen.get(id) || null,
        activeDays: activeDays.get(id) || 0,
        signIns: signIns.get(id) || 0,
        ...actions.get(id),
      };
    })
    // Most recently active first; never-seen people last, by name
    .sort((a, b) => (b.lastActiveAt?.getTime() || 0) - (a.lastActiveAt?.getTime() || 0) || a.name.localeCompare(b.name));

  const departmentMap = new Map();
  for (const p of people) {
    const key = p.department || 'No department';
    const d = departmentMap.get(key) || { department: key, people: 0, activeInPeriod: 0, activeToday: 0, signIns: 0, ordersRaised: 0, approvalDecisions: 0, leaveRequests: 0, inventoryChanges: 0 };
    d.people += 1;
    if (p.activeDays > 0) d.activeInPeriod += 1;
    if (p.lastActiveAt && dayOf(p.lastActiveAt) === today) d.activeToday += 1;
    d.signIns += p.signIns;
    for (const a of ACTIONS) d[a] += p[a];
    departmentMap.set(key, d);
  }

  const activeInPeriod = people.filter((p) => p.activeDays > 0).length;

  return {
    period: { days: period, from: fromDay, to: today },
    // Activity and sign-ins are only known from this date (when tracking started, or RETENTION_DAYS ago)
    trackingSince: firstRecord?.firstSeenAt || null,
    summary: {
      appUsers: people.length,
      activeToday: people.filter((p) => p.lastActiveAt && dayOf(p.lastActiveAt) === today).length,
      activeInPeriod,
      notActiveInPeriod: people.length - activeInPeriod,
      signIns: sum(signInRows.map((r) => r.count)),
      // Totals include actions by people no longer in the list and those that can't be attributed
      ordersRaised: sum(orderRows.map((r) => r.count)),
      approvalDecisions: sum(approvalRows.map((r) => r.count)),
      leaveRequests: sum(leaveRows.map((r) => r.count)),
      inventoryChanges: sum(inventoryRows.map((r) => r.count)),
    },
    unattributed,
    daily: dayList.map((day) => ({ day, activeUsers: dailyActive.get(day) || 0, signIns: dailySignIns.get(day) || 0 })),
    departments: [...departmentMap.values()].sort((a, b) => a.department.localeCompare(b.department)),
    people,
  };
}

module.exports = { getUsageReport };

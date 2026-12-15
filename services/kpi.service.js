'use strict';

const KpiTemplate  = require('../models/KpiTemplate');
const ReviewCycle  = require('../models/ReviewCycle');
const Appraisal    = require('../models/Appraisal');
const Task         = require('../models/tasks');
const User         = require('../models/users_');
const Department   = require('../models/Department');
const { headedDepartmentIds } = require('./departmentAccess');
const { taskComponent, scorecard, band } = require('./scoring.service');

const { SUPER_ADMIN_ROLES } = require('../constants/access.constants');

const HR_ROLES = ['admin', ...SUPER_ADMIN_ROLES, 'human_resources'];
function isHR(user) { return HR_ROLES.includes(user.role); }

async function assertUserPerformanceAccess(currentUser, targetUserId) {
  if (isHR(currentUser) || String(currentUser.userId) === String(targetUserId)) return;
  const allowed = await Department.exists({
    'headOfDepartment.user': currentUser.userId,
    'users._id': targetUserId,
  });
  if (!allowed) throw new Error('FORBIDDEN');
}

async function bandsForUser(userId) {
  const user = await User.findById(userId).select('role').lean();
  if (!user) throw new Error('NOT_FOUND');
  const template = await KpiTemplate.findOne({ role: user.role }).lean();
  return template?.bands;
}

// ── KPI Templates ─────────────────────────────────────────────────────────────

exports.listTemplates = async () => {
  return KpiTemplate.find().lean();
};

exports.getTemplate = async (role) => {
  return KpiTemplate.findOne({ role }).lean();
};

exports.upsertTemplate = async (currentUser, role, body) => {
  if (!isHR(currentUser)) throw new Error('FORBIDDEN');
  const { metrics, bands } = body;
  if (!metrics || !Array.isArray(metrics) || metrics.length === 0) throw new Error('METRICS_REQUIRED');

  const doc = await KpiTemplate.findOneAndUpdate(
    { role },
    { $set: { metrics, ...(bands ? { bands } : {}) } },
    { upsert: true, new: true, runValidators: true }
  );
  return doc;
};

// ── Review Cycles ─────────────────────────────────────────────────────────────

exports.listCycles = async () => {
  return ReviewCycle.find().sort({ endDate: -1 }).lean();
};

exports.createCycle = async (currentUser, body) => {
  if (!isHR(currentUser)) throw new Error('FORBIDDEN');
  const { name, startDate, endDate, departments } = body;
  if (!name || !startDate || !endDate) throw new Error('MISSING_FIELDS');
  const start = new Date(startDate);
  const end = new Date(endDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
    throw new Error('INVALID_DATE_RANGE');
  }
  const cycle = await ReviewCycle.create({
    name,
    startDate: start,
    endDate: end,
    departments: departments || [],
  });
  return cycle;
};

exports.closeCycle = async (currentUser, cycleId) => {
  if (!isHR(currentUser)) throw new Error('FORBIDDEN');
  const cycle = await ReviewCycle.findById(cycleId);
  if (!cycle) throw new Error('NOT_FOUND');
  if (cycle.status === 'closed') throw new Error('ALREADY_CLOSED');

  cycle.status   = 'closed';
  cycle.closedAt = new Date();
  cycle.closedBy = currentUser.userId;
  await cycle.save();
  return cycle;
};

// ── Performance computation ───────────────────────────────────────────────────

exports.getPerformanceForUser = async (currentUser, userId, cycleId) => {
  await assertUserPerformanceAccess(currentUser, userId);
  const filter = { assignedTo: userId, status: 'Accepted' };
  if (cycleId) filter.cycle = cycleId;

  const [tasks, bands] = await Promise.all([
    Task.find(filter).lean(),
    bandsForUser(userId),
  ]);
  const taskComp = taskComponent(tasks);

  const result = { taskComponent: taskComp, tasks: tasks.length, cycleId: cycleId || null };

  if (taskComp !== null) {
    const sc       = scorecard([{ score: taskComp, weight: 1 }]);
    result.scorecard = sc;
    result.band      = band(sc, bands);
  }

  return result;
};

exports.getDepartmentPerformance = async (currentUser, departmentId, cycleId) => {
  if (!isHR(currentUser)) {
    const ids = await headedDepartmentIds(currentUser.userId);
    if (!ids.map(String).includes(String(departmentId))) throw new Error('FORBIDDEN');
  }
  const filter = { department: departmentId, status: 'Accepted' };
  if (cycleId) filter.cycle = cycleId;

  const tasks = await Task.find(filter).lean();

  const byUser = {};
  for (const t of tasks) {
    const uid = String(t.assignedTo);
    if (!byUser[uid]) byUser[uid] = [];
    byUser[uid].push(t);
  }

  const members = Object.entries(byUser).map(([uid, memberTasks]) => ({
    userId:        uid,
    tasks:         memberTasks.length,
    taskComponent: taskComponent(memberTasks),
  }));

  return { members, totalTasks: tasks.length };
};

// ── Appraisals ────────────────────────────────────────────────────────────────

exports.listAppraisals = async (currentUser, cycleId) => {
  if (!isHR(currentUser)) throw new Error('FORBIDDEN');
  const filter = {};
  if (cycleId) filter.cycle = cycleId;
  return Appraisal.find(filter)
    .populate('user', 'name email role')
    .populate('department', 'name')
    .populate('cycle', 'name startDate endDate')
    .sort({ createdAt: -1 })
    .lean();
};

// The current user's own appraisals. Drafts stay hidden until HR submits them.
exports.listMyAppraisals = async (currentUser, cycleId) => {
  const filter = { user: currentUser.userId, status: { $in: ['submitted', 'acknowledged'] } };
  if (cycleId) filter.cycle = cycleId;
  return Appraisal.find(filter)
    .populate('cycle', 'name startDate endDate status')
    .sort({ createdAt: -1 })
    .lean();
};

exports.generateAppraisals = async (currentUser, cycleId) => {
  if (!isHR(currentUser)) throw new Error('FORBIDDEN');
  const cycle = await ReviewCycle.findById(cycleId).lean();
  if (!cycle) throw new Error('NOT_FOUND');
  // Closing a cycle freezes its scores. Submitting and acknowledging the
  // existing appraisals is still allowed after close.
  if (cycle.status === 'closed') throw new Error('CYCLE_CLOSED');

  const tasks = await Task.find({ cycle: cycleId, status: 'Accepted' }).lean();

  // Appraisal has a unique (cycle, user) index, so aggregate every task for the
  // user even if they contributed to more than one department in this cycle.
  const byUser = {};
  for (const t of tasks) {
    const key = String(t.assignedTo);
    if (!byUser[key]) byUser[key] = { userId: t.assignedTo, deptId: t.department, tasks: [] };
    byUser[key].tasks.push(t);
  }

  const results = [];
  for (const { userId, deptId, tasks: memberTasks } of Object.values(byUser)) {
    const taskComp = taskComponent(memberTasks);
    const overall  = taskComp !== null ? scorecard([{ score: taskComp, weight: 1 }]) : null;
    const bands    = await bandsForUser(userId);
    const bandName = overall !== null ? band(overall, bands) : null;

    const appraisal = await Appraisal.findOneAndUpdate(
      { cycle: cycleId, user: userId },
      {
        $set: {
          department:  deptId,
          scores:      { task: taskComp, overall },
          band:        bandName,
        },
        $setOnInsert: { status: 'draft' },
      },
      { upsert: true, new: true }
    );
    results.push(appraisal);
  }

  return { generated: results.length, appraisals: results };
};

exports.submitAppraisal = async (currentUser, appraisalId, { notes } = {}) => {
  if (!isHR(currentUser)) throw new Error('FORBIDDEN');
  const appraisal = await Appraisal.findById(appraisalId);
  if (!appraisal) throw new Error('NOT_FOUND');
  if (appraisal.status !== 'draft') throw new Error('WRONG_STATE');

  appraisal.notes       = notes || appraisal.notes;
  appraisal.status      = 'submitted';
  appraisal.submittedAt = new Date();
  appraisal.submittedBy = currentUser.userId;
  await appraisal.save();
  return appraisal;
};

exports.acknowledgeAppraisal = async (currentUser, appraisalId) => {
  const appraisal = await Appraisal.findById(appraisalId);
  if (!appraisal) throw new Error('NOT_FOUND');
  if (appraisal.status !== 'submitted') throw new Error('WRONG_STATE');
  if (String(appraisal.user) !== String(currentUser.userId)) throw new Error('FORBIDDEN');

  appraisal.status         = 'acknowledged';
  appraisal.acknowledgedAt = new Date();
  await appraisal.save();
  return appraisal;
};

'use strict';

const mongoose = require('mongoose');
const taskRepo = require('../repositories/task.repository');
const { headedDepartmentIds } = require('./departmentAccess');
const { taskScore } = require('./scoring.service');
const { getPagination, getPagingData } = require('../Global_Functions/pagination');
const Department = require('../models/Department');
const ReviewCycle = require('../models/ReviewCycle');
const { V1_TASK_STATUSES } = require('../constants/task.constants');
const notify = require('./taskNotifications.service');

const { SUPER_ADMIN_ROLES } = require('../constants/access.constants');

const HR_ROLES = ['admin', ...SUPER_ADMIN_ROLES, 'human_resources'];

function isHR(user) { return HR_ROLES.includes(user.role); }
function refId(value) { return value?._id || value; }

async function validateCycleForDepartment(cycleId, departmentId) {
  if (!cycleId) return null;
  if (!mongoose.Types.ObjectId.isValid(cycleId)) throw new Error('CYCLE_NOT_FOUND');
  const cycle = await ReviewCycle.findById(cycleId).lean();
  if (!cycle) throw new Error('CYCLE_NOT_FOUND');
  if (cycle.status === 'closed') throw new Error('CYCLE_CLOSED');
  if ((cycle.departments || []).length > 0 &&
      !cycle.departments.some(id => String(id) === String(departmentId))) {
    throw new Error('CYCLE_DEPARTMENT_MISMATCH');
  }
  return cycle._id;
}

async function canManageTasksIn(user, departmentId) {
  if (isHR(user)) return true;
  const ids = await headedDepartmentIds(user.userId);
  return ids.map(String).includes(String(departmentId));
}

// ── Transition guard ──────────────────────────────────────────────────────────

const ALLOWED_TRANSITIONS = {
  'Pending':     ['In Progress', 'Cancelled'],
  'In Progress': ['Submitted', 'Cancelled'],
  'Submitted':   ['Accepted', 'Returned'],
  'Returned':    ['In Progress', 'Cancelled'],
};

function assertTransition(from, to) {
  const allowed = ALLOWED_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    const err = new Error('INVALID_TRANSITION');
    err.detail = `Cannot move from "${from}" to "${to}"`;
    throw err;
  }
}

function pushHistory(task, from, to, userId, note) {
  task.statusHistory.push({ from, to, by: userId, at: new Date(), note });
}

// ── Create ────────────────────────────────────────────────────────────────────

exports.createTask = async (currentUser, body) => {
  const {
    title, description, assignedTo, department, dueDate, size, priority,
    acceptanceCriteria, cycle, status = 'Pending',
  } = body;

  if (!title || !assignedTo || !department || !dueDate) throw new Error('REQUIRED_FIELDS');
  if (!mongoose.Types.ObjectId.isValid(assignedTo) || !mongoose.Types.ObjectId.isValid(department)) {
    throw new Error('INVALID_ID');
  }
  const parsedDueDate = new Date(dueDate);
  if (Number.isNaN(parsedDueDate.getTime())) throw new Error('INVALID_DATE');
  if (!V1_TASK_STATUSES.includes(status)) throw new Error('INVALID_LEGACY_STATUS');

  const dept = await Department.findById(department).lean();
  if (!dept) throw new Error('DEPARTMENT_NOT_FOUND');
  if (!await canManageTasksIn(currentUser, department)) throw new Error('FORBIDDEN');

  const memberIds = (dept.users || []).map(u => String(u._id));
  if (!memberIds.includes(String(assignedTo))) throw new Error('ASSIGNEE_NOT_IN_DEPARTMENT');
  const validCycle = await validateCycleForDepartment(cycle, department);
  const now = new Date();

  const task = await taskRepo.create({
    title,
    description,
    assignedTo,
    department,
    dueDate: parsedDueDate,
    size:     size || 'M',
    priority: priority || 'Normal',
    acceptanceCriteria: acceptanceCriteria || [],
    createdBy: currentUser.userId,
    cycle: validCycle || undefined,
    status,
    startedAt: status === 'In Progress' ? now : null,
    completedAt: status === 'Completed' ? now : null,
    legacy: status === 'Completed',
    statusHistory: [{ from: null, to: status, by: currentUser.userId, at: now }],
  });

  notify.onTaskCreated(task).catch(() => {});
  return { data: task };
};

// ── List ──────────────────────────────────────────────────────────────────────

exports.getTasks = async (currentUser, query = {}) => {
  const { scope, status, department, cycle, page, limit: qLimit } = query;
  const paginate = page !== undefined || qLimit !== undefined;
  const options = { sort: { dueDate: 1 } };
  let pageNumber = 1;

  if (paginate) {
    const pagination = getPagination({ query: { page, limit: qLimit } });
    options.skip = pagination.skip;
    options.limit = pagination.limit;
    pageNumber = pagination.page;
  }

  const filter = {};
  if (status)     filter.status     = status;
  if (cycle)      filter.cycle      = cycle;
  if (department && (isHR(currentUser) || scope === 'team')) filter.department = department;

  if (isHR(currentUser) && scope !== 'mine') {
    // v1 behavior: department administrators see all tasks by default.
  } else if (scope === 'team') {
    const ids = await headedDepartmentIds(currentUser.userId);
    if (ids.length === 0) throw new Error('FORBIDDEN');
    filter.department = { $in: ids };
  } else if (scope === 'mine') {
    filter.assignedTo = currentUser.userId;
  } else {
    // v1 behavior: heads see their own tasks and tasks in departments they head.
    const ids = await headedDepartmentIds(currentUser.userId);
    if (ids.length > 0) {
      filter.$or = [
        { assignedTo: currentUser.userId },
        { department: { $in: ids } },
      ];
    } else {
      filter.assignedTo = currentUser.userId;
    }
  }

  const [total, tasks] = await Promise.all([
    taskRepo.count(filter),
    taskRepo.findMany(filter, options),
  ]);

  return {
    data: tasks,
    ...(paginate ? { pagination: getPagingData(total, pageNumber, options.limit) } : {}),
  };
};

// v1-compatible task history for one user. v2 keeps GET /:id for a single task.
exports.getUserTasks = async (currentUser, targetUserId) => {
  let allowed = String(targetUserId) === String(currentUser.userId) || isHR(currentUser);
  if (!allowed) {
    allowed = Boolean(await Department.exists({
      'headOfDepartment.user': currentUser.userId,
      'users._id': targetUserId,
    }));
  }
  if (!allowed) throw new Error('FORBIDDEN');
  const tasks = await taskRepo.findMany({ assignedTo: targetUserId }, { sort: { dueDate: 1 } });
  return { data: tasks };
};

// ── Get one ───────────────────────────────────────────────────────────────────

exports.getTaskById = async (currentUser, id) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');

  const isAssignee = String(task.assignedTo._id || task.assignedTo) === String(currentUser.userId);
  const deptId     = task.department._id || task.department;
  const canManage  = await canManageTasksIn(currentUser, deptId);

  if (!isAssignee && !canManage) throw new Error('FORBIDDEN');
  return { data: task };
};

// ── Update (Pending only, head/HR) ────────────────────────────────────────────

exports.updateTask = async (currentUser, id, body) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');

  const deptId = refId(task.department);
  if (!await canManageTasksIn(currentUser, deptId)) throw new Error('FORBIDDEN');
  if (task.status !== 'Pending') throw new Error('NOT_PENDING');

  if (body.title !== undefined) {
    if (!String(body.title).trim()) throw new Error('REQUIRED_FIELDS');
    task.title = body.title;
  }
  if (body.description !== undefined)        task.description = body.description;
  if (body.dueDate !== undefined) {
    const dueDate = new Date(body.dueDate);
    if (Number.isNaN(dueDate.getTime())) throw new Error('INVALID_DATE');
    task.dueDate = dueDate;
  }
  if (body.size !== undefined)               task.size = body.size;
  if (body.priority !== undefined)           task.priority = body.priority;
  if (body.acceptanceCriteria !== undefined) task.acceptanceCriteria = body.acceptanceCriteria;
  if (body.cycle !== undefined)              task.cycle = await validateCycleForDepartment(body.cycle, deptId);

  await taskRepo.save(task);
  return { data: task };
};

// v1-compatible status updates. New v2 clients should use start/submit/review;
// this keeps existing clients functional while they migrate.
exports.updateLegacyTaskStatus = async (currentUser, id, status) => {
  if (!V1_TASK_STATUSES.includes(status)) throw new Error('INVALID_LEGACY_STATUS');
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');

  const isAssignee = String(refId(task.assignedTo)) === String(currentUser.userId);
  const canManage = await canManageTasksIn(currentUser, refId(task.department));
  if (!isAssignee && !canManage) throw new Error('FORBIDDEN');

  const previousStatus = task.status;
  if (status === 'Completed' && previousStatus !== 'Completed') task.completedAt = new Date();
  if (status !== 'Completed') task.completedAt = null;
  if (status === 'In Progress' && !task.startedAt) task.startedAt = new Date();
  if (status === 'Completed') task.legacy = true;

  if (previousStatus !== status) pushHistory(task, previousStatus, status, currentUser.userId);
  task.status = status;
  await taskRepo.save(task);
  return { data: task };
};

// v1-compatible deletion: department heads/HR only, not an assignee alone.
exports.deleteTask = async (currentUser, id) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');
  if (!await canManageTasksIn(currentUser, refId(task.department))) throw new Error('FORBIDDEN');
  await taskRepo.remove(task);
  return { success: true };
};

// ── Start (assignee only) ─────────────────────────────────────────────────────

exports.startTask = async (currentUser, id) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');
  if (String(task.assignedTo._id || task.assignedTo) !== String(currentUser.userId)) throw new Error('FORBIDDEN');

  assertTransition(task.status, 'In Progress');
  pushHistory(task, task.status, 'In Progress', currentUser.userId);
  task.status    = 'In Progress';
  task.startedAt = new Date();

  await taskRepo.save(task);
  notify.onTaskStarted(task).catch(() => {});
  return { data: task };
};

// ── Submit (assignee only) ────────────────────────────────────────────────────

exports.submitTask = async (currentUser, id, { note } = {}) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');
  if (String(task.assignedTo._id || task.assignedTo) !== String(currentUser.userId)) throw new Error('FORBIDDEN');

  assertTransition(task.status, 'Submitted');
  pushHistory(task, task.status, 'Submitted', currentUser.userId, note);
  task.status      = 'Submitted';
  task.submittedAt = new Date();

  await taskRepo.save(task);
  notify.onTaskSubmitted(task).catch(() => {});
  return { data: task };
};

// ── Review (head/HR, not the assignee) ───────────────────────────────────────

exports.reviewTask = async (currentUser, id, { decision, rating, reason, comment } = {}) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');
  if (task.status !== 'Submitted') throw new Error('WRONG_STATE');

  const deptId = task.department._id || task.department;
  if (!await canManageTasksIn(currentUser, deptId)) throw new Error('FORBIDDEN');
  if (String(task.assignedTo._id || task.assignedTo) === String(currentUser.userId)) throw new Error('FORBIDDEN');

  if (decision === 'accept') {
    if (!rating || rating < 1 || rating > 5) throw new Error('RATING_REQUIRED');

    const leave = await taskRepo.getApprovedLeave(
      task.assignedTo._id || task.assignedTo,
      task.dueDate,
      task.submittedAt || new Date()
    );
    const computed = taskScore(task, { blockers: task.blockers || [], leave });

    task.review     = { rating, comment, reviewedBy: currentUser.userId, reviewedAt: new Date() };
    task.score      = { ...computed, computedAt: new Date() };
    pushHistory(task, 'Submitted', 'Accepted', currentUser.userId);
    task.status      = 'Accepted';
    task.acceptedAt  = new Date();
    task.completedAt = task.acceptedAt;

  } else if (decision === 'return') {
    if (!reason) throw new Error('REASON_REQUIRED');
    task.returns.push({ reason, by: currentUser.userId, at: new Date() });
    task.reopenCount = (task.reopenCount || 0) + 1;
    pushHistory(task, 'Submitted', 'Returned', currentUser.userId, reason);
    task.status = 'Returned';

  } else {
    throw new Error('INVALID_DECISION');
  }

  await taskRepo.save(task);
  if (decision === 'accept') notify.onTaskAccepted(task).catch(() => {});
  if (decision === 'return') notify.onTaskReturned(task).catch(() => {});
  return { data: task };
};

// ── Cancel ────────────────────────────────────────────────────────────────────

exports.cancelTask = async (currentUser, id, { reason } = {}) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');

  const deptId = task.department._id || task.department;
  if (!await canManageTasksIn(currentUser, deptId)) throw new Error('FORBIDDEN');
  if (!reason) throw new Error('REASON_REQUIRED');
  if (task.status === 'Accepted') throw new Error('INVALID_TRANSITION');

  pushHistory(task, task.status, 'Cancelled', currentUser.userId, reason);
  task.status = 'Cancelled';

  await taskRepo.save(task);
  return { data: task };
};

// ── Blockers ──────────────────────────────────────────────────────────────────

exports.flagBlocker = async (currentUser, id, { reason, waitingOn } = {}) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');
  if (String(task.assignedTo._id || task.assignedTo) !== String(currentUser.userId)) throw new Error('FORBIDDEN');
  if (task.status !== 'In Progress') throw new Error('WRONG_STATE');
  if (!reason) throw new Error('REASON_REQUIRED');

  const openBlocker = (task.blockers || []).find(b =>
    !b.resolvedAt && (b.status === 'pending' || b.status === 'approved')
  );
  if (openBlocker) throw new Error('BLOCKER_ALREADY_OPEN');

  task.blockers.push({ reason, waitingOn, flaggedAt: new Date() });
  await taskRepo.save(task);
  notify.onBlockerFlagged(task).catch(() => {});
  return { data: task };
};

exports.decideBlocker = async (currentUser, id, blockerId, { decision } = {}) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');

  const deptId = task.department._id || task.department;
  if (!await canManageTasksIn(currentUser, deptId)) throw new Error('FORBIDDEN');

  const blocker = task.blockers.id(blockerId);
  if (!blocker) throw new Error('NOT_FOUND');
  if (blocker.status !== 'pending') throw new Error('WRONG_STATE');
  if (!['approve', 'reject'].includes(decision)) throw new Error('INVALID_DECISION');

  blocker.status    = decision === 'approve' ? 'approved' : 'rejected';
  blocker.decidedBy = currentUser.userId;
  blocker.decidedAt = new Date();

  await taskRepo.save(task);
  return { data: task };
};

exports.resolveBlocker = async (currentUser, id, blockerId) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');
  if (String(task.assignedTo._id || task.assignedTo) !== String(currentUser.userId)) throw new Error('FORBIDDEN');

  const blocker = task.blockers.id(blockerId);
  if (!blocker) throw new Error('NOT_FOUND');
  if (blocker.status !== 'approved' || blocker.resolvedAt) throw new Error('WRONG_STATE');

  blocker.resolvedAt = new Date();
  await taskRepo.save(task);
  return { data: task };
};

// ── Extensions ────────────────────────────────────────────────────────────────

exports.requestExtension = async (currentUser, id, { requestedDue, reason } = {}) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');
  if (String(task.assignedTo._id || task.assignedTo) !== String(currentUser.userId)) throw new Error('FORBIDDEN');
  if (task.status !== 'In Progress') throw new Error('WRONG_STATE');

  if (!requestedDue || !reason) throw new Error('MISSING_FIELDS');
  const newDue = new Date(requestedDue);
  if (isNaN(newDue.getTime())) throw new Error('INVALID_DATE');
  if (newDue <= new Date(task.dueDate)) throw new Error('EXTENSION_NOT_LATER');
  if (new Date() > new Date(task.dueDate)) throw new Error('DUE_DATE_PASSED');

  task.extension = { requestedDue: newDue, reason, status: 'pending' };
  await taskRepo.save(task);
  notify.onExtensionRequested(task).catch(() => {});
  return { data: task };
};

exports.decideExtension = async (currentUser, id, { decision } = {}) => {
  const task = await taskRepo.findById(id);
  if (!task) throw new Error('NOT_FOUND');

  const deptId = task.department._id || task.department;
  if (!await canManageTasksIn(currentUser, deptId)) throw new Error('FORBIDDEN');
  if (!task.extension || task.extension.status !== 'pending') throw new Error('WRONG_STATE');
  if (!['approve', 'reject'].includes(decision)) throw new Error('INVALID_DECISION');

  task.extension.status    = decision === 'approve' ? 'approved' : 'rejected';
  task.extension.decidedBy = currentUser.userId;
  task.extension.decidedAt = new Date();

  await taskRepo.save(task);
  return { data: task };
};

// ── Queue ─────────────────────────────────────────────────────────────────────

exports.getQueue = async (currentUser) => {
  const filter = {};
  if (!isHR(currentUser)) {
    const ids = await headedDepartmentIds(currentUser.userId);
    if (ids.length === 0) throw new Error('FORBIDDEN');
    filter.department = { $in: ids };
  }

  const [submitted, withPendingBlockers, withPendingExtensions] = await Promise.all([
    taskRepo.findMany({ ...filter, status: 'Submitted' }, { limit: 100 }),
    taskRepo.findMany({ ...filter, 'blockers.status': 'pending' }, { limit: 100 }),
    taskRepo.findMany({ ...filter, 'extension.status': 'pending' }, { limit: 100 }),
  ]);

  return { data: { submitted, pendingBlockers: withPendingBlockers, pendingExtensions: withPendingExtensions } };
};

'use strict';

const taskService = require('../../services/task.service');
const mongoose = require('mongoose');

const ERROR_MAP = {
  NOT_FOUND:                  [404, 'Task not found'],
  FORBIDDEN:                  [403, 'Access denied'],
  DEPARTMENT_NOT_FOUND:       [404, 'Department not found'],
  ASSIGNEE_NOT_IN_DEPARTMENT: [400, 'Assignee is not a member of the department'],
  INVALID_TRANSITION:         [400, 'That status transition is not allowed'],
  WRONG_STATE:                [409, 'Task is not in the required state for this action'],
  NOT_PENDING:                [400, 'Task must be Pending to edit'],
  RATING_REQUIRED:            [400, 'A rating (1–5) is required to accept a task'],
  REASON_REQUIRED:            [400, 'A reason is required'],
  INVALID_DECISION:           [400, 'decision must be "accept"/"return" or "approve"/"reject"'],
  BLOCKER_ALREADY_OPEN:       [400, 'A blocker is already open on this task'],
  MISSING_FIELDS:             [400, 'requestedDue and reason are required'],
  INVALID_DATE:               [400, 'Invalid date'],
  EXTENSION_NOT_LATER:        [400, 'Extension date must be after the current due date'],
  DUE_DATE_PASSED:            [400, 'Cannot request an extension after the due date has passed'],
  REQUIRED_FIELDS:            [400, 'title, department, assignedTo and dueDate are required'],
  INVALID_ID:                 [400, 'Invalid assignee or department id'],
  INVALID_LEGACY_STATUS:      [400, 'status must be Pending, In Progress or Completed'],
  CYCLE_NOT_FOUND:            [404, 'Review cycle not found'],
  CYCLE_CLOSED:               [409, 'Tasks cannot be assigned to a closed review cycle'],
  CYCLE_DEPARTMENT_MISMATCH:  [400, 'This department is not included in the review cycle'],
};

function handleError(res, err, context) {
  const mapped = ERROR_MAP[err.message];
  if (mapped) {
    const body = { success: false, message: mapped[1] };
    if (err.detail) body.detail = err.detail;
    return res.status(mapped[0]).json(body);
  }
  if (err.name === 'CastError' || err.name === 'ValidationError') {
    return res.status(400).json({ success: false, message: err.message });
  }
  console.error(`task.controller ${context}:`, err);
  return res.status(500).json({ success: false, message: 'Server error' });
}

function validId(res, id, label = 'id') {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, message: `Invalid ${label}` });
    return false;
  }
  return true;
}

exports.createTask = async (req, res) => {
  try {
    const { title, department, assignedTo, dueDate } = req.body;
    if (!title || !department || !assignedTo || !dueDate) {
      return res.status(400).json({ success: false, message: 'title, department, assignedTo and dueDate are required' });
    }
    const result = await taskService.createTask(req.user, req.body);
    return res.status(201).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'createTask'); }
};

exports.getTasks = async (req, res) => {
  try {
    const result = await taskService.getTasks(req.user, req.query);
    return res.status(200).json({ success: true, ...result });
  } catch (err) { return handleError(res, err, 'getTasks'); }
};

exports.getTaskById = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const result = await taskService.getTaskById(req.user, req.params.id);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'getTaskById'); }
};

exports.getUserTasks = async (req, res) => {
  if (!validId(res, req.params.userId, 'user id')) return;
  try {
    const result = await taskService.getUserTasks(req.user, req.params.userId);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'getUserTasks'); }
};

exports.updateTask = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const hasLegacyStatus = Object.prototype.hasOwnProperty.call(req.body, 'status');
    const result = hasLegacyStatus
      ? await taskService.updateLegacyTaskStatus(req.user, req.params.id, req.body.status)
      : await taskService.updateTask(req.user, req.params.id, req.body);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'updateTask'); }
};

exports.deleteTask = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    await taskService.deleteTask(req.user, req.params.id);
    return res.status(200).json({ success: true, message: 'task deleted successfully' });
  } catch (err) { return handleError(res, err, 'deleteTask'); }
};

exports.startTask = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const result = await taskService.startTask(req.user, req.params.id);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'startTask'); }
};

exports.submitTask = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const result = await taskService.submitTask(req.user, req.params.id, req.body);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'submitTask'); }
};

exports.reviewTask = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const result = await taskService.reviewTask(req.user, req.params.id, req.body);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'reviewTask'); }
};

exports.cancelTask = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const result = await taskService.cancelTask(req.user, req.params.id, req.body);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'cancelTask'); }
};

exports.flagBlocker = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const result = await taskService.flagBlocker(req.user, req.params.id, req.body);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'flagBlocker'); }
};

exports.decideBlocker = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const result = await taskService.decideBlocker(req.user, req.params.id, req.params.blockerId, req.body);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'decideBlocker'); }
};

exports.resolveBlocker = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const result = await taskService.resolveBlocker(req.user, req.params.id, req.params.blockerId);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'resolveBlocker'); }
};

exports.requestExtension = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const result = await taskService.requestExtension(req.user, req.params.id, req.body);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'requestExtension'); }
};

exports.decideExtension = async (req, res) => {
  if (!validId(res, req.params.id)) return;
  try {
    const result = await taskService.decideExtension(req.user, req.params.id, req.body);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'decideExtension'); }
};

exports.getQueue = async (req, res) => {
  try {
    const result = await taskService.getQueue(req.user);
    return res.status(200).json({ success: true, data: result.data });
  } catch (err) { return handleError(res, err, 'getQueue'); }
};

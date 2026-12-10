'use strict';

const mongoose = require('mongoose');
const Task = require('../models/tasks');
const LeaveRequest = require('../models/LeaveRequest');

const USER_POPULATE = { path: 'assignedTo createdBy', select: 'name email' };
const DEPT_POPULATE = { path: 'department', select: 'name headOfDepartment' };

exports.create = async (data) => {
  const doc = new Task(data);
  const saved = await doc.save();
  return saved.populate([USER_POPULATE, DEPT_POPULATE]);
};

exports.findById = async (id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  return Task.findById(id).populate([USER_POPULATE, DEPT_POPULATE]);
};

exports.findMany = async (filter = {}, { skip, limit, sort = { dueDate: 1 } } = {}) => {
  let query = Task.find(filter).sort(sort).populate([USER_POPULATE, DEPT_POPULATE]);
  if (skip !== undefined) query = query.skip(skip);
  if (limit !== undefined) query = query.limit(limit);
  return query;
};

exports.count = async (filter = {}) => Task.countDocuments(filter);

exports.save = async (doc) => doc.save();
exports.remove = async (doc) => doc.deleteOne();

// Approved leave records for a user overlapping a date window
exports.getApprovedLeave = async (userId, fromDate, toDate) => {
  return LeaveRequest.find({
    user: userId,
    status: 'Approved',
    startDate: { $lte: toDate },
    endDate:   { $gte: fromDate },
  }).lean();
};

// All accepted non-legacy tasks for a user inside a cycle
exports.getAcceptedTasksForCycle = async (userId, cycleId) => {
  return Task.find({
    assignedTo: userId,
    cycle: cycleId,
    status: 'Accepted',
    legacy: false,
  }).lean();
};

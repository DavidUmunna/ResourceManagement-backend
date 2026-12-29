'use strict';

// Employee IDs (users.employeeId): the staff number used across the app (leave forms,
// operations, reports). The system hands them out as EMP-00001, EMP-00002, ... in the order
// accounts were created; a number is never reused, so there can be gaps. An ID HR typed in
// by hand is kept. New accounts get one when they are created; on every server start
// assignMissingEmployeeIds() gives one to anyone still without (older accounts, bulk imports).

const Counter = require('../models/Counter');

const EMPLOYEE_ID_PREFIX = 'EMP-';
const EMPLOYEE_ID_DIGITS = 5;
const COUNTER_NAME = 'employeeId';

// Users with no employee ID: field missing, null or ''
const MISSING_EMPLOYEE_ID = { $or: [{ employeeId: { $exists: false } }, { employeeId: null }, { employeeId: '' }] };

const formatEmployeeId = (n) => `${EMPLOYEE_ID_PREFIX}${String(n).padStart(EMPLOYEE_ID_DIGITS, '0')}`;

// Required here, not at the top: the user model calls this service when a user is created.
const User = () => require('../models/users_');

// The next unused ID. Skips any number someone already holds (e.g. typed in by HR).
async function nextEmployeeId() {
  for (;;) {
    const { seq } = await Counter.findOneAndUpdate(
      { _id: COUNTER_NAME },
      { $inc: { seq: 1 } },
      { upsert: true, new: true }
    );
    const id = formatEmployeeId(seq);
    if (!(await User().exists({ employeeId: id }))) return id;
  }
}

// Gives every user without an employee ID the next one, oldest account first.
// Safe to run any number of times and from two servers at once. Returns { found, assigned }.
async function assignMissingEmployeeIds() {
  const users = await User().find(MISSING_EMPLOYEE_ID).sort({ createdAt: 1, _id: 1 }).select('_id').lean();
  let assigned = 0;
  for (const { _id } of users) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const id = await nextEmployeeId();
      try {
        // Only if still missing: another server may have just given this user one
        const res = await User().updateOne({ _id, ...MISSING_EMPLOYEE_ID }, { $set: { employeeId: id } });
        if (res.modifiedCount) assigned += 1;
        break;
      } catch (err) {
        if (err.code !== 11000) throw err; // the ID was taken a moment ago: try the next one
      }
    }
  }
  return { found: users.length, assigned };
}

// Employee IDs that more than one user holds (typed in by hand before IDs were unique).
// While any exist the unique index can't be built; HR must change one of each pair.
async function duplicateEmployeeIds() {
  return User().aggregate([
    { $match: { employeeId: { $type: 'string', $gt: '' } } },
    { $group: { _id: '$employeeId', users: { $push: '$name' }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
    { $project: { _id: 0, employeeId: '$_id', users: 1 } },
  ]);
}

module.exports = {
  EMPLOYEE_ID_PREFIX,
  MISSING_EMPLOYEE_ID,
  formatEmployeeId,
  nextEmployeeId,
  assignMissingEmployeeIds,
  duplicateEmployeeIds,
};

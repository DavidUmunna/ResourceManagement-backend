'use strict';

// Shared lifecycle definitions. "Completed" is retained for v1 clients and
// historical records; reviewed v2 tasks finish as "Accepted".
const V1_TASK_STATUSES = ['Pending', 'In Progress', 'Completed'];
const V2_TASK_STATUSES = ['Pending', 'In Progress', 'Submitted', 'Returned', 'Accepted', 'Cancelled'];
const TASK_STATUSES = [...new Set([...V1_TASK_STATUSES, ...V2_TASK_STATUSES])];
const COMPLETED_TASK_STATUSES = ['Completed', 'Accepted'];
const TERMINAL_TASK_STATUSES = [...COMPLETED_TASK_STATUSES, 'Cancelled'];

module.exports = {
  V1_TASK_STATUSES,
  V2_TASK_STATUSES,
  TASK_STATUSES,
  COMPLETED_TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
};

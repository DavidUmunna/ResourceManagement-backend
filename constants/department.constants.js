// Single source of truth for who can manage every department.
// Served to the frontend through /api/roles&departments (ADMIN_ROLES_DEPARTMENT)
// and enforced server-side by services/departmentAccess.js.
const DEPARTMENT_ADMIN_ROLES = ["admin", "global_admin", "human_resources"];

const { V1_TASK_STATUSES } = require('./task.constants');
const TASK_STATUSES = V1_TASK_STATUSES;

// Who can create, edit and delete user accounts (matches the Users page in the frontend navBar).
const USER_ADMIN_ROLES = ["global_admin"];

module.exports = { DEPARTMENT_ADMIN_ROLES, TASK_STATUSES, USER_ADMIN_ROLES };

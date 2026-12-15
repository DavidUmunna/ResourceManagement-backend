// Single source of truth for who can manage every department.
// Served to the frontend through /api/roles&departments (ADMIN_ROLES_DEPARTMENT)
// and enforced server-side by services/departmentAccess.js.
const { SUPER_ADMIN_ROLES } = require("./access.constants");

const DEPARTMENT_ADMIN_ROLES = ["admin", ...SUPER_ADMIN_ROLES, "human_resources"];

const { V1_TASK_STATUSES } = require('./task.constants');
const TASK_STATUSES = V1_TASK_STATUSES;

// Who can create, edit and delete user accounts (matches the Users page in the frontend navBar).
const USER_ADMIN_ROLES = [...SUPER_ADMIN_ROLES];

module.exports = { DEPARTMENT_ADMIN_ROLES, TASK_STATUSES, USER_ADMIN_ROLES };

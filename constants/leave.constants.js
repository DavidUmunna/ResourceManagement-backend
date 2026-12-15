const LeaveType = {
  ANNUAL: 'Annual',
  CASUAL: 'Casual',
  MATERNITY: 'Maternity',
  EXAM: 'Exam',
  COMPASSIONATE: 'Compassionate',
  UNPAID: 'Unpaid',
};

// Every leave type a new request can use, in display order.
const LEAVE_TYPES = Object.values(LeaveType);

// Retired types. Old requests may still carry them, so the request model accepts them,
// but new requests can't use them. 'Emergency' was renamed to 'Casual'; the migration
// script (migrationScripts/applyStaffLeavePolicy.js) moves old records across.
// 'Paternity' and 'Sick' were dropped because they aren't on HR's staff sheet; they have no
// allowance any more.
const LEGACY_LEAVE_TYPES = ['Emergency', 'Paternity', 'Sick'];

const LeaveStatus = {
  PENDING: 'Pending',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};

// Roles that can approve/reject and manage leave entitlements
const { SUPER_ADMIN_ROLES } = require('./access.constants');

const ADMIN_ROLES = ['admin', ...SUPER_ADMIN_ROLES];

// Staff grade. Decides the annual leave entitlement. Stored on users.leaveCategory.
const LeaveCategory = {
  MANAGER: 'MANAGER',
  ASSISTANT_MANAGER: 'ASSISTANT_MANAGER',
  SENIOR: 'SENIOR',
  JUNIOR: 'JUNIOR',
};
const LEAVE_CATEGORIES = Object.values(LeaveCategory);
const CATEGORY_LABELS = {
  MANAGER: 'Manager',
  ASSISTANT_MANAGER: 'Assistant Manager',
  SENIOR: 'Senior',
  JUNIOR: 'Junior',
};

// All entitlements are in WORKING days (Mon–Fri), because that is how requests are counted.
// 1 week = 5 working days.
const WORKING_DAYS_PER_WEEK = 5;
const weeks = (n) => n * WORKING_DAYS_PER_WEEK;

// Source: "Staff list for leave management" sheet (HR).
//   Annual: Manager & Ass. Mgr 4 weeks, Senior 3 weeks, Junior 2 weeks
//   Casual 3 days, Exam 1 week, Compassionate 1 week, Maternity 12 weeks — same for every category
// Unpaid is not on the sheet but is kept (it has no allowance to check).
// (Sick and Paternity were not on the sheet either and have been removed.)
const DEFAULT_ANNUAL_BY_CATEGORY = {
  MANAGER: weeks(4),
  ASSISTANT_MANAGER: weeks(4),
  SENIOR: weeks(3),
  JUNIOR: weeks(2),
};

// Leave types whose entitlement is the same for everyone (everything except Annual)
const DEFAULT_FLAT_ENTITLEMENTS = {
  Casual: 3,
  Maternity: weeks(12),
  Exam: weeks(1),
  Compassionate: weeks(1),
  Unpaid: 0, // not limited; never checked
};

// ── Approval chain (paper form LF 01) ────────────────────────────────────────
// Supervisor (chosen by the employee) -> Head of Department -> Managing Director -> HR.
// Days come off the balance when HR confirms.
const ApprovalStage = {
  SUPERVISOR: 'SUPERVISOR',
  HOD: 'HOD',
  MD: 'MD',
  HR: 'HR',
};
const APPROVAL_STAGES = Object.values(ApprovalStage); // in order
const STAGE_LABELS = {
  SUPERVISOR: 'Supervisor',
  HOD: 'Head of Department',
  MD: 'Managing Director',
  HR: 'Human Resources',
};
const ApprovalDecision = { APPROVED: 'Approved', DISAPPROVED: 'Disapproved', SKIPPED: 'Skipped' };

// Roles that sign the role-based steps. ADMIN_ROLES may act at any step "on behalf".
const MD_ROLES = ['Director'];
const HR_ROLES = ['human_resources'];

// Who can be picked as the supervisor (first approver) on form LF 01: managers, supervisors
// and admins. That is anyone with one of these roles, or whose users.level is Senior Manager / Manager.
const SUPERVISOR_ROLES = [
  'admin', ...SUPER_ADMIN_ROLES,
  'Waste Management Manager', 'Logistics Manager', 'PVT_manager', 'Environmental_lab_manager',
  'Financial_manager', 'Contracts_manager', 'BD_manager', 'Engineering_manager', 'Facility Manager',
  'Waste Management Supervisor', 'lab_supervisor',
];
const SUPERVISOR_LEVELS = ['SENIOR_MANAGER', 'MANAGER'];

// A department's managers: these roles, or users.level Senior Manager / Manager. When a
// department has no head of department set, its managers sign the HOD step instead.
const DEPARTMENT_MANAGER_ROLES = [
  'Waste Management Manager', 'Logistics Manager', 'PVT_manager', 'Environmental_lab_manager',
  'Financial_manager', 'Contracts_manager', 'BD_manager', 'Engineering_manager', 'Facility Manager',
];

// Finance section of LF 01 ("Leave Allowance Due / Paid"). HR enters the amount due; these
// roles record the payment. Paid once a year per employee, with an Annual leave.
const FINANCE_ROLES = ['Accountant', 'Financial_manager'];
const ALLOWANCE_LEAVE_TYPE = 'Annual';
const MAX_ALLOWANCE_AMOUNT = 100000000; // ₦100m: guards against a mistyped extra zero or three

// "Applications for planned leave should be submitted ... at least 2 weeks before leave start date."
// Shorter notice is allowed but flagged to approvers.
const NOTICE_DAYS = 14;
const NOTICE_LEAVE_TYPES = ['Annual', 'Exam'];

module.exports = {
  ApprovalStage,
  APPROVAL_STAGES,
  STAGE_LABELS,
  ApprovalDecision,
  MD_ROLES,
  HR_ROLES,
  FINANCE_ROLES,
  SUPERVISOR_ROLES,
  SUPERVISOR_LEVELS,
  DEPARTMENT_MANAGER_ROLES,
  ALLOWANCE_LEAVE_TYPE,
  MAX_ALLOWANCE_AMOUNT,
  NOTICE_DAYS,
  NOTICE_LEAVE_TYPES,
  LeaveType,
  LEAVE_TYPES,
  LEGACY_LEAVE_TYPES,
  LeaveStatus,
  ADMIN_ROLES,
  LeaveCategory,
  LEAVE_CATEGORIES,
  CATEGORY_LABELS,
  WORKING_DAYS_PER_WEEK,
  DEFAULT_ANNUAL_BY_CATEGORY,
  DEFAULT_FLAT_ENTITLEMENTS,
};

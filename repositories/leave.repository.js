const LeaveRequest = require('../models/LeaveRequest');
const LeaveBalance = require('../models/LeaveBalance');
const LeavePolicy = require('../models/LeavePolicy');
const User = require('../models/users_');
const Department = require('../models/Department');
const {
  LEAVE_TYPES,
  LEAVE_CATEGORIES,
  LeaveStatus,
  DEFAULT_ANNUAL_BY_CATEGORY,
  DEFAULT_FLAT_ENTITLEMENTS,
  SUPERVISOR_ROLES,
  SUPERVISOR_LEVELS,
  DEPARTMENT_MANAGER_ROLES,
} = require('../constants/leave.constants');

const PERSON = 'name email Department position';
const REQUEST_POPULATE = [
  // role and createdAt stand in for position / date of joining until HR enters them
  { path: 'user', select: 'name email Department WorkStatus leaveCategory employeeId joiningDate position role createdAt' },
  { path: 'approvedBy', select: 'name email' },
  { path: 'supervisor', select: PERSON },
  { path: 'reliever', select: PERSON },
];

exports.createRequest = async (payload) => {
  const doc = new LeaveRequest(payload);
  const saved = await doc.save();
  return saved.populate(REQUEST_POPULATE);
};

exports.getRequestById = async (id) => {
  return LeaveRequest.findById(id).populate(REQUEST_POPULATE);
};

exports.getAllRequests = async (filter = {}, { skip, limit, sort = { createdAt: -1 } } = {}) => {
  const q = LeaveRequest.find(filter).sort(sort).populate(REQUEST_POPULATE);
  if (skip)  q.skip(skip);
  if (limit) q.limit(limit);
  return q;
};

exports.countRequests = async (filter = {}) => LeaveRequest.countDocuments(filter);

exports.findRequest = async (filter) => LeaveRequest.findOne(filter).lean();

exports.findRequests = async (filter, select) => LeaveRequest.find(filter).select(select).lean();

exports.updateRequest = async (id, update) => {
  return LeaveRequest.findByIdAndUpdate(id, update, { new: true, runValidators: true }).populate(
    REQUEST_POPULATE
  );
};

exports.deleteRequest = async (id) => {
  return LeaveRequest.findByIdAndDelete(id);
};

/**
 * Working-day entitlement for every leave type, for a user in `category`.
 * Annual depends on the category (0 when the user has none — they can't take annual leave
 * until HR sets it); every other type is the same for everyone.
 */
function entitlementsFor(policy, category) {
  const p = policy || {};
  const out = {};
  for (const type of LEAVE_TYPES) {
    if (type === 'Annual') {
      out[type] = LEAVE_CATEGORIES.includes(category)
        ? p.AnnualByCategory?.[category] ?? DEFAULT_ANNUAL_BY_CATEGORY[category]
        : 0;
    } else {
      out[type] = p[type] ?? DEFAULT_FLAT_ENTITLEMENTS[type];
    }
  }
  return out;
}
exports.entitlementsFor = entitlementsFor;

exports.getUserCategory = async (userId) => {
  const user = await User.findById(userId).select('leaveCategory').lean();
  return user?.leaveCategory ?? null;
};

/**
 * Returns the user's balance for `year`, creating it if needed, with every entitlement
 * that an admin hasn't overridden brought in line with the current policy and the user's
 * category. That is what makes a category change or a policy edit take effect.
 *
 * Past years are left as they were (history shouldn't change when the policy does).
 */
exports.getOrCreateBalance = async (userId, year) => {
  const [policy, category] = await Promise.all([exports.getPolicy(), exports.getUserCategory(userId)]);
  const target = entitlementsFor(policy, category);

  let balance = await LeaveBalance.findOne({ user: userId, year });
  if (!balance) {
    try {
      return await LeaveBalance.create({
        user: userId,
        year,
        ...Object.fromEntries(LEAVE_TYPES.map((t) => [t, { entitlement: target[t], taken: 0 }])),
      });
    } catch (err) {
      // Two requests created it at the same time; use the one that won.
      if (err.code !== 11000) throw err;
      balance = await LeaveBalance.findOne({ user: userId, year });
    }
  }

  if (year < new Date().getFullYear()) return balance;

  const $set = {};
  for (const type of LEAVE_TYPES) {
    const block = balance[type] || {};
    if (block.override) continue;
    if (block.entitlement !== target[type]) $set[`${type}.entitlement`] = target[type];
  }
  if (Object.keys($set).length === 0) return balance;
  return LeaveBalance.findOneAndUpdate({ _id: balance._id }, { $set }, { new: true });
};

// Returns the single policy document, creating it with defaults if it doesn't exist yet
exports.getPolicy = async () => {
  let policy = await LeavePolicy.findOne();
  if (!policy) policy = await LeavePolicy.create({});
  return policy;
};

/**
 * updates: { AnnualByCategory?: { SENIOR: 15, ... }, Casual?: 3, ... } — already validated.
 * Only the keys given are changed.
 */
exports.updatePolicy = async (updates) => {
  const policy = await exports.getPolicy();
  const { AnnualByCategory, ...flat } = updates;
  for (const [category, value] of Object.entries(AnnualByCategory || {})) {
    policy.set(`AnnualByCategory.${category}`, value);
  }
  for (const [type, value] of Object.entries(flat)) policy.set(type, value);
  await policy.save();
  return policy;
};

exports.getBalanceByUser = async (userId, year) => {
  return LeaveBalance.findOne({ user: userId, year }).populate('user', 'name email Department WorkStatus');
};

// Increment or decrement `taken` for a leave type (use positive delta to add, negative to refund).
// With capAtEntitlement, only applies if taken + delta stays within the entitlement, checked
// atomically in the same update; returns null when it wouldn't fit.
// A refund never takes `taken` below 0.
exports.incrementTaken = async (userId, year, leaveType, delta, { capAtEntitlement = false } = {}) => {
  const filter = { user: userId, year };
  if (capAtEntitlement) {
    // Allowance = entitlement + days carried over from last year
    filter.$expr = {
      $lte: [
        { $add: [`$${leaveType}.taken`, delta] },
        { $add: [`$${leaveType}.entitlement`, { $ifNull: [`$${leaveType}.carriedOver`, 0] }] },
      ],
    };
  }
  const update = delta < 0
    ? [{ $set: { [`${leaveType}.taken`]: { $max: [0, { $add: [`$${leaveType}.taken`, delta] }] } } }]
    : { $inc: { [`${leaveType}.taken`]: delta } };
  return LeaveBalance.findOneAndUpdate(filter, update, { new: true });
};

// Updates a request only if it is still in the given state; returns null otherwise.
// `from` is a status string, or { status, stage } to also require the approval step.
exports.transitionRequest = async (id, from, update) => {
  const state = typeof from === 'string' ? { status: from } : from;
  return LeaveRequest.findOneAndUpdate({ _id: id, ...state }, update, {
    new: true,
    runValidators: true,
  }).populate(REQUEST_POPULATE);
};

// An admin setting an entitlement by hand. Marked as an override so policy/category
// changes don't undo it.
exports.setEntitlement = async (userId, year, leaveType, entitlement) => {
  return LeaveBalance.findOneAndUpdate(
    { user: userId, year },
    { $set: { [`${leaveType}.entitlement`]: entitlement, [`${leaveType}.override`]: true } },
    { new: true, upsert: true }
  );
};

// Drop an admin override so the type goes back to the policy/category value.
exports.clearOverride = async (userId, year, leaveType) => {
  await LeaveBalance.updateOne({ user: userId, year }, { $set: { [`${leaveType}.override`]: false } });
  return exports.getOrCreateBalance(userId, year);
};

exports.setUserCategory = async (userId, category) => {
  return User.findByIdAndUpdate(
    userId,
    { $set: { leaveCategory: category } },
    { new: true, runValidators: true }
  ).select('name email Department role leaveCategory');
};

/**
 * Working days the user has asked for but not yet had approved or rejected, for one
 * leave type, in requests starting in `year`. Counted against the balance so several
 * pending requests can't add up to more than the entitlement.
 */
exports.pendingDays = async (userId, year, leaveType, excludeRequestId = null) => {
  const match = {
    user: userId,
    leaveType,
    status: LeaveStatus.PENDING,
    startDate: { $gte: new Date(year, 0, 1), $lt: new Date(year + 1, 0, 1) },
  };
  if (excludeRequestId) match._id = { $ne: excludeRequestId };
  const requests = await LeaveRequest.find(match).select('daysRequested').lean();
  return requests.reduce((sum, r) => sum + (r.daysRequested || 0), 0);
};

// "Accrued days from previous leave year" — entered by HR, added on top of the entitlement.
exports.setCarriedOver = async (userId, year, leaveType, days) => {
  await exports.getOrCreateBalance(userId, year);
  return LeaveBalance.findOneAndUpdate(
    { user: userId, year },
    { $set: { [`${leaveType}.carriedOver`]: days } },
    { new: true }
  );
};

// Employee details printed on form LF 01
exports.setEmployeeDetails = async (userId, fields) => {
  return User.findByIdAndUpdate(userId, { $set: fields }, { new: true, runValidators: true })
    .select('name email Department role leaveCategory employeeId joiningDate position');
};

exports.getEmployee = async (userId) => {
  return User.findById(userId)
    .select('name email Department role leaveCategory employeeId joiningDate position createdAt')
    .lean();
};

// Managers, supervisors and admins: the people who can be picked as someone's supervisor
const SUPERVISOR_FILTER = { $or: [{ role: { $in: SUPERVISOR_ROLES } }, { level: { $in: SUPERVISOR_LEVELS } }] };
const canSupervise = (u) => SUPERVISOR_ROLES.includes(u.role) || SUPERVISOR_LEVELS.includes(u.level);

// Everyone except the caller and visitors; canSupervise marks who can be the supervisor
exports.listColleagues = async (excludeUserId) => {
  const people = await User.find({ _id: { $ne: excludeUserId }, role: { $ne: 'Visitor' } })
    .select('name Department position role level')
    .sort({ name: 1 })
    .lean();
  return people.map(({ level, ...p }) => ({ ...p, canSupervise: canSupervise({ ...p, level }) }));
};

exports.userExists = async (userId) => Boolean(await User.exists({ _id: userId }));

exports.canBeSupervisor = async (userId) => Boolean(await User.exists({ _id: userId, ...SUPERVISOR_FILTER }));

// ── Head of department step ──────────────────────────────────────────────────
// Signed by the head set on the department (Department.headOfDepartment). When none is set,
// any of the department's managers signs it instead, so it doesn't wait for an admin.

const MANAGER_FILTER = {
  hasLogin: { $ne: false },
  $or: [{ role: { $in: DEPARTMENT_MANAGER_ROLES } }, { level: { $in: SUPERVISOR_LEVELS } }],
};
const isDepartmentManager = (u) =>
  Boolean(u) && u.hasLogin !== false &&
  (DEPARTMENT_MANAGER_ROLES.includes(u.role) || SUPERVISOR_LEVELS.includes(u.level));

/**
 * Who signs the HOD step for staff of `departmentName`.
 * { ids, names, viaHead }: viaHead is true when a head is set (then ids is just the head),
 * false when it falls back to the department's managers (ids may be empty: an admin signs).
 */
exports.hodApproversFor = async (departmentName) => {
  if (!departmentName) return { ids: [], names: [], viaHead: false };
  const dept = await Department.findOne({ name: departmentName }).select('headOfDepartment').lean();
  const headId = dept?.headOfDepartment?.user;
  if (headId) {
    const head = await User.findById(headId).select('name').lean();
    const name = head?.name || dept.headOfDepartment.name;
    return { ids: [headId], names: name ? [name] : [], viaHead: true };
  }
  const managers = await User.find({ Department: departmentName, ...MANAGER_FILTER })
    .select('name').sort({ name: 1 }).lean();
  return { ids: managers.map((m) => m._id), names: managers.map((m) => m.name).filter(Boolean), viaHead: false };
};

// Staff whose HOD step `userId` signs: everyone in the departments they head, plus their own
// department when it has no head set and they are one of its managers.
exports.hodMembersFor = async (userId) => {
  const [headed, me] = await Promise.all([
    Department.find({ 'headOfDepartment.user': userId }).select('name').lean(),
    User.findById(userId).select('Department role level hasLogin').lean(),
  ]);
  const names = headed.map((d) => d.name);
  if (me?.Department && !names.includes(me.Department) && isDepartmentManager(me)) {
    const own = await Department.findOne({ name: me.Department }).select('headOfDepartment').lean();
    if (!own?.headOfDepartment?.user) names.push(me.Department);
  }
  if (!names.length) return [];
  const users = await User.find({ Department: { $in: names } }).select('_id').lean();
  return users.map((u) => u._id);
};

// Names of everyone holding one of `roles`, sorted
exports.namesWithRoles = async (roles) => {
  const people = await User.find({ role: { $in: roles } }).select('name').sort({ name: 1 }).lean();
  return people.map((p) => p.name).filter(Boolean);
};

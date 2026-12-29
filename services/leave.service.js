const leaveRepository = require('../repositories/leave.repository');
const User = require('../models/users_');
const { syncUserWorkStatus } = require('./leaveWorkStatus.service');
const leaveNotifications = require('./leaveNotifications.service');
const {
  LeaveStatus,
  LeaveType,
  ADMIN_ROLES,
  LEAVE_CATEGORIES,
  ApprovalStage,
  APPROVAL_STAGES,
  ApprovalDecision,
  MD_ROLES,
  HR_ROLES,
  FINANCE_ROLES,
  ALLOWANCE_LEAVE_TYPE,
  NOTICE_DAYS,
  NOTICE_LEAVE_TYPES,
} = require('../constants/leave.constants');

// Retired types still on old requests, and the balance their days count against.
// Paternity and Sick no longer have an allowance, so old requests of those types are treated
// like Unpaid: they can still be approved or cancelled but don't use up any balance.
const LEGACY_TYPE_REPLACEMENTS = {
  Emergency: LeaveType.CASUAL,
  Paternity: LeaveType.UNPAID,
  Sick: LeaveType.UNPAID,
};
const ExcelJS = require('exceljs');

// Count weekdays (Mon–Fri) between two dates inclusive
function computeWorkingDays(start, end) {
  let count = 0;
  const cursor = new Date(start);
  while (cursor <= end) {
    const day = cursor.getDay();
    if (day !== 0 && day !== 6) count++;
    cursor.setDate(cursor.getDate() + 1);
  }
  return count;
}

// First weekday after `date` — the "date of resumption" on the form
function nextWorkingDay(date) {
  const d = new Date(date);
  do d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6);
  return d;
}

// Old requests may carry a retired type; their days count against its replacement.
const balanceTypeFor = (leaveType) => LEGACY_TYPE_REPLACEMENTS[leaveType] || leaveType;

// What the employee may take this year: the entitlement plus days HR carried over.
const allowanceOf = (block) => (block?.entitlement || 0) + (block?.carriedOver || 0);

const isAdmin = (user) => ADMIN_ROLES.includes(user.role);
// HR keeps the employee details and carry-over on the form up to date.
const canManageRecords = (user) => isAdmin(user) || HR_ROLES.includes(user.role);
// Accounts staff who record leave allowance payments
const isFinance = (user) => FINANCE_ROLES.includes(user.role);
const sameId = (a, b) => Boolean(a && b) && String(a._id || a) === String(b._id || b);

function leaveError(code, detail) {
  const err = new Error(code);
  err.detail = detail;
  return err;
}

/**
 * Throws if `days` more working days of `leaveType` would go over the user's allowance
 * (their entitlement — category policy value or admin override — plus days carried over).
 * With `countPending`, days in other Pending requests count too, so several requests can't
 * add up to more than the allowance.
 */
async function assertAllowance(userId, year, leaveType, days, { countPending = true, excludeRequestId = null } = {}) {
  const balance = await leaveRepository.getOrCreateBalance(userId, year);
  const block = balance[leaveType];
  const { taken, override } = block;
  const allowance = allowanceOf(block);

  if (leaveType === LeaveType.ANNUAL && !override && !(await leaveRepository.getUserCategory(userId))) {
    throw leaveError('CATEGORY_NOT_SET', {
      reason: "Your leave category hasn't been set, so annual leave can't be requested yet. Please contact HR.",
    });
  }

  if (days > allowance) {
    throw leaveError('EXCEEDS_POLICY', {
      reason: `A single ${leaveType} leave request can't be more than your ${allowance}-working-day allowance.`,
      entitlement: allowance,
      requested: days,
    });
  }

  const pending = countPending
    ? await leaveRepository.pendingDays(userId, year, leaveType, excludeRequestId)
    : 0;
  if (taken + pending + days > allowance) {
    const remaining = Math.max(0, allowance - taken - pending);
    throw leaveError('INSUFFICIENT_BALANCE', {
      reason:
        `Your ${leaveType} allowance is ${allowance} working day(s): ${taken} taken` +
        (pending ? `, ${pending} waiting for approval` : '') +
        `. You can request up to ${remaining} more.`,
      entitlement: allowance,
      taken,
      pending,
      requested: days,
      remaining,
    });
  }
}

// ── Approval chain ───────────────────────────────────────────────────────────

// Requests from before the chain existed have no stage; HR decides them.
const currentStage = (request) => request.stage || ApprovalStage.HR;

/**
 * Can `currentUser` decide `request` at its current step?
 * Returns { onBehalf } when they can, null when they can't.
 * Nobody decides their own request, admins included.
 */
async function authorityAt(currentUser, request) {
  if (sameId(request.user, currentUser.userId)) return null;
  const stage = currentStage(request);

  let own = false;
  if (stage === ApprovalStage.SUPERVISOR) own = sameId(request.supervisor, currentUser.userId);
  else if (stage === ApprovalStage.HOD) {
    const { ids } = await leaveRepository.hodApproversFor(request.user.Department);
    own = ids.some((id) => sameId(id, currentUser.userId));
  } else if (stage === ApprovalStage.MD) own = MD_ROLES.includes(currentUser.role);
  else if (stage === ApprovalStage.HR) own = HR_ROLES.includes(currentUser.role);

  if (own) return { onBehalf: false };
  if (isAdmin(currentUser)) return { onBehalf: true };
  return null;
}

/**
 * The step after `fromStage`, skipping any whose approver has nothing to add:
 * the head of department when they already signed (e.g. as supervisor) or are the applicant,
 * and the MD step when a Director already signed or applied. HR is never skipped.
 * Returns { stage, skipped: [approval records] }.
 */
async function nextStage(request, fromStage, signatures) {
  const signers = signatures.filter((a) => a.decision === ApprovalDecision.APPROVED && !a.onBehalf && a.by);
  const signedBy = (id) => signers.some((a) => sameId(a.by, id));
  const skipped = [];
  const skip = (stage, comment) =>
    skipped.push({ stage, decision: ApprovalDecision.SKIPPED, comment, at: new Date() });

  for (const stage of APPROVAL_STAGES.slice(APPROVAL_STAGES.indexOf(fromStage) + 1)) {
    if (stage === ApprovalStage.HOD) {
      // The head, or with no head set the department's managers (see hodApproversFor)
      const { ids, viaHead } = await leaveRepository.hodApproversFor(request.user.Department);
      const others = ids.filter((id) => !sameId(id, request.user));
      if (ids.length && !others.length) {
        skip(stage, viaHead ? 'Applicant is the head of department' : "Applicant is the department's manager");
        continue;
      }
      if (ids.some(signedBy)) {
        skip(stage, viaHead ? 'Head of department already signed' : 'A department manager already signed');
        continue;
      }
    } else if (stage === ApprovalStage.MD) {
      if (MD_ROLES.includes(request.user.role)) { skip(stage, 'Applicant is a Director'); continue; }
      const signerIds = signers.map((a) => a.by);
      if (signerIds.length && (await User.exists({ _id: { $in: signerIds }, role: { $in: MD_ROLES } }))) {
        skip(stage, 'A Director already signed');
        continue;
      }
    }
    return { stage, skipped };
  }
  return { stage: null, skipped };
}

async function signature(currentUser, stage, decision, comment, onBehalf) {
  const me = await User.findById(currentUser.userId).select('name').lean();
  return {
    stage,
    decision,
    by: currentUser.userId,
    byName: me?.name || '',
    onBehalf,
    comment: comment || '',
    at: new Date(),
  };
}

/**
 * @param userId   the applicant
 * @param payload  the LF 01 form fields
 * @param options  enteredBy: the admin/HR filing it for someone else;
 *                 paperForm: a form already signed on paper by supervisor, HOD and MD. It is
 *                 recorded as approved up to HR (who confirms it in the app); an allowance
 *                 overrun is flagged instead of refused, since the form was already signed.
 */
exports.createRequest = async (userId, payload, { enteredBy = null, paperForm = false } = {}) => {
  const user = await User.findById(userId);
  if (!user) throw new Error('USER_NOT_FOUND');

  // The supervisor is optional. When named, they must exist and be a manager, supervisor or admin.
  if (payload.supervisor) {
    if (!(await leaveRepository.userExists(payload.supervisor))) throw new Error('SUPERVISOR_NOT_FOUND');
    if (!(await leaveRepository.canBeSupervisor(payload.supervisor))) throw new Error('SUPERVISOR_NOT_ELIGIBLE');
  }
  if (payload.reliever && !(await leaveRepository.userExists(payload.reliever))) {
    throw new Error('RELIEVER_NOT_FOUND');
  }

  const start = new Date(payload.startDate);
  const end = new Date(payload.endDate);
  const daysRequested = computeWorkingDays(start, end);
  if (daysRequested < 1) throw new Error('INVALID_DATE_RANGE');

  const year = start.getFullYear();
  const balanceType = balanceTypeFor(payload.leaveType);

  let overAllowance = false;
  if (balanceType !== LeaveType.UNPAID) {
    try {
      await assertAllowance(userId, year, balanceType, daysRequested);
    } catch (err) {
      // Over the allowance, in total or in one go. A category that isn't set still stops it.
      if (!paperForm || !['INSUFFICIENT_BALANCE', 'EXCEEDS_POLICY'].includes(err.message)) throw err;
      overAllowance = true;
    }
  }

  // The figures printed on the form, as they stood when the employee applied
  const balance = await leaveRepository.getOrCreateBalance(userId, year);
  const block = balance[balanceType] || {};
  const snapshot = {
    entitlement: block.entitlement ?? null,
    carriedOver: block.carriedOver ?? 0,
    taken: block.taken ?? 0,
    pending: await leaveRepository.pendingDays(userId, year, balanceType),
  };

  // Planned leave should be applied for at least two weeks ahead; shorter notice is flagged.
  const noticeCutoff = new Date();
  noticeCutoff.setHours(0, 0, 0, 0);
  noticeCutoff.setDate(noticeCutoff.getDate() + NOTICE_DAYS);
  const shortNotice = !paperForm && NOTICE_LEAVE_TYPES.includes(payload.leaveType) && start < noticeCutoff;

  // No supervisor named: the supervisor step is recorded as skipped and the request starts at
  // the next step that applies (normally the head of department; HOD/MD skips work as usual).
  let stage = ApprovalStage.SUPERVISOR;
  let approvals = [];
  if (paperForm) {
    // Signed on paper: every step before HR is recorded as approved by the person who keyed it in.
    const entered = await signature({ userId: enteredBy }, null, ApprovalDecision.APPROVED, 'Approved on paper form', true);
    approvals = APPROVAL_STAGES
      .filter((s) => s !== ApprovalStage.HR)
      .map((s) => ({ ...entered, stage: s }));
    stage = ApprovalStage.HR;
  } else if (!payload.supervisor) {
    const next = await nextStage({ user }, ApprovalStage.SUPERVISOR, []);
    stage = next.stage;
    approvals = [
      { stage: ApprovalStage.SUPERVISOR, decision: ApprovalDecision.SKIPPED, comment: 'No supervisor named', at: new Date() },
      ...next.skipped,
    ];
  }

  const request = await leaveRepository.createRequest({
    user: userId,
    leaveType: payload.leaveType,
    startDate: start,
    endDate: end,
    daysRequested,
    reason: payload.reason,
    supervisor: payload.supervisor || null,
    reliever: payload.reliever || null,
    leaveAddress: payload.leaveAddress,
    declaredAt: new Date(),
    shortNotice,
    snapshot,
    stage,
    approvals,
    enteredBy: enteredBy || null,
    paperForm,
    overAllowance,
  });

  return { data: request };
};

// Filter for the requests `currentUser` can decide right now
async function awaitingFilter(currentUser) {
  const base = { status: LeaveStatus.PENDING, user: { $ne: currentUser.userId } };
  // Admins see every pending request here. Directors have the same rights (they can still sign
  // any step from Leave Administration), but their To Approve list holds only what waits for
  // them: the MD step, plus any supervisor / head of department step that is theirs.
  if (isAdmin(currentUser) && !MD_ROLES.includes(currentUser.role)) return base;

  const or = [{ stage: ApprovalStage.SUPERVISOR, supervisor: currentUser.userId }];
  const members = await leaveRepository.hodMembersFor(currentUser.userId);
  if (members.length) or.push({ stage: ApprovalStage.HOD, user: { $in: members, $ne: currentUser.userId } });
  if (MD_ROLES.includes(currentUser.role)) or.push({ stage: ApprovalStage.MD });
  if (HR_ROLES.includes(currentUser.role)) or.push({ stage: ApprovalStage.HR }, { stage: null });
  return { ...base, $or: or };
}

exports.getRequests = async (currentUser, query = {}) => {
  const { status, leaveType, userId, startDate, endDate, page, limit, scope } = query;

  let filter;
  if (scope === 'awaiting') filter = await awaitingFilter(currentUser);
  // Admins and HR see everyone's requests (the leave admin panel); others see their own
  else filter = canManageRecords(currentUser) ? {} : { user: currentUser.userId };

  if (userId && canManageRecords(currentUser)) filter.user = userId;
  if (status && scope !== 'awaiting') filter.status = status;
  if (leaveType) filter.leaveType = leaveType;
  if (startDate || endDate) {
    filter.startDate = {};
    if (startDate) filter.startDate.$gte = new Date(startDate);
    if (endDate)   filter.startDate.$lte = new Date(endDate);
  }

  const pageNum  = Math.max(1, parseInt(page)  || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit) || 20));
  const skip     = (pageNum - 1) * limitNum;

  const [requests, total] = await Promise.all([
    leaveRepository.getAllRequests(filter, { skip, limit: limitNum }),
    leaveRepository.countRequests(filter),
  ]);

  return {
    data: requests,
    total,
    page: pageNum,
    limit: limitNum,
    totalPages: Math.ceil(total / limitNum),
  };
};

exports.getRequestById = async (currentUser, requestId) => {
  const request = await leaveRepository.getRequestById(requestId);
  if (!request) throw new Error('NOT_FOUND');

  const me = currentUser.userId;
  const involved =
    isAdmin(currentUser) ||
    HR_ROLES.includes(currentUser.role) ||
    sameId(request.user, me) ||
    sameId(request.supervisor, me) ||
    sameId(request.reliever, me) ||
    (request.approvals || []).some((a) => sameId(a.by, me)) ||
    (isFinance(currentUser) && request.allowance?.amount != null) ||
    (request.status === LeaveStatus.PENDING && (await authorityAt(currentUser, request)));
  if (!involved) throw new Error('FORBIDDEN');

  return { data: request };
};

/**
 * Adds `approvers` to pending requests: the names of who can sign each step, so the
 * "Waiting for" field can say "Head of Department (Jane Doe)" and the form can show the
 * later steps. { SUPERVISOR: [..], HOD: [..], MD: [..], HR: [..] }; an empty list means
 * nobody is set (an admin can sign on their behalf). Other requests get approvers: null.
 * Takes one request or a list (documents or plain objects) and returns plain objects.
 */
exports.withApprovers = async (data) => {
  const list = Array.isArray(data) ? data : [data];
  const plain = list.map((r) => (r && typeof r.toJSON === 'function' ? r.toJSON() : r));
  const pending = plain.filter((r) => r && r.status === LeaveStatus.PENDING);

  const heads = {}; // { [department]: names who sign the HOD step }
  let directors = [];
  let hr = [];
  if (pending.length) {
    const departments = [...new Set(pending.map((r) => r.user?.Department).filter(Boolean))];
    let hods;
    [hods, directors, hr] = await Promise.all([
      Promise.all(departments.map((d) => leaveRepository.hodApproversFor(d))),
      leaveRepository.namesWithRoles(MD_ROLES),
      leaveRepository.namesWithRoles(HR_ROLES),
    ]);
    departments.forEach((d, i) => { heads[d] = hods[i].names; });
  }

  const out = plain.map((r) => {
    if (!r) return r;
    if (r.status !== LeaveStatus.PENDING) return { ...r, approvers: null };
    return {
      ...r,
      approvers: {
        [ApprovalStage.SUPERVISOR]: r.supervisor?.name ? [r.supervisor.name] : [],
        [ApprovalStage.HOD]: heads[r.user?.Department] || [],
        [ApprovalStage.MD]: directors,
        [ApprovalStage.HR]: hr,
      },
    };
  });
  return Array.isArray(data) ? out : out[0];
};

/**
 * Signs the request's current step. Supervisor, HOD and MD pass it on to the next step;
 * HR's approval is final: the days come off the balance and the resumption date is set.
 */
exports.approveRequest = async (currentUser, requestId, comment) => {
  const request = await leaveRepository.getRequestById(requestId);
  if (!request) throw new Error('NOT_FOUND');
  if (request.status !== LeaveStatus.PENDING) throw new Error('NOT_PENDING');
  if (sameId(request.user, currentUser.userId)) throw new Error('OWN_REQUEST');

  const authority = await authorityAt(currentUser, request);
  if (!authority) throw new Error('FORBIDDEN');

  const stage = currentStage(request);
  // Conditional on the step we read, so two approvers can't both sign it.
  const from = { status: LeaveStatus.PENDING, stage: request.stage ?? null };
  const sig = await signature(currentUser, stage, ApprovalDecision.APPROVED, comment, authority.onBehalf);

  if (stage !== ApprovalStage.HR) {
    const next = await nextStage(request, stage, [...(request.approvals || []), sig]);
    const updated = await leaveRepository.transitionRequest(requestId, from, {
      $set: { stage: next.stage },
      $push: { approvals: { $each: [sig, ...next.skipped] } },
    });
    if (!updated) throw new Error('NOT_PENDING');
    // Email whoever signs the next step (never throws; the emails go out in the background)
    await leaveNotifications.notifyNextApprovers(updated, sig);
    return { data: updated };
  }

  // ── Final step: HR ──
  const userId = request.user._id;
  const year = new Date(request.startDate).getFullYear();
  const balanceType = balanceTypeFor(request.leaveType);

  // Re-check: the entitlement may have dropped (category change, policy edit) since the
  // request was made. Other pending requests aren't counted — this one goes first.
  // A paper form was already signed, so it is recorded even over the allowance (it is flagged).
  if (balanceType !== LeaveType.UNPAID && !request.paperForm) {
    await assertAllowance(userId, year, balanceType, request.daysRequested, { countPending: false });
  } else {
    await leaveRepository.getOrCreateBalance(userId, year);
  }

  const resumptionDate = nextWorkingDay(request.endDate);
  const updated = await leaveRepository.transitionRequest(requestId, from, {
    $set: {
      status: LeaveStatus.APPROVED,
      stage: null,
      approvedBy: currentUser.userId,
      approvedAt: new Date(),
      adminComment: comment || '',
      'hrConfirmation.resumptionDate': resumptionDate,
    },
    $push: { approvals: sig },
  });
  if (!updated) throw new Error('NOT_PENDING');

  const counted = await leaveRepository.incrementTaken(userId, year, balanceType, request.daysRequested, {
    capAtEntitlement: balanceType !== LeaveType.UNPAID && !request.paperForm,
  });
  if (!counted) {
    // Another approval used up the balance in the meantime: put this request back.
    await leaveRepository.transitionRequest(requestId, LeaveStatus.APPROVED, {
      $set: {
        status: LeaveStatus.PENDING,
        stage: request.stage ?? null,
        approvedBy: null,
        approvedAt: null,
        'hrConfirmation.resumptionDate': null,
      },
      $pop: { approvals: 1 },
    });
    throw leaveError('INSUFFICIENT_BALANCE', {
      reason: `Approving this would take the employee over their ${balanceType} entitlement.`,
    });
  }

  // "Confirmed leave balance": what's left of this type after this leave
  const confirmedBalance = balanceType === LeaveType.UNPAID
    ? null
    : allowanceOf(counted[balanceType]) - counted[balanceType].taken;
  const final = await leaveRepository.updateRequest(requestId, {
    'hrConfirmation.confirmedBalance': confirmedBalance,
  });

  // On-Leave now if the leave has already started; otherwise the daily sweep sets it on the start date
  await syncUserWorkStatus(userId);

  return { data: final };
};

// Disapproval at any step ends the request.
exports.rejectRequest = async (currentUser, requestId, comment) => {
  const request = await leaveRepository.getRequestById(requestId);
  if (!request) throw new Error('NOT_FOUND');
  if (request.status !== LeaveStatus.PENDING) throw new Error('NOT_PENDING');
  if (sameId(request.user, currentUser.userId)) throw new Error('OWN_REQUEST');

  const authority = await authorityAt(currentUser, request);
  if (!authority) throw new Error('FORBIDDEN');

  const stage = currentStage(request);
  const sig = await signature(currentUser, stage, ApprovalDecision.DISAPPROVED, comment, authority.onBehalf);
  const updated = await leaveRepository.transitionRequest(
    requestId,
    { status: LeaveStatus.PENDING, stage: request.stage ?? null },
    {
      $set: {
        status: LeaveStatus.REJECTED,
        stage: null,
        approvedBy: currentUser.userId,
        approvedAt: new Date(),
        adminComment: comment || '',
      },
      $push: { approvals: sig },
    }
  );
  if (!updated) throw new Error('NOT_PENDING');

  return { data: updated };
};

exports.cancelRequest = async (currentUser, requestId) => {
  const request = await leaveRepository.getRequestById(requestId);
  if (!request) throw new Error('NOT_FOUND');

  const admin = isAdmin(currentUser);
  const isOwner = request.user._id.toString() === currentUser.userId;
  if (!admin && !isOwner) throw new Error('FORBIDDEN');
  // Non-admins can only cancel their own Pending requests
  if (!admin && request.status !== LeaveStatus.PENDING) throw new Error('CANNOT_CANCEL');
  if (request.status === LeaveStatus.CANCELLED) return { data: request };

  // Conditional on the status we read, so a double click can't refund twice.
  const updated = await leaveRepository.transitionRequest(requestId, request.status, {
    status: LeaveStatus.CANCELLED,
    stage: null,
  });
  if (!updated) throw new Error('CANNOT_CANCEL');

  // Days from an approved request go back to the employee's balance.
  if (request.status === LeaveStatus.APPROVED) {
    await refundTaken(request);
    await syncUserWorkStatus(request.user._id, { released: request });
  }

  return { data: updated };
};

async function refundTaken(request) {
  const year = new Date(request.startDate).getFullYear();
  await leaveRepository.incrementTaken(
    request.user._id,
    year,
    balanceTypeFor(request.leaveType),
    -request.daysRequested
  );
}

exports.deleteRequest = async (currentUser, requestId) => {
  if (!ADMIN_ROLES.includes(currentUser.role)) throw new Error('FORBIDDEN');

  const request = await leaveRepository.getRequestById(requestId);
  if (!request) throw new Error('NOT_FOUND');

  const deleted = await leaveRepository.deleteRequest(requestId);
  // Deleting an approved request removes it as if it never happened, so refund its days.
  if (deleted && deleted.status === LeaveStatus.APPROVED) {
    await refundTaken(request);
    await syncUserWorkStatus(request.user._id, { released: request });
  }
  return { success: true };
};

exports.getBalance = async (currentUser, targetUserId) => {
  const userId = targetUserId || currentUser.userId;

  if (targetUserId && targetUserId !== currentUser.userId && !canManageRecords(currentUser)) {
    throw new Error('FORBIDDEN');
  }

  const year = new Date().getFullYear();
  const [balance, employee] = await Promise.all([
    leaveRepository.getOrCreateBalance(userId, year),
    leaveRepository.getEmployee(userId),
  ]);
  if (!employee) throw new Error('USER_NOT_FOUND');
  const {
    leaveCategory = null, employeeId = '', joiningDate = null, position = '', name, Department, _id, role, createdAt,
  } = employee;
  return {
    data: {
      ...balance.toObject({ virtuals: true }),
      leaveCategory,
      // Employee details printed at the top of form LF 01. employeeId / position / joiningDate
      // are what HR entered; _id, role and createdAt are shown in their place until then.
      employee: { _id, name, Department, employeeId, joiningDate, position, role, createdAt },
    },
  };
};

// HR enters "accrued days from previous leave year" by hand.
exports.setCarriedOver = async (currentUser, targetUserId, leaveType, days) => {
  if (!canManageRecords(currentUser)) throw new Error('FORBIDDEN');
  if (!(await leaveRepository.userExists(targetUserId))) throw new Error('USER_NOT_FOUND');
  const updated = await leaveRepository.setCarriedOver(targetUserId, new Date().getFullYear(), leaveType, days);
  return { data: updated };
};

// Staff ID, date of joining and position, as printed on the form.
exports.updateEmployeeDetails = async (currentUser, targetUserId, fields) => {
  if (!canManageRecords(currentUser)) throw new Error('FORBIDDEN');
  // Checked here as well as by the unique index: the index can't be built while old
  // hand-typed duplicates remain (see seedEmployeeIds), and then only this check stops more.
  if (fields.employeeId && await User.exists({ employeeId: fields.employeeId, _id: { $ne: targetUserId } })) {
    throw new Error('EMPLOYEE_ID_TAKEN');
  }
  let user;
  try {
    user = await leaveRepository.setEmployeeDetails(targetUserId, fields);
  } catch (err) {
    if (err.code === 11000 && err.keyPattern?.employeeId) throw new Error('EMPLOYEE_ID_TAKEN');
    throw err;
  }
  if (!user) throw new Error('USER_NOT_FOUND');
  return { data: user };
};

// ── Leave allowance (money): Finance section of form LF 01 ──────────────────
// HR enters "Leave Allowance Due" on an approved Annual leave, once per employee per year;
// Finance (Accountant / Financial_manager) records "Leave Allowance Paid". Admins can do
// either on their behalf. Nobody handles their own allowance.

// Leave dates are calendar days stored at UTC midnight
const fmtDay = (d) =>
  new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });

// The employee's other request that already carries this year's allowance, if any.
// A paid allowance keeps counting even if its leave was later cancelled.
function allowanceElsewhere(request) {
  const year = new Date(request.startDate).getFullYear();
  return leaveRepository.findRequest({
    _id: { $ne: request._id },
    user: request.user._id || request.user,
    'allowance.amount': { $ne: null },
    startDate: { $gte: new Date(year, 0, 1), $lt: new Date(year + 1, 0, 1) },
    $or: [{ status: LeaveStatus.APPROVED }, { 'allowance.paidAt': { $ne: null } }],
  });
}

exports.setAllowanceDue = async (currentUser, requestId, amount) => {
  if (!canManageRecords(currentUser)) throw new Error('FORBIDDEN');
  const request = await leaveRepository.getRequestById(requestId);
  if (!request) throw new Error('NOT_FOUND');
  if (sameId(request.user, currentUser.userId)) throw new Error('OWN_ALLOWANCE');
  if (request.leaveType !== ALLOWANCE_LEAVE_TYPE) throw new Error('ALLOWANCE_NOT_ANNUAL');
  if (request.status !== LeaveStatus.APPROVED) throw new Error('ALLOWANCE_NOT_APPROVED');
  if (request.allowance?.paidAt) throw new Error('ALLOWANCE_ALREADY_PAID');

  if (amount !== null) {
    const other = await allowanceElsewhere(request);
    if (other) {
      throw leaveError('ALLOWANCE_ALREADY_GIVEN', {
        requestId: other._id,
        reason: `This year's leave allowance is already on the ${fmtDay(other.startDate)} leave.`,
      });
    }
  }

  const me = await User.findById(currentUser.userId).select('name').lean();
  const set = amount === null
    ? { 'allowance.amount': null, 'allowance.setBy': null, 'allowance.setByName': '', 'allowance.setAt': null }
    : {
        'allowance.amount': amount,
        'allowance.setBy': currentUser.userId,
        'allowance.setByName': me?.name || '',
        'allowance.setAt': new Date(),
      };
  // Conditional, so it can't change an amount Finance has just paid
  const updated = await leaveRepository.transitionRequest(
    requestId,
    { status: LeaveStatus.APPROVED, 'allowance.paidAt': null },
    { $set: set },
  );
  if (!updated) throw new Error('ALLOWANCE_ALREADY_PAID');
  // Finance pays it: tell them it's due, changed or withdrawn (never throws)
  await leaveNotifications.notifyAllowanceChange(updated, request.allowance?.amount ?? null, me?.name);
  return { data: updated };
};

exports.markAllowancePaid = async (currentUser, requestId, reference = '') => {
  const finance = isFinance(currentUser);
  if (!finance && !isAdmin(currentUser)) throw new Error('FORBIDDEN');
  const request = await leaveRepository.getRequestById(requestId);
  if (!request) throw new Error('NOT_FOUND');
  if (sameId(request.user, currentUser.userId)) throw new Error('OWN_ALLOWANCE');
  if (request.allowance?.paidAt) throw new Error('ALLOWANCE_ALREADY_PAID');
  if (request.allowance?.amount == null) throw new Error('ALLOWANCE_NOT_SET');
  if (request.status !== LeaveStatus.APPROVED) throw new Error('ALLOWANCE_NOT_APPROVED');

  const me = await User.findById(currentUser.userId).select('name').lean();
  // Conditional on the amount HR entered still being there and unpaid, so a double click
  // records one payment and a payment can't land on an amount HR has just cleared.
  const updated = await leaveRepository.transitionRequest(
    requestId,
    { status: LeaveStatus.APPROVED, 'allowance.paidAt': null, 'allowance.amount': request.allowance.amount },
    {
      $set: {
        'allowance.paidAt': new Date(),
        'allowance.paidBy': currentUser.userId,
        'allowance.paidByName': me?.name || '',
        'allowance.paidOnBehalf': !finance,
        'allowance.reference': reference,
      },
    },
  );
  if (!updated) throw new Error('ALLOWANCE_CHANGED');
  return { data: updated };
};

// HR's to-do list: approved Annual leaves with no amount yet, leaving out anyone whose
// allowance for that year is already on another leave. Newest leave first, at most 100.
async function allowancesToEnter() {
  const candidates = await leaveRepository.getAllRequests(
    { status: LeaveStatus.APPROVED, leaveType: ALLOWANCE_LEAVE_TYPE, 'allowance.amount': null },
    { limit: 100, sort: { startDate: -1 } },
  );
  if (!candidates.length) return [];
  const given = await leaveRepository.findRequests(
    {
      user: { $in: candidates.map((r) => r.user._id) },
      'allowance.amount': { $ne: null },
      $or: [{ status: LeaveStatus.APPROVED }, { 'allowance.paidAt': { $ne: null } }],
    },
    'user startDate',
  );
  const taken = new Set(given.map((r) => `${r.user}:${new Date(r.startDate).getFullYear()}`));
  return candidates.filter((r) => !taken.has(`${r.user._id}:${new Date(r.startDate).getFullYear()}`));
}

// status: 'due' (entered, not paid), 'paid', 'unset' (HR: still needs an amount), or both due and paid.
exports.listAllowances = async (currentUser, query = {}) => {
  if (!isFinance(currentUser) && !canManageRecords(currentUser)) throw new Error('FORBIDDEN');
  if (query.status === 'unset') {
    if (!canManageRecords(currentUser)) throw new Error('FORBIDDEN');
    const data = await allowancesToEnter();
    return { data, total: data.length, page: 1, limit: 100, totalPages: 1 };
  }
  const due = { status: LeaveStatus.APPROVED, 'allowance.amount': { $ne: null }, 'allowance.paidAt': null };
  const paid = { 'allowance.amount': { $ne: null }, 'allowance.paidAt': { $ne: null } };
  let filter;
  if (query.status === 'due') filter = due;
  else if (query.status === 'paid') filter = paid;
  else filter = { $or: [due, paid] };

  const pageNum = Math.max(1, parseInt(query.page) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(query.limit) || 50));
  const [requests, total] = await Promise.all([
    leaveRepository.getAllRequests(filter, { skip: (pageNum - 1) * limitNum, limit: limitNum }),
    leaveRepository.countRequests(filter),
  ]);
  return { data: requests, total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) };
};

// People an employee can name as supervisor or reliever.
exports.listColleagues = async (currentUser) => {
  const people = await leaveRepository.listColleagues(currentUser.userId);
  return { data: people };
};

// Admin or HR sets (or clears, with null) a user's staff category. Their current-year
// entitlements follow immediately, except any an admin has overridden.
exports.setCategory = async (currentUser, targetUserId, category) => {
  if (!canManageRecords(currentUser)) throw new Error('FORBIDDEN');
  if (category !== null && !LEAVE_CATEGORIES.includes(category)) throw new Error('INVALID_CATEGORY');

  const user = await leaveRepository.setUserCategory(targetUserId, category);
  if (!user) throw new Error('USER_NOT_FOUND');

  const balance = await leaveRepository.getOrCreateBalance(targetUserId, new Date().getFullYear());
  return { data: { user, balance: { ...balance.toObject({ virtuals: true }), leaveCategory: category } } };
};

exports.getPolicy = async () => {
  const policy = await leaveRepository.getPolicy();
  return { data: policy };
};

exports.updatePolicy = async (currentUser, updates) => {
  if (!canManageRecords(currentUser)) throw new Error('FORBIDDEN');
  const policy = await leaveRepository.updatePolicy(updates);
  return { data: policy };
};

// Admin or HR override of one user's entitlement for one leave type this year.
// With `reset`, the override is dropped and the type goes back to the policy/category value.
exports.updateEntitlement = async (currentUser, targetUserId, leaveType, entitlement, { reset = false } = {}) => {
  if (!canManageRecords(currentUser)) throw new Error('FORBIDDEN');

  const user = await User.findById(targetUserId);
  if (!user) throw new Error('USER_NOT_FOUND');

  const year = new Date().getFullYear();
  await leaveRepository.getOrCreateBalance(targetUserId, year);
  const updated = reset
    ? await leaveRepository.clearOverride(targetUserId, year, leaveType)
    : await leaveRepository.setEntitlement(targetUserId, year, leaveType, entitlement);

  return { data: updated };
};

exports.exportRequests = async (currentUser, query = {}) => {
  if (!canManageRecords(currentUser)) throw new Error('FORBIDDEN');

  // Reuse the same filter logic as getRequests
  const filter = {};
  const { status, leaveType, userId, startDate, endDate, employee } = query;
  if (userId)    filter.user      = userId;
  if (status)    filter.status    = status;
  if (leaveType) filter.leaveType = leaveType;
  if (startDate || endDate) {
    filter.startDate = {};
    if (startDate) filter.startDate.$gte = new Date(startDate);
    if (endDate)   filter.startDate.$lte = new Date(endDate);
  }

  let requests = await leaveRepository.getAllRequests(filter);

  // employee name filter (case-insensitive substring)
  if (employee) {
    const q = employee.toLowerCase();
    requests = requests.filter(r =>
      (r.user?.name || r.user?.username || '').toLowerCase().includes(q)
    );
  }

  const workbook  = new ExcelJS.Workbook();
  workbook.creator = 'Leave Management System';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Leave Requests', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  sheet.columns = [
    { header: 'Employee',      key: 'employee',     width: 25 },
    { header: 'Email',         key: 'email',        width: 30 },
    { header: 'Department',    key: 'department',   width: 20 },
    { header: 'Leave Type',    key: 'leaveType',    width: 15 },
    { header: 'Start Date',    key: 'startDate',    width: 14 },
    { header: 'End Date',      key: 'endDate',      width: 14 },
    { header: 'Days',          key: 'days',         width: 8  },
    { header: 'Reason',        key: 'reason',       width: 40 },
    { header: 'Status',        key: 'status',       width: 12 },
    { header: 'Submitted',     key: 'submitted',    width: 14 },
    { header: 'Admin Comment', key: 'adminComment', width: 35 },
  ];

  // Style header row
  const headerRow = sheet.getRow(1);
  headerRow.font      = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill      = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1D4ED8' } };
  headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
  headerRow.height    = 20;

  const STATUS_COLORS = {
    Approved:  'FFD1FAE5',
    Rejected:  'FFFEE2E2',
    Pending:   'FFFEF9C3',
    Cancelled: 'FFF3F4F6',
  };

  const fmtDate = d => d ? new Date(d).toLocaleDateString('en-GB') : '';

  requests.forEach(r => {
    const row = sheet.addRow({
      employee:     r.user?.name || r.user?.username || '—',
      email:        r.user?.email || '—',
      department:   r.user?.Department || '—',
      leaveType:    r.leaveType,
      startDate:    fmtDate(r.startDate),
      endDate:      fmtDate(r.endDate),
      days:         r.daysRequested,
      reason:       r.reason,
      status:       r.status,
      submitted:    fmtDate(r.createdAt),
      adminComment: r.adminComment || '',
    });

    // Colour-code the status cell
    const fill = STATUS_COLORS[r.status];
    if (fill) {
      row.getCell('status').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
    }
    row.getCell('status').font      = { bold: true };
    row.getCell('status').alignment = { horizontal: 'center' };
  });

  // Auto-border all data rows
  sheet.eachRow((row, rowNum) => {
    if (rowNum === 1) return;
    row.eachCell(cell => {
      cell.border = {
        top:    { style: 'thin', color: { argb: 'FFE5E7EB' } },
        bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
        left:   { style: 'thin', color: { argb: 'FFE5E7EB' } },
        right:  { style: 'thin', color: { argb: 'FFE5E7EB' } },
      };
    });
  });

  return workbook;
};

// Admins and HR keep the leave records: they may file leave for others and key in paper forms.
exports.canManageRecords = canManageRecords;

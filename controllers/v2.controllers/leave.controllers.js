const leaveService = require('../../services/leave.service');
const { LeaveValidator } = require('../../services/validation/LeaveValidator');
const { LEAVE_TYPES, LEAVE_CATEGORIES } = require('../../constants/leave.constants');

const validator = new LeaveValidator();

const ERROR_MAP = {
  USER_NOT_FOUND: [404, 'User not found'],
  EMPLOYEE_ID_TAKEN: [409, 'That employee ID is already used by someone else'],
  NOT_FOUND: [404, 'Leave request not found'],
  FORBIDDEN: [403, 'Access denied'],
  INSUFFICIENT_BALANCE: [400, 'Insufficient leave balance for the requested period'],
  EXCEEDS_POLICY: [400, 'Requested days exceed your entitlement for this leave type'],
  CATEGORY_NOT_SET: [400, "Your leave category hasn't been set. Please contact HR before requesting annual leave."],
  INVALID_CATEGORY: [400, `Category must be one of: ${LEAVE_CATEGORIES.join(', ')}, or null`],
  INVALID_DATE_RANGE: [400, 'Date range produces zero working days'],
  NOT_PENDING: [400, 'Request is not in Pending status'],
  CANNOT_CANCEL: [400, 'Only pending requests can be cancelled'],
  OWN_REQUEST: [403, 'You cannot approve or disapprove your own leave request'],
  SUPERVISOR_NOT_FOUND: [400, 'The supervisor you picked was not found'],
  SUPERVISOR_NOT_ELIGIBLE: [400, 'Your supervisor must be a manager, a supervisor or an admin'],
  RELIEVER_NOT_FOUND: [400, 'The reliever you picked was not found'],
  OWN_ALLOWANCE: [403, "You can't enter or pay your own leave allowance"],
  ALLOWANCE_NOT_ANNUAL: [400, 'Leave allowance is only paid with Annual leave'],
  ALLOWANCE_NOT_APPROVED: [400, 'Leave allowance can only be handled once the leave is fully approved'],
  ALLOWANCE_ALREADY_GIVEN: [409, "This employee's leave allowance for the year is already on another leave"],
  ALLOWANCE_ALREADY_PAID: [409, 'This leave allowance has already been paid'],
  ALLOWANCE_NOT_SET: [400, 'HR has not entered the leave allowance due yet'],
  ALLOWANCE_CHANGED: [409, 'The leave allowance changed while you were working on it. Refresh and try again'],
};

function handleError(res, error, context) {
  const mapped = ERROR_MAP[error.message];
  if (mapped) {
    const body = { success: false, message: mapped[1] };
    if (error.detail) body.detail = error.detail;
    return res.status(mapped[0]).json(body);
  }
  console.error(`leave.controller ${context}:`, error);
  return res.status(500).json({ success: false, message: 'Server error' });
}

exports.createRequest = async (req, res) => {
  try {
    // Admins and HR may file for someone else (e.g. staff without an app login) and key in
    // paper forms already signed by supervisor, HOD and MD (paperForm: true).
    const applicantId = req.body.applicantId || req.user.userId;
    const forSomeoneElse = String(applicantId) !== String(req.user.userId);
    const paperForm = req.body.paperForm === true || req.body.paperForm === 'true';
    if ((forSomeoneElse || paperForm) && !leaveService.canManageRecords(req.user)) {
      return handleError(res, new Error('FORBIDDEN'), 'createRequest');
    }
    if (forSomeoneElse && !require('mongoose').isValidObjectId(applicantId)) {
      return res.status(400).json({ success: false, errors: ['Employee is not valid'] });
    }

    const validation = validator.validateRequest({ ...req.body, applicantId });
    if (!validation.isValid) {
      return res.status(400).json({ success: false, errors: validation.errors });
    }
    const result = await leaveService.createRequest(applicantId, req.body, {
      enteredBy: forSomeoneElse || paperForm ? req.user.userId : null,
      paperForm,
    });
    return res.status(201).json({ success: true, data: await leaveService.withApprovers(result.data) });
  } catch (error) {
    return handleError(res, error, 'createRequest');
  }
};

exports.getRequests = async (req, res) => {
  try {
    const result = await leaveService.getRequests(req.user, req.query);
    return res.status(200).json({ success: true, data: await leaveService.withApprovers(result.data) });
  } catch (error) {
    return handleError(res, error, 'getRequests');
  }
};

exports.getRequestById = async (req, res) => {
  try {
    const result = await leaveService.getRequestById(req.user, req.params.id);
    return res.status(200).json({ success: true, data: await leaveService.withApprovers(result.data) });
  } catch (error) {
    return handleError(res, error, 'getRequestById');
  }
};

exports.approveRequest = async (req, res) => {
  try {
    const result = await leaveService.approveRequest(
      req.user,
      req.params.id,
      req.body.adminComment
    );
    return res.status(200).json({ success: true, data: await leaveService.withApprovers(result.data) });
  } catch (error) {
    return handleError(res, error, 'approveRequest');
  }
};

exports.rejectRequest = async (req, res) => {
  try {
    const result = await leaveService.rejectRequest(
      req.user,
      req.params.id,
      req.body.adminComment
    );
    return res.status(200).json({ success: true, data: await leaveService.withApprovers(result.data) });
  } catch (error) {
    return handleError(res, error, 'rejectRequest');
  }
};

exports.exportRequests = async (req, res) => {
  try {
    const workbook = await leaveService.exportRequests(req.user, req.query);
    const filename = `leave_requests_${new Date().toISOString().slice(0, 10)}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return handleError(res, error, 'exportRequests');
  }
};

exports.cancelRequest = async (req, res) => {
  try {
    const result = await leaveService.cancelRequest(req.user, req.params.id);
    return res.status(200).json({ success: true, data: result.data });
  } catch (error) {
    return handleError(res, error, 'cancelRequest');
  }
};

exports.deleteRequest = async (req, res) => {
  try {
    await leaveService.deleteRequest(req.user, req.params.id);
    return res.status(200).json({ success: true });
  } catch (error) {
    return handleError(res, error, 'deleteRequest');
  }
};

exports.getBalance = async (req, res) => {
  try {
    const result = await leaveService.getBalance(req.user, req.params.userId);
    return res.status(200).json({ success: true, data: result.data });
  } catch (error) {
    return handleError(res, error, 'getBalance');
  }
};

exports.getPolicy = async (req, res) => {
  try {
    const result = await leaveService.getPolicy();
    return res.status(200).json({ success: true, data: result.data });
  } catch (error) {
    return handleError(res, error, 'getPolicy');
  }
};

exports.updatePolicy = async (req, res) => {
  try {
    // Annual is set per category (AnnualByCategory); every other type is one number.
    const parseDays = (key, raw) => {
      const val = Number(raw);
      if (raw === null || raw === '' || !Number.isInteger(val) || val < 0) {
        throw Object.assign(new Error('BAD_POLICY_VALUE'), { key });
      }
      return val;
    };
    const updates = {};
    try {
      for (const key of LEAVE_TYPES.filter((t) => t !== 'Annual')) {
        if (req.body[key] !== undefined) updates[key] = parseDays(key, req.body[key]);
      }
      const byCategory = req.body.AnnualByCategory;
      if (byCategory !== undefined) {
        if (!byCategory || typeof byCategory !== 'object') {
          throw Object.assign(new Error('BAD_POLICY_VALUE'), { key: 'AnnualByCategory' });
        }
        updates.AnnualByCategory = {};
        for (const category of LEAVE_CATEGORIES) {
          if (byCategory[category] !== undefined) {
            updates.AnnualByCategory[category] = parseDays(`Annual (${category})`, byCategory[category]);
          }
        }
        if (Object.keys(updates.AnnualByCategory).length === 0) delete updates.AnnualByCategory;
      }
    } catch (err) {
      if (err.message !== 'BAD_POLICY_VALUE') throw err;
      return res.status(400).json({ success: false, message: `${err.key} must be a whole number of days, 0 or more` });
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, message: 'No valid leave type values provided' });
    }
    const result = await leaveService.updatePolicy(req.user, updates);
    return res.status(200).json({ success: true, data: result.data });
  } catch (error) {
    return handleError(res, error, 'updatePolicy');
  }
};

exports.updateEntitlement = async (req, res) => {
  try {
    const validation = validator.validateEntitlementUpdate(req.body);
    if (!validation.isValid) {
      return res.status(400).json({ success: false, errors: validation.errors });
    }
    const { leaveType, entitlement, reset, carriedOver } = req.body;
    if (carriedOver !== undefined) {
      const carried = await leaveService.setCarriedOver(req.user, req.params.userId, leaveType, carriedOver);
      return res.status(200).json({ success: true, data: carried.data });
    }
    const result = await leaveService.updateEntitlement(
      req.user,
      req.params.userId,
      leaveType,
      entitlement,
      { reset: reset === true }
    );
    return res.status(200).json({ success: true, data: result.data });
  } catch (error) {
    return handleError(res, error, 'updateEntitlement');
  }
};

exports.setCategory = async (req, res) => {
  try {
    if (!('category' in (req.body || {}))) {
      return res.status(400).json({ success: false, message: 'category is required (use null to clear it)' });
    }
    const result = await leaveService.setCategory(req.user, req.params.userId, req.body.category);
    return res.status(200).json({ success: true, data: result.data });
  } catch (error) {
    if (error.name === 'CastError') return res.status(404).json({ success: false, message: 'User not found' });
    return handleError(res, error, 'setCategory');
  }
};

exports.updateEmployeeDetails = async (req, res) => {
  try {
    const validation = validator.validateEmployeeDetails(req.body || {});
    if (!validation.isValid) {
      return res.status(400).json({ success: false, errors: validation.errors });
    }
    const result = await leaveService.updateEmployeeDetails(req.user, req.params.userId, validation.fields);
    return res.status(200).json({ success: true, data: result.data });
  } catch (error) {
    if (error.name === 'CastError') return res.status(404).json({ success: false, message: 'User not found' });
    return handleError(res, error, 'updateEmployeeDetails');
  }
};

// ── Leave allowance (Finance section of LF 01) ───────────────────────────────
exports.setAllowanceDue = async (req, res) => {
  try {
    const validation = validator.validateAllowanceAmount(req.body);
    if (!validation.isValid) return res.status(400).json({ success: false, errors: validation.errors });
    const result = await leaveService.setAllowanceDue(req.user, req.params.id, validation.amount);
    return res.status(200).json({ success: true, data: result.data });
  } catch (error) {
    if (error.name === 'CastError') return res.status(404).json({ success: false, message: 'Leave request not found' });
    return handleError(res, error, 'setAllowanceDue');
  }
};

exports.markAllowancePaid = async (req, res) => {
  try {
    const validation = validator.validatePaymentReference(req.body);
    if (!validation.isValid) return res.status(400).json({ success: false, errors: validation.errors });
    const result = await leaveService.markAllowancePaid(req.user, req.params.id, validation.reference);
    return res.status(200).json({ success: true, data: result.data });
  } catch (error) {
    if (error.name === 'CastError') return res.status(404).json({ success: false, message: 'Leave request not found' });
    return handleError(res, error, 'markAllowancePaid');
  }
};

exports.listAllowances = async (req, res) => {
  try {
    const result = await leaveService.listAllowances(req.user, req.query);
    const { data, ...pageInfo } = result;
    return res.status(200).json({ success: true, data, ...pageInfo });
  } catch (error) {
    return handleError(res, error, 'listAllowances');
  }
};

exports.listColleagues = async (req, res) => {
  try {
    const result = await leaveService.listColleagues(req.user);
    return res.status(200).json({ success: true, data: result.data });
  } catch (error) {
    return handleError(res, error, 'listColleagues');
  }
};

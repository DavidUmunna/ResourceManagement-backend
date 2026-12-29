const BaseValidator = require('./BaseValidator');
const { LEAVE_TYPES, MAX_ALLOWANCE_AMOUNT } = require('../../constants/leave.constants');

// Retired types (e.g. 'Emergency', now 'Casual') are deliberately not accepted for new requests.
const VALID_LEAVE_TYPES = LEAVE_TYPES;

class LeaveValidator extends BaseValidator {
  validateRequest(data) {
    const errors = [];

    if (!data.leaveType || !VALID_LEAVE_TYPES.includes(data.leaveType)) {
      errors.push(`Invalid leave type. Must be one of: ${VALID_LEAVE_TYPES.join(', ')}`);
    }

    const startErr = this.validateRequired(data.startDate, 'Start date');
    if (startErr) errors.push(startErr);

    const endErr = this.validateRequired(data.endDate, 'End date');
    if (endErr) errors.push(endErr);

    const reasonErr = this.validateRequired(data.reason, 'Reason');
    if (reasonErr) errors.push(reasonErr);
    else {
      const reasonMinErr = this.validateMinLength(data.reason, 10, 'Reason');
      if (reasonMinErr) errors.push(reasonMinErr);
      const reasonMaxErr = this.validateMaxLength(data.reason, 500, 'Reason');
      if (reasonMaxErr) errors.push(reasonMaxErr);
    }

    // Form LF 01: optional supervisor (first approver; none = straight to the head of department),
    // optional reliever, address while away, declaration
    const isId = (v) => typeof v === 'string' && /^[a-f\d]{24}$/i.test(v);
    if (!data.supervisor) { /* no supervisor named */ }
    else if (!isId(data.supervisor)) errors.push('Supervisor is not valid');
    else if (data.applicantId && data.supervisor === String(data.applicantId)) {
      errors.push('You cannot be your own supervisor');
    }
    if (data.reliever) {
      if (!isId(data.reliever)) errors.push('Reliever is not valid');
      else if (data.applicantId && data.reliever === String(data.applicantId)) {
        errors.push('You cannot be your own reliever');
      }
    }
    const addressErr = this.validateRequired(data.leaveAddress, 'Address while on leave');
    if (addressErr) errors.push(addressErr);
    else {
      const addressMaxErr = this.validateMaxLength(data.leaveAddress, 300, 'Address while on leave');
      if (addressMaxErr) errors.push(addressMaxErr);
    }
    if (data.declaration !== true) {
      errors.push('You must confirm the declaration to apply');
    }

    if (data.startDate && data.endDate) {
      const start = new Date(data.startDate);
      const end = new Date(data.endDate);
      if (isNaN(start.getTime())) {
        errors.push('Start date is not a valid date');
      } else if (isNaN(end.getTime())) {
        errors.push('End date is not a valid date');
      } else if (end < start) {
        errors.push('End date must be on or after start date');
      } else {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (start < today) errors.push('Start date cannot be in the past');
      }
    }

    return { isValid: errors.length === 0, errors };
  }

  validateEntitlementUpdate(data) {
    const errors = [];

    if (!data.leaveType || !VALID_LEAVE_TYPES.includes(data.leaveType)) {
      errors.push(`Invalid leave type. Must be one of: ${VALID_LEAVE_TYPES.join(', ')}`);
    }

    // { leaveType, reset: true } drops an admin override instead of setting a number
    if (data.reset === true) return { isValid: errors.length === 0, errors };

    // { leaveType, carriedOver } records days brought forward from last year
    if (data.carriedOver !== undefined) {
      if (!Number.isInteger(data.carriedOver) || data.carriedOver < 0) {
        errors.push('Carried-over days must be a whole number, 0 or more');
      }
      return { isValid: errors.length === 0, errors };
    }

    if (data.entitlement === undefined || data.entitlement === null) {
      errors.push('Entitlement is required');
    } else if (typeof data.entitlement !== 'number' || !Number.isFinite(data.entitlement)) {
      errors.push('Entitlement must be a number');
    } else if (data.entitlement < 0) {
      errors.push('Entitlement must be 0 or greater');
    }

    return { isValid: errors.length === 0, errors };
  }

  validateEmployeeDetails(data) {
    const errors = [];
    const fields = {};
    if (data.employeeId !== undefined) {
      if (typeof data.employeeId !== 'string' || data.employeeId.length > 50) {
        errors.push('Employee ID must be text of at most 50 characters');
      } else if (!data.employeeId.trim()) {
        errors.push('Employee ID cannot be empty');
      } else fields.employeeId = data.employeeId.trim();
    }
    if (data.position !== undefined) {
      if (typeof data.position !== 'string' || data.position.length > 100) {
        errors.push('Position must be text of at most 100 characters');
      } else fields.position = data.position.trim();
    }
    if (data.joiningDate !== undefined) {
      if (data.joiningDate === null || data.joiningDate === '') fields.joiningDate = null;
      else if (isNaN(new Date(data.joiningDate).getTime())) errors.push('Date of joining is not a valid date');
      else fields.joiningDate = new Date(data.joiningDate);
    }
    if (!errors.length && !Object.keys(fields).length) errors.push('Nothing to update');
    return { isValid: errors.length === 0, errors, fields };
  }

  // HR's "Leave Allowance Due". null clears an amount that hasn't been paid yet.
  validateAllowanceAmount(data) {
    const { amount } = data || {};
    if (amount === null) return { isValid: true, errors: [], amount: null };
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      return { isValid: false, errors: ['Allowance amount must be a number greater than 0'] };
    }
    if (amount > MAX_ALLOWANCE_AMOUNT) {
      return { isValid: false, errors: [`Allowance amount can't be more than ${MAX_ALLOWANCE_AMOUNT.toLocaleString('en-NG')}`] };
    }
    if (Math.round(amount * 100) !== amount * 100) {
      return { isValid: false, errors: ['Allowance amount can have at most 2 decimal places (kobo)'] };
    }
    return { isValid: true, errors: [], amount };
  }

  // Finance's payment reference (voucher / transfer number); optional
  validatePaymentReference(data) {
    const { reference = '' } = data || {};
    if (typeof reference !== 'string' || reference.trim().length > 100) {
      return { isValid: false, errors: ['Payment reference must be text of at most 100 characters'] };
    }
    return { isValid: true, errors: [], reference: reference.trim() };
  }
}

module.exports = { LeaveValidator };

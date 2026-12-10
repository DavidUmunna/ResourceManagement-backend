const { Schema, model } = require('mongoose');
const {
  LEAVE_CATEGORIES,
  DEFAULT_ANNUAL_BY_CATEGORY,
  DEFAULT_FLAT_ENTITLEMENTS,
} = require('../constants/leave.constants');

const days = (def) => ({ type: Number, default: def, min: 0 });

// Single-document collection — one policy record for the whole organisation.
// Defaults come from the HR staff sheet (see leave.constants.js), so the system is correct
// before anyone configures it. All values are working days.
//
// Annual leave depends on the staff category; every other type is the same for everyone.
// (Older documents have a flat `Annual` number; it's no longer read.)
const LeavePolicySchema = new Schema(
  {
    AnnualByCategory: Object.fromEntries(
      LEAVE_CATEGORIES.map((c) => [c, days(DEFAULT_ANNUAL_BY_CATEGORY[c])])
    ),
    ...Object.fromEntries(
      Object.entries(DEFAULT_FLAT_ENTITLEMENTS).map(([type, def]) => [type, days(def)])
    ),
  },
  { timestamps: true }
);

module.exports = model('LeavePolicy', LeavePolicySchema);

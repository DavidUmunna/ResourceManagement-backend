const { Schema, model } = require('mongoose');
const { LEAVE_TYPES } = require('../constants/leave.constants');

// entitlement: working days allowed this year. Kept in step with the leave policy and the
//              user's category by leaveRepository.getOrCreateBalance, unless `override` is set.
// override:    true when an admin set this user's entitlement by hand; policy/category
//              changes then leave it alone until the admin resets it.
// carriedOver: unused days brought from the previous leave year ("Accrued Days from Previous
//              Leave Year" on form LF 01). Entered by HR; only used for Annual. Added on top
//              of the entitlement and never touched by policy/category syncing.
const leaveTypeBlock = () => ({
  entitlement: { type: Number, default: 0, min: 0 },
  taken: { type: Number, default: 0, min: 0 },
  override: { type: Boolean, default: false },
  carriedOver: { type: Number, default: 0, min: 0 },
});

const LeaveBalanceSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'user', required: true },
    year: { type: Number, required: true },
    ...Object.fromEntries(LEAVE_TYPES.map((t) => [t, leaveTypeBlock()])),
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

LeaveBalanceSchema.index({ user: 1, year: 1 }, { unique: true });

// Computes balance (entitlement - taken) for each type without storing it
LeaveBalanceSchema.virtual('summary').get(function () {
  return LEAVE_TYPES.reduce((acc, type) => {
    const carriedOver = this[type].carriedOver || 0;
    acc[type] = {
      entitlement: this[type].entitlement,
      carriedOver,
      available: this[type].entitlement + carriedOver,
      taken: this[type].taken,
      balance: this[type].entitlement + carriedOver - this[type].taken,
      override: this[type].override,
    };
    return acc;
  }, {});
});

module.exports = model('LeaveBalance', LeaveBalanceSchema);

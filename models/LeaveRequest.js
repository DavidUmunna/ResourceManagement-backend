const { Schema, model } = require('mongoose');
const {
  LEAVE_TYPES,
  LEGACY_LEAVE_TYPES,
  LeaveStatus,
  APPROVAL_STAGES,
  ApprovalDecision,
} = require('../constants/leave.constants');

// One signature on the paper form (LF 01): who decided, at which step, and when.
const ApprovalSchema = new Schema(
  {
    stage: { type: String, enum: APPROVAL_STAGES, required: true },
    decision: { type: String, enum: Object.values(ApprovalDecision), required: true },
    by: { type: Schema.Types.ObjectId, ref: 'user', default: null },
    byName: { type: String, default: '' },
    // An admin signing a step that belongs to someone else (e.g. no head of department set)
    onBehalf: { type: Boolean, default: false },
    comment: { type: String, default: '' },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const LeaveRequestSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'user', required: true },
    // Legacy types stay valid so old records can still be updated (approved, cancelled);
    // LeaveValidator stops new requests from using them.
    leaveType: { type: String, enum: [...LEAVE_TYPES, ...LEGACY_LEAVE_TYPES], required: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    daysRequested: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true, trim: true },
    status: {
      type: String,
      enum: Object.values(LeaveStatus),
      default: LeaveStatus.PENDING,
    },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'user', default: null },
    approvedAt: { type: Date, default: null },
    adminComment: { type: String, default: '' },

    // ── Paper form LF 01 ───────────────────────────────────────────────────
    supervisor: { type: Schema.Types.ObjectId, ref: 'user', default: null },
    reliever: { type: Schema.Types.ObjectId, ref: 'user', default: null },
    leaveAddress: { type: String, trim: true, default: '' },
    // "I wish to apply for leave in accordance to Halden Condition of Employment"
    declaredAt: { type: Date, default: null },
    // Planned leave given less than 2 weeks' notice (flag for approvers; not a block)
    shortNotice: { type: Boolean, default: false },
    // Filed by an admin/HR for someone else (e.g. staff without an app login); null = self
    enteredBy: { type: Schema.Types.ObjectId, ref: 'user', default: null },
    // A paper LF 01 form already signed by supervisor/HOD/MD, keyed in for HR to confirm
    paperForm: { type: Boolean, default: false },
    // Paper form for more days than the allowance left: recorded anyway, flagged for HR
    overAllowance: { type: Boolean, default: false },
    // Figures shown on the form at the moment it was submitted
    snapshot: {
      entitlement: { type: Number, default: null },
      carriedOver: { type: Number, default: null },
      taken: { type: Number, default: null },
      pending: { type: Number, default: null },
    },

    // Step waiting for a decision while Pending; null once decided.
    // Requests from before the approval chain have no stage and are treated as waiting for HR.
    stage: { type: String, enum: [...APPROVAL_STAGES, null], default: null },
    approvals: { type: [ApprovalSchema], default: [] },

    // Filled in by HR on final approval ("For Human Resources Department only")
    hrConfirmation: {
      confirmedBalance: { type: Number, default: null }, // days left after this leave
      resumptionDate: { type: Date, default: null },
    },

    // Finance section ("Leave Allowance Due" by HR, "Leave Allowance Paid" by Finance).
    // Only on an approved Annual leave, and only one per employee per year.
    allowance: {
      amount: { type: Number, default: null, min: 0 }, // naira; null = not entered
      setBy: { type: Schema.Types.ObjectId, ref: 'user', default: null },
      setByName: { type: String, default: '' },
      setAt: { type: Date, default: null },
      paidAt: { type: Date, default: null }, // null = not paid yet
      paidBy: { type: Schema.Types.ObjectId, ref: 'user', default: null },
      paidByName: { type: String, default: '' },
      paidOnBehalf: { type: Boolean, default: false }, // an admin recorded it for Finance
      reference: { type: String, trim: true, default: '' }, // payment / voucher reference
    },
  },
  { timestamps: true }
);

LeaveRequestSchema.index({ status: 1, stage: 1 });
LeaveRequestSchema.index({ supervisor: 1, status: 1 });
LeaveRequestSchema.index({ user: 1, 'allowance.amount': 1 });

module.exports = model('LeaveRequest', LeaveRequestSchema);

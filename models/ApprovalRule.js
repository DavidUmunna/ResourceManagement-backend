'use strict';

// Who approves purchase requests, set by global admins on the Approval settings page.
//   key = a department (e.g. "IT")         -> that department's Level 1 approvers
//   key = LEVEL2_KEY                       -> company-wide Level 2 reviewers (every department)
// A department without a rule keeps the original role-based routing (services/approverRouting.service.js).

const { Schema, model } = require('mongoose');

const LEVEL2_KEY = '__company_level2__';
const HISTORY_LIMIT = 50;

const ApprovalRuleSchema = new Schema({
  key: { type: String, required: true, unique: true, trim: true },
  approvers: [{ type: Schema.Types.ObjectId, ref: 'user' }],
  // Departments only: extra steps after Level 2, in order (Levels 3-6, at most MAX_EXTRA_STEPS).
  // One approval from anyone in a step completes it. Empty for rules saved before steps existed.
  extraSteps: {
    type: [{
      _id: false,
      approvers: [{ type: Schema.Types.ObjectId, ref: 'user' }],
    }],
    default: [],
  },
  // Requests raised by someone with requesterRole never go to approvers with approverRole
  // (e.g. a Facility Manager doesn't approve a Waste Management Manager's request).
  exceptions: [{
    _id: false,
    requesterRole: { type: String, required: true },
    approverRole: { type: String, required: true },
  }],
  // Who changed the rule and how (newest last, capped at HISTORY_LIMIT)
  history: [{
    _id: false,
    at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: 'user' },
    byName: String,
    change: String,
  }],
}, { timestamps: true });

module.exports = model('ApprovalRule', ApprovalRuleSchema);
module.exports.LEVEL2_KEY = LEVEL2_KEY;
module.exports.HISTORY_LIMIT = HISTORY_LIMIT;

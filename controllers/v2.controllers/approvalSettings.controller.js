'use strict';

// HTTP layer for the Approval settings page. The rules live in services/approvalSettings.service.js.

const settings = require('../../services/approvalSettings.service');

// Turns a service error (with .status) into a response; anything else is a 500.
const handle = (fn) => async (req, res) => {
  try {
    res.status(200).json({ success: true, data: await fn(req) });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message, ...(err.details && { details: err.details }) });
    }
    console.error('Approval settings error:', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

const actor = (req) => ({ userId: req.user.userId, name: req.user.name, email: req.user.email });

exports.getSettings = handle(() => settings.getSettings());
exports.eligibleApprovers = handle((req) => settings.eligibleApprovers(req.query.search));
exports.preview = handle((req) => settings.preview(req.params.department, req.query.requesterId));
exports.saveDepartmentRule = handle((req) => settings.saveDepartmentRule(req.params.department, req.body || {}, actor(req)));
exports.removeDepartmentRule = handle((req) => settings.removeRule(req.params.department));
exports.saveLevel2 = handle((req) => settings.saveLevel2(req.body || {}, actor(req)));
exports.removeLevel2 = handle(() => settings.removeRule(settings.LEVEL2_KEY));
exports.importCurrentSetup = handle((req) => settings.importCurrentSetup(actor(req)));
exports.approvers = handle(() => settings.approversOverview());
exports.reassign = handle((req) => settings.reassignPending(req.params.userId, (req.body || {}).toUserId));

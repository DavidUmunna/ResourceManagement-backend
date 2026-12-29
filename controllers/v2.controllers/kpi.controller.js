'use strict';

const kpiService = require('../../services/kpi.service');
const mongoose   = require('mongoose');

const ERROR_MAP = {
  FORBIDDEN:        [403, 'Access denied'],
  NOT_FOUND:        [404, 'Not found'],
  MISSING_FIELDS:   [400, 'name, startDate and endDate are required'],
  METRICS_REQUIRED: [400, 'metrics array is required and must not be empty'],
  ALREADY_CLOSED:   [409, 'This cycle is already closed'],
  CYCLE_CLOSED:     [409, 'This cycle is closed; appraisals can no longer be regenerated'],
  WRONG_STATE:      [409, 'Appraisal is not in the required state for this action'],
  INVALID_DATE_RANGE: [400, 'Dates must be valid and endDate must be on or after startDate'],
};

function handleError(res, err, ctx) {
  const mapped = ERROR_MAP[err.message];
  if (mapped) return res.status(mapped[0]).json({ success: false, message: mapped[1] });
  if (err.name === 'CastError' || err.name === 'ValidationError') {
    return res.status(400).json({ success: false, message: err.message });
  }
  console.error(`kpi.controller ${ctx}:`, err);
  return res.status(500).json({ success: false, message: 'Server error' });
}

function validId(res, id) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, message: 'Invalid id' });
    return false;
  }
  return true;
}

// ── Templates ─────────────────────────────────────────────────────────────────

exports.listTemplates = async (req, res) => {
  try {
    const data = await kpiService.listTemplates();
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'listTemplates'); }
};

exports.upsertTemplate = async (req, res) => {
  try {
    const data = await kpiService.upsertTemplate(req.user, req.params.role, req.body);
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'upsertTemplate'); }
};

// ── Cycles ────────────────────────────────────────────────────────────────────

exports.listCycles = async (req, res) => {
  try {
    const data = await kpiService.listCycles();
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'listCycles'); }
};

exports.createCycle = async (req, res) => {
  try {
    const data = await kpiService.createCycle(req.user, req.body);
    return res.status(201).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'createCycle'); }
};

exports.closeCycle = async (req, res) => {
  if (!validId(res, req.params.cycleId)) return;
  try {
    const data = await kpiService.closeCycle(req.user, req.params.cycleId);
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'closeCycle'); }
};

// ── Performance ───────────────────────────────────────────────────────────────

exports.getMyPerformance = async (req, res) => {
  try {
    const data = await kpiService.getPerformanceForUser(req.user, req.user.userId, req.query.cycle);
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'getMyPerformance'); }
};

exports.getUserPerformance = async (req, res) => {
  if (!validId(res, req.params.userId)) return;
  try {
    const data = await kpiService.getPerformanceForUser(req.user, req.params.userId, req.query.cycle);
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'getUserPerformance'); }
};

exports.getDeptPerformance = async (req, res) => {
  if (!validId(res, req.params.deptId)) return;
  try {
    const data = await kpiService.getDepartmentPerformance(req.user, req.params.deptId, req.query.cycle);
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'getDeptPerformance'); }
};

// ── Appraisals ────────────────────────────────────────────────────────────────

exports.listAppraisals = async (req, res) => {
  try {
    const data = await kpiService.listAppraisals(req.user, req.query.cycle);
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'listAppraisals'); }
};

exports.listMyAppraisals = async (req, res) => {
  const { cycle } = req.query;
  if (cycle && !validId(res, cycle)) return;
  try {
    const data = await kpiService.listMyAppraisals(req.user, cycle);
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'listMyAppraisals'); }
};

exports.generateAppraisals = async (req, res) => {
  if (!validId(res, req.params.cycleId)) return;
  try {
    const data = await kpiService.generateAppraisals(req.user, req.params.cycleId);
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'generateAppraisals'); }
};

exports.submitAppraisal = async (req, res) => {
  if (!validId(res, req.params.appraisalId)) return;
  try {
    const data = await kpiService.submitAppraisal(req.user, req.params.appraisalId, req.body);
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'submitAppraisal'); }
};

exports.acknowledgeAppraisal = async (req, res) => {
  if (!validId(res, req.params.appraisalId)) return;
  try {
    const data = await kpiService.acknowledgeAppraisal(req.user, req.params.appraisalId);
    return res.status(200).json({ success: true, data });
  } catch (err) { return handleError(res, err, 'acknowledgeAppraisal'); }
};

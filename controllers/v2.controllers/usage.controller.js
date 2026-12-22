'use strict';

// HTTP layer for the App Usage page. The report itself is built in services/usageReport.service.js.

const { getUsageReport } = require('../../services/usageReport.service');

// GET /api/v2/usage?days=30
exports.getReport = async (req, res) => {
  try {
    const data = await getUsageReport({ days: req.query.days ?? 30 });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('Usage report error:', err);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

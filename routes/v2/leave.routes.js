const express = require('express');
const auth = require('../../middlewares/check-auth');
const leaveController = require('../../controllers/v2.controllers/leave.controllers');

const router = express.Router();

// ── Leave Requests ──────────────────────────────────────────────────────────
// Any authenticated user can create a request or view their own
router.post('/requests', auth, leaveController.createRequest);
router.get('/requests', auth, leaveController.getRequests);
router.get('/requests/export', auth, leaveController.exportRequests);
router.get('/requests/:id', auth, leaveController.getRequestById);

// Sign / disapprove the request's current step (Supervisor -> HOD -> MD -> HR).
// The service checks the caller is that step's approver (or an admin acting on behalf).
router.put('/requests/:id/approve', auth, leaveController.approveRequest);
router.put('/requests/:id/reject', auth, leaveController.rejectRequest);
router.put('/requests/:id/cancel', auth, leaveController.cancelRequest); // Employee can cancel (only while Pending)

// Owner or admin can cancel; admins can cancel any status
router.delete('/requests/:id', auth, leaveController.cancelRequest);
// Admin only — permanently removes the record
router.delete('/requests/:id/hard', auth, leaveController.deleteRequest);

// ── Leave Policy (org-wide default entitlements) ────────────────────────────
// Any authenticated user can read the policy; only admins can change it
router.get('/policy', auth, leaveController.getPolicy);
router.put('/policy', auth, leaveController.updatePolicy);

// ── Leave Balances ───────────────────────────────────────────────────────────
// Any user can view their own balance; admin can view or update any user's
router.get('/balance', auth, leaveController.getBalance);
router.get('/balance/:userId', auth, leaveController.getBalance);
router.put('/balance/:userId', auth, leaveController.updateEntitlement);

// ── Staff category (Manager / Assistant Manager / Senior / Junior) ──────────
// Admin only; decides the user's annual leave entitlement
router.put('/category/:userId', auth, leaveController.setCategory);

// ── Form LF 01 ───────────────────────────────────────────────────────────────
// Names for the supervisor / reliever pickers
router.get('/colleagues', auth, leaveController.listColleagues);
// Admin or HR: staff ID, date of joining, position
router.put('/employee/:userId', auth, leaveController.updateEmployeeDetails);

// ── Leave allowance (Finance section of LF 01) ──────────────────────────────
// Finance (Accountant / Financial_manager), HR and admins: allowances due and paid
router.get('/allowances', auth, leaveController.listAllowances);
// HR or admin: "Leave Allowance Due" on an approved Annual leave (once a year per employee)
router.put('/requests/:id/allowance', auth, leaveController.setAllowanceDue);
// Finance or admin: "Leave Allowance Paid"
router.put('/requests/:id/allowance/paid', auth, leaveController.markAllowancePaid);

module.exports = router;

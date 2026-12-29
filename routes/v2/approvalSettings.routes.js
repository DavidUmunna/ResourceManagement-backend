'use strict';

// /api/v2/approval-settings — who approves purchase requests. Global admins only.

const express = require('express');
const auth = require('../../middlewares/check-auth');
const controller = require('../../controllers/v2.controllers/approvalSettings.controller');

const router = express.Router();

const requireGlobalAdmin = (req, res, next) => {
  if (req.user?.role !== 'global_admin') {
    return res.status(403).json({ success: false, message: 'Only global admins can manage approval settings' });
  }
  next();
};

router.use(auth, requireGlobalAdmin);

router.get('/', controller.getSettings);
router.get('/eligible-approvers', controller.eligibleApprovers);
router.post('/import', controller.importCurrentSetup);

router.put('/level2', controller.saveLevel2);
router.delete('/level2', controller.removeLevel2);

router.get('/departments/:department/preview', controller.preview);
router.put('/departments/:department', controller.saveDepartmentRule);
router.delete('/departments/:department', controller.removeDepartmentRule);

router.get('/approvers', controller.approvers);
router.post('/approvers/:userId/reassign', controller.reassign);

module.exports = router;

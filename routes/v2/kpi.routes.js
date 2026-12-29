'use strict';

const express = require('express');
const auth    = require('../../middlewares/check-auth');
const ctrl    = require('../../controllers/v2.controllers/kpi.controller');

const router = express.Router();

// KPI Templates (HR only write, all read)
router.get('/templates',               auth, ctrl.listTemplates);
router.put('/templates/:role',         auth, ctrl.upsertTemplate);

// Review Cycles
router.get('/cycles',                  auth, ctrl.listCycles);
router.post('/cycles',                 auth, ctrl.createCycle);
router.patch('/cycles/:cycleId/close', auth, ctrl.closeCycle);

// Performance data
router.get('/me',                      auth, ctrl.getMyPerformance);
router.get('/users/:userId',           auth, ctrl.getUserPerformance);
router.get('/departments/:deptId',     auth, ctrl.getDeptPerformance);

// Appraisals
router.get('/appraisals',                                   auth, ctrl.listAppraisals);
router.get('/appraisals/mine',                              auth, ctrl.listMyAppraisals);
router.post('/cycles/:cycleId/generate-appraisals',         auth, ctrl.generateAppraisals);
router.patch('/appraisals/:appraisalId/submit',             auth, ctrl.submitAppraisal);
router.patch('/appraisals/:appraisalId/acknowledge',        auth, ctrl.acknowledgeAppraisal);

module.exports = router;

'use strict';

const express = require('express');
const auth = require('../../middlewares/check-auth');
const ctrl = require('../../controllers/v2.controllers/task.controller');

const router = express.Router();

router.get('/queue',                               auth, ctrl.getQueue);

router.post('/',                                   auth, ctrl.createTask);
router.get('/',                                    auth, ctrl.getTasks);
router.get('/users/:userId',                       auth, ctrl.getUserTasks); // v1 user-history equivalent
router.get('/:id',                                 auth, ctrl.getTaskById);
router.patch('/:id',                               auth, ctrl.updateTask);
router.delete('/:id',                              auth, ctrl.deleteTask);
router.post('/:id/start',                          auth, ctrl.startTask);
router.post('/:id/submit',                         auth, ctrl.submitTask);
router.post('/:id/review',                         auth, ctrl.reviewTask);
router.post('/:id/cancel',                         auth, ctrl.cancelTask);

router.post('/:id/blockers',                       auth, ctrl.flagBlocker);
router.post('/:id/blockers/:blockerId/decision',   auth, ctrl.decideBlocker);
router.post('/:id/blockers/:blockerId/resolve',    auth, ctrl.resolveBlocker);

router.post('/:id/extension',                      auth, ctrl.requestExtension);
router.post('/:id/extension/decision',             auth, ctrl.decideExtension);

module.exports = router;

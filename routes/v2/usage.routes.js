'use strict';

// /api/v2/usage — how people use the app (sign-ins, last active, key actions). Global admins only.

const express = require('express');
const auth = require('../../middlewares/check-auth');
const controller = require('../../controllers/v2.controllers/usage.controller');

const router = express.Router();

const requireGlobalAdmin = (req, res, next) => {
  if (req.user?.role !== 'global_admin') {
    return res.status(403).json({ success: false, message: 'Only global admins can see app usage' });
  }
  next();
};

router.use(auth, requireGlobalAdmin);

router.get('/', controller.getReport);

module.exports = router;

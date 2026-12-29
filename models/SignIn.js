'use strict';

// One record per successful sign-in (routes/v1/admin_user.js /login), for the App Usage page.
// Deleted automatically after RETENTION_DAYS.

const { Schema, model } = require('mongoose');
const { RETENTION_DAYS } = require('../constants/usage.constants');

const SignInSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'user', required: true },
  at: { type: Date, default: Date.now, required: true },
});

SignInSchema.index({ at: 1 }, { expireAfterSeconds: RETENTION_DAYS * 24 * 60 * 60 });
SignInSchema.index({ user: 1, at: -1 });

module.exports = model('SignIn', SignInSchema);

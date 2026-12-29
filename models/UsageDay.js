'use strict';

// One record per person per day they used the app (any signed-in request), for the App Usage page:
// daily active users, each person's active days and last-active time.
// Written by services/usageTracking.service.js; deleted automatically RETENTION_DAYS after the day's last activity.

const { Schema, model } = require('mongoose');
const { RETENTION_DAYS } = require('../constants/usage.constants');

const UsageDaySchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'user', required: true },
  day: { type: String, required: true }, // 'YYYY-MM-DD' in Nigerian time (TIME_ZONE)
  firstSeenAt: { type: Date, required: true },
  lastSeenAt: { type: Date, required: true },
});

UsageDaySchema.index({ user: 1, day: 1 }, { unique: true });
UsageDaySchema.index({ day: 1 });
UsageDaySchema.index({ lastSeenAt: 1 }, { expireAfterSeconds: RETENTION_DAYS * 24 * 60 * 60 });

module.exports = model('UsageDay', UsageDaySchema);

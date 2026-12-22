'use strict';

// App usage tracking (sign-ins and last-active), shown to global admins on the App Usage page.

// Usage records delete themselves after this many days (TTL indexes on SignIn and UsageDay)
const RETENTION_DAYS = 90;

// Activity is written at most this often per person, so busy users don't add a write per request
const ACTIVITY_WRITE_INTERVAL_MS = 5 * 60 * 1000;

// Days are counted in Nigerian time, so "today" matches the office's day (Nigeria has no DST)
const TIME_ZONE = 'Africa/Lagos';

// Periods the report offers, in days
const REPORT_PERIODS = [7, 30, 90];

module.exports = { RETENTION_DAYS, ACTIVITY_WRITE_INTERVAL_MS, TIME_ZONE, REPORT_PERIODS };

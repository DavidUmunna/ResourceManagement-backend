'use strict';

// Records sign-ins and daily activity for the App Usage page (global admins).
// Nothing here may slow down or break a request: every function catches its own errors and
// resolves to false when it did not write.

const mongoose = require('mongoose');
const SignIn = require('../models/SignIn');
const UsageDay = require('../models/UsageDay');
const { ACTIVITY_WRITE_INTERVAL_MS, TIME_ZONE } = require('../constants/usage.constants');

// 'en-CA' formats as YYYY-MM-DD
const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/** The calendar day in Nigerian time, e.g. '2026-12-22' */
const dayOf = (date = new Date()) => dayFormatter.format(date);

// "userId:day" -> time of the last activity write in this process. Cleared when the day changes,
// so it never holds more than one entry per person.
const lastWrite = new Map();
let lastWriteDay = null;

const connected = () => mongoose.connection.readyState === 1;
const validId = (id) => Boolean(id) && mongoose.Types.ObjectId.isValid(String(id));

/**
 * Marks the person as active today. Writes at most once per ACTIVITY_WRITE_INTERVAL_MS per person
 * (unless force), so a busy user doesn't add a database write to every request.
 * Call without await from request handlers.
 *
 * @param {string|ObjectId} userId
 * @param {Date} [now]
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<boolean>} true when a write was made
 */
function recordActivity(userId, now = new Date(), { force = false } = {}) {
  if (!validId(userId) || !connected()) return Promise.resolve(false);

  const day = dayOf(now);
  if (day !== lastWriteDay) {
    lastWrite.clear();
    lastWriteDay = day;
  }
  const key = `${userId}:${day}`;
  if (!force && now.getTime() - (lastWrite.get(key) || 0) < ACTIVITY_WRITE_INTERVAL_MS) {
    return Promise.resolve(false);
  }
  lastWrite.set(key, now.getTime());

  return UsageDay.updateOne(
    { user: userId, day },
    { $setOnInsert: { firstSeenAt: now }, $max: { lastSeenAt: now } },
    { upsert: true }
  )
    .then(() => true)
    .catch((err) => {
      // Two first requests of the day racing to create the record: the other one won, which is fine
      if (err?.code === 11000) return false;
      lastWrite.delete(key); // try again on the person's next request
      // Quiet when the connection is closing (shutdown, end of a test run); log real failures
      if (connected()) console.error('Usage tracking: could not record activity:', err.message);
      return false;
    });
}

/**
 * Records a successful sign-in (and counts it as activity). Never throws.
 *
 * @param {string|ObjectId} userId
 * @param {Date} [now]
 * @returns {Promise<boolean>} true when the sign-in was recorded
 */
async function recordSignIn(userId, now = new Date()) {
  if (!validId(userId) || !connected()) return false;
  let saved = false;
  try {
    await SignIn.create({ user: userId, at: now });
    saved = true;
  } catch (err) {
    console.error('Usage tracking: could not record sign-in:', err.message);
  }
  await recordActivity(userId, now, { force: true });
  return saved;
}

// Tests only: forget which writes were made, so throttling starts fresh
const resetActivityThrottle = () => {
  lastWrite.clear();
  lastWriteDay = null;
};

module.exports = { recordActivity, recordSignIn, dayOf, resetActivityThrottle };

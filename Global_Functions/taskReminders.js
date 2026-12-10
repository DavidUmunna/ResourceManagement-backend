'use strict';

const cron = require('node-cron');
const Task = require('../models/tasks');
const { sendPushNotification } = require('./firebasePushNotification');
const { transporter } = require('../emailnotification/emailNotification');
const User = require('../models/users_');

const ONE_DAY_MS = 86400000;

async function pushTo(userId, title, body, data = {}) {
  try {
    const user = await User.findById(userId).select('NotificationToken').lean();
    if (user && user.NotificationToken) {
      await sendPushNotification(user.NotificationToken, title, body, data);
    }
  } catch (err) {
    console.error('[taskReminders] push failed:', err.message);
  }
}

async function emailTo(userId, subject, html) {
  try {
    const user = await User.findById(userId).select('email').lean();
    if (user && user.email) {
      await transporter.sendMail({ to: user.email, subject, html });
    }
  } catch (err) {
    console.error('[taskReminders] email failed:', err.message);
  }
}

async function runReminders() {
  const now            = new Date();
  const tomorrow       = new Date(now.getTime() + ONE_DAY_MS);
  const twoDaysAgo     = new Date(now.getTime() - 2 * ONE_DAY_MS);
  const reminderCutoff = new Date(now.getTime() - ONE_DAY_MS);

  try {
    // ── Overdue tasks ──────────────────────────────────────────────────────────
    const overdue = await Task.find({
      status:  { $in: ['Pending', 'In Progress'] },
      dueDate: { $lt: now },
      $or: [{ lastRemindedAt: null }, { lastRemindedAt: { $lt: reminderCutoff } }],
    }).select('title assignedTo createdBy dueDate lastRemindedAt').lean();

    for (const task of overdue) {
      const daysLate = Math.floor((now - new Date(task.dueDate)) / ONE_DAY_MS);
      const title = 'Task overdue';
      const body  = `${task.title} is ${daysLate} day(s) overdue`;
      const html  = `<p>Task <strong>${task.title}</strong> is <strong>${daysLate} day(s) overdue</strong>. Please complete or flag a blocker.</p>`;
      await Promise.allSettled([
        pushTo(task.assignedTo, title, body, { taskId: String(task._id) }),
        emailTo(task.assignedTo, title, html),
      ]);
      if (daysLate >= 3) {
        const escTitle = 'Escalation: task overdue 3+ days';
        const escBody  = `${task.title} is ${daysLate} days overdue`;
        const escHtml  = `<p>Task <strong>${task.title}</strong> assigned to a team member is <strong>${daysLate} days overdue</strong>.</p>`;
        await Promise.allSettled([
          pushTo(task.createdBy, escTitle, escBody, { taskId: String(task._id) }),
          emailTo(task.createdBy, escTitle, escHtml),
        ]);
      }
      await Task.updateOne({ _id: task._id }, { lastRemindedAt: now });
    }

    // ── Due tomorrow ──────────────────────────────────────────────────────────
    const dueSoon = await Task.find({
      status:  { $in: ['Pending', 'In Progress'] },
      dueDate: { $gte: now, $lte: tomorrow },
      $or: [{ lastRemindedAt: null }, { lastRemindedAt: { $lt: reminderCutoff } }],
    }).select('title assignedTo dueDate lastRemindedAt').lean();

    for (const task of dueSoon) {
      const title = 'Task due tomorrow';
      const body  = `${task.title} is due tomorrow`;
      const html  = `<p>Task <strong>${task.title}</strong> is due tomorrow. Please ensure it is on track.</p>`;
      await Promise.allSettled([
        pushTo(task.assignedTo, title, body, { taskId: String(task._id) }),
        emailTo(task.assignedTo, title, html),
      ]);
      await Task.updateOne({ _id: task._id }, { lastRemindedAt: now });
    }

    // ── Submitted tasks not reviewed in 2 days ────────────────────────────────
    const awaitingReview = await Task.find({
      status:      'Submitted',
      submittedAt: { $lt: twoDaysAgo },
      $or: [{ reviewLastRemindedAt: null }, { reviewLastRemindedAt: { $lt: reminderCutoff } }],
    }).select('title createdBy submittedAt reviewLastRemindedAt').lean();

    for (const task of awaitingReview) {
      const days  = Math.floor((now - new Date(task.submittedAt)) / ONE_DAY_MS);
      const title = 'Task awaiting review';
      const body  = `${task.title} has been waiting ${days} day(s) for review`;
      const html  = `<p>Task <strong>${task.title}</strong> was submitted ${days} day(s) ago and is still awaiting your review.</p>`;
      await Promise.allSettled([
        pushTo(task.createdBy, title, body, { taskId: String(task._id) }),
        emailTo(task.createdBy, title, html),
      ]);
      await Task.updateOne({ _id: task._id }, { reviewLastRemindedAt: now });
    }

    console.log(`[taskReminders] ran: ${overdue.length} overdue, ${dueSoon.length} due-soon, ${awaitingReview.length} awaiting-review`);
  } catch (err) {
    console.error('[taskReminders] job error:', err.message);
  }
}

// Run daily at 08:00. Avoid scheduling side effects when imported by tests.
if (process.env.NODE_ENV !== 'test') {
  cron.schedule('0 8 * * *', runReminders);
}

module.exports = { runReminders };

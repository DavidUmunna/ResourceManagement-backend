'use strict';

/**
 * Best-effort push + email notifications for task lifecycle events.
 * Never throws — all errors are logged and swallowed.
 */

const User = require('../models/users_');
const { sendPushNotification } = require('../Global_Functions/firebasePushNotification');
const { transporter } = require('../emailnotification/emailNotification');

async function pushTo(userId, title, body, data = {}) {
  try {
    const user = await User.findById(userId).select('NotificationToken').lean();
    if (user && user.NotificationToken) {
      await sendPushNotification(user.NotificationToken, title, body, data);
    }
  } catch (err) {
    console.error('[taskNotify] push failed:', err.message);
  }
}

async function emailTo(userId, subject, html) {
  try {
    const user = await User.findById(userId).select('email name').lean();
    if (user && user.email) {
      await transporter.sendMail({
        to:      user.email,
        subject,
        html,
      });
    }
  } catch (err) {
    console.error('[taskNotify] email failed:', err.message);
  }
}

async function notify(userId, title, body, subject, html, data = {}) {
  await Promise.allSettled([
    pushTo(userId, title, body, data),
    emailTo(userId, subject, html),
  ]);
}

// ── Event handlers ────────────────────────────────────────────────────────────

exports.onTaskCreated = async (task) => {
  const title = 'New task assigned';
  const body  = `You have been assigned: ${task.title}`;
  const html  = `<p>You have a new task: <strong>${task.title}</strong>. Due: ${task.dueDate ? new Date(task.dueDate).toDateString() : 'TBD'}.</p>`;
  await notify(task.assignedTo, title, body, title, html, { taskId: String(task._id) });
};

exports.onTaskStarted = async (task) => {
  const title = 'Task started';
  const body  = `${task.title} has been started`;
  const html  = `<p>Task <strong>${task.title}</strong> has been marked In Progress.</p>`;
  await notify(task.createdBy, title, body, title, html, { taskId: String(task._id) });
};

exports.onTaskSubmitted = async (task) => {
  const title = 'Task ready for review';
  const body  = `${task.title} has been submitted`;
  const html  = `<p>Task <strong>${task.title}</strong> has been submitted and awaits your review.</p>`;
  await notify(task.createdBy, title, body, title, html, { taskId: String(task._id) });
};

exports.onTaskAccepted = async (task) => {
  const score = task.score ? ` Score: ${Math.round(task.score.total)}` : '';
  const title = 'Task accepted';
  const body  = `${task.title} was accepted.${score}`;
  const html  = `<p>Your task <strong>${task.title}</strong> has been accepted.${score ? `<br>${score}` : ''}</p>`;
  await notify(task.assignedTo, title, body, title, html, { taskId: String(task._id) });
};

exports.onTaskReturned = async (task) => {
  const reason = (task.returns && task.returns.length)
    ? task.returns[task.returns.length - 1].reason
    : '';
  const title = 'Task returned for revision';
  const body  = `${task.title} was returned${reason ? ': ' + reason : ''}`;
  const html  = `<p>Your task <strong>${task.title}</strong> was returned for revision.${reason ? `<br>Reason: ${reason}` : ''}</p>`;
  await notify(task.assignedTo, title, body, title, html, { taskId: String(task._id) });
};

exports.onBlockerFlagged = async (task) => {
  const title = 'Blocker needs your attention';
  const body  = `${task.title} has an open blocker`;
  const html  = `<p>Task <strong>${task.title}</strong> has a blocker waiting for your decision.</p>`;
  await notify(task.createdBy, title, body, title, html, { taskId: String(task._id) });
};

exports.onExtensionRequested = async (task) => {
  const title = 'Extension request';
  const body  = `${task.title} — extension requested`;
  const html  = `<p>Task <strong>${task.title}</strong> has an extension request waiting for your approval.</p>`;
  await notify(task.createdBy, title, body, title, html, { taskId: String(task._id) });
};

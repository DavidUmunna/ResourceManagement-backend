'use strict';

// Emails for leave requests (form LF 01), sent from the company's Outlook mailbox:
//  - when a step is approved: the people who sign the request's next step;
//  - when HR enters, changes or clears a leave allowance: Finance (Accountant, Financial_manager),
//    who pay it and record the payment.
// Best-effort: nothing here throws, and the emails go out in the background, so an approval never
// waits on, or fails because of, the mail server.

const User = require('../models/users_');
const leaveRepository = require('../repositories/leave.repository');
const { sendMail, isConfigured } = require('./outlookMailer');
const {
  ApprovalStage,
  STAGE_LABELS,
  MD_ROLES,
  HR_ROLES,
  FINANCE_ROLES,
} = require('../constants/leave.constants');

const idOf = (v) => (v ? String(v._id || v) : '');

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

// Leave dates are calendar days stored at UTC midnight
const fmtDay = (d) =>
  new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const naira = (n) => new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' }).format(n);
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'there';

/** A tab of the app's Leave page, or '' when the app's address (FRONTEND_BASED_URL) isn't set */
function leaveLink(tab) {
  const base = String(process.env.FRONTEND_BASED_URL || '').trim().replace(/\/+$/, '');
  return base ? `${base}/admin/leave?tab=${tab}` : '';
}

// People matching `filter` who can sign in to the app and have an email address, never the
// applicant, one email per address
async function reachable(filter, applicantId) {
  const people = await User.find({ ...filter, hasLogin: { $ne: false }, email: { $nin: [null, ''] } })
    .select('name email')
    .lean();
  const seen = new Set();
  return people.filter((p) => {
    const address = String(p.email).toLowerCase();
    if (idOf(p) === applicantId || seen.has(address)) return false;
    seen.add(address);
    return true;
  });
}

// Who signs `stage` of this request (the same people leave.service's authorityAt accepts)
async function approversOf(stage, request) {
  const applicantId = idOf(request.user);
  if (stage === ApprovalStage.SUPERVISOR) {
    return request.supervisor ? reachable({ _id: idOf(request.supervisor) }, applicantId) : [];
  }
  if (stage === ApprovalStage.HOD) {
    const { ids } = await leaveRepository.hodApproversFor(request.user?.Department);
    return ids.length ? reachable({ _id: { $in: ids } }, applicantId) : [];
  }
  if (stage === ApprovalStage.MD) return reachable({ role: { $in: MD_ROLES } }, applicantId);
  if (stage === ApprovalStage.HR) return reachable({ role: { $in: HR_ROLES } }, applicantId);
  return [];
}

function detailsOf(request) {
  const days = request.daysRequested;
  return [
    ['Employee', request.user?.name],
    ['Department', request.user?.Department],
    ['Leave', request.leaveType && `${request.leaveType} leave`],
    ['Dates', request.startDate && `${fmtDay(request.startDate)} to ${fmtDay(request.endDate)}` +
      (days ? ` (${days} working day${days === 1 ? '' : 's'})` : '')],
  ].filter(([, value]) => value);
}

function compose({ to, intro, details, action, link, linkLabel }) {
  const rows = details
    .map(([k, v]) => `<tr><td style="padding:2px 16px 2px 0;color:#6b7280">${escapeHtml(k)}</td><td style="padding:2px 0">${escapeHtml(v)}</td></tr>`)
    .join('');
  const html = [
    `<p>Hello ${escapeHtml(firstName(to.name))},</p>`,
    `<p>${escapeHtml(intro)}</p>`,
    `<table style="border-collapse:collapse;font-size:14px">${rows}</table>`,
    `<p>${escapeHtml(action)}</p>`,
    link ? `<p><a href="${escapeHtml(link)}">${escapeHtml(linkLabel)}</a></p>` : '',
    '<p style="color:#6b7280;font-size:12px">Sent automatically by the Halden Resources Platform.</p>',
  ].filter(Boolean).join('\n');
  const text = [
    `Hello ${firstName(to.name)},`,
    '',
    intro,
    '',
    ...details.map(([k, v]) => `${k}: ${v}`),
    '',
    action,
    ...(link ? ['', `${linkLabel}: ${link}`] : []),
  ].join('\n');
  return { html, text };
}

// Sends each person their email in the background. Returns how many were sent.
function deliver(recipients, build) {
  for (const person of recipients) {
    const { subject, html, text } = build(person);
    // sendMail never rejects; the catch only guards against that ever changing
    Promise.resolve()
      .then(() => sendMail({ to: person.email, subject, html, text }))
      .catch((err) => console.error('Leave emails: send failed:', err?.message));
  }
  return recipients.length;
}

/**
 * After a step is approved: emails the people who sign the request's new step.
 * Nothing is sent after HR's final approval (the request has no next step).
 *
 * @param {object} request   the updated request (populated), now at its next step
 * @param {object} approval  the signature just added: { stage, byName, onBehalf, comment }
 * @returns {Promise<number>} how many people were emailed
 */
async function notifyNextApprovers(request, approval = {}) {
  try {
    if (!isConfigured() || !request?.stage) return 0;
    const recipients = await approversOf(request.stage, request);
    const applicant = request.user?.name || 'An employee';
    const signedAs = STAGE_LABELS[approval.stage] || 'previous approver';
    const by = approval.byName
      ? `${approval.byName} (${approval.onBehalf ? `on behalf of the ${signedAs}` : signedAs})`
      : `the ${signedAs}`;
    const details = [...detailsOf(request), ...(approval.comment ? [['Comment', approval.comment]] : [])];

    return deliver(recipients, (person) => ({
      subject: `Leave request to approve: ${applicant}, ${request.leaveType} leave`,
      ...compose({
        to: person,
        intro: `${applicant}'s ${request.leaveType} leave request was approved by ${by} and now needs your approval as ${STAGE_LABELS[request.stage] || request.stage}.`,
        details,
        action: 'Please approve or disapprove it on the "To Approve" tab of the Leave page.',
        link: leaveLink('approve'),
        linkLabel: 'Open the request',
      }),
    }));
  } catch (err) {
    console.error('Leave emails: could not notify the next approvers:', err.message);
    return 0;
  }
}

/**
 * HR entered, changed or cleared the leave allowance on an approved Annual leave: tells Finance,
 * who pay it and record the payment.
 *
 * @param {object} request          the updated request (populated)
 * @param {number|null} previous    the amount before the change (null when there was none)
 * @param {string} [byName]         who made the change
 * @returns {Promise<number>} how many people were emailed
 */
async function notifyAllowanceChange(request, previous, byName) {
  try {
    if (!isConfigured()) return 0;
    const amount = request?.allowance?.amount ?? null;
    const before = previous ?? null;
    if (amount === before) return 0;

    const recipients = await reachable({ role: { $in: FINANCE_ROLES } }, idOf(request.user));
    const applicant = request.user?.name || 'an employee';
    const who = byName || 'HR';
    let subject;
    let intro;
    let action;
    if (before === null) {
      subject = `Leave allowance to pay: ${applicant}, ${naira(amount)}`;
      intro = `${who} entered a leave allowance of ${naira(amount)} for ${applicant}'s approved Annual leave.`;
      action = 'Once it is paid, record the payment on the "Leave Allowances" tab of the Leave page.';
    } else if (amount === null) {
      subject = `Leave allowance withdrawn: ${applicant}`;
      intro = `${who} cleared the leave allowance of ${naira(before)} for ${applicant}'s Annual leave. It is no longer due.`;
      action = 'Please do not pay it. If it has already been paid, let HR know.';
    } else {
      subject = `Leave allowance changed: ${applicant}, now ${naira(amount)}`;
      intro = `${who} changed the leave allowance for ${applicant}'s Annual leave from ${naira(before)} to ${naira(amount)}.`;
      action = 'Please pay the new amount, then record the payment on the "Leave Allowances" tab of the Leave page.';
    }

    return deliver(recipients, (person) => ({
      subject,
      ...compose({
        to: person,
        intro,
        details: detailsOf(request),
        action,
        link: leaveLink('allowances'),
        linkLabel: 'Open Leave Allowances',
      }),
    }));
  } catch (err) {
    console.error('Leave emails: could not notify Finance:', err.message);
    return 0;
  }
}

module.exports = { notifyNextApprovers, notifyAllowanceChange };

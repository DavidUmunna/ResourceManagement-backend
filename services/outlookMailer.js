'use strict';

// Sends email from the company's Microsoft 365 (Outlook) mailbox in EMAIL_FROM, one of two ways:
//
//  1. Microsoft Graph (recommended). An app registration in Microsoft Entra with the Mail.Send
//     application permission signs in for the app; no mailbox password is involved, so two-step
//     sign-in on the mailbox doesn't matter and it keeps working after Microsoft retires password
//     sign-in for SMTP.
//       MS_TENANT_ID      the Directory (tenant) ID
//       MS_CLIENT_ID      the app registration's Application (client) ID
//       MS_CLIENT_SECRET  a client secret of that app registration (they expire: renew in time)
//  2. SMTP with the mailbox password (smtp.office365.com): EMAIL_PASSWORD. Only works while the
//     tenant allows password sign-in for SMTP ("Authenticated SMTP") and the mailbox has no
//     two-step sign-in.
//
// Graph is used when its three settings are present. Without either, nothing is sent: sendMail
// resolves to false and logs one warning.

const nodemailer = require('nodemailer');

const SENDER_NAME = 'Halden Resources Platform';
const GRAPH = 'https://graph.microsoft.com/v1.0';

const sender = () => process.env.EMAIL_FROM;
const graphConfigured = () =>
  Boolean(sender() && process.env.MS_TENANT_ID && process.env.MS_CLIENT_ID && process.env.MS_CLIENT_SECRET);
const smtpConfigured = () => Boolean(sender() && process.env.EMAIL_PASSWORD);
const isConfigured = () => graphConfigured() || smtpConfigured();

let transporter = null;
let graphToken = null; // { value, expiresAt }
let warnedNotConfigured = false;

// ── Microsoft Graph ──────────────────────────────────────────────────────────

class MailError extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint;
  }
}

async function getGraphToken() {
  if (graphToken && graphToken.expiresAt - Date.now() > 60 * 1000) return graphToken.value;

  const res = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(process.env.MS_TENANT_ID)}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.MS_CLIENT_ID,
        client_secret: process.env.MS_CLIENT_SECRET,
        grant_type: 'client_credentials',
        scope: 'https://graph.microsoft.com/.default',
      }),
    }
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new MailError(
      `sign-in failed (${res.status}): ${body.error_description || body.error || 'no details'}`,
      'Microsoft refused the app sign-in. Check MS_TENANT_ID, MS_CLIENT_ID and MS_CLIENT_SECRET (the secret may have expired).'
    );
  }
  graphToken = { value: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
  return graphToken.value;
}

const GRAPH_HINTS = {
  401: 'Microsoft did not accept the app sign-in for sending. The client secret may have expired.',
  403: 'The app may not send as EMAIL_FROM. Give the app registration the Mail.Send application permission with admin consent, and if access is limited to some mailboxes, include this one.',
  404: 'EMAIL_FROM is not a mailbox in this Microsoft 365 tenant (or it has no licence yet).',
};

async function sendWithGraph({ to, subject, html }) {
  const token = await getGraphToken();
  const res = await fetch(`${GRAPH}/users/${encodeURIComponent(sender())}/sendMail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: 'HTML', content: html },
        toRecipients: (Array.isArray(to) ? to : [to]).map((address) => ({ emailAddress: { address } })),
      },
      saveToSentItems: true,
    }),
  });
  if (res.status === 202) return;

  if (res.status === 401) graphToken = null; // fetch a fresh one next time
  const body = await res.json().catch(() => ({}));
  throw new MailError(
    `Microsoft Graph answered ${res.status}: ${body.error?.code || ''} ${body.error?.message || ''}`.trim(),
    GRAPH_HINTS[res.status]
  );
}

// ── SMTP with the mailbox password ──────────────────────────────────────────

function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      service: 'Outlook365', // smtp.office365.com:587 with STARTTLS
      auth: { user: sender(), pass: process.env.EMAIL_PASSWORD },
    });
  }
  return transporter;
}

// Microsoft's answers when the mailbox may not sign in with a password
const isSignInRefused = (err) =>
  err?.responseCode === 535 || /5\.7\.(3|30|57|139)\b/.test(String(err?.response || err?.message || ''));

async function sendWithSmtp({ to, subject, html, text }) {
  try {
    await getTransporter().sendMail({ from: { name: SENDER_NAME, address: sender() }, to, subject, html, text });
  } catch (err) {
    throw new MailError(
      err.response || err.message,
      isSignInRefused(err)
        ? 'Microsoft 365 refused the mailbox sign-in. SMTP AUTH may be turned off for this mailbox or tenant, or the mailbox needs two-step sign-in: use Microsoft Graph instead (MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET).'
        : undefined
    );
  }
}

/**
 * Sends one email. Never throws.
 *
 * @param {{ to: string|string[], subject: string, html: string, text?: string }} message
 * @returns {Promise<boolean>} true when Microsoft accepted it
 */
async function sendMail(message) {
  if (!isConfigured()) {
    if (!warnedNotConfigured && process.env.NODE_ENV !== 'test') {
      console.warn(
        'Email not sent: set EMAIL_FROM and either MS_TENANT_ID, MS_CLIENT_ID and MS_CLIENT_SECRET ' +
        '(Microsoft Graph) or EMAIL_PASSWORD (SMTP)'
      );
    }
    warnedNotConfigured = true;
    return false;
  }
  try {
    await (graphConfigured() ? sendWithGraph(message) : sendWithSmtp(message));
    return true;
  } catch (err) {
    console.error(`Email "${message.subject}" not sent: ${err.hint || err.message}`, err.hint ? `(${err.message})` : '');
    return false;
  }
}

// Tests only: forget the connection and sign-in so a changed configuration is picked up
const resetMailer = () => {
  transporter = null;
  graphToken = null;
  warnedNotConfigured = false;
};

module.exports = { sendMail, isConfigured, resetMailer };

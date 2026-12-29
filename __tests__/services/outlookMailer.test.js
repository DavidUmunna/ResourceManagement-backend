/**
 * Outlook mailer: sends from the Microsoft 365 mailbox in EMAIL_FROM, through Microsoft Graph
 * (app registration: MS_TENANT_ID / MS_CLIENT_ID / MS_CLIENT_SECRET) or SMTP (EMAIL_PASSWORD).
 * Never throws. nodemailer and fetch are mocked: nothing is sent.
 */
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const nodemailer = require('nodemailer');
const { sendMail, isConfigured, resetMailer } = require('../../services/outlookMailer');

const KEYS = ['EMAIL_FROM', 'EMAIL_PASSWORD', 'MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const realFetch = global.fetch;

beforeEach(() => {
  jest.clearAllMocks();
  resetMailer();
  KEYS.forEach((k) => delete process.env[k]);
  global.fetch = jest.fn();
});

afterAll(() => {
  KEYS.forEach((k) => {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  });
  global.fetch = realFetch;
});

const configureSmtp = () => {
  process.env.EMAIL_FROM = 'noreply@haldengroup.ng';
  process.env.EMAIL_PASSWORD = 'mailbox-password';
};
const configureGraph = () => {
  process.env.EMAIL_FROM = 'noreply@haldengroup.ng';
  process.env.MS_TENANT_ID = 'tenant-id';
  process.env.MS_CLIENT_ID = 'client-id';
  process.env.MS_CLIENT_SECRET = 'client-secret';
};
const reply = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const signedIn = () => reply(200, { access_token: 'token-1', expires_in: 3600 });
const message = { to: 'a@example.com', subject: 'Hi', html: '<p>x</p>', text: 'x' };

const quietErrors = () => jest.spyOn(console, 'error').mockImplementation(() => {});
const logged = (spy) => spy.mock.calls.map((args) => args.join(' ')).join('\n');

describe('outlookMailer', () => {
  it('sends nothing until a way to send is configured', async () => {
    process.env.EMAIL_FROM = 'noreply@haldengroup.ng'; // a mailbox alone isn't enough
    expect(isConfigured()).toBe(false);

    await expect(sendMail(message)).resolves.toBe(false);
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  describe('through Microsoft Graph', () => {
    it('signs in as the app once and sends as the mailbox; Graph wins over a password', async () => {
      configureGraph();
      process.env.EMAIL_PASSWORD = 'not-used';
      global.fetch.mockResolvedValueOnce(signedIn()).mockResolvedValue(reply(202));

      await expect(sendMail(message)).resolves.toBe(true);
      await expect(sendMail({ ...message, to: 'b@example.com' })).resolves.toBe(true);

      expect(nodemailer.createTransport).not.toHaveBeenCalled();
      expect(global.fetch).toHaveBeenCalledTimes(3); // one sign-in, two sends

      const [tokenUrl, tokenRequest] = global.fetch.mock.calls[0];
      expect(tokenUrl).toBe('https://login.microsoftonline.com/tenant-id/oauth2/v2.0/token');
      expect(Object.fromEntries(tokenRequest.body)).toEqual({
        client_id: 'client-id',
        client_secret: 'client-secret',
        grant_type: 'client_credentials',
        scope: 'https://graph.microsoft.com/.default',
      });

      const [sendUrl, sendRequest] = global.fetch.mock.calls[1];
      expect(sendUrl).toBe('https://graph.microsoft.com/v1.0/users/noreply%40haldengroup.ng/sendMail');
      expect(sendRequest.headers.Authorization).toBe('Bearer token-1');
      expect(JSON.parse(sendRequest.body)).toEqual({
        message: {
          subject: 'Hi',
          body: { contentType: 'HTML', content: '<p>x</p>' },
          toRecipients: [{ emailAddress: { address: 'a@example.com' } }],
        },
        saveToSentItems: true,
      });
    });

    it('explains a refused app sign-in, e.g. an expired secret', async () => {
      configureGraph();
      global.fetch.mockResolvedValueOnce(reply(401, { error: 'invalid_client', error_description: 'AADSTS7000222: The provided client secret keys are expired.' }));
      const log = quietErrors();

      await expect(sendMail(message)).resolves.toBe(false);

      expect(logged(log)).toMatch(/Microsoft refused the app sign-in.*the secret may have expired/);
      expect(logged(log)).toMatch(/AADSTS7000222/);
      log.mockRestore();
    });

    it('explains a missing Mail.Send permission', async () => {
      configureGraph();
      global.fetch
        .mockResolvedValueOnce(signedIn())
        .mockResolvedValueOnce(reply(403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }));
      const log = quietErrors();

      await expect(sendMail(message)).resolves.toBe(false);

      expect(logged(log)).toMatch(/Mail\.Send application permission with admin consent/);
      expect(logged(log)).toMatch(/ErrorAccessDenied/);
      log.mockRestore();
    });

    it('signs in again after Graph rejects the sign-in it was given', async () => {
      configureGraph();
      global.fetch
        .mockResolvedValueOnce(signedIn())
        .mockResolvedValueOnce(reply(401, { error: { code: 'InvalidAuthenticationToken', message: 'expired' } }))
        .mockResolvedValueOnce(reply(200, { access_token: 'token-2', expires_in: 3600 }))
        .mockResolvedValueOnce(reply(202));
      const log = quietErrors();

      await expect(sendMail(message)).resolves.toBe(false);
      await expect(sendMail(message)).resolves.toBe(true);

      expect(global.fetch.mock.calls[3][1].headers.Authorization).toBe('Bearer token-2');
      log.mockRestore();
    });

    it('never throws when Microsoft cannot be reached', async () => {
      configureGraph();
      global.fetch.mockRejectedValue(new Error('getaddrinfo ENOTFOUND login.microsoftonline.com'));
      const log = quietErrors();

      await expect(sendMail(message)).resolves.toBe(false);

      expect(logged(log)).toMatch(/Email "Hi" not sent: getaddrinfo ENOTFOUND/);
      log.mockRestore();
    });
  });

  describe('through SMTP with the mailbox password', () => {
    it('sends through Microsoft 365 as the configured mailbox, reusing one connection setup', async () => {
      configureSmtp();
      const send = jest.fn().mockResolvedValue({ messageId: '1' });
      nodemailer.createTransport.mockReturnValue({ sendMail: send });

      await expect(sendMail(message)).resolves.toBe(true);
      await sendMail({ to: 'b@example.com', subject: 'Again', html: '' });

      expect(global.fetch).not.toHaveBeenCalled();
      expect(nodemailer.createTransport).toHaveBeenCalledTimes(1);
      expect(nodemailer.createTransport).toHaveBeenCalledWith({
        service: 'Outlook365',
        auth: { user: 'noreply@haldengroup.ng', pass: 'mailbox-password' },
      });
      expect(send).toHaveBeenCalledWith({
        from: { name: 'Halden Resources Platform', address: 'noreply@haldengroup.ng' },
        to: 'a@example.com',
        subject: 'Hi',
        html: '<p>x</p>',
        text: 'x',
      });
    });

    it('says plainly when Microsoft refuses the password sign-in, and points to Graph', async () => {
      configureSmtp();
      const refused = Object.assign(new Error('Invalid login'), {
        responseCode: 535,
        response: '535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant.',
      });
      nodemailer.createTransport.mockReturnValue({ sendMail: jest.fn().mockRejectedValue(refused) });
      const log = quietErrors();

      await expect(sendMail(message)).resolves.toBe(false);

      expect(logged(log)).toMatch(/Microsoft 365 refused the mailbox sign-in.*use Microsoft Graph instead/);
      log.mockRestore();
    });

    it('other failures are logged and reported as not sent', async () => {
      configureSmtp();
      nodemailer.createTransport.mockReturnValue({ sendMail: jest.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND')) });
      const log = quietErrors();

      await expect(sendMail(message)).resolves.toBe(false);

      expect(logged(log)).toMatch(/Email "Hi" not sent: getaddrinfo ENOTFOUND/);
      log.mockRestore();
    });
  });
});

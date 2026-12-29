/**
 * Leave emails: when a step of form LF 01 is approved, whoever signs the next step is emailed;
 * when HR enters, changes or clears a leave allowance, Finance (Accountant, Financial_manager) is.
 *
 * Real: leave service, repository, models (MongoDB in memory), leaveNotifications.service.
 * Mocked: the Outlook mailer (no email leaves the machine).
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../../services/outlookMailer', () => ({
  sendMail: jest.fn().mockResolvedValue(true),
  isConfigured: jest.fn(() => true),
}));
const mailer = require('../../services/outlookMailer');

const User = require('../../models/users_');
const LeavePolicy = require('../../models/LeavePolicy');
const LeaveBalance = require('../../models/LeaveBalance');
const LeaveRequest = require('../../models/LeaveRequest');
const Department = require('../../models/Department');
const leaveService = require('../../services/leave.service');

const YEAR = new Date().getFullYear() + 1; // requests in the future, like real ones
const APP = 'https://app.example.com/';

let mongod;
let seq = 0;
const savedUrl = process.env.FRONTEND_BASED_URL;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await LeaveBalance.init();
  process.env.FRONTEND_BASED_URL = APP;
});

afterAll(async () => {
  if (savedUrl === undefined) delete process.env.FRONTEND_BASED_URL;
  else process.env.FRONTEND_BASED_URL = savedUrl;
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  mailer.sendMail.mockResolvedValue(true);
  mailer.isConfigured.mockReturnValue(true);
  await Promise.all([
    User.deleteMany({}),
    LeavePolicy.deleteMany({}),
    LeaveBalance.deleteMany({}),
    LeaveRequest.deleteMany({}),
    Department.deleteMany({}),
  ]);
});

async function makeUser(name, role = 'staff', extra = {}) {
  seq += 1;
  return User.create({
    name,
    email: `person${seq}@example.com`,
    password: 'x'.repeat(60),
    role,
    ...extra,
  });
}

// n working days from the first Monday of January next year
function workingDays(n) {
  const start = new Date(YEAR, 0, 1);
  while (start.getDay() !== 1) start.setDate(start.getDate() + 1);
  const end = new Date(start);
  let counted = 1;
  while (counted < n) {
    end.setDate(end.getDate() + 1);
    if (end.getDay() !== 0 && end.getDay() !== 6) counted += 1;
  }
  return { startDate: start, endDate: end };
}

const as = (user) => ({ userId: String(user._id), role: user.role });

// An applicant in PVT with a supervisor, a head of department, Directors, HR and Finance on staff
async function office({ supervisorIsHead = false, applicantName = 'Applicant Person', applicantRole = 'staff' } = {}) {
  const head = await makeUser('Hannah Head', 'PVT_manager', { Department: 'PVT' });
  await Department.create({ name: 'PVT', headOfDepartment: { user: head._id } });
  const applicant = await makeUser(applicantName, applicantRole, { Department: 'PVT', leaveCategory: 'JUNIOR' });
  const supervisor = supervisorIsHead ? head : await makeUser('Sam Supervisor', 'PVT_manager', { Department: 'PVT' });
  const director = await makeUser('Dami Director', 'Director');
  // Staff without an app login can't approve anything: never emailed
  await User.create({ name: 'Paper Director', role: 'Director', hasLogin: false, email: 'paper.director@example.com' });
  const hr = await makeUser('Helen HR', 'human_resources');
  const accountant = await makeUser('Ade Accountant', 'Accountant');
  const financeManager = await makeUser('Fola Finance', 'Financial_manager');
  const admin = await makeUser('Ada Admin', 'admin');
  return { head, applicant, supervisor, director, hr, accountant, financeManager, admin };
}

const apply = async (applicant, supervisor, extra = {}) => {
  const { data } = await leaveService.createRequest(String(applicant._id), {
    leaveType: 'Annual',
    ...workingDays(4),
    reason: 'Family matters to attend to',
    supervisor: String(supervisor._id),
    leaveAddress: '12 Example Street, Port Harcourt',
    declaration: true,
    ...extra,
  });
  return data;
};

// Lets the background sends run
const flush = () => new Promise((resolve) => setImmediate(resolve));
const sent = () => mailer.sendMail.mock.calls.map(([message]) => message);
const recipients = () => sent().map((m) => m.to).sort();

async function approveFully(requestId, admin) {
  for (let i = 0; i < 5; i += 1) {
    const current = await LeaveRequest.findById(requestId);
    if (current.status === 'Approved') return current;
    await leaveService.approveRequest(as(admin), requestId);
  }
  throw new Error('request never got approved');
}

describe('emails to the next approver', () => {
  it("the supervisor's approval emails the head of department, with a link to the To Approve tab", async () => {
    const { head, applicant, supervisor } = await office();
    const request = await apply(applicant, supervisor);
    await flush();
    expect(mailer.sendMail).not.toHaveBeenCalled(); // applying alone sends nothing

    await leaveService.approveRequest(as(supervisor), request._id, 'Cover arranged');
    await flush();

    expect(recipients()).toEqual([head.email]);
    const [email] = sent();
    expect(email.subject).toBe('Leave request to approve: Applicant Person, Annual leave');
    expect(email.text).toContain(
      "Applicant Person's Annual leave request was approved by Sam Supervisor (Supervisor) and now needs your approval as Head of Department."
    );
    expect(email.text).toContain('Hello Hannah,');
    expect(email.text).toContain('Department: PVT');
    expect(email.text).toMatch(/Dates: \d+ Jan \d{4} to \d+ Jan \d{4} \(4 working days\)/);
    expect(email.text).toContain('Comment: Cover arranged');
    expect(email.text).toContain('Open the request: https://app.example.com/admin/leave?tab=approve');
    expect(email.html).toContain('<a href="https://app.example.com/admin/leave?tab=approve">Open the request</a>');
  });

  it("the head's approval emails the Directors, but not staff without an app login", async () => {
    const { head, applicant, supervisor, director } = await office();
    const request = await apply(applicant, supervisor);
    await leaveService.approveRequest(as(supervisor), request._id);
    await flush();
    mailer.sendMail.mockClear();

    await leaveService.approveRequest(as(head), request._id);
    await flush();

    expect(recipients()).toEqual([director.email]);
    expect(sent()[0].text).toContain('now needs your approval as Managing Director');
  });

  it("the MD's approval emails HR, and HR's final approval emails nobody", async () => {
    const { head, applicant, supervisor, director, hr } = await office();
    const request = await apply(applicant, supervisor);
    await leaveService.approveRequest(as(supervisor), request._id);
    await leaveService.approveRequest(as(head), request._id);
    await flush();
    mailer.sendMail.mockClear();

    await leaveService.approveRequest(as(director), request._id);
    await flush();
    expect(recipients()).toEqual([hr.email]);
    expect(sent()[0].text).toContain('now needs your approval as Human Resources');

    mailer.sendMail.mockClear();
    const { data } = await leaveService.approveRequest(as(hr), request._id);
    await flush();
    expect(data.status).toBe('Approved');
    expect(mailer.sendMail).not.toHaveBeenCalled();
  });

  it('follows skipped steps: when the supervisor is the head, the MD is next', async () => {
    const { head, applicant, director } = await office({ supervisorIsHead: true });
    const request = await apply(applicant, head);

    await leaveService.approveRequest(as(head), request._id);
    await flush();

    expect(recipients()).toEqual([director.email]);
  });

  it('says when an admin signed on behalf of the approver', async () => {
    const { applicant, supervisor, admin } = await office();
    const request = await apply(applicant, supervisor);

    await leaveService.approveRequest(as(admin), request._id);
    await flush();

    expect(sent()[0].text).toContain('approved by Ada Admin (on behalf of the Supervisor)');
  });

  it('escapes names and comments in the HTML', async () => {
    const { applicant, supervisor } = await office({ applicantName: 'Eve <b>Bold</b>' });
    const request = await apply(applicant, supervisor);

    await leaveService.approveRequest(as(supervisor), request._id, '<script>alert(1)</script>');
    await flush();

    const { html } = sent()[0];
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>Bold</b>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Eve &lt;b&gt;Bold&lt;/b&gt;');
  });

  it('an email or lookup failure never blocks the approval', async () => {
    const { applicant, supervisor, head } = await office();
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const first = await apply(applicant, supervisor);
      mailer.sendMail.mockRejectedValueOnce(new Error('SMTP down'));
      const { data } = await leaveService.approveRequest(as(supervisor), first._id);
      await flush();
      expect(data.stage).toBe('HOD');

      // Only the email's lookup of who to tell fails (it is the query that filters on hasLogin)
      const realFind = User.find.bind(User);
      const find = jest.spyOn(User, 'find').mockImplementation((filter, ...rest) => {
        if (filter && 'hasLogin' in filter) throw new Error('database hiccup');
        return realFind(filter, ...rest);
      });
      const { data: next } = await leaveService.approveRequest(as(head), first._id);
      const lookups = find.mock.calls.filter(([filter]) => filter && 'hasLogin' in filter).length;
      find.mockRestore();
      expect(lookups).toBe(1);
      expect(next.stage).toBe('MD');
    } finally {
      quiet.mockRestore();
    }
  });

  it('sends nothing, and looks nothing up, while no mailbox is configured', async () => {
    mailer.isConfigured.mockReturnValue(false);
    const { applicant, supervisor } = await office();
    const request = await apply(applicant, supervisor);
    const find = jest.spyOn(User, 'find');

    const { data } = await leaveService.approveRequest(as(supervisor), request._id);
    await flush();

    expect(data.stage).toBe('HOD');
    // No lookup of who to email (that query filters on hasLogin; populate's own finds don't)
    expect(find.mock.calls.some(([filter]) => filter && 'hasLogin' in filter)).toBe(false);
    expect(mailer.sendMail).not.toHaveBeenCalled();
    find.mockRestore();
  });
});

describe('emails to Finance about leave allowances', () => {
  it('HR entering an allowance tells the Accountant and Financial manager, with a link to Leave Allowances', async () => {
    const { applicant, supervisor, hr, accountant, financeManager, admin } = await office();
    const request = await apply(applicant, supervisor);
    await approveFully(request._id, admin);
    await flush();
    mailer.sendMail.mockClear();

    await leaveService.setAllowanceDue(as(hr), request._id, 150000);
    await flush();

    expect(recipients()).toEqual([accountant.email, financeManager.email].sort());
    const [email] = sent();
    expect(email.subject).toBe('Leave allowance to pay: Applicant Person, ₦150,000.00');
    expect(email.text).toContain("Helen HR entered a leave allowance of ₦150,000.00 for Applicant Person's approved Annual leave.");
    expect(email.text).toContain('Open Leave Allowances: https://app.example.com/admin/leave?tab=allowances');
  });

  it('a changed amount and a cleared one are emailed too; re-saving the same amount is not', async () => {
    const { applicant, supervisor, hr, admin } = await office();
    const request = await apply(applicant, supervisor);
    await approveFully(request._id, admin);
    await leaveService.setAllowanceDue(as(hr), request._id, 150000);
    await flush();

    mailer.sendMail.mockClear();
    await leaveService.setAllowanceDue(as(hr), request._id, 150000);
    await flush();
    expect(mailer.sendMail).not.toHaveBeenCalled();

    await leaveService.setAllowanceDue(as(hr), request._id, 200000);
    await flush();
    expect(sent()[0].subject).toBe('Leave allowance changed: Applicant Person, now ₦200,000.00');
    expect(sent()[0].text).toContain('from ₦150,000.00 to ₦200,000.00');

    mailer.sendMail.mockClear();
    await leaveService.setAllowanceDue(as(hr), request._id, null);
    await flush();
    expect(sent()[0].subject).toBe('Leave allowance withdrawn: Applicant Person');
    expect(sent()[0].text).toContain('Please do not pay it.');
  });

  it("Finance staff aren't emailed about their own allowance", async () => {
    const { applicant, supervisor, hr, financeManager, admin } = await office({ applicantName: 'Abel Accounts', applicantRole: 'Accountant' });
    const request = await apply(applicant, supervisor);
    await approveFully(request._id, admin);
    await flush();
    mailer.sendMail.mockClear();

    await leaveService.setAllowanceDue(as(hr), request._id, 90000);
    await flush();

    expect(recipients()).not.toContain(applicant.email);
    expect(recipients()).toContain(financeManager.email);
  });
});

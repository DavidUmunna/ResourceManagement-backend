/**
 * Users list access, password hiding, the legacy /api/signin check, and
 * keeping users.Department in step with department membership.
 * Real MongoDB (mongodb-memory-server); Redis sessions and bcrypt are mocked
 * (bcrypt's native build doesn't load on every machine).
 */
const express = require('express');
const request = require('supertest');
const cookieParser = require('cookie-parser');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockSessions = {};
const mockRedisClient = {
  connect: jest.fn().mockResolvedValue(),
  get:     jest.fn(async (k) => mockSessions[k.replace('session:', '')] || null),
  expire:  jest.fn().mockResolvedValue(),
  set:     jest.fn().mockResolvedValue(),
};
jest.mock('redis', () => ({ createClient: jest.fn(() => mockRedisClient) }));
jest.mock('bcrypt', () => ({
  hash:    jest.fn(async (pw) => `hashed:${pw}`),
  compare: jest.fn(async (pw, hash) => hash === `hashed:${pw}`),
}));
jest.mock('../../emailnotification/emailNotification', () => ({ transporter: { sendMail: jest.fn() } }));

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const User = require('../../models/users_');
const Department = require('../../models/Department');
const PurchaseOrder = require('../../models/PurchaseOrder');
const usersRoutes = require('../../routes/v1/users');
const signinRoutes = require('../../routes/v1/signin');
const departmentRoutes = require('../../routes/v1/Department_route');
const { buildReport } = require('../../maintenanceScripts/departmentMismatchReport');

let mongo;
let admin, director, head, staff, other;
let procurement, accounts;

const csrf = require('csurf');

const app = () => {
  const a = express();
  a.use(express.json());
  a.use(cookieParser());
  // test-only endpoint to get a CSRF token for the DELETE route
  a.get('/csrf', csrf({ cookie: true }), (req, res) => res.json({ token: req.csrfToken() }));
  a.use('/api/users', usersRoutes);
  a.use('/api/signin', signinRoutes);
  a.use('/api/department', departmentRoutes);
  return a;
};

const login = (user) => {
  const sid = `sid-${user._id}`;
  mockSessions[sid] = JSON.stringify({ userId: String(user._id), role: user.role, name: user.name });
  return [`sessionId=${sid}`];
};

const mkUser = (name, role = 'staff', Department) =>
  User.create({ name, email: `${name.toLowerCase().replace(/\s/g, '')}@test.com`, password: 'hashed:secret', role, Department });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Department.deleteMany({})]);
  admin = await mkUser('Admin User', 'global_admin');
  director = await mkUser('Dee Director', 'Director');
  head = await mkUser('Head User', 'procurement_officer', 'Procurement_department');
  staff = await mkUser('Staff One', 'staff', 'Procurement_department');
  other = await mkUser('Other Person', 'staff', 'accounts_dep');
  procurement = await Department.create({
    name: 'Procurement_department',
    headOfDepartment: { user: head._id, name: head.name },
    users: [{ _id: head._id, name: head.name }, { _id: staff._id, name: staff.name }],
  });
  accounts = await Department.create({
    name: 'accounts_dep',
    headOfDepartment: { user: other._id, name: other.name },
    users: [{ _id: other._id, name: other.name }],
  });
});

describe('password hashes are never returned', () => {
  it('plain queries leave the password out; login can still ask for it', async () => {
    const plain = await User.findById(staff._id).lean();
    expect(plain.password).toBeUndefined();
    const forLogin = await User.findOne({ email: staff.email }, '+password').lean();
    expect(forLogin.password).toBe('hashed:secret');
  });

  it('admin password changes on the Users page are actually saved', async () => {
    const res = await request(app()).put(`/api/users/${staff._id}/updateuser`).set('Cookie', login(admin)).send({ password: 'newpass' });
    expect(res.status).toBe(200);
    expect(res.body.data.password).toBeUndefined();
    const saved = await User.findById(staff._id).select('+password').lean();
    expect(saved.password).toBe('hashed:newpass');
  });
});

describe('user level (set by hand on the Users page)', () => {
  const update = (body, as = admin) =>
    request(app()).put(`/api/users/${staff._id}/updateuser`).set('Cookie', login(as)).send(body);

  it('starts empty for everyone', async () => {
    expect((await User.findById(staff._id).lean()).level).toBeNull();
    expect((await User.findById(admin._id).lean()).level).toBeNull();
  });

  it('can be set, changed and cleared', async () => {
    const set = await update({ level: 'SENIOR_MANAGER' });
    expect(set.status).toBe(200);
    expect(set.body.data.level).toBe('SENIOR_MANAGER');

    await update({ level: 'JUNIOR_STAFF' });
    expect((await User.findById(staff._id).lean()).level).toBe('JUNIOR_STAFF');

    await update({ level: '' });
    expect((await User.findById(staff._id).lean()).level).toBeNull();
    await update({ level: 'MANAGER' });
    await update({ level: null });
    expect((await User.findById(staff._id).lean()).level).toBeNull();
  });

  it('is left alone when other details are edited', async () => {
    await update({ level: 'ASSISTANT_MANAGER' });
    await update({ name: 'Renamed Staff' });
    expect((await User.findById(staff._id).lean()).level).toBe('ASSISTANT_MANAGER');
  });

  it('refuses an unknown level and changes nothing', async () => {
    await update({ level: 'SENIOR_STAFF' });
    const res = await update({ level: 'CEO', name: 'Should Not Save' });
    expect(res.status).toBe(400);
    const saved = await User.findById(staff._id).lean();
    expect(saved.level).toBe('SENIOR_STAFF');
    expect(saved.name).not.toBe('Should Not Save');
  });

  it('only user admins can set it', async () => {
    expect((await update({ level: 'MANAGER' }, staff)).status).toBe(403);
    expect((await User.findById(staff._id).lean()).level).toBeNull();
  });

  it('is sent with the user list', async () => {
    await update({ level: 'SENIOR_STAFF' });
    const res = await request(app()).get('/api/users').set('Cookie', login(admin));
    const rows = res.body.data?.data || res.body.data || res.body.users || [];
    expect(JSON.stringify(rows)).toContain('SENIOR_STAFF');
  });
});

describe('GET /api/users', () => {
  it('needs a login', async () => {
    expect((await request(app()).get('/api/users')).status).toBe(401);
  });

  it('is refused for ordinary staff', async () => {
    expect((await request(app()).get('/api/users').set('Cookie', login(staff))).status).toBe(403);
  });

  it('heads of department get names only', async () => {
    const res = await request(app()).get('/api/users').set('Cookie', login(head));
    expect(res.status).toBe(200);
    const one = res.body.data[0];
    expect(Object.keys(one).sort()).toEqual(['_id', 'id', 'name'].filter((k) => k in one).sort());
    expect(one.email).toBeUndefined();
  });

  it('admins and the Director get full details, without secrets', async () => {
    for (const u of [admin, director]) {
      const res = await request(app()).get('/api/users').set('Cookie', login(u));
      expect(res.status).toBe(200);
      expect(res.body.data[0].email).toBeDefined();
      expect(JSON.stringify(res.body)).not.toContain('"password"');
    }
  });
});

describe('legacy POST /api/signin', () => {
  it("rejects someone else's password hash used as the password", async () => {
    await User.updateOne({ _id: other._id }, { $set: { password: 'hashed:otherpw' } });
    const res = await request(app()).post('/api/signin').send({ username: staff.email, password: 'hashed:otherpw' });
    expect(res.status).toBe(401);
  });

  it('accepts the right password', async () => {
    const res = await request(app()).post('/api/signin').send({ username: staff.email, password: 'secret' });
    expect(res.status).not.toBe(401);
  });
});

describe('users.Department follows department membership', () => {
  it('joining a department sets users.Department', async () => {
    await request(app()).post(`/api/department/${procurement._id}/users`).set('Cookie', login(admin)).send({ userId: other._id });
    expect((await User.findById(other._id).lean()).Department).toBe('Procurement_department');
  });

  it('leaving falls back to another membership, else clears it', async () => {
    // other is in accounts; add to procurement (now home), then remove → back to accounts
    await request(app()).post(`/api/department/${procurement._id}/users`).set('Cookie', login(admin)).send({ userId: other._id });
    await request(app()).delete(`/api/department/${procurement._id}/users/${other._id}`).set('Cookie', login(admin));
    expect((await User.findById(other._id).lean()).Department).toBe('accounts_dep');

    await request(app()).delete(`/api/department/${procurement._id}/users/${staff._id}`).set('Cookie', login(head));
    expect((await User.findById(staff._id).lean()).Department).toBeUndefined();
  });

  it('renaming a department updates its members', async () => {
    await request(app()).put(`/api/department/${procurement._id}`).set('Cookie', login(admin)).send({ name: 'IT' });
    expect((await User.findById(staff._id).lean()).Department).toBe('IT');
    expect((await User.findById(other._id).lean()).Department).toBe('accounts_dep');
  });

  it('changing users.Department on the Users page moves the membership', async () => {
    await request(app()).put(`/api/users/${staff._id}/updateuser`).set('Cookie', login(admin)).send({ Department: 'accounts_dep' });
    const [p, a] = await Promise.all([Department.findById(procurement._id).lean(), Department.findById(accounts._id).lean()]);
    expect(p.users.map((m) => String(m._id))).not.toContain(String(staff._id));
    expect(a.users.map((m) => String(m._id))).toContain(String(staff._id));
  });

  it('renaming a user refreshes the names stored on departments', async () => {
    await request(app()).put(`/api/users/${head._id}/updateuser`).set('Cookie', login(admin)).send({ name: 'Head Renamed' });
    const p = await Department.findById(procurement._id).lean();
    expect(p.headOfDepartment.name).toBe('Head Renamed');
    expect(p.users.find((m) => String(m._id) === String(head._id)).name).toBe('Head Renamed');
  });

  it('the mismatch report finds drift and multi-department users', async () => {
    await User.updateOne({ _id: staff._id }, { $set: { Department: 'IT' } });
    await Department.updateOne({ _id: accounts._id }, { $push: { users: { _id: head._id, name: head.name } } });
    const { rows } = await buildReport();
    const byEmail = Object.fromEntries(rows.map((r) => [r.email, r]));
    expect(byEmail[staff.email].fixTo).toBe('Procurement_department');
    expect(byEmail[head.email].issue).toMatch(/several departments/);
    expect(byEmail[head.email].fixTo).toBeNull();
  });
});

describe('user accounts can only be managed by global admins and Directors', () => {
  it('staff cannot create users or promote themselves', async () => {
    const create = await request(app()).post('/api/users').set('Cookie', login(staff))
      .send({ name: 'Evil', email: 'evil@test.com', password: 'longenough', role: 'global_admin' });
    expect(create.status).toBe(403);
    const promote = await request(app()).put(`/api/users/${staff._id}/updateuser`).set('Cookie', login(staff)).send({ role: 'global_admin' });
    expect(promote.status).toBe(403);
    expect((await User.findById(staff._id).lean()).role).toBe('staff');
  });

  it('heads of department cannot manage accounts either', async () => {
    const res = await request(app()).put(`/api/users/${staff._id}/updateuser`).set('Cookie', login(head)).send({ role: 'admin' });
    expect(res.status).toBe(403);
  });

  it('a Director has full access and can manage accounts like a global admin', async () => {
    const res = await request(app()).put(`/api/users/${staff._id}/updateuser`).set('Cookie', login(director)).send({ Department: 'IT' });
    expect(res.status).toBe(200);
    expect((await User.findById(staff._id).lean()).Department).toBe('IT');
  });

  it('global admins can create users; weak passwords and duplicates are refused', async () => {
    const ok = await request(app()).post('/api/users').set('Cookie', login(admin))
      .send({ name: 'New Person', email: 'new@test.com', password: 'longenough', role: 'staff', Department: 'accounts_dep' });
    expect(ok.status).toBe(201);
    // joins the accounts department member list
    const a = await Department.findById(accounts._id).lean();
    expect(a.users.some((m) => m.name === 'New Person')).toBe(true);

    const weak = await request(app()).post('/api/users').set('Cookie', login(admin))
      .send({ name: 'Weak', email: 'weak@test.com', password: 'short', role: 'staff' });
    expect(weak.status).toBe(400);
    const dup = await request(app()).post('/api/users').set('Cookie', login(admin))
      .send({ name: 'Dup', email: 'new@test.com', password: 'longenough', role: 'staff' });
    expect(dup.status).toBe(400);
  });

  it('delete needs a login and a global admin', async () => {
    expect((await request(app()).delete(`/api/users/${staff._id}`)).status).toBe(401);
    expect((await request(app()).delete(`/api/users/${staff._id}`).set('Cookie', login(head))).status).toBe(403);
  });

  const csrfFor = async (user) => {
    const agent = request.agent(app());
    const r = await agent.get('/csrf');
    const csrfCookie = r.headers['set-cookie'].map((c) => c.split(';')[0]);
    return { cookies: [...login(user), ...csrfCookie], token: r.body.token };
  };

  it('admin delete removes the user from department member lists', async () => {
    const { cookies, token } = await csrfFor(admin);
    const res = await request(app()).delete(`/api/users/${staff._id}`).set('Cookie', cookies).set('X-CSRF-Token', token);
    expect(res.status).toBe(200);
    const p = await Department.findById(procurement._id).lean();
    expect(p.users.map((m) => String(m._id))).not.toContain(String(staff._id));
  });

  it('refuses to delete a head of department or yourself', async () => {
    const { cookies, token } = await csrfFor(admin);
    expect((await request(app()).delete(`/api/users/${head._id}`).set('Cookie', cookies).set('X-CSRF-Token', token)).status).toBe(400);
    expect((await request(app()).delete(`/api/users/${admin._id}`).set('Cookie', cookies).set('X-CSRF-Token', token)).status).toBe(400);
  });

  it('looking a user up by email needs a global admin and never shows secrets', async () => {
    expect((await request(app()).get(`/api/users/${staff.email}`)).status).toBe(401);
    expect((await request(app()).get(`/api/users/${staff.email}`).set('Cookie', login(head))).status).toBe(403);
    await User.updateOne({ _id: staff._id }, { $set: { resetToken: 'tok', resetTokenExpiration: new Date(Date.now() + 60000) } });
    const res = await request(app()).get(`/api/users/${staff.email}`).set('Cookie', login(admin));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/password|resetToken/);
  });
});

describe('password reset', () => {
  it('never returns the reset token, and answers the same for unknown emails', async () => {
    const res = await request(app()).put('/api/users/reset').send({ email: staff.email });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/resetToken|password/);
    const saved = await User.findById(staff._id).select('+resetToken').lean();
    expect(saved.resetToken).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toContain(saved.resetToken);

    const unknown = await request(app()).put('/api/users/reset').send({ email: 'nobody@test.com' });
    expect(unknown.status).toBe(200);
    expect(unknown.body.message).toBe(res.body.message);
  });

  it('the emailed token still resets the password', async () => {
    await request(app()).put('/api/users/reset').send({ email: staff.email });
    const { resetToken } = await User.findById(staff._id).select('+resetToken').lean();
    const res = await request(app()).put('/api/users/reset-password').send({ token: resetToken, newPassword: 'brandnew123' });
    expect(res.status).toBe(200);
    expect((await User.findById(staff._id).select('+password').lean()).password).toBe('hashed:brandnew123');
  });
});

describe('approval rights and work status on the Users page', () => {
  const update = (user, body) =>
    request(app()).put(`/api/users/${user._id}/updateuser`).set('Cookie', login(admin)).send(body);
  const order = (extra) => PurchaseOrder.create({
    Title: 'Toner', remarks: 'needed', staff: staff._id, email: staff.email, Department: 'Procurement_department',
    orderNumber: `PO-${Math.random()}`, ...extra,
  });
  const reviewers = async (o) => (await PurchaseOrder.findById(o._id).lean()).PendingApprovals.map((p) => String(p.Reviewer)).sort();

  beforeEach(() => PurchaseOrder.deleteMany({}));

  it('unticking "can approve" is actually saved', async () => {
    await User.updateOne({ _id: head._id }, { canApprove: true });

    const res = await update(head, { canApprove: false });

    expect(res.status).toBe(200);
    expect((await User.findById(head._id).lean()).canApprove).toBe(false);
  });

  it('takes a former approver off open orders, reassigning any they were the last approver of', async () => {
    await User.updateMany({ _id: { $in: [head._id, admin._id] } }, { canApprove: true });
    const shared = await order({ PendingApprovals: [{ Reviewer: head._id, Level: 1 }, { Reviewer: admin._id, Level: 1 }] });
    const onlyThem = await order({ PendingApprovals: [{ Reviewer: head._id, Level: 1 }] });
    const finished = await order({ status: 'Approved', PendingApprovals: [{ Reviewer: head._id, Level: 1 }] });

    const res = await update(head, { canApprove: false });

    expect(res.body.approvals).toEqual({ removed: 1, reassigned: 1, failed: [] });
    expect(await reviewers(shared)).toEqual([String(admin._id)]);
    expect(await reviewers(onlyThem)).toEqual([String(admin._id)]); // global admin, last resort
    expect(await reviewers(finished)).toEqual([String(head._id)]); // closed orders are history
  });

  it('never empties an order\'s chain when nobody else can approve it', async () => {
    await User.updateOne({ _id: head._id }, { canApprove: true });
    const onlyThem = await order({ PendingApprovals: [{ Reviewer: head._id, Level: 1 }] });

    const res = await update(head, { canApprove: false });

    expect(res.body.approvals.failed).toHaveLength(1);
    expect(await reviewers(onlyThem)).toEqual([String(head._id)]);
  });

  it('marks a work status as set by an admin only when it actually changes', async () => {
    await User.updateOne({ _id: staff._id }, { WorkStatus: 'On-Leave', WorkStatusSetBy: 'leave' });

    await update(staff, { WorkStatus: 'On-Leave', name: 'Staff One' }); // panel resends the whole form
    expect((await User.findById(staff._id).lean()).WorkStatusSetBy).toBe('leave');

    await update(staff, { WorkStatus: 'Remote' });
    expect(await User.findById(staff._id).lean()).toMatchObject({ WorkStatus: 'Remote', WorkStatusSetBy: 'admin' });
  });
});

describe('staff without an app login', () => {
  const addStaff = (body, as = admin) => request(app()).post('/api/users').set('Cookie', login(as)).send(body);

  it('admins can add several staff with just a name and department (no email or password)', async () => {
    const a = await addStaff({ hasLogin: false, name: 'Ada Cleaner', Department: 'Procurement_department', leaveCategory: 'JUNIOR' });
    const b = await addStaff({ hasLogin: false, name: 'Bayo Driver', Department: 'Procurement_department' });

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    const ada = await User.findOne({ name: 'Ada Cleaner' }).lean();
    expect(ada).toMatchObject({ hasLogin: false, canApprove: false, role: 'staff', leaveCategory: 'JUNIOR' });
    expect(ada.email).toBeUndefined();
    // They're members of their department like anyone else
    const p = await Department.findById(procurement._id).lean();
    expect(p.users.map((m) => String(m._id))).toContain(String(ada._id));
  });

  it('still needs a name, and only admins can add them', async () => {
    expect((await addStaff({ hasLogin: false, name: '  ' })).status).toBe(400);
    expect((await addStaff({ hasLogin: false, name: 'Sneaky' }, staff)).status).toBe(403);
  });

  it('they can never sign in, and a missing username matches nobody', async () => {
    await addStaff({ hasLogin: false, name: 'Ada Cleaner' });
    const bcrypt = require('bcrypt');
    bcrypt.compare.mockClear();

    for (const username of [undefined, null, '']) {
      const res = await request(app()).post('/api/signin').send({ username, password: 'secret' });
      expect(res.status).toBe(401);
    }
    expect(bcrypt.compare).not.toHaveBeenCalled(); // refused before any password check
  });

  it('cannot be given approval rights, and can be given a login later', async () => {
    await addStaff({ hasLogin: false, name: 'Ada Cleaner' });
    const ada = await User.findOne({ name: 'Ada Cleaner' });
    const update = (body) => request(app()).put(`/api/users/${ada._id}/updateuser`).set('Cookie', login(admin)).send(body);

    await update({ canApprove: true });
    expect((await User.findById(ada._id).lean()).canApprove).toBe(false);

    expect((await update({ email: 'ada@test.com', password: 'short' })).status).toBe(400);
    const res = await update({ email: 'ada@test.com', password: 'longenough' });
    expect(res.status).toBe(200);
    expect(await User.findById(ada._id).lean()).toMatchObject({ hasLogin: true, email: 'ada@test.com' });

    const signin = await request(app()).post('/api/signin').send({ username: 'ada@test.com', password: 'longenough' });
    expect(signin.status).not.toBe(401);
  });
});

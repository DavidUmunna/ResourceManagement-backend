/**
 * App Usage (global admins): sign-in and activity tracking, the usage report, and its route.
 *
 * Real: SignIn, UsageDay, User, PurchaseOrder, LeaveRequest, Activity models, check-auth,
 *       usageTracking + usageReport services, routes/v2/usage, routes/v1/admin_user /login, bcrypt.
 * Mocked: Redis sessions, the leave balance returned by /login.
 */
const express = require('express');
const request = require('supertest');
const cookieParser = require('cookie-parser');
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockSessions = {};
const mockRedisClient = {
  connect: jest.fn().mockResolvedValue(),
  get: jest.fn(async (k) => mockSessions[k.replace('session:', '')] || null),
  set: jest.fn().mockResolvedValue('OK'),
  del: jest.fn().mockResolvedValue(1),
  expire: jest.fn().mockResolvedValue(),
};
jest.mock('redis', () => ({ createClient: jest.fn(() => mockRedisClient) }));
jest.mock('../../repositories/leave.repository', () => ({
  getOrCreateBalance: jest.fn().mockResolvedValue({ toObject: () => ({}) }),
}));

const User = require('../../models/users_');
const SignIn = require('../../models/SignIn');
const UsageDay = require('../../models/UsageDay');
const PurchaseOrder = require('../../models/PurchaseOrder');
const LeaveRequest = require('../../models/LeaveRequest');
const Activity = require('../../models/Activity');
const { recordActivity, recordSignIn, dayOf, resetActivityThrottle } = require('../../services/usageTracking.service');
const { getUsageReport } = require('../../services/usageReport.service');
const usageRoutes = require('../../routes/v2/usage.routes');
const adminUserRoutes = require('../../routes/v1/admin_user');

let mongod, app;
const MIN = 60 * 1000;
// Fixed "now" for the report: noon on 22 Dec 2026 in Lagos
const NOW = new Date('2026-12-22T12:00:00+01:00');
const at = (isoLagos) => new Date(`${isoLagos}+01:00`);

const session = (name, user) => {
  mockSessions[name] = JSON.stringify({ userId: String(user._id), role: user.role, name: user.name, email: user.email });
};
const mkUser = (name, role, Department, extra = {}) =>
  User.create({ name, role, Department, email: `${name.replace(/\s/g, '').toLowerCase()}@t.com`, password: 'x', ...extra });

// Polls until the check returns truthy: activity from check-auth is written without awaiting
const eventually = async (check, tries = 40) => {
  for (let i = 0; i < tries; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([User.syncIndexes(), SignIn.syncIndexes(), UsageDay.syncIndexes()]);

  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v2/usage', usageRoutes);
  app.use('/api/admin-user', adminUserRoutes);
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  resetActivityThrottle();
  await Promise.all([
    User.deleteMany({}), SignIn.deleteMany({}), UsageDay.deleteMany({}),
    PurchaseOrder.deleteMany({}), LeaveRequest.deleteMany({}), Activity.deleteMany({}),
  ]);
});

describe('usage tracking', () => {
  it('counts days in Nigerian time', () => {
    expect(dayOf(new Date('2026-12-21T23:30:00Z'))).toBe('2026-12-22'); // 00:30 in Lagos
    expect(dayOf(new Date('2026-12-21T22:30:00Z'))).toBe('2026-12-21');
  });

  it('records activity at most once every 5 minutes per person, and a new record each day', async () => {
    const u = await mkUser('Ada Obi', 'staff', 'IT');
    const t0 = at('2026-12-22T09:00:00');

    expect(await recordActivity(u._id, t0)).toBe(true);
    expect(await recordActivity(u._id, new Date(t0.getTime() + 4 * MIN))).toBe(false); // throttled
    expect(await recordActivity(u._id, new Date(t0.getTime() + 6 * MIN))).toBe(true);

    const today = await UsageDay.findOne({ user: u._id, day: '2026-12-22' }).lean();
    expect(today.firstSeenAt).toEqual(t0);
    expect(today.lastSeenAt).toEqual(new Date(t0.getTime() + 6 * MIN));

    await recordActivity(u._id, at('2026-12-23T08:00:00'));
    expect(await UsageDay.countDocuments({ user: u._id })).toBe(2);
  });

  it('never throws, and skips ids that are not users', async () => {
    await expect(recordActivity('not-an-id')).resolves.toBe(false);
    await expect(recordSignIn(undefined)).resolves.toBe(false);
    expect(await UsageDay.countDocuments()).toBe(0);
  });

  it('records each signed-in request as activity (through check-auth)', async () => {
    const u = await mkUser('Tracked Person', 'staff', 'IT');
    session('tracked', u);

    await request(app).get('/api/v2/usage').set('Cookie', ['sessionId=tracked']); // 403, but signed in

    const record = await eventually(() => UsageDay.findOne({ user: u._id }).lean());
    expect(record).toEqual(expect.objectContaining({ day: dayOf(new Date()) }));
  });

  it('records a sign-in when someone logs in', async () => {
    const u = await mkUser('Login Person', 'staff', 'IT', { password: await bcrypt.hash('secret123', 4) });

    const res = await request(app).post('/api/admin-user/login').send({ username: 'loginperson@t.com', password: 'secret123' });

    expect(res.status).toBe(200);
    expect(await SignIn.countDocuments({ user: u._id })).toBe(1);
    expect(await UsageDay.countDocuments({ user: u._id })).toBe(1);
  });

  it('records nothing for a failed login', async () => {
    await mkUser('Wrong Password', 'staff', 'IT', { password: await bcrypt.hash('secret123', 4) });

    const res = await request(app).post('/api/admin-user/login').send({ username: 'wrongpassword@t.com', password: 'nope' });

    expect(res.status).toBe(401);
    expect(await SignIn.countDocuments()).toBe(0);
  });
});

describe('usage report', () => {
  let admin, alice, bob, dan, noLogin;

  beforeEach(async () => {
    admin = await mkUser('Global Admin', 'global_admin', 'IT');
    alice = await mkUser('Alice Eze', 'staff', 'IT');
    bob = await mkUser('Bob Okoro', 'staff', 'Administration');
    dan = await mkUser('Dan Uche', 'staff', 'PVT');
    await mkUser('Sam Ade', 'staff', 'Administration');
    await mkUser('Sam Ade', 'staff', 'Administration', { email: 'sam2@t.com' });
    noLogin = await User.create({ name: 'No Login', role: 'staff', Department: 'PVT', hasLogin: false });

    const day = (user, d, last) => ({ user: user._id, day: d, firstSeenAt: at(`${d}T08:00:00`), lastSeenAt: at(`${d}T${last}`) });
    await UsageDay.insertMany([
      day(admin, '2026-12-22', '11:00:00'),
      day(alice, '2026-12-20', '17:00:00'),
      day(alice, '2026-12-21', '10:00:00'),
      day(alice, '2026-12-01', '09:00:00'), // before the 7-day period
      day(bob, '2026-12-01', '15:00:00'),   // active only before the period
    ]);
    await SignIn.insertMany([
      { user: admin._id, at: at('2026-12-22T08:00:00') },
      { user: alice._id, at: at('2026-12-20T08:00:00') },
      { user: alice._id, at: at('2026-12-21T08:00:00') },
      { user: alice._id, at: at('2026-12-01T08:00:00') }, // before the period
    ]);

    // Inserted directly so the dates are exactly as written
    await PurchaseOrder.collection.insertMany([
      { staff: alice._id, orderNumber: 'PO-U-1', createdAt: at('2026-12-20T09:00:00'), Approvals: [] },
      { staff: alice._id, orderNumber: 'PO-U-2', createdAt: at('2026-12-20T10:00:00'), Approvals: [] },
      { staff: alice._id, orderNumber: 'PO-U-3', createdAt: at('2026-12-01T10:00:00'), Approvals: [] }, // before
      { staff: noLogin._id, orderNumber: 'PO-U-4', createdAt: at('2026-12-21T10:00:00'), Approvals: [
        { admin: 'Global Admin', status: 'Approved', timestamp: at('2026-12-21T12:00:00') },
        { admin: 'Sam Ade', status: 'Rejected', timestamp: at('2026-12-21T13:00:00') }, // two Sam Ades
        { admin: 'Global Admin', status: 'Approved', timestamp: at('2026-12-01T12:00:00') }, // before
      ] },
    ]);
    await LeaveRequest.collection.insertMany([
      { user: alice._id, enteredBy: null, createdAt: at('2026-12-19T09:00:00') },
      { user: noLogin._id, enteredBy: admin._id, createdAt: at('2026-12-19T10:00:00') }, // filed by the admin
    ]);
    await Activity.collection.insertMany([
      { user: alice._id, userName: 'Alice Eze', timestamp: at('2026-12-18T09:00:00') },
      { userName: 'Bob Okoro', timestamp: at('2026-12-18T10:00:00') }, // name only: credited to Bob
      { userName: 'Sam Ade', timestamp: at('2026-12-18T11:00:00') },   // ambiguous name
    ]);
  });

  it('summarises activity over the period', async () => {
    const report = await getUsageReport({ days: 7 }, NOW);

    expect(report.period).toEqual({ days: 7, from: '2026-12-16', to: '2026-12-22' });
    expect(report.trackingSince).toEqual(at('2026-12-01T08:00:00'));
    expect(report.summary).toEqual({
      appUsers: 6, // the staff member without an app login is not listed
      activeToday: 1,
      activeInPeriod: 2,
      notActiveInPeriod: 4,
      signIns: 3,
      ordersRaised: 3,
      approvalDecisions: 2,
      leaveRequests: 2,
      inventoryChanges: 3,
    });
    expect(report.unattributed).toEqual({ approvalDecisions: 1, inventoryChanges: 1 });
  });

  it('gives a daily series for every day of the period', async () => {
    const { daily } = await getUsageReport({ days: 7 }, NOW);

    expect(daily.map((d) => d.day)).toEqual(['2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22']);
    expect(daily.slice(4)).toEqual([
      { day: '2026-12-20', activeUsers: 1, signIns: 1 },
      { day: '2026-12-21', activeUsers: 1, signIns: 1 },
      { day: '2026-12-22', activeUsers: 1, signIns: 1 },
    ]);
  });

  it('lists each person, most recently active first, with what they did', async () => {
    const { people } = await getUsageReport({ days: 7 }, NOW);
    const byName = Object.fromEntries(people.map((p) => [p.userId, p]));

    expect(people.map((p) => p.name)).toEqual(['Global Admin', 'Alice Eze', 'Bob Okoro', 'Dan Uche', 'Sam Ade', 'Sam Ade']);
    expect(byName[String(admin._id)]).toEqual(expect.objectContaining({
      lastActiveAt: at('2026-12-22T11:00:00'), activeDays: 1, signIns: 1,
      ordersRaised: 0, approvalDecisions: 1, leaveRequests: 1, inventoryChanges: 0,
    }));
    expect(byName[String(alice._id)]).toEqual(expect.objectContaining({
      department: 'IT', activeDays: 2, signIns: 2,
      ordersRaised: 2, approvalDecisions: 0, leaveRequests: 1, inventoryChanges: 1,
    }));
    // Last active before the period: shown, but not counted as active in it
    expect(byName[String(bob._id)]).toEqual(expect.objectContaining({
      lastActiveAt: at('2026-12-01T15:00:00'), activeDays: 0, signIns: 0, inventoryChanges: 1,
    }));
    expect(byName[String(dan._id)]).toEqual(expect.objectContaining({ lastActiveAt: null, activeDays: 0 }));
  });

  it('totals each department', async () => {
    const { departments } = await getUsageReport({ days: 7 }, NOW);

    expect(departments.map((d) => d.department)).toEqual(['Administration', 'IT', 'PVT']);
    expect(departments.find((d) => d.department === 'IT')).toEqual({
      department: 'IT', people: 2, activeInPeriod: 2, activeToday: 1, signIns: 3,
      ordersRaised: 2, approvalDecisions: 1, leaveRequests: 2, inventoryChanges: 1,
    });
  });

  it('only offers 7, 30 or 90 days', async () => {
    await expect(getUsageReport({ days: 5 }, NOW)).rejects.toMatchObject({ status: 400 });
  });
});

describe('GET /api/v2/usage', () => {
  it('requires a signed-in global admin', async () => {
    const gadmin = await mkUser('Route Admin', 'global_admin', 'IT');
    const staff = await mkUser('Route Staff', 'staff', 'IT');
    const director = await mkUser('Route Director', 'Director', 'Administration');
    session('route-admin', gadmin);
    session('route-staff', staff);
    session('route-director', director);

    expect((await request(app).get('/api/v2/usage')).status).toBe(401);
    expect((await request(app).get('/api/v2/usage').set('Cookie', ['sessionId=route-staff'])).status).toBe(403);
    expect((await request(app).get('/api/v2/usage').set('Cookie', ['sessionId=route-director'])).status).toBe(403);

    const ok = await request(app).get('/api/v2/usage?days=7').set('Cookie', ['sessionId=route-admin']);
    expect(ok.status).toBe(200);
    expect(ok.body.data.period.days).toBe(7);
    expect(ok.body.data.people.map((p) => p.name)).toEqual(expect.arrayContaining(['Route Admin', 'Route Staff']));
  });

  it('rejects an unsupported period with 400', async () => {
    const gadmin = await mkUser('Period Admin', 'global_admin', 'IT');
    session('period-admin', gadmin);

    const res = await request(app).get('/api/v2/usage?days=5').set('Cookie', ['sessionId=period-admin']);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/7, 30, 90/);
  });
});

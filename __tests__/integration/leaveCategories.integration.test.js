/**
 * Leave entitlements by staff category, against a REAL MongoDB.
 *
 * Expected values come from HR's "Staff list for leave management" sheet:
 *   Annual        Manager 4 wks, Assistant Manager 4 wks, Senior 3 wks, Junior 2 wks
 *   Casual 3 days; Exam 1 wk; Compassionate 1 wk; Maternity 12 wks — every category
 * Requests are counted in working days (Mon–Fri), so 1 week = 5 days.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

let mockCurrentUser = null;
jest.mock('../../middlewares/check-auth', () => (req, res, next) => {
  if (!mockCurrentUser) return res.status(401).json({ message: 'No session ID found' });
  req.user = mockCurrentUser;
  next();
});

const User = require('../../models/users_');
const LeavePolicy = require('../../models/LeavePolicy');
const LeaveBalance = require('../../models/LeaveBalance');
const LeaveRequest = require('../../models/LeaveRequest');
const Department = require('../../models/Department');
const leaveService = require('../../services/leave.service');
const leaveRepository = require('../../repositories/leave.repository');
const leaveRoutes = require('../../routes/v2/leave.routes');
const {
  parseStaffCsv,
  matchStaff,
  applyStaffLeavePolicy,
} = require('../../services/staffLeavePolicy.service');

const YEAR = new Date().getFullYear() + 1; // requests in the future, like real ones
const THIS_YEAR = new Date().getFullYear();

let mongod;
let app;
let seq = 0;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await LeaveBalance.init();
  app = express();
  app.use(express.json());
  app.use('/api/v2/leave', leaveRoutes);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  mockCurrentUser = null;
  await Promise.all([
    User.deleteMany({}),
    LeavePolicy.deleteMany({}),
    LeaveBalance.deleteMany({}),
    LeaveRequest.deleteMany({}),
    Department.deleteMany({}),
  ]);
});

async function makeUser(leaveCategory = null, extra = {}) {
  seq += 1;
  return User.create({
    name: extra.name || `Staff ${seq}`,
    email: `staff${seq}@example.com`,
    password: 'x'.repeat(60),
    role: extra.role || 'staff',
    ...(extra.Department ? { Department: extra.Department } : {}),
    leaveCategory,
  });
}

const ADMIN = { userId: String(new mongoose.Types.ObjectId()), role: 'admin', name: 'HR Admin' };

// n working days starting on the first Monday of January YEAR (local time)
function workingDays(n, { offsetWeeks = 0 } = {}) {
  const start = new Date(YEAR, 0, 1);
  while (start.getDay() !== 1) start.setDate(start.getDate() + 1);
  start.setDate(start.getDate() + offsetWeeks * 7);
  const end = new Date(start);
  let counted = 1;
  while (counted < n) {
    end.setDate(end.getDate() + 1);
    if (end.getDay() !== 0 && end.getDay() !== 6) counted += 1;
  }
  return { startDate: start, endDate: end };
}

// Form LF 01 fields every request carries
const formFields = (supervisor) => ({
  supervisor: String(supervisor._id),
  leaveAddress: '12 Example Street, Port Harcourt',
  declaration: true,
});

const ask = async (user, leaveType, days, opts) =>
  leaveService.createRequest(String(user._id), {
    leaveType,
    ...workingDays(days, opts),
    reason: 'Family matters to attend to',
    ...formFields(await makeUser(null, { name: `Supervisor of ${user.name}` })),
  });

// An admin signs each step on behalf of its approver until the request reaches HR
async function toHrStage(requestId) {
  for (let i = 0; i < 4; i += 1) {
    const current = await LeaveRequest.findById(requestId);
    if (!current.stage || current.stage === 'HR') return;
    await leaveService.approveRequest(ADMIN, requestId);
  }
  throw new Error('request never reached HR');
}

// Through every step, ending with HR's final approval
async function approveFully(requestId) {
  await toHrStage(requestId);
  return leaveService.approveRequest(ADMIN, requestId);
}

const failureOf = async (promise) => {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to fail');
};

const balanceOf = async (user, year = YEAR) => leaveRepository.getOrCreateBalance(user._id, year);

// ── The sheet ────────────────────────────────────────────────────────────────

describe('entitlements match the HR staff sheet', () => {
  const SHEET = {
    MANAGER: 20,           // 4 weeks
    ASSISTANT_MANAGER: 20, // 4 weeks
    SENIOR: 15,            // 3 weeks
    JUNIOR: 10,            // 2 weeks
  };

  it.each(Object.entries(SHEET))('%s gets %i working days of annual leave', async (category, annual) => {
    const user = await makeUser(category);
    const b = await balanceOf(user);

    expect(b.Annual.entitlement).toBe(annual);
    expect(b.Casual.entitlement).toBe(3);
    expect(b.Exam.entitlement).toBe(5);
    expect(b.Compassionate.entitlement).toBe(5);
    expect(b.Maternity.entitlement).toBe(60);
  });

  it('has only the sheet types plus Unpaid; Sick, Paternity and Emergency are gone', async () => {
    const b = await balanceOf(await makeUser('JUNIOR'));
    expect(b.Unpaid.entitlement).toBe(0);
    expect(b.Sick).toBeUndefined();
    expect(b.Paternity).toBeUndefined();
    expect(b.Emergency).toBeUndefined();
    expect(Object.keys(b.summary)).toEqual(['Annual', 'Casual', 'Maternity', 'Exam', 'Compassionate', 'Unpaid']);
  });

  it('the policy has no Sick or Paternity entitlement', async () => {
    const policy = (await leaveService.getPolicy()).data.toObject();
    expect(policy.Sick).toBeUndefined();
    expect(policy.Paternity).toBeUndefined();
  });

  it.each(['Paternity', 'Sick'])(
    'an old %s request can still be approved and cancelled, without using any balance',
    async (leaveType) => {
      const user = await makeUser('JUNIOR');
      const old = await LeaveRequest.create({
        user: user._id, leaveType, ...workingDays(5), daysRequested: 5, reason: `From before ${leaveType} was dropped`,
      });

      const { data } = await leaveService.approveRequest(ADMIN, old._id); // no stage: goes straight to HR
      expect(data.status).toBe('Approved');
      const after = await balanceOf(user);
      expect(['Annual', 'Casual', 'Maternity', 'Exam', 'Compassionate'].map((t) => after[t].taken)).toEqual([0, 0, 0, 0, 0]);

      await expect(leaveService.cancelRequest(ADMIN, old._id)).resolves.toBeDefined();
      expect((await LeaveRequest.findById(old._id)).status).toBe('Cancelled');
    }
  );

  it('the bundled staff list parses to all 71 people with the sheet categories', () => {
    const csv = fs.readFileSync(
      path.join(__dirname, '../../migrationScripts/data/staff-leave-categories.csv'),
      'utf8'
    );
    const { rows, errors } = parseStaffCsv(csv);
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(71);

    const count = (c) => rows.filter((r) => r.category === c).length;
    expect(count('MANAGER')).toBe(10);
    expect(count('ASSISTANT_MANAGER')).toBe(2);
    expect(count('SENIOR')).toBe(29);
    expect(count('JUNIOR')).toBe(30);

    const find = (name) => rows.find((r) => r.name === name).category;
    expect(find('Uche Nwachukwu')).toBe('MANAGER');
    expect(find('Chinelo Ezeorah')).toBe('ASSISTANT_MANAGER');
    expect(find('Faith Okoronkwo')).toBe('SENIOR');
    expect(find('Chisom Mbadiugha')).toBe('JUNIOR');
    expect(find('Chukwuemeziem Nwoke')).toBe('MANAGER');
  });
});

// ── Requesting ───────────────────────────────────────────────────────────────

describe('requesting leave is limited by the category entitlement', () => {
  it.each([
    ['JUNIOR', 10],
    ['SENIOR', 15],
    ['ASSISTANT_MANAGER', 20],
    ['MANAGER', 20],
  ])('%s can request %i days of annual leave but not one more', async (category, max) => {
    const user = await makeUser(category);

    const over = await failureOf(ask(user, 'Annual', max + 1));
    expect(over.message).toBe('EXCEEDS_POLICY');
    expect(over.detail.entitlement).toBe(max);

    await expect(ask(user, 'Annual', max)).resolves.toBeDefined();
  });

  it('pending requests count, so two requests cannot add up to more than the entitlement', async () => {
    const junior = await makeUser('JUNIOR');
    await ask(junior, 'Annual', 6);

    const err = await failureOf(ask(junior, 'Annual', 5, { offsetWeeks: 4 }));
    expect(err.message).toBe('INSUFFICIENT_BALANCE');
    expect(err.detail).toEqual(expect.objectContaining({ entitlement: 10, taken: 0, pending: 6, remaining: 4 }));

    await expect(ask(junior, 'Annual', 4, { offsetWeeks: 4 })).resolves.toBeDefined();
  });

  it('a rejected request frees its days again', async () => {
    const junior = await makeUser('JUNIOR');
    const { data: first } = await ask(junior, 'Annual', 10);
    await leaveService.rejectRequest(ADMIN, first._id, 'clash');

    await expect(ask(junior, 'Annual', 10, { offsetWeeks: 4 })).resolves.toBeDefined();
  });

  it('casual leave is 3 days for every category', async () => {
    for (const category of ['MANAGER', 'JUNIOR', null]) {
      const user = await makeUser(category);
      expect((await failureOf(ask(user, 'Casual', 4))).message).toBe('EXCEEDS_POLICY');
      await expect(ask(user, 'Casual', 3)).resolves.toBeDefined();
    }
  });

  it('exam and compassionate leave are 1 week (5 days) each', async () => {
    const user = await makeUser('SENIOR');
    expect((await failureOf(ask(user, 'Exam', 6))).message).toBe('EXCEEDS_POLICY');
    await expect(ask(user, 'Exam', 5)).resolves.toBeDefined();
    expect((await failureOf(ask(user, 'Compassionate', 6, { offsetWeeks: 4 }))).message).toBe('EXCEEDS_POLICY');
    await expect(ask(user, 'Compassionate', 5, { offsetWeeks: 4 })).resolves.toBeDefined();
  });

  it('maternity leave is 12 weeks (60 days) whatever the category', async () => {
    const junior = await makeUser('JUNIOR');
    expect((await failureOf(ask(junior, 'Maternity', 61))).message).toBe('EXCEEDS_POLICY');
    await expect(ask(junior, 'Maternity', 60)).resolves.toBeDefined();
  });

  it('without a category, annual leave is blocked with a clear message; other types still work', async () => {
    const user = await makeUser(null);

    const err = await failureOf(ask(user, 'Annual', 1));
    expect(err.message).toBe('CATEGORY_NOT_SET');
    expect(err.detail.reason).toMatch(/contact HR/i);

    await expect(ask(user, 'Casual', 2)).resolves.toBeDefined();
  });

  it('an admin override lets an uncategorised user take annual leave', async () => {
    const user = await makeUser(null);
    await balanceOf(user);
    await leaveRepository.setEntitlement(user._id, YEAR, 'Annual', 12);

    await expect(ask(user, 'Annual', 12)).resolves.toBeDefined();
  });

  it('unpaid leave is not limited', async () => {
    await expect(ask(await makeUser('JUNIOR'), 'Unpaid', 30)).resolves.toBeDefined();
  });
});

// ── Balances follow category and policy ──────────────────────────────────────

describe('balances follow the category and the policy', () => {
  it('promotion Junior -> Senior raises annual leave from 10 to 15 and keeps days taken', async () => {
    const user = await makeUser('JUNIOR');
    await balanceOf(user, THIS_YEAR);
    await LeaveBalance.updateOne({ user: user._id, year: THIS_YEAR }, { $set: { 'Annual.taken': 4 } });

    const { data } = await leaveService.setCategory(ADMIN, String(user._id), 'SENIOR');

    expect(data.user.leaveCategory).toBe('SENIOR');
    expect(data.balance.Annual).toEqual(expect.objectContaining({ entitlement: 15, taken: 4 }));
    expect(data.balance.summary.Annual.balance).toBe(11);
  });

  it('clearing the category drops annual leave to 0', async () => {
    const user = await makeUser('SENIOR');
    const { data } = await leaveService.setCategory(ADMIN, String(user._id), null);
    expect(data.balance.Annual.entitlement).toBe(0);
  });

  it('an HR policy edit reaches existing balances in that category only', async () => {
    const senior = await makeUser('SENIOR');
    const junior = await makeUser('JUNIOR');
    await balanceOf(senior);
    await balanceOf(junior);

    await leaveService.updatePolicy(ADMIN, { AnnualByCategory: { SENIOR: 16 } });

    expect((await balanceOf(senior)).Annual.entitlement).toBe(16);
    expect((await balanceOf(junior)).Annual.entitlement).toBe(10);
  });

  it('past years are not rewritten by a policy edit', async () => {
    const senior = await makeUser('SENIOR');
    await balanceOf(senior, THIS_YEAR - 1);

    await leaveService.updatePolicy(ADMIN, { AnnualByCategory: { SENIOR: 16 } });

    expect((await balanceOf(senior, THIS_YEAR - 1)).Annual.entitlement).toBe(15);
  });

  it('an admin override survives policy and category changes until it is reset', async () => {
    const user = await makeUser('JUNIOR');
    await leaveService.updateEntitlement(ADMIN, String(user._id), 'Annual', 12);

    await leaveService.updatePolicy(ADMIN, { AnnualByCategory: { JUNIOR: 11 } });
    await leaveService.setCategory(ADMIN, String(user._id), 'SENIOR');
    let b = await balanceOf(user, THIS_YEAR);
    expect(b.Annual).toEqual(expect.objectContaining({ entitlement: 12, override: true }));

    await leaveService.updateEntitlement(ADMIN, String(user._id), 'Annual', undefined, { reset: true });
    b = await balanceOf(user, THIS_YEAR);
    expect(b.Annual).toEqual(expect.objectContaining({ entitlement: 15, override: false }));
  });

  it("getBalance includes the user's category for the UI", async () => {
    const user = await makeUser('ASSISTANT_MANAGER');
    const { data } = await leaveService.getBalance({ userId: String(user._id), role: 'staff' });
    expect(data.leaveCategory).toBe('ASSISTANT_MANAGER');
    expect(data.summary.Annual.entitlement).toBe(20);
  });
});

// ── Approval / cancellation ──────────────────────────────────────────────────

describe('approving and cancelling keep the balance right', () => {
  it('approving counts the days as taken', async () => {
    const user = await makeUser('JUNIOR');
    const { data: req } = await ask(user, 'Annual', 6);

    await approveFully(req._id);

    expect((await balanceOf(user)).Annual.taken).toBe(6);
  });

  it('approval is refused if the entitlement dropped since the request; the request stays Pending', async () => {
    const user = await makeUser('SENIOR');
    const { data: a } = await ask(user, 'Annual', 10);
    const { data: b } = await ask(user, 'Annual', 5, { offsetWeeks: 4 });
    await leaveService.setCategory(ADMIN, String(user._id), 'JUNIOR'); // 15 -> 10

    await approveFully(a._id);
    await toHrStage(b._id);
    const err = await failureOf(leaveService.approveRequest(ADMIN, b._id));

    expect(err.message).toBe('INSUFFICIENT_BALANCE');
    expect((await LeaveRequest.findById(b._id)).status).toBe('Pending');
    expect((await balanceOf(user)).Annual.taken).toBe(10);
  });

  it('two approvals at the same moment cannot take the balance over the entitlement', async () => {
    const user = await makeUser('JUNIOR');
    const { data: a } = await ask(user, 'Annual', 6);
    const { data: b } = await ask(user, 'Annual', 4, { offsetWeeks: 4 });
    await leaveRepository.setEntitlement(user._id, YEAR, 'Annual', 8); // both fit alone, not together
    await toHrStage(a._id);
    await toHrStage(b._id);

    const results = await Promise.allSettled([
      leaveService.approveRequest(ADMIN, a._id),
      leaveService.approveRequest(ADMIN, b._id),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await balanceOf(user)).Annual.taken).toBeLessThanOrEqual(8);
    const statuses = (await LeaveRequest.find({ user: user._id })).map((r) => r.status).sort();
    expect(statuses).toEqual(['Approved', 'Pending']);
  });

  it('approving the same request twice at once counts it once', async () => {
    const user = await makeUser('JUNIOR');
    const { data: req } = await ask(user, 'Annual', 3);
    await toHrStage(req._id);

    await Promise.allSettled([
      leaveService.approveRequest(ADMIN, req._id),
      leaveService.approveRequest(ADMIN, req._id),
    ]);

    expect((await balanceOf(user)).Annual.taken).toBe(3);
  });

  it('an admin cancelling an approved request gives the days back, once', async () => {
    const user = await makeUser('JUNIOR');
    const { data: req } = await ask(user, 'Annual', 5);
    const { data: other } = await ask(user, 'Annual', 3, { offsetWeeks: 4 });
    await approveFully(req._id);
    await approveFully(other._id); // taken 8

    await Promise.allSettled([
      leaveService.cancelRequest(ADMIN, req._id),
      leaveService.cancelRequest(ADMIN, req._id),
    ]);

    expect((await balanceOf(user)).Annual.taken).toBe(3); // a double refund would leave 0
    expect((await LeaveRequest.findById(req._id)).status).toBe('Cancelled');
  });

  it('deleting an approved request gives the days back', async () => {
    const user = await makeUser('JUNIOR');
    const { data: req } = await ask(user, 'Annual', 5);
    await approveFully(req._id);

    await leaveService.deleteRequest(ADMIN, req._id);

    expect((await balanceOf(user)).Annual.taken).toBe(0);
  });

  it('an old Emergency request is approved against Casual', async () => {
    const user = await makeUser('JUNIOR');
    const legacy = await LeaveRequest.create({
      user: user._id,
      leaveType: 'Emergency',
      ...workingDays(2),
      daysRequested: 2,
      reason: 'Old emergency request',
    });

    await leaveService.approveRequest(ADMIN, legacy._id);

    expect((await balanceOf(user)).Casual.taken).toBe(2);
  });
});

// ── HTTP API ─────────────────────────────────────────────────────────────────

describe('leave API', () => {
  let supervisor;
  beforeEach(async () => {
    supervisor = await makeUser(null, { name: 'Line Supervisor' });
  });

  const futureBody = (leaveType, days = 2) => {
    const { startDate, endDate } = workingDays(days);
    return { leaveType, startDate, endDate, reason: 'Family matters to attend to', ...formFields(supervisor) };
  };

  it('rejects the retired Emergency type for new requests', async () => {
    const user = await makeUser('JUNIOR');
    mockCurrentUser = { userId: String(user._id), role: 'staff' };

    const res = await request(app).post('/api/v2/leave/requests').send(futureBody('Emergency'));

    expect(res.status).toBe(400);
    expect(res.body.errors.join(' ')).toMatch(/Casual/);
  });

  it.each(['Paternity', 'Sick'])('refuses new %s requests (not on the HR sheet)', async (leaveType) => {
    const user = await makeUser('JUNIOR');
    mockCurrentUser = { userId: String(user._id), role: 'staff' };

    const res = await request(app).post('/api/v2/leave/requests').send(futureBody(leaveType));

    expect(res.status).toBe(400);
    expect(res.body.errors.join(' ')).toMatch(/Invalid leave type/);
    expect(res.body.errors.join(' ')).not.toMatch(new RegExp(leaveType));
    expect(await LeaveRequest.countDocuments({})).toBe(0);
  });

  it('refuses a Paternity entitlement or policy value', async () => {
    const user = await makeUser('JUNIOR');
    mockCurrentUser = { userId: String(new mongoose.Types.ObjectId()), role: 'admin' };

    const entitlement = await request(app).put(`/api/v2/leave/balance/${user._id}`).send({ leaveType: 'Paternity', entitlement: 5 });
    const policy = await request(app).put('/api/v2/leave/policy').send({ Paternity: 5 });

    expect(entitlement.status).toBe(400);
    expect(policy.status).toBe(400); // no recognised leave type in the body
  });

  it('accepts the new Casual, Exam and Compassionate types', async () => {
    const user = await makeUser('JUNIOR');
    mockCurrentUser = { userId: String(user._id), role: 'staff' };

    for (const type of ['Casual', 'Exam', 'Compassionate']) {
      await LeaveRequest.deleteMany({});
      const res = await request(app).post('/api/v2/leave/requests').send(futureBody(type));
      expect(res.status).toBe(201);
    }
  });

  it('annual leave without a category returns 400 telling the user to contact HR', async () => {
    const user = await makeUser(null);
    mockCurrentUser = { userId: String(user._id), role: 'staff' };

    const res = await request(app).post('/api/v2/leave/requests').send(futureBody('Annual'));

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/category hasn't been set/i);
    expect(res.body.detail.reason).toMatch(/contact HR/i);
  });

  it('PUT /category/:userId — admin sets the category and gets the new balance', async () => {
    const user = await makeUser(null);
    mockCurrentUser = ADMIN;

    const res = await request(app).put(`/api/v2/leave/category/${user._id}`).send({ category: 'SENIOR' });

    expect(res.status).toBe(200);
    expect(res.body.data.user.leaveCategory).toBe('SENIOR');
    expect(res.body.data.balance.Annual.entitlement).toBe(15);
    expect((await User.findById(user._id)).leaveCategory).toBe('SENIOR');
  });

  it('PUT /category/:userId — staff cannot change categories', async () => {
    const user = await makeUser(null);
    mockCurrentUser = { userId: String(user._id), role: 'staff' };

    const res = await request(app).put(`/api/v2/leave/category/${user._id}`).send({ category: 'MANAGER' });

    expect(res.status).toBe(403);
    expect((await User.findById(user._id)).leaveCategory).toBeNull();
  });

  it.each([
    [{ category: 'BOSS' }, 400],
    [{}, 400],
  ])('PUT /category/:userId with %j returns %i', async (body, status) => {
    const user = await makeUser(null);
    mockCurrentUser = ADMIN;
    const res = await request(app).put(`/api/v2/leave/category/${user._id}`).send(body);
    expect(res.status).toBe(status);
  });

  it('PUT /category/:userId for an unknown user returns 404', async () => {
    mockCurrentUser = ADMIN;
    const res = await request(app)
      .put(`/api/v2/leave/category/${new mongoose.Types.ObjectId()}`)
      .send({ category: 'SENIOR' });
    expect(res.status).toBe(404);
  });

  it("PUT /policy updates one category's annual leave and leaves the others", async () => {
    mockCurrentUser = ADMIN;
    const res = await request(app).put('/api/v2/leave/policy').send({ AnnualByCategory: { JUNIOR: 11 } });

    expect(res.status).toBe(200);
    expect(res.body.data.AnnualByCategory).toEqual({ MANAGER: 20, ASSISTANT_MANAGER: 20, SENIOR: 15, JUNIOR: 11 });
  });

  it.each([
    { AnnualByCategory: { JUNIOR: -1 } },
    { Casual: 2.5 },
    { Casual: 'lots' },
    { AnnualByCategory: 'x' },
  ])('PUT /policy rejects %j', async (body) => {
    mockCurrentUser = ADMIN;
    const res = await request(app).put('/api/v2/leave/policy').send(body);
    expect(res.status).toBe(400);
  });

  it('PUT /balance/:userId with reset drops the override', async () => {
    const user = await makeUser('SENIOR');
    mockCurrentUser = ADMIN;
    await request(app).put(`/api/v2/leave/balance/${user._id}`).send({ leaveType: 'Annual', entitlement: 30 });

    const res = await request(app).put(`/api/v2/leave/balance/${user._id}`).send({ leaveType: 'Annual', reset: true });

    expect(res.status).toBe(200);
    expect(res.body.data.Annual).toEqual(expect.objectContaining({ entitlement: 15, override: false }));
  });
});

// ── Import script ────────────────────────────────────────────────────────────

describe('staff sheet import', () => {
  const u = (name, id = new mongoose.Types.ObjectId()) => ({ _id: id, name });
  const row = (name, category = 'SENIOR') => ({ line: 2, name, category });

  describe('name matching', () => {
    it('matches the same name regardless of case, punctuation and word order', () => {
      const users = [u('DAVID UMUNNA'), u('Miracle U. Emenike')];
      const r = matchStaff([row('Umunna David'), row('miracle u emenike')], users);
      expect(r.matched.map((m) => [m.user.name, m.how])).toEqual([
        ['DAVID UMUNNA', 'reordered'],
        ['Miracle U. Emenike', 'exact'],
      ]);
    });

    it('only suggests a partial match (missing middle name/initial), never applies it', () => {
      const r = matchStaff([row('Miracle U. Emenike'), row('Godwin Ifeanyichukwu Okafor')], [
        u('Miracle Emenike'),
        u('Godwin Okafor'),
      ]);
      expect(r.matched).toEqual([]);
      expect(r.suggestions.map((s) => s.candidates[0].name)).toEqual(['Miracle Emenike', 'Godwin Okafor']);
    });

    it('does not treat a shared first name as a match', () => {
      const r = matchStaff([row('Samuel Ebeke')], [u('Samuel Nwokeke'), u('Samuel Abode')]);
      expect(r.matched).toEqual([]);
      expect(r.suggestions).toEqual([]);
      expect(r.unmatched).toHaveLength(1);
    });

    it('reports two accounts with the same name instead of picking one', () => {
      const r = matchStaff([row('Emeka Onah')], [u('Emeka Onah'), u('Emeka Onah')]);
      expect(r.matched).toEqual([]);
      expect(r.ambiguous[0].candidates).toHaveLength(2);
    });

    it('reports one account claimed by two sheet rows and applies neither', () => {
      const r = matchStaff([row('Onu Chibuzor', 'SENIOR'), row('Chibuzor Onu', 'JUNIOR')], [u('Chibuzor Onu')]);
      expect(r.matched).toEqual([]);
      expect(r.conflicts).toHaveLength(1);
    });
  });

  async function seedOldData() {
    // Policy and records as they looked before categories existed
    await LeavePolicy.collection.insertOne({ Annual: 21, Sick: 10, Maternity: 90, Paternity: 5, Emergency: 3, Unpaid: 0 });
    const faith = await makeUser(null, { name: 'Faith Okoronkwo' });
    const chisom = await makeUser(null, { name: 'Chisom Mbadiugha' });
    const david = await makeUser(null, { name: 'David Umunna' });
    const stranger = await makeUser(null, { name: 'Not On Sheet' });
    await LeaveBalance.collection.insertOne({
      user: chisom._id,
      year: THIS_YEAR,
      Annual: { entitlement: 21, taken: 14 },
      Sick: { entitlement: 10, taken: 0 },
      Maternity: { entitlement: 90, taken: 0 },
      Paternity: { entitlement: 5, taken: 0 },
      Emergency: { entitlement: 3, taken: 2 },
      Unpaid: { entitlement: 0, taken: 0 },
    });
    await LeaveRequest.collection.insertOne({
      user: chisom._id,
      leaveType: 'Emergency',
      startDate: new Date(THIS_YEAR, 1, 2),
      endDate: new Date(THIS_YEAR, 1, 3),
      daysRequested: 2,
      reason: 'old emergency',
      status: 'Approved',
    });
    return { faith, chisom, david, stranger };
  }

  const sheetRows = () => [
    row('Faith Okoronkwo', 'SENIOR'),
    row('Chisom Mbadiugha', 'JUNIOR'),
    row('Umunna David', 'SENIOR'),
    row('Nobody Here', 'JUNIOR'),
  ];

  it('dry run reports everything and writes nothing', async () => {
    const { chisom } = await seedOldData();

    const report = await applyStaffLeavePolicy({ rows: sheetRows(), apply: false });

    expect(report.policy.changes.map((c) => c.field)).toEqual(
      expect.arrayContaining(['Annual (Senior)', 'Maternity', 'Casual', 'Exam', 'Compassionate'])
    );
    expect(report.emergency).toEqual({ requests: 1, balances: 1, daysMoved: 2 });
    expect(report.categories.changes).toHaveLength(3);
    expect(report.categories.match.unmatched.map((r) => r.name)).toEqual(['Nobody Here']);
    expect(report.categories.withoutCategory.map((x) => x.name)).toEqual(['Not On Sheet']);
    expect(report.overEntitlement).toEqual([
      expect.objectContaining({ name: 'Chisom Mbadiugha', type: 'Annual', taken: 14, entitlement: 10 }),
    ]);

    expect((await LeavePolicy.collection.findOne({})).Annual).toBe(21);
    expect((await User.findById(chisom._id)).leaveCategory).toBeNull();
    expect(await LeaveRequest.collection.countDocuments({ leaveType: 'Emergency' })).toBe(1);
  });

  it('apply sets the policy, renames Emergency to Casual, sets categories and re-syncs balances', async () => {
    const { faith, chisom, david, stranger } = await seedOldData();

    await applyStaffLeavePolicy({ rows: sheetRows(), apply: true });

    const policy = await LeavePolicy.collection.findOne({});
    expect(policy.AnnualByCategory).toEqual({ MANAGER: 20, ASSISTANT_MANAGER: 20, SENIOR: 15, JUNIOR: 10 });
    expect(policy).toEqual(expect.objectContaining({ Casual: 3, Exam: 5, Compassionate: 5, Maternity: 60 }));
    expect(policy.Annual).toBeUndefined();
    expect(policy.Emergency).toBeUndefined();

    expect((await User.findById(faith._id)).leaveCategory).toBe('SENIOR');
    expect((await User.findById(chisom._id)).leaveCategory).toBe('JUNIOR');
    expect((await User.findById(david._id)).leaveCategory).toBe('SENIOR');
    expect((await User.findById(stranger._id)).leaveCategory).toBeNull();

    expect(await LeaveRequest.collection.countDocuments({ leaveType: 'Emergency' })).toBe(0);
    expect(await LeaveRequest.collection.countDocuments({ leaveType: 'Casual' })).toBe(1);

    const raw = await LeaveBalance.collection.findOne({ user: chisom._id, year: THIS_YEAR });
    expect(raw.Emergency).toBeUndefined();
    expect(raw.Casual).toEqual(expect.objectContaining({ entitlement: 3, taken: 2 }));
    expect(raw.Annual).toEqual(expect.objectContaining({ entitlement: 10, taken: 14 }));
    expect((await balanceOf(faith, THIS_YEAR)).Annual.entitlement).toBe(15);
  });

  it('running it again changes nothing', async () => {
    await seedOldData();
    await applyStaffLeavePolicy({ rows: sheetRows(), apply: true });

    const again = await applyStaffLeavePolicy({ rows: sheetRows(), apply: true });

    expect(again.policy.changes).toEqual([]);
    expect(again.policy.retiredFields).toEqual([]);
    expect(again.emergency).toEqual({ requests: 0, balances: 0, daysMoved: 0 });
    expect(again.categories.changes).toEqual([]);
  });
});

// ── Form LF 01: Supervisor -> Head of Department -> MD -> HR ─────────────────

describe('approval chain (form LF 01)', () => {
  const as = (user) => ({ userId: String(user._id), role: user.role });

  // An applicant in PVT, with a head of department, a Director and an HR officer on staff
  async function office({ supervisorIsHead = false } = {}) {
    const head = await makeUser(null, { name: 'Head of PVT', Department: 'PVT' });
    await Department.create({ name: 'PVT', headOfDepartment: { user: head._id } });
    const applicant = await makeUser('JUNIOR', { name: 'Applicant', Department: 'PVT' });
    const supervisor = supervisorIsHead ? head : await makeUser(null, { name: 'Supervisor', Department: 'PVT' });
    const director = await makeUser(null, { name: 'The MD', role: 'Director' });
    const hr = await makeUser(null, { name: 'HR Officer', role: 'human_resources' });
    const bystander = await makeUser(null, { name: 'Someone Else' });
    return { head, applicant, supervisor, director, hr, bystander };
  }

  const apply = (applicant, supervisor, days = 4, extra = {}) =>
    leaveService.createRequest(String(applicant._id), {
      leaveType: 'Annual',
      ...workingDays(days),
      reason: 'Family matters to attend to',
      ...formFields(supervisor),
      ...extra,
    });

  it('a new request waits for the supervisor and keeps the form details', async () => {
    const { applicant, supervisor } = await office();
    const reliever = await makeUser(null, { name: 'Reliever' });

    const { data } = await apply(applicant, supervisor, 4, { reliever: String(reliever._id) });

    expect(data.status).toBe('Pending');
    expect(data.stage).toBe('SUPERVISOR');
    expect(data.supervisor.name).toBe('Supervisor');
    expect(data.reliever.name).toBe('Reliever');
    expect(data.leaveAddress).toBe('12 Example Street, Port Harcourt');
    expect(data.declaredAt).toBeInstanceOf(Date);
    expect(data.snapshot).toMatchObject({ entitlement: 10, carriedOver: 0, taken: 0, pending: 0 });
  });

  it('goes Supervisor -> HOD -> MD -> HR, and only HR takes the days off the balance', async () => {
    const { head, applicant, supervisor, director, hr } = await office();
    const { data: req } = await apply(applicant, supervisor, 4);

    expect((await leaveService.approveRequest(as(supervisor), req._id, 'ok')).data.stage).toBe('HOD');
    expect((await leaveService.approveRequest(as(head), req._id)).data.stage).toBe('MD');
    expect((await leaveService.approveRequest(as(director), req._id)).data.stage).toBe('HR');
    expect((await balanceOf(applicant)).Annual.taken).toBe(0);

    const { data: done } = await leaveService.approveRequest(as(hr), req._id, 'Enjoy');

    expect(done.status).toBe('Approved');
    expect(done.stage).toBeNull();
    expect(done.approvals.map((a) => [a.stage, a.decision, a.byName])).toEqual([
      ['SUPERVISOR', 'Approved', 'Supervisor'],
      ['HOD', 'Approved', 'Head of PVT'],
      ['MD', 'Approved', 'The MD'],
      ['HR', 'Approved', 'HR Officer'],
    ]);
    expect((await balanceOf(applicant)).Annual.taken).toBe(4);
    expect(done.hrConfirmation.confirmedBalance).toBe(6);
    // 4 working days from Monday end on Thursday; work resumes Friday
    const resume = new Date(req.endDate);
    resume.setDate(resume.getDate() + 1);
    expect(new Date(done.hrConfirmation.resumptionDate).toDateString()).toBe(resume.toDateString());
  });

  it('resumption after leave ending on a Friday is the next Monday', async () => {
    const { applicant, supervisor, hr } = await office();
    const { data: req } = await apply(applicant, supervisor, 5); // Mon..Fri
    await toHrStage(req._id);

    const { data: done } = await leaveService.approveRequest(as(hr), req._id);

    expect(new Date(done.hrConfirmation.resumptionDate).getDay()).toBe(1);
  });

  it('only the approver of the current step (or an admin) can sign it', async () => {
    const { head, applicant, supervisor, director, hr, bystander } = await office();
    const { data: req } = await apply(applicant, supervisor);

    for (const wrong of [head, director, hr, bystander]) {
      expect((await failureOf(leaveService.approveRequest(as(wrong), req._id))).message).toBe('FORBIDDEN');
    }
    expect((await failureOf(leaveService.rejectRequest(as(bystander), req._id, 'no'))).message).toBe('FORBIDDEN');
    expect((await LeaveRequest.findById(req._id)).stage).toBe('SUPERVISOR');
  });

  it('nobody approves their own request, not even an admin', async () => {
    const admin = await makeUser('JUNIOR', { role: 'admin' });
    const supervisor = await makeUser(null);
    const { data: req } = await apply(admin, supervisor);

    const err = await failureOf(leaveService.approveRequest(as(admin), req._id));

    expect(err.message).toBe('OWN_REQUEST');
  });

  it('skips the HOD step when the supervisor is the head of department', async () => {
    const { applicant, supervisor } = await office({ supervisorIsHead: true });
    const { data: req } = await apply(applicant, supervisor);

    const { data } = await leaveService.approveRequest(as(supervisor), req._id);

    expect(data.stage).toBe('MD');
    expect(data.approvals.map((a) => [a.stage, a.decision])).toEqual([
      ['SUPERVISOR', 'Approved'],
      ['HOD', 'Skipped'],
    ]);
  });

  it('skips the MD step when a Director already signed as supervisor', async () => {
    const { head, applicant, director } = await office();
    const { data: req } = await apply(applicant, director);

    await leaveService.approveRequest(as(director), req._id);
    const { data } = await leaveService.approveRequest(as(head), req._id);

    expect(data.stage).toBe('HR');
    expect(data.approvals.at(-1)).toMatchObject({ stage: 'MD', decision: 'Skipped' });
  });

  it("with no head of department set, an admin signs that step on the head's behalf", async () => {
    const applicant = await makeUser('JUNIOR', { Department: 'accounts_dep' });
    const supervisor = await makeUser(null);
    const admin = await makeUser(null, { role: 'admin', name: 'Admin' });
    const { data: req } = await apply(applicant, supervisor);
    await leaveService.approveRequest(as(supervisor), req._id);

    const { data } = await leaveService.approveRequest(as(admin), req._id);

    expect(data.stage).toBe('MD');
    expect(data.approvals.at(-1)).toMatchObject({ stage: 'HOD', decision: 'Approved', onBehalf: true, byName: 'Admin' });
  });

  it('disapproval at any step ends the request and frees its days', async () => {
    const { head, applicant, supervisor } = await office();
    const { data: req } = await apply(applicant, supervisor, 10);
    await leaveService.approveRequest(as(supervisor), req._id);

    const { data } = await leaveService.rejectRequest(as(head), req._id, 'Busy season');

    expect(data.status).toBe('Rejected');
    expect(data.stage).toBeNull();
    expect(data.adminComment).toBe('Busy season');
    expect(data.approvals.at(-1)).toMatchObject({ stage: 'HOD', decision: 'Disapproved', comment: 'Busy season' });
    await expect(apply(applicant, supervisor, 10)).resolves.toBeDefined();
  });

  it('a step cannot be signed twice when two approvers act at once', async () => {
    const { applicant, supervisor } = await office();
    const hr2 = await makeUser(null, { role: 'human_resources' });
    const hr3 = await makeUser(null, { role: 'human_resources' });
    const { data: req } = await apply(applicant, supervisor, 3);
    await toHrStage(req._id);

    const results = await Promise.allSettled([
      leaveService.approveRequest(as(hr2), req._id),
      leaveService.approveRequest(as(hr3), req._id),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await balanceOf(applicant)).Annual.taken).toBe(3);
    expect((await LeaveRequest.findById(req._id)).approvals.filter((a) => a.stage === 'HR')).toHaveLength(1);
  });

  it('"to approve" lists only what each person can sign now', async () => {
    const { head, applicant, supervisor, director, hr } = await office();
    const { data: req } = await apply(applicant, supervisor);
    const awaiting = async (u) =>
      (await leaveService.getRequests(as(u), { scope: 'awaiting' })).data.map((r) => String(r._id));

    expect(await awaiting(supervisor)).toEqual([String(req._id)]);
    expect(await awaiting(head)).toEqual([]);
    expect(await awaiting(applicant)).toEqual([]);

    await leaveService.approveRequest(as(supervisor), req._id);
    expect(await awaiting(supervisor)).toEqual([]);
    expect(await awaiting(head)).toEqual([String(req._id)]);
    expect(await awaiting(director)).toEqual([]);

    await leaveService.approveRequest(as(head), req._id);
    expect(await awaiting(director)).toEqual([String(req._id)]);
    await leaveService.approveRequest(as(director), req._id);
    expect(await awaiting(hr)).toEqual([String(req._id)]);
  });

  it("an admin's own request is never in their own \"to approve\" list", async () => {
    for (const role of ['admin', 'global_admin']) {
      const admin = await makeUser('JUNIOR', { role });
      const supervisor = await makeUser(null);
      const other = await makeUser('JUNIOR');
      const { data: mine } = await apply(admin, supervisor);
      const { data: theirs } = await apply(other, supervisor, 2, workingDays(2, { offsetWeeks: 2 }));

      const ids = (await leaveService.getRequests(as(admin), { scope: 'awaiting' })).data.map((r) => String(r._id));

      expect(ids).toContain(String(theirs._id));
      expect(ids).not.toContain(String(mine._id));
      await LeaveRequest.deleteMany({});
    }
  });

  it('an old pending request with no step goes straight to HR', async () => {
    const { applicant, hr } = await office();
    const legacy = await LeaveRequest.create({
      user: applicant._id, leaveType: 'Annual', ...workingDays(2), daysRequested: 2, reason: 'From before LF 01',
    });

    expect((await leaveService.getRequests(as(hr), { scope: 'awaiting' })).data).toHaveLength(1);
    const { data } = await leaveService.approveRequest(as(hr), legacy._id);

    expect(data.status).toBe('Approved');
    expect((await balanceOf(applicant)).Annual.taken).toBe(2);
  });

  it('the supervisor can open the form; an unrelated colleague cannot', async () => {
    const { applicant, supervisor, bystander } = await office();
    const { data: req } = await apply(applicant, supervisor);

    await expect(leaveService.getRequestById(as(supervisor), req._id)).resolves.toBeDefined();
    expect((await failureOf(leaveService.getRequestById(as(bystander), req._id))).message).toBe('FORBIDDEN');
  });

  it('a supervisor who does not exist is refused', async () => {
    const applicant = await makeUser('JUNIOR');
    const ghost = { _id: new mongoose.Types.ObjectId() };

    expect((await failureOf(apply(applicant, ghost))).message).toBe('SUPERVISOR_NOT_FOUND');
  });

  it('planned leave with under two weeks notice is flagged, not blocked; casual leave is not flagged', async () => {
    const applicant = await makeUser('JUNIOR');
    const supervisor = await makeUser(null);
    const soon = new Date();
    soon.setDate(soon.getDate() + 3);
    while (soon.getDay() === 0 || soon.getDay() === 6) soon.setDate(soon.getDate() + 1);
    const body = (leaveType) => ({
      leaveType, startDate: soon, endDate: soon, reason: 'Family matters to attend to', ...formFields(supervisor),
    });

    const { data: annual } = await leaveService.createRequest(String(applicant._id), body('Annual'));
    const { data: casual } = await leaveService.createRequest(String(applicant._id), body('Casual'));
    const { data: planned } = await apply(applicant, supervisor, 1); // January next year

    expect(annual.shortNotice).toBe(true);
    expect(casual.shortNotice).toBe(false);
    expect(planned.shortNotice).toBe(false);
  });
});

describe('carried-over days (entered by HR)', () => {
  it('are added on top of the entitlement', async () => {
    const user = await makeUser('JUNIOR');
    const hr = { userId: String(new mongoose.Types.ObjectId()), role: 'human_resources' };
    await leaveService.setCarriedOver(hr, String(user._id), 'Annual', 3);
    await leaveRepository.setCarriedOver(user._id, YEAR, 'Annual', 3);

    await expect(ask(user, 'Annual', 13)).resolves.toBeDefined();
    const err = await failureOf(ask(user, 'Annual', 1, { offsetWeeks: 4 }));
    expect(err.message).toBe('INSUFFICIENT_BALANCE');

    const { data } = await leaveService.getBalance({ userId: String(user._id), role: 'staff' });
    expect(data.summary.Annual).toMatchObject({ entitlement: 10, carriedOver: 3, balance: 13 });
  });

  it('only admins and HR can enter them', async () => {
    const user = await makeUser('JUNIOR');
    const staff = { userId: String(new mongoose.Types.ObjectId()), role: 'staff' };

    expect((await failureOf(leaveService.setCarriedOver(staff, String(user._id), 'Annual', 3))).message).toBe('FORBIDDEN');
  });
});

describe('LF 01 API', () => {
  it('PUT /balance/:userId with carriedOver records it; bad values are refused', async () => {
    const user = await makeUser('JUNIOR');
    mockCurrentUser = { userId: String(new mongoose.Types.ObjectId()), role: 'human_resources' };

    const bad = await request(app).put(`/api/v2/leave/balance/${user._id}`).send({ leaveType: 'Annual', carriedOver: -1 });
    const ok = await request(app).put(`/api/v2/leave/balance/${user._id}`).send({ leaveType: 'Annual', carriedOver: 4 });

    expect(bad.status).toBe(400);
    expect(ok.status).toBe(200);
    expect((await balanceOf(user, THIS_YEAR)).Annual.carriedOver).toBe(4);
  });

  it('PUT /employee/:userId lets HR set staff ID, joining date and position; staff cannot', async () => {
    const user = await makeUser('JUNIOR');
    const body = { employeeId: 'HAL-042', joiningDate: '2021-03-01', position: 'Lab Technician' };

    mockCurrentUser = { userId: String(new mongoose.Types.ObjectId()), role: 'staff' };
    expect((await request(app).put(`/api/v2/leave/employee/${user._id}`).send(body)).status).toBe(403);

    mockCurrentUser = { userId: String(new mongoose.Types.ObjectId()), role: 'human_resources' };
    const res = await request(app).put(`/api/v2/leave/employee/${user._id}`).send(body);
    expect(res.status).toBe(200);

    mockCurrentUser = { userId: String(user._id), role: 'staff' };
    const balance = await request(app).get('/api/v2/leave/balance');
    expect(balance.body.data.employee).toMatchObject({ employeeId: 'HAL-042', position: 'Lab Technician' });
    expect(new Date(balance.body.data.employee.joiningDate).getFullYear()).toBe(2021);
  });

  it('GET /balance sends the user ID, role and account date for the form to fall back on', async () => {
    const user = await makeUser('JUNIOR', { role: 'Accountant' });
    mockCurrentUser = { userId: String(user._id), role: 'Accountant' };

    const { body } = await request(app).get('/api/v2/leave/balance');

    expect(body.data.employee).toMatchObject({ _id: String(user._id), role: 'Accountant', employeeId: '', position: '' });
    expect(new Date(body.data.employee.createdAt).getTime()).toBe(user.createdAt.getTime());
  });

  it('PUT /employee/:userId refuses a bad date', async () => {
    const user = await makeUser('JUNIOR');
    mockCurrentUser = { userId: String(new mongoose.Types.ObjectId()), role: 'admin' };

    const res = await request(app).put(`/api/v2/leave/employee/${user._id}`).send({ joiningDate: 'not a date' });

    expect(res.status).toBe(400);
  });

  it('GET /colleagues lists everyone but the caller', async () => {
    const me = await makeUser(null, { name: 'Me' });
    await makeUser(null, { name: 'Ada' });
    await makeUser(null, { name: 'Bayo' });
    mockCurrentUser = { userId: String(me._id), role: 'staff' };

    const res = await request(app).get('/api/v2/leave/colleagues');

    expect(res.status).toBe(200);
    expect(res.body.data.map((u) => u.name)).toEqual(['Ada', 'Bayo']);
  });

  it('GET /requests?scope=awaiting returns what the caller can sign', async () => {
    const applicant = await makeUser('JUNIOR');
    const supervisor = await makeUser(null);
    await ask(applicant, 'Annual', 2); // a different supervisor
    await leaveService.createRequest(String(applicant._id), {
      leaveType: 'Annual', ...workingDays(2, { offsetWeeks: 3 }), reason: 'Family matters to attend to',
      ...formFields(supervisor),
    });
    mockCurrentUser = { userId: String(supervisor._id), role: 'staff' };

    const res = await request(app).get('/api/v2/leave/requests?scope=awaiting');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });
});

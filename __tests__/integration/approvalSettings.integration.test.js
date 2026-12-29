/**
 * Approval settings (global admins): who approves purchase requests per department.
 *
 * Real: ApprovalRule, PurchaseOrder, User, approverRouting + approvalSettings services, routes/v2/approvalSettings.
 * Mocked: Redis sessions.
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
};
jest.mock('redis', () => ({ createClient: jest.fn(() => mockRedisClient) }));

const ApprovalRule  = require('../../models/ApprovalRule');
const PurchaseOrder = require('../../models/PurchaseOrder');
const User          = require('../../models/users_');
const { computeApprovers } = require('../../services/approverRouting.service');
const routes        = require('../../routes/v2/approvalSettings.routes');

const { LEVEL2_KEY } = ApprovalRule;
let mongod, app;
let gadmin, director, wmManager, facility, otherWm, hr, auditor, noRights, staff, pvtManager;

const session = (name, user) => {
  mockSessions[name] = JSON.stringify({ userId: String(user._id), role: user.role, name: user.name, email: user.email });
};
const call = (method, url, who = 'gadmin') => request(app)[method](`/api/v2/approval-settings${url}`).set('Cookie', [`sessionId=${who}`]);
const chainOf = async (id) => {
  const o = await PurchaseOrder.findById(id).lean();
  return o.PendingApprovals.map((p) => `${String(p.Reviewer)}:${p.Level}`).sort();
};
const entry = (u, level) => `${String(u._id)}:${level}`;
let seq = 0;
const makeOrder = (requester, extra = {}) => PurchaseOrder.create({
  staff: requester._id, remarks: 'r', Title: 'T', orderNumber: `PO-AS-${++seq}`, ...extra,
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([User.syncIndexes(), PurchaseOrder.syncIndexes(), ApprovalRule.syncIndexes()]);

  const mk = (name, role, Department, extra = {}) =>
    User.create({ name, role, Department, email: `${name.replace(/\s/g, '')}@t.com`, password: 'x', canApprove: true, ...extra });
  gadmin     = await mk('Global Admin', 'global_admin', 'IT');
  director   = await mk('The Director', 'Director', 'Administration');
  wmManager  = await mk('Wm Manager', 'Waste Management Manager', 'waste_management_dep');
  facility   = await mk('Fac Manager', 'Facility Manager', 'waste_management_dep');
  otherWm    = await mk('Other Approver', 'staff', 'waste_management_dep');
  hr         = await mk('Hr Person', 'human_resources', 'Human resources');
  auditor    = await mk('Audit Person', 'internal_auditor', 'Administration');
  pvtManager = await mk('Pvt Manager', 'PVT_manager', 'PVT');
  noRights   = await mk('No Rights', 'staff', 'waste_management_dep', { canApprove: false });
  staff      = await mk('Plain Staff', 'staff', 'waste_management_dep', { canApprove: false });
  session('gadmin', gadmin);
  session('director', director);
  session('staff', staff);

  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/v2/approval-settings', routes);
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([ApprovalRule.deleteMany({}), PurchaseOrder.deleteMany({})]);
  await User.updateMany({}, { WorkStatus: 'On-Site' });
});

describe('access', () => {
  it.each([['staff'], ['director']])('refuses %s (global admins only)', async (who) => {
    const res = await call('get', '/', who);
    expect(res.status).toBe(403);
  });

  it('lets a global admin in', async () => {
    expect((await call('get', '/')).status).toBe(200);
  });
});

describe('reading settings', () => {
  it('shows each department\'s current (role-based) approvers and a warning until set', async () => {
    const res = await call('get', '/');
    const wm = res.body.data.departments.find((d) => d.department === 'waste_management_dep');
    expect(wm.hasRule).toBe(false);
    expect(wm.approvers.map((a) => a.name).sort()).toEqual(['Fac Manager', 'Wm Manager']);
    expect(wm.warnings.join(' ')).toMatch(/role-based/);
    expect(res.body.data.level2.approvers.map((a) => a.name).sort()).toEqual(['Audit Person', 'Hr Person']);
  });

  it('offers only people with approval rights as approvers', async () => {
    const res = await call('get', '/eligible-approvers?search=no');
    expect(res.body.data.map((u) => u.name)).not.toContain('No Rights');
    const all = await call('get', '/eligible-approvers');
    expect(all.body.data.every((u) => u.canApprove)).toBe(true);
    expect(all.body.data.map((u) => u.name)).not.toContain('Plain Staff');
  });
});

describe('department rules', () => {
  it('refuses someone without approval rights', async () => {
    const res = await call('put', '/departments/waste_management_dep').send({ approvers: [String(noRights._id)] });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/approval rights.*No Rights/);
  });

  it('routes new requests to the listed people (plus Level 2) and records who changed it', async () => {
    const res = await call('put', '/departments/waste_management_dep').send({ approvers: [String(otherWm._id)] });
    expect(res.status).toBe(200);

    const { pendingApprovals } = await computeApprovers({ requester: staff });
    expect(pendingApprovals.map((p) => `${p.Reviewer}:${p.Level}`).sort())
      .toEqual([entry(otherWm, 1), entry(hr, 2), entry(auditor, 2)].sort());

    const rule = await ApprovalRule.findOne({ key: 'waste_management_dep' }).lean();
    expect(rule.history.at(-1)).toMatchObject({ byName: 'Global Admin', change: expect.stringMatching(/added Other Approver/) });
  });

  it('gives a department whose managers have other roles real approvers', async () => {
    const before = await computeApprovers({ requester: { _id: new mongoose.Types.ObjectId(), role: 'staff', Department: 'PVT' } });
    expect(before.pendingApprovals.some((p) => String(p.Reviewer) === String(pvtManager._id))).toBe(false);

    await call('put', '/departments/PVT').send({ approvers: [String(pvtManager._id)] });
    const after = await computeApprovers({ requester: { _id: new mongoose.Types.ObjectId(), role: 'staff', Department: 'PVT' } });
    expect(after.pendingApprovals).toContainEqual(expect.objectContaining({ Reviewer: pvtManager._id, Level: 1 }));
  });

  it('applies exceptions (requester role never routed to approver role)', async () => {
    await call('put', '/departments/waste_management_dep').send({
      approvers: [String(facility._id), String(otherWm._id)],
      exceptions: [{ requesterRole: 'Waste Management Manager', approverRole: 'Facility Manager' }],
    });
    const { pendingApprovals } = await computeApprovers({ requester: wmManager });
    const reviewers = pendingApprovals.map((p) => String(p.Reviewer));
    expect(reviewers).toContain(String(otherWm._id));
    expect(reviewers).not.toContain(String(facility._id));
  });

  it('skips listed approvers who are on leave', async () => {
    await User.updateOne({ _id: otherWm._id }, { WorkStatus: 'On-Leave' });
    await call('put', '/departments/waste_management_dep').send({ approvers: [String(otherWm._id), String(facility._id)] });
    const { pendingApprovals } = await computeApprovers({ requester: staff });
    expect(pendingApprovals.map((p) => String(p.Reviewer))).not.toContain(String(otherWm._id));
  });

  it('removing a rule goes back to role-based routing', async () => {
    await call('put', '/departments/waste_management_dep').send({ approvers: [String(otherWm._id)] });
    const res = await call('delete', '/departments/waste_management_dep');
    expect(res.body.data.removed).toBe(true);
    const { pendingApprovals } = await computeApprovers({ requester: staff });
    expect(pendingApprovals.map((p) => String(p.Reviewer))).toContain(String(wmManager._id));
  });

  it('rejects an unknown department', async () => {
    expect((await call('put', '/departments/Nowhere').send({ approvers: [] })).status).toBe(404);
  });
});

describe('open requests follow a rule change', () => {
  it('updates a pending request nobody has acted on yet', async () => {
    const order = await makeOrder(staff, { PendingApprovals: [{ Reviewer: wmManager._id, Level: 1 }, { Reviewer: hr._id, Level: 2 }] });

    const res = await call('put', '/departments/waste_management_dep').send({ approvers: [String(otherWm._id)] });

    expect(res.body.data.openRequests.updated).toBe(1);
    expect(await chainOf(order._id)).toEqual([entry(otherWm, 1), entry(hr, 2), entry(auditor, 2)].sort());
  });

  it('keeps approvals already given and never asks that person again', async () => {
    // Wm Manager already approved; HR still to approve.
    const order = await makeOrder(staff, {
      Approvals: [{ admin: 'Wm Manager', status: 'Approved' }],
      PendingApprovals: [{ Reviewer: hr._id, Level: 2 }],
    });

    await call('put', '/departments/waste_management_dep').send({ approvers: [String(wmManager._id), String(otherWm._id)] });

    const chain = await chainOf(order._id);
    expect(chain).not.toContain(entry(wmManager, 1));
    expect(chain).toEqual([entry(otherWm, 1), entry(hr, 2), entry(auditor, 2)].sort());
    const saved = await PurchaseOrder.findById(order._id).lean();
    expect(saved.Approvals).toHaveLength(1);
  });

  it('never empties a chain: if everyone named already approved, it is left and reported', async () => {
    await call('put', '/level2').send({ approvers: [] });
    const order = await makeOrder(staff, {
      Approvals: [{ admin: 'Other Approver', status: 'Approved' }],
      PendingApprovals: [{ Reviewer: wmManager._id, Level: 1 }],
    });

    const res = await call('put', '/departments/waste_management_dep').send({ approvers: [String(otherWm._id)] });

    expect(await chainOf(order._id)).toEqual([entry(wmManager, 1)]);
    expect(res.body.data.openRequests.skipped).toEqual([
      expect.objectContaining({ orderNumber: order.orderNumber, reason: expect.stringMatching(/already approved/) }),
    ]);
  });

  it('leaves closed requests alone', async () => {
    const done = await makeOrder(staff, { status: 'Approved', PendingApprovals: [] });
    await call('put', '/departments/waste_management_dep').send({ approvers: [String(otherWm._id)] });
    expect(await chainOf(done._id)).toEqual([]);
  });

  it('a Level 2 change updates open requests in every department', async () => {
    const order = await makeOrder(staff, { PendingApprovals: [{ Reviewer: wmManager._id, Level: 1 }, { Reviewer: hr._id, Level: 2 }] });

    await call('put', '/level2').send({ approvers: [String(auditor._id)] });

    const chain = await chainOf(order._id);
    expect(chain).toContain(entry(auditor, 2));
    expect(chain).not.toContain(entry(hr, 2));
  });
});

describe('import current setup', () => {
  it('creates rules that route exactly as before', async () => {
    const requesters = [staff, wmManager, { _id: new mongoose.Types.ObjectId(), role: 'staff', Department: 'IT' }];
    const before = await Promise.all(requesters.map((r) => computeApprovers({ requester: r })));

    const res = await call('post', '/import');
    expect(res.body.data.created).toEqual(expect.arrayContaining(['waste_management_dep', LEVEL2_KEY]));

    const after = await Promise.all(requesters.map((r) => computeApprovers({ requester: r })));
    const norm = (x) => x.pendingApprovals.map((p) => `${p.Reviewer}:${p.Level}`).sort();
    after.forEach((a, i) => expect(norm(a)).toEqual(norm(before[i])));
  });

  it('does not overwrite a department already set', async () => {
    await call('put', '/departments/waste_management_dep').send({ approvers: [String(otherWm._id)] });
    await call('post', '/import');
    const rule = await ApprovalRule.findOne({ key: 'waste_management_dep' }).lean();
    expect(rule.approvers.map(String)).toEqual([String(otherWm._id)]);
  });
});

describe('preview', () => {
  it('shows who a request from the department would go to now', async () => {
    await call('put', '/departments/waste_management_dep').send({ approvers: [String(otherWm._id)] });
    const res = await call('get', '/departments/waste_management_dep/preview');
    expect(res.body.data.approvers.map((a) => `${a.name}:${a.level}`).sort())
      .toEqual(['Audit Person:2', 'Hr Person:2', 'Other Approver:1']);
  });
});

describe('approvers tab', () => {
  it('counts pending approvals per approver', async () => {
    await makeOrder(staff, { PendingApprovals: [{ Reviewer: hr._id, Level: 2 }] });
    await makeOrder(staff, { PendingApprovals: [{ Reviewer: hr._id, Level: 2 }, { Reviewer: wmManager._id, Level: 1 }] });
    await makeOrder(staff, { status: 'Completed', PendingApprovals: [{ Reviewer: hr._id, Level: 2 }] });

    const res = await call('get', '/approvers');
    expect(res.body.data.find((a) => a.name === 'Hr Person').pendingApprovals).toBe(2);
  });

  it('reassigns pending approvals, keeping the level', async () => {
    const a = await makeOrder(staff, { PendingApprovals: [{ Reviewer: hr._id, Level: 2 }, { Reviewer: wmManager._id, Level: 1 }] });
    const b = await makeOrder(staff, { PendingApprovals: [{ Reviewer: hr._id, Level: 2 }, { Reviewer: auditor._id, Level: 2 }] });
    const own = await makeOrder(auditor, { PendingApprovals: [{ Reviewer: hr._id, Level: 2 }] });

    const res = await call('post', `/approvers/${hr._id}/reassign`).send({ toUserId: String(auditor._id) });

    expect(res.body.data).toMatchObject({ reassigned: 1, removedDuplicate: 1 });
    expect(res.body.data.skipped).toEqual([expect.objectContaining({ orderNumber: own.orderNumber })]);
    expect(await chainOf(a._id)).toEqual([entry(auditor, 2), entry(wmManager, 1)].sort());
    expect(await chainOf(b._id)).toEqual([entry(auditor, 2)]);
    expect(await chainOf(own._id)).toEqual([entry(hr, 2)]);
  });

  it('will not reassign to someone without approval rights', async () => {
    const res = await call('post', `/approvers/${hr._id}/reassign`).send({ toUserId: String(noRights._id) });
    expect(res.status).toBe(400);
  });
});

/**
 * Extra approval steps (Levels 3-6) a global admin adds to a department:
 *  - one approval from anyone in an extra step completes it
 *  - extra steps act in order, after Level 1 and Level 2
 *  - at most 6 steps in total
 *  - Levels 1 and 2 behave exactly as before (everyone approves, no ordering check)
 *
 * Real: PurchaseOrder, User, ApprovalRule, routes/v1/orders.js (approve/reject), routing,
 *       approval settings service. Mocked: Redis sessions, notifications, email, storage.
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
jest.mock('../../emailnotification/emailNotification', () => jest.fn().mockResolvedValue());
jest.mock('../../Uploadexceltodrive', () => jest.fn().mockResolvedValue());
jest.mock('../../exporttoexcel', () => jest.fn().mockResolvedValue());
jest.mock('../../middlewares/monitorLogger',   () => (_req, _res, next) => next());
jest.mock('../../middlewares/usemonitor',      () => (_req, _res, next) => next());
jest.mock('../../middlewares/TwoFactorVerify', () => (_req, _res, next) => next());
jest.mock('../../Global_Functions/firebasePushNotification', () => ({ sendPushNotification: jest.fn().mockResolvedValue() }));
jest.mock('../../googlecloudstorage.service', () => ({
  uploadFileToCloud: jest.fn(), uploadBufferToCloud: jest.fn(), downloadFileFromCloud: jest.fn(), deleteFileFromCloud: jest.fn(),
}));
jest.mock('../../googledriveservice', () => ({
  uploadFileToDrive: jest.fn(), downloadFileFromDrive: jest.fn(), deleteFileFromDrive: jest.fn(),
}));

const PurchaseOrder = require('../../models/PurchaseOrder');
const ApprovalRule  = require('../../models/ApprovalRule');
const User          = require('../../models/users_');
const ordersRouter  = require('../../routes/v1/orders');
const { computeApprovers } = require('../../services/approverRouting.service');
const settings = require('../../services/approvalSettings.service');

const DEPT = 'waste_management_dep';
let mongod, app;
let requester, mgr, hr, fin1, fin2, md, noRights;
const actor = { userId: String(new mongoose.Types.ObjectId()), name: 'Global Admin' };

const chain = async (id) => (await PurchaseOrder.findById(id).lean()).PendingApprovals
  .map((p) => `${p.Reviewer}:${p.Level}`).sort();
const e = (u, level) => `${u._id}:${level}`;
const act = (who, order, verb = 'approve') => request(app)
  .put(`/api/orders/${order._id}/${verb}`).set('Cookie', [`sessionId=${who.name}`]).send({ adminName: who.name, comment: 'ok' });

let seq = 0;
const orderWithChain = async (extra = {}) => {
  const { pendingApprovals } = await computeApprovers({ requester });
  return PurchaseOrder.create({ staff: requester._id, Title: 'T', remarks: 'r', orderNumber: `PO-STEP-${++seq}`, PendingApprovals: pendingApprovals, ...extra });
};
const saveSteps = (extraSteps, approvers = [mgr]) => settings.saveDepartmentRule(DEPT, {
  approvers: approvers.map((u) => String(u._id)),
  ...(extraSteps === undefined ? {} : { extraSteps: extraSteps.map((s) => ({ approvers: s.map((u) => String(u._id)) })) }),
}, actor);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([User.syncIndexes(), PurchaseOrder.syncIndexes(), ApprovalRule.syncIndexes()]);

  const mk = (name, role, extra = {}) => User.create({ name, role, Department: DEPT, email: `${name}@t.com`, password: 'x', canApprove: true, ...extra });
  requester = await mk('Req', 'staff', { canApprove: false });
  mgr  = await mk('Mgr', 'Waste Management Manager');
  hr   = await mk('Hr', 'human_resources', { Department: 'Human resources' });
  fin1 = await mk('Fin1', 'Financial_manager', { Department: 'accounts_dep' });
  fin2 = await mk('Fin2', 'staff', { Department: 'accounts_dep' });
  md   = await mk('Md', 'Director', { Department: 'Administration' });
  noRights = await mk('NoRights', 'staff', { canApprove: false });
  for (const u of [mgr, hr, fin1, fin2, md]) {
    mockSessions[u.name] = JSON.stringify({ userId: String(u._id), role: u.role, name: u.name, email: u.email, canApprove: true });
  }

  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/orders', ordersRouter);
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([PurchaseOrder.deleteMany({}), ApprovalRule.deleteMany({})]);
  await User.updateMany({}, { WorkStatus: 'On-Site' });
  await settings.saveLevel2({ approvers: [String(hr._id)] }, actor);
});

describe('routing with extra steps', () => {
  it('puts extra steps after Level 1 and Level 2, as Levels 3 and up', async () => {
    await saveSteps([[fin1, fin2], [md]]);
    const { pendingApprovals } = await computeApprovers({ requester });
    expect(pendingApprovals.map((p) => `${p.Reviewer}:${p.Level}`).sort())
      .toEqual([e(mgr, 1), e(hr, 2), e(fin1, 3), e(fin2, 3), e(md, 4)].sort());
  });

  it('leaves departments without extra steps exactly as before', async () => {
    await saveSteps(undefined);
    const { pendingApprovals } = await computeApprovers({ requester });
    expect(pendingApprovals.map((p) => `${p.Reviewer}:${p.Level}`).sort()).toEqual([e(mgr, 1), e(hr, 2)].sort());
  });

  it('skips people on leave and a step left with nobody', async () => {
    await saveSteps([[fin1], [md]]);
    await User.updateOne({ _id: fin1._id }, { WorkStatus: 'On-Leave' });
    const { pendingApprovals } = await computeApprovers({ requester });
    expect(pendingApprovals.map((p) => `${p.Reviewer}:${p.Level}`).sort()).toEqual([e(mgr, 1), e(hr, 2), e(md, 4)].sort());
  });

  it('does not ask someone again in a later step', async () => {
    await saveSteps([[mgr, fin1]]);
    const { pendingApprovals } = await computeApprovers({ requester });
    expect(pendingApprovals.map((p) => `${p.Reviewer}:${p.Level}`).sort()).toEqual([e(mgr, 1), e(hr, 2), e(fin1, 3)].sort());
  });
});

describe('approving', () => {
  beforeEach(() => saveSteps([[fin1, fin2], [md]]));

  it('runs the steps in order, and one approval completes an extra step', async () => {
    const order = await orderWithChain();

    const early = await act(fin1, order);
    expect(early.status).toBe(403);
    expect(early.body.message).toBe('Waiting for earlier approval steps');

    expect((await act(mgr, order)).status).toBe(200);
    expect((await act(hr, order)).status).toBe(200);
    expect((await act(md, order)).status).toBe(403); // step 3 still open

    expect((await act(fin2, order)).status).toBe(200);
    expect(await chain(order._id)).toEqual([e(md, 4)]); // Fin1 no longer needed

    expect((await act(fin1, order)).status).toBe(403); // off the chain
    expect((await act(md, order)).status).toBe(200);
    expect(await chain(order._id)).toEqual([]);
  });

  it('keeps Levels 1 and 2 as before: everyone approves, Level 2 may act while Level 1 is pending', async () => {
    const order = await orderWithChain();
    expect((await act(hr, order)).status).toBe(200);
    expect(await chain(order._id)).toEqual([e(mgr, 1), e(fin1, 3), e(fin2, 3), e(md, 4)].sort());
  });

  it('does not let a later step reject before its turn', async () => {
    const order = await orderWithChain();
    const res = await act(md, order, 'reject');
    expect(res.status).toBe(403);
    expect((await PurchaseOrder.findById(order._id).lean()).Approvals).toEqual([]);
  });
});

describe('approval settings with extra steps', () => {
  it('allows at most 6 steps in total', async () => {
    await expect(saveSteps([[fin1], [fin2], [md], [hr], [mgr]])).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/At most 6 steps/) });
    await expect(saveSteps([[fin1], [fin2], [md], [hr]])).resolves.toBeDefined();
  });

  it('refuses an empty step or someone without approval rights', async () => {
    await expect(saveSteps([[fin1], []])).rejects.toMatchObject({ status: 400, message: 'Step 4 has no approvers' });
    await expect(saveSteps([[noRights]])).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/NoRights/) });
  });

  it('keeps the saved steps when a save leaves them out', async () => {
    await saveSteps([[fin1], [md]]);
    await saveSteps(undefined, [mgr, fin2]);
    const rule = await ApprovalRule.findOne({ key: DEPT }).lean();
    expect(rule.extraSteps.map((s) => s.approvers.map(String))).toEqual([[String(fin1._id)], [String(md._id)]]);
  });

  it('shows the steps, the limit and step warnings, and records the change', async () => {
    await saveSteps([[fin1], [md]]);
    await User.updateOne({ _id: md._id }, { WorkStatus: 'On-Leave' });
    const dept = (await settings.getSettings()).departments.find((d) => d.department === DEPT);
    expect(dept.extraSteps.map((s) => [s.level, s.approvers.map((a) => a.name)])).toEqual([[3, ['Fin1']], [4, ['Md']]]);
    expect(dept.maxExtraSteps).toBe(4);
    expect(dept.warnings).toContain('Step 4: everyone is on leave, so it is skipped');
    expect(dept.history[0].change).toMatch(/extra steps: 2 after Level 2/);
  });

  it('updates open requests without reopening a step someone already approved', async () => {
    await saveSteps([[fin1, fin2]]);
    const order = await orderWithChain();
    await act(mgr, order);
    await act(hr, order);
    await act(fin1, order); // completes step 3
    expect(await chain(order._id)).toEqual([]);

    // Not finished yet in another order: Fin1 approved, but the chain was never trimmed (old data)
    const old = await orderWithChain({ Approvals: [{ admin: 'Mgr', status: 'Approved' }, { admin: 'Hr', status: 'Approved' }, { admin: 'Fin1', status: 'Approved' }] });
    await saveSteps([[fin1, fin2], [md]]);
    expect(await chain(old._id)).toEqual([e(md, 4)]);
  });
});

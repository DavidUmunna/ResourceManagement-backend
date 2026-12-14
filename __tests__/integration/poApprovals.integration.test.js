/**
 * Every purchase order is created WITH its approval chain, or not at all.
 *
 * Real: PurchaseOrder, User, OrderSubmissionLock, File models, routes/v1/orders.js
 *       (create), routes/v1/fileupload.js, approval routing, RequestController
 *       and the MigratePendingApprovals repair script.
 * Mocked: Redis sessions, GCS/Drive storage, push notifications, email.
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
jest.mock('../../Global_Functions/firebasePushNotification', () => ({
  sendPushNotification: jest.fn().mockResolvedValue(),
}));
let mockObjectSeq = 0;
jest.mock('../../googlecloudstorage.service', () => ({
  uploadFileToCloud: jest.fn(async (_path, name) => ({ objectName: `obj-${++mockObjectSeq}-${name}`, bucket: 'test-bucket' })),
  uploadBufferToCloud:   jest.fn(),
  downloadFileFromCloud: jest.fn(),
  deleteFileFromCloud:   jest.fn().mockResolvedValue(),
}));
jest.mock('../../googledriveservice', () => ({
  uploadFileToDrive: jest.fn(), downloadFileFromDrive: jest.fn(), deleteFileFromDrive: jest.fn().mockResolvedValue(),
}));

const PurchaseOrder       = require('../../models/PurchaseOrder');
const OrderSubmissionLock = require('../../models/OrderSubmissionLock');
const FileModel           = require('../../models/file');
const User                = require('../../models/users_');
const { deleteFileFromCloud } = require('../../googlecloudstorage.service');
const ordersRouter = require('../../routes/v1/orders');
const uploadRouter = require('../../routes/v1/fileupload');
const { repairMissingApprovals } = require('../../migrationScripts/MigratePendingApprovals');

let mongod;
let app;
let alice, manager, auditor, admin;

const BODY = {
  Title: 'Office printer toner',
  supplier: 'Acme Supplies Ltd',
  products: [{ name: 'Toner black', quantity: 4, price: 25000 }],
  remarks: 'Printers on the 2nd floor are out',
};

const createOrder = (body, key) => {
  const r = request(app).post('/api/orders').set('Cookie', ['sessionId=alice']);
  if (key) r.set('Idempotency-Key', key);
  return r.send(body);
};
const upload = () =>
  request(app).post('/api/fileupload/create').set('Cookie', ['sessionId=alice'])
    .attach('file', Buffer.from('fake-png-bytes'), { filename: 'quote.png', contentType: 'image/png' });

const reviewerIds = (order) => order.PendingApprovals.map((p) => String(p.Reviewer)).sort();
const ids = (...users) => users.map((u) => String(u._id)).sort();
const setLeave = (users, WorkStatus) => User.updateMany({ _id: { $in: users.map((u) => u._id) } }, { WorkStatus });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([PurchaseOrder.syncIndexes(), OrderSubmissionLock.syncIndexes(), User.syncIndexes()]);

  const base = { password: 'x', Department: 'waste_management_dep' };
  alice   = await User.create({ ...base, name: 'Alice', email: 'alice@test.com', role: 'staff' });
  manager = await User.create({ ...base, name: 'Mgr', email: 'mgr@test.com', role: 'Waste Management Manager', canApprove: true });
  auditor = await User.create({ ...base, name: 'Aud', email: 'aud@test.com', role: 'internal_auditor', canApprove: true, Department: 'Administration' });
  admin   = await User.create({ ...base, name: 'Admin', email: 'admin@test.com', role: 'global_admin', canApprove: true, Department: 'IT' });
  mockSessions.alice = JSON.stringify({ userId: String(alice._id), role: 'staff', email: alice.email, Department: 'waste_management_dep' });

  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/orders', ordersRouter);
  app.use('/api/fileupload', uploadRouter);
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  jest.restoreAllMocks();
  deleteFileFromCloud.mockClear();
  await Promise.all([PurchaseOrder.deleteMany({}), OrderSubmissionLock.deleteMany({}), FileModel.deleteMany({})]);
  await User.updateMany({}, { WorkStatus: 'On-Site', canApprove: true });
  await User.updateOne({ _id: alice._id }, { canApprove: false });
});

describe('POST /api/orders assigns the approval chain with the order', () => {
  it('saves the department approvers on the order itself', async () => {
    const res = await createOrder(BODY);

    expect(res.status).toBe(201);
    const order = await PurchaseOrder.findById(res.body.newOrder._id).lean();
    expect(reviewerIds(order)).toEqual(ids(manager, auditor));
  });

  it('falls back to global admins when every other approver is on leave', async () => {
    await setLeave([manager, auditor, admin], 'On-Leave');

    const res = await createOrder({ ...BODY, Title: 'all away' });

    expect(res.status).toBe(201);
    const order = await PurchaseOrder.findById(res.body.newOrder._id).lean();
    expect(reviewerIds(order)).toEqual(ids(admin));
  });

  it('refuses the order (and discards its attachment) when nobody at all can approve', async () => {
    await User.updateMany({ _id: { $ne: alice._id } }, { canApprove: false });
    const up = await upload();

    const res = await createOrder({ ...BODY, Title: 'nobody', fileRefs: up.body.files._id });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('NO_APPROVERS');
    expect(await PurchaseOrder.countDocuments()).toBe(0);
    expect(deleteFileFromCloud).toHaveBeenCalled();
  });

  it('frees the precheck reservation on NO_APPROVERS, so a later resubmission is not blocked', async () => {
    await User.updateMany({ _id: { $ne: alice._id } }, { canApprove: false });
    const precheck = (key) =>
      request(app).post('/api/orders/precheck').set('Cookie', ['sessionId=alice']).set('Idempotency-Key', key).send(BODY);

    expect((await precheck('key-a')).status).toBe(200);
    expect((await createOrder(BODY, 'key-a')).status).toBe(422);

    // An admin restores an approver; the user submits the same request again.
    await User.updateOne({ _id: manager._id }, { canApprove: true });
    expect((await precheck('key-b')).status).toBe(200);
    const res = await createOrder(BODY, 'key-b');
    expect(res.status).toBe(201);
    expect(reviewerIds(await PurchaseOrder.findById(res.body.newOrder._id).lean())).toEqual(ids(manager));
  });

  it('creates nothing when the approver lookup fails, so the user can simply retry', async () => {
    jest.spyOn(User, 'find').mockImplementationOnce(() => ({
      select: () => ({ lean: () => Promise.reject(new Error('socket timeout')) }),
    }));

    const res = await createOrder({ ...BODY, Title: 'db hiccup' }, 'key-hiccup');
    expect(res.status).toBe(500);
    expect(await PurchaseOrder.countDocuments()).toBe(0);

    const retry = await createOrder({ ...BODY, Title: 'db hiccup' }, 'key-hiccup');
    expect(retry.status).toBe(201);
    const order = await PurchaseOrder.findById(retry.body.newOrder._id).lean();
    expect(reviewerIds(order)).toEqual(ids(manager, auditor));
  });

  it('assigns approvers on retry to an order the old flow left without any', async () => {
    const first = await createOrder({ ...BODY, Title: 'legacy' }, 'key-legacy');
    await PurchaseOrder.updateOne({ _id: first.body.newOrder._id }, { $set: { PendingApprovals: [] } });

    const retry = await createOrder({ ...BODY, Title: 'legacy' }, 'key-legacy');

    expect(retry.status).toBe(200);
    expect(retry.body.replayed).toBe(true);
    const order = await PurchaseOrder.findById(first.body.newOrder._id).lean();
    expect(reviewerIds(order)).toEqual(ids(manager, auditor));
  });
});

describe('MigratePendingApprovals repair script', () => {
  const orderFields = (extra) => ({
    ...BODY, staff: alice._id, email: alice.email, Department: alice.Department, ...extra,
  });

  it('repairs only pending orders nobody has acted on', async () => {
    const stuck = await PurchaseOrder.create(orderFields({ orderNumber: 'PO-STUCK' }));
    const finished = await PurchaseOrder.create(orderFields({
      orderNumber: 'PO-DONE', status: 'Approved',
      Approvals: [{ admin: 'Mgr', status: 'Approved', timestamp: new Date() }],
    }));
    const inProgress = await PurchaseOrder.create(orderFields({
      orderNumber: 'PO-PARTIAL',
      Approvals: [{ admin: 'Mgr', status: 'Approved', timestamp: new Date() }],
    }));

    const dry = await repairMissingApprovals({ log: () => {} });
    expect(dry).toEqual({ found: 1, fixed: 0, failed: [] });
    expect((await PurchaseOrder.findById(stuck._id)).PendingApprovals).toHaveLength(0);

    const applied = await repairMissingApprovals({ apply: true, log: () => {} });
    expect(applied).toEqual({ found: 1, fixed: 1, failed: [] });
    expect(reviewerIds(await PurchaseOrder.findById(stuck._id).lean())).toEqual(ids(manager, auditor));
    expect((await PurchaseOrder.findById(finished._id)).PendingApprovals).toHaveLength(0);
    expect((await PurchaseOrder.findById(inProgress._id)).PendingApprovals).toHaveLength(0);
  });

  it('reports orders it cannot repair instead of hiding them', async () => {
    const stuck = await PurchaseOrder.create(orderFields({ orderNumber: 'PO-NOBODY' }));
    await User.updateMany({ _id: { $ne: alice._id } }, { canApprove: false });

    const res = await repairMissingApprovals({ apply: true, log: () => {} });

    expect(res.fixed).toBe(0);
    expect(res.failed).toEqual([{ id: String(stuck._id), orderNumber: 'PO-NOBODY', error: expect.stringMatching(/approve/) }]);
  });
});

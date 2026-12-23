/**
 * The requests page search runs on the server: ?search= narrows every order list
 * (GET /, /department, /accounts, /:id) across all pages, never widens what a role can see.
 *
 * Real: PurchaseOrder, User, routes/v1/orders.js, services/orderSearch.service.js
 * Mocked: Redis sessions, storage, push notifications, email.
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
jest.mock('../../googlecloudstorage.service', () => ({
  uploadFileToCloud: jest.fn(), uploadBufferToCloud: jest.fn(),
  downloadFileFromCloud: jest.fn(), deleteFileFromCloud: jest.fn().mockResolvedValue(),
}));
jest.mock('../../googledriveservice', () => ({
  uploadFileToDrive: jest.fn(), downloadFileFromDrive: jest.fn(), deleteFileFromDrive: jest.fn().mockResolvedValue(),
}));

const PurchaseOrder = require('../../models/PurchaseOrder');
const User          = require('../../models/users_');
const ordersRouter  = require('../../routes/v1/orders');

let mongod;
let app;
let jane, john, labStaff, admin;

const session = (name, user) => {
  mockSessions[name] = JSON.stringify({
    userId: String(user._id), role: user.role, email: user.email, Department: user.Department,
  });
};
const get = (url, who, query = {}) =>
  request(app).get(url).query(query).set('Cookie', [`sessionId=${who}`]);
const titles = (res) => res.body.data.map((o) => o.Title).sort();

// The default order number is PO-<milliseconds>, which repeats when orders are made in a loop
let orderSeq = 0;
const makeOrder = (staff, Title, extra = {}) =>
  PurchaseOrder.create({
    staff: staff._id, Title, remarks: 'r',
    orderNumber: `PO-TEST-${String(++orderSeq).padStart(5, '0')}`,
    ...extra,
  });

const TWO_APPROVALS = { Approvals: [{ status: 'Approved' }, { status: 'Approved' }] };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([PurchaseOrder.syncIndexes(), User.syncIndexes()]);

  const base = { password: 'x' };
  jane     = await User.create({ ...base, name: 'Jane Okafor', email: 'jane@test.com', role: 'staff', Department: 'waste_management_dep' });
  john     = await User.create({ ...base, name: 'John Eze', email: 'john@test.com', role: 'staff', Department: 'waste_management_dep' });
  labStaff = await User.create({ ...base, name: 'Jane Lab', email: 'lab@test.com', role: 'staff', Department: 'Environmental_lab_dep' });
  admin    = await User.create({ ...base, name: 'Admin', email: 'admin@test.com', role: 'global_admin', Department: 'IT' });
  session('jane', jane);
  session('admin', admin);
  session('wmmanager', { _id: new mongoose.Types.ObjectId(), role: 'Waste Management Manager', email: 'm@test.com', Department: 'waste_management_dep' });
  session('accounts', { _id: new mongoose.Types.ObjectId(), role: 'Accountant', email: 'a@test.com', Department: 'accounts_dep' });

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
  await PurchaseOrder.deleteMany({});
});

describe('GET /api/orders?search= (general access)', () => {
  it('finds an employee\'s requests on every page, not just the one loaded', async () => {
    for (let i = 0; i < 12; i += 1) await makeOrder(jane, `Jane item ${i}`);
    for (let i = 0; i < 15; i += 1) await makeOrder(john, `John item ${i}`);

    const page1 = await get('/api/orders', 'admin', { search: 'okafor', page: 1, limit: 10 });
    const page2 = await get('/api/orders', 'admin', { search: 'okafor', page: 2, limit: 10 });

    expect(page1.status).toBe(200);
    expect(page1.body.Pagination.total ?? page1.body.Pagination.totalItems).toBe(12);
    expect(page1.body.data).toHaveLength(10);
    expect(page2.body.data).toHaveLength(2);
    expect([...page1.body.data, ...page2.body.data].every((o) => o.staff.name === 'Jane Okafor')).toBe(true);
  });

  it('ignores case and matches part of a name', async () => {
    await makeOrder(jane, 'Gloves');
    await makeOrder(john, 'Boots');

    const res = await get('/api/orders', 'admin', { search: '  jAnE  ' });

    expect(titles(res)).toEqual(['Gloves']);
  });

  it('also matches order number, title and the requester\'s department', async () => {
    const byNumber = await makeOrder(john, 'Boots');
    await makeOrder(jane, 'Printer toner');
    await makeOrder(labStaff, 'Beakers');

    expect(titles(await get('/api/orders', 'admin', { search: byNumber.orderNumber }))).toEqual(['Boots']);
    expect(titles(await get('/api/orders', 'admin', { search: 'toner' }))).toEqual(['Printer toner']);
    expect(titles(await get('/api/orders', 'admin', { search: 'Environmental_lab' }))).toEqual(['Beakers']);
  });

  it('treats regex characters as plain text', async () => {
    await makeOrder(jane, 'Cable (2m)');
    await makeOrder(john, 'Anything');

    const res = await get('/api/orders', 'admin', { search: '(2m)' });

    expect(res.status).toBe(200);
    expect(titles(res)).toEqual(['Cable (2m)']);
  });

  it('returns the full list when the search is empty', async () => {
    await makeOrder(jane, 'A');
    await makeOrder(john, 'B');

    expect(titles(await get('/api/orders', 'admin', { search: '   ' }))).toEqual(['A', 'B']);
  });

  it('keeps the "my requests only" filter when searching', async () => {
    await makeOrder(admin, 'Admin chairs');
    await makeOrder(jane, 'Jane chairs');

    const res = await get('/api/orders', 'admin', { search: 'chairs', mine: 'true' });

    expect(titles(res)).toEqual(['Admin chairs']);
  });
});

describe('search never widens what a role can see', () => {
  it('department list: only the manager\'s department, even when the name matches elsewhere', async () => {
    await makeOrder(jane, 'Waste gloves', { status: 'Approved' });
    await makeOrder(labStaff, 'Lab gloves', { status: 'Approved' });

    const res = await get('/api/orders/department', 'wmmanager', { Department: 'waste_management_dep', search: 'jane' });

    expect(res.status).toBe(200);
    expect(titles(res)).toEqual(['Waste gloves']);
  });

  it('accounts list: only orders with two approvals', async () => {
    await makeOrder(jane, 'Approved toner', TWO_APPROVALS);
    await makeOrder(jane, 'Unapproved toner');

    const res = await get('/api/orders/accounts', 'accounts', { search: 'toner' });

    expect(titles(res)).toEqual(['Approved toner']);
  });

  it('own requests: searches only the staff member\'s orders', async () => {
    await makeOrder(jane, 'Jane boots');
    await makeOrder(john, 'John boots');

    const res = await get(`/api/orders/${jane._id}`, 'jane', { search: 'boots' });

    expect(titles(res)).toEqual(['Jane boots']);
  });

  it('own requests: no match is an empty page (200), not "no orders" (404)', async () => {
    await makeOrder(jane, 'Jane boots');

    const searched = await get(`/api/orders/${jane._id}`, 'jane', { search: 'nothing-like-this' });
    const none = await get(`/api/orders/${john._id}`, 'admin');

    expect(searched.status).toBe(200);
    expect(searched.body.data).toEqual([]);
    expect(none.status).toBe(404);
  });
});

// ── Accounts: partially approved requests (?view=partial) ────────────────────

describe('GET /api/orders/accounts?view=partial', () => {
  const stillPending = () => ({ PendingApprovals: [{ Reviewer: new mongoose.Types.ObjectId(), Level: 2 }] });
  const ONE_APPROVAL = { Approvals: [{ status: 'Approved' }] };

  beforeAll(() => {
    session('accountsstaff', { _id: new mongoose.Types.ObjectId(), role: 'staff', email: 's@test.com', Department: 'accounts_dep' });
    session('finmanager', { _id: new mongoose.Types.ObjectId(), role: 'Financial_manager', email: 'f@test.com', Department: 'Administration' });
  });

  it('lists approved-but-not-in-the-default-list requests: still waiting on someone, or approved by only one person', async () => {
    await makeOrder(jane, 'One of two', { ...ONE_APPROVAL, ...stillPending() });
    await makeOrder(jane, 'Two of three', { ...TWO_APPROVALS, ...stillPending() });
    await makeOrder(jane, 'Single approver, done', { ...ONE_APPROVAL, PendingApprovals: [], status: 'Approved' });
    await makeOrder(jane, 'Not started', stillPending());
    await makeOrder(jane, 'Two approvers, done', { ...TWO_APPROVALS, PendingApprovals: [], status: 'Approved' });
    await makeOrder(jane, 'Rejected midway', { Approvals: [{ status: 'Approved' }, { status: 'Rejected' }], ...stillPending() });
    await makeOrder(jane, 'Rejected after one', { Approvals: [{ status: 'Approved' }, { status: 'Rejected' }], PendingApprovals: [] });

    const res = await get('/api/orders/accounts', 'accounts', { view: 'partial' });

    expect(res.status).toBe(200);
    expect(titles(res)).toEqual(['One of two', 'Single approver, done', 'Two of three']);
    expect(res.body.Pagination.total).toBe(3);
  });

  it('still applies the search box', async () => {
    await makeOrder(jane, 'Partial toner', { ...ONE_APPROVAL, ...stillPending() });
    await makeOrder(jane, 'Partial gloves', { ...ONE_APPROVAL, ...stillPending() });

    const res = await get('/api/orders/accounts', 'accounts', { view: 'partial', search: 'toner' });

    expect(titles(res)).toEqual(['Partial toner']);
  });

  it('is for accounts staff and super admins only', async () => {
    await makeOrder(jane, 'One of two', { ...ONE_APPROVAL, ...stillPending() });

    expect((await get('/api/orders/accounts', 'jane', { view: 'partial' })).status).toBe(403);
    expect((await get('/api/orders/accounts', 'wmmanager', { view: 'partial' })).status).toBe(403);
    expect((await get('/api/orders/accounts', 'accountsstaff', { view: 'partial' })).status).toBe(200); // accounts department
    expect((await get('/api/orders/accounts', 'finmanager', { view: 'partial' })).status).toBe(200);    // finance role
    expect((await get('/api/orders/accounts', 'admin', { view: 'partial' })).status).toBe(200);         // super admin
  });

  it('refuses an unknown view with 400', async () => {
    const res = await get('/api/orders/accounts', 'accounts', { view: 'everything' });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/view must be partial/);
  });

  it('leaves the default accounts list as it was (two or more approvals)', async () => {
    await makeOrder(jane, 'One of two', { ...ONE_APPROVAL, ...stillPending() });
    await makeOrder(jane, 'Two of three', { ...TWO_APPROVALS, ...stillPending() });

    const res = await get('/api/orders/accounts', 'accounts');

    expect(titles(res)).toEqual(['Two of three']);
  });
});

// ── Global admins: requests nobody has approved yet (?view=pending) ──────────

describe('GET /api/orders/accounts?view=pending', () => {
  const waitingOn = () => ({ PendingApprovals: [{ Reviewer: new mongoose.Types.ObjectId(), Level: 1 }] });

  beforeAll(() => {
    session('director', { _id: new mongoose.Types.ObjectId(), role: 'Director', email: 'd@test.com', Department: 'Administration' });
  });

  it('lists only requests still Pending with no approvals, newest first', async () => {
    await makeOrder(jane, 'Fresh, older', waitingOn());
    await makeOrder(john, 'Fresh, newer', waitingOn());
    await makeOrder(jane, 'One approval so far', { Approvals: [{ status: 'Approved' }], ...waitingOn() });
    await makeOrder(jane, 'Asked for more information', { status: 'More Information', ...waitingOn() });
    await makeOrder(jane, 'Rejected straight away', { status: 'Rejected', Approvals: [{ status: 'Rejected' }] });
    await makeOrder(jane, 'Fully approved', { ...TWO_APPROVALS, status: 'Approved' });

    const res = await get('/api/orders/accounts', 'admin', { view: 'pending' });

    expect(res.status).toBe(200);
    expect(res.body.data.map((o) => o.Title)).toEqual(['Fresh, newer', 'Fresh, older']);
    expect(res.body.Pagination.total).toBe(2);
  });

  it('still applies the search box and pages', async () => {
    await makeOrder(jane, 'Pending toner', waitingOn());
    await makeOrder(jane, 'Pending gloves', waitingOn());
    await makeOrder(jane, 'Pending toner refill', waitingOn());

    expect(titles(await get('/api/orders/accounts', 'admin', { view: 'pending', search: 'gloves' }))).toEqual(['Pending gloves']);
    const second = await get('/api/orders/accounts', 'admin', { view: 'pending', search: 'toner', limit: 1, page: 2 });
    expect(second.body.Pagination.total).toBe(2);
    expect(titles(second)).toEqual(['Pending toner']);
  });

  it('is for global admins only, not accounts staff or Directors', async () => {
    await makeOrder(jane, 'Fresh', waitingOn());

    expect((await get('/api/orders/accounts', 'admin', { view: 'pending' })).status).toBe(200);
    for (const who of ['accounts', 'director', 'jane', 'wmmanager']) {
      const res = await get('/api/orders/accounts', who, { view: 'pending' });
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('Only global admins can view pending requests');
    }
  });

  it('names both views when an unknown one is asked for', async () => {
    const res = await get('/api/orders/accounts', 'admin', { view: 'everything' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('view must be partial or pending');
  });
});

// ── Status and date range run on the server too ──────────────────────────────

const setCreatedAt = (order, y, m, d, h = 10) =>
  PurchaseOrder.collection.updateOne({ _id: order._id }, { $set: { createdAt: new Date(y, m - 1, d, h) } });

describe('status and date filters (?status=&dateFrom=&dateTo=)', () => {
  it('filters by status across every page', async () => {
    for (let i = 0; i < 12; i += 1) await makeOrder(jane, `Done ${i}`, { status: 'Completed' });
    for (let i = 0; i < 5; i += 1) await makeOrder(john, `Open ${i}`, { status: 'Pending' });

    const res = await get('/api/orders', 'admin', { status: 'Pending', limit: 10 });

    expect(titles(res)).toEqual(['Open 0', 'Open 1', 'Open 2', 'Open 3', 'Open 4']);
  });

  it('counts the whole end day, and each date works on its own', async () => {
    await setCreatedAt(await makeOrder(jane, 'Feb'), 2026, 2, 20);
    await setCreatedAt(await makeOrder(jane, 'Mar 1 evening'), 2026, 3, 1, 22);
    await setCreatedAt(await makeOrder(jane, 'Mar 10'), 2026, 3, 10);

    expect(titles(await get('/api/orders', 'admin', { dateFrom: '2026-03-01', dateTo: '2026-03-01' }))).toEqual(['Mar 1 evening']);
    expect(titles(await get('/api/orders', 'admin', { dateFrom: '2026-03-01' }))).toEqual(['Mar 1 evening', 'Mar 10']);
    expect(titles(await get('/api/orders', 'admin', { dateTo: '2026-02-28' }))).toEqual(['Feb']);
  });

  it('combines search, status and dates', async () => {
    await setCreatedAt(await makeOrder(jane, 'Jane pending Mar', { status: 'Pending' }), 2026, 3, 5);
    await setCreatedAt(await makeOrder(jane, 'Jane approved Mar', { status: 'Approved' }), 2026, 3, 5);
    await setCreatedAt(await makeOrder(jane, 'Jane pending Jan', { status: 'Pending' }), 2026, 1, 5);
    await setCreatedAt(await makeOrder(john, 'John pending Mar', { status: 'Pending' }), 2026, 3, 5);

    const res = await get('/api/orders', 'admin', { search: 'okafor', status: 'Pending', dateFrom: '2026-03-01', dateTo: '2026-03-31' });

    expect(titles(res)).toEqual(['Jane pending Mar']);
  });

  it('applies to the department, accounts and own-requests lists', async () => {
    await makeOrder(jane, 'Dept approved', { status: 'Approved' });
    await makeOrder(jane, 'Dept completed', { status: 'Completed' });
    await makeOrder(jane, 'Acc approved', { ...TWO_APPROVALS, status: 'Approved' });
    await makeOrder(jane, 'Acc completed', { ...TWO_APPROVALS, status: 'Completed' });

    const dept = await get('/api/orders/department', 'wmmanager', { Department: 'waste_management_dep', status: 'Completed' });
    const acc = await get('/api/orders/accounts', 'accounts', { status: 'Completed' });
    const own = await get(`/api/orders/${jane._id}`, 'jane', { status: 'Completed' });

    expect(titles(dept)).toEqual(['Acc completed', 'Dept completed']);
    expect(titles(acc)).toEqual(['Acc completed']);
    expect(titles(own)).toEqual(['Acc completed', 'Dept completed']);
  });

  it.each([
    [{ status: 'Done' }, /status must be one of/],
    [{ dateFrom: '31/01/2026' }, /dateFrom must be a date/],
    [{ dateTo: '2026-02-31' }, /dateTo must be a date/],
    [{ dateFrom: '2026-03-10', dateTo: '2026-03-01' }, /on or before/],
  ])('rejects bad filter %j with 400', async (query, message) => {
    const res = await get('/api/orders', 'admin', query);

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
  });
});

// ── GET /api/orders/:userId only shows your own requests (or to full-access roles) ──

describe('GET /api/orders/:userId access', () => {
  it('refuses another user\'s requests to a staff member (403)', async () => {
    await makeOrder(john, 'John private');

    const res = await get(`/api/orders/${john._id}`, 'jane');

    expect(res.status).toBe(403);
    expect(res.body.data).toBeUndefined();
  });

  it('allows a full-access role to view anyone\'s requests', async () => {
    await makeOrder(john, 'John order');

    expect(titles(await get(`/api/orders/${john._id}`, 'admin'))).toEqual(['John order']);
  });

  it('rejects a malformed user ID with 400 instead of a server error', async () => {
    const res = await get('/api/orders/not-an-id', 'admin');

    expect(res.status).toBe(400);
  });
});

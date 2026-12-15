'use strict';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const OneTimeJob = require('../../models/OneTimeJob');
const PurchaseOrder = require('../../models/PurchaseOrder');
const User = require('../../models/users_');
const { runOnce, STALE_AFTER_MS } = require('../../services/oneTimeJobs.service');
const { repairApprovalChainsOnce, REPAIR_APPROVALS_JOB, allowUsersWithoutEmailOnce } = require('../../services/startupSeeds.service');

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(() => Promise.all([OneTimeJob.deleteMany({}), PurchaseOrder.deleteMany({}), User.deleteMany({})]));

describe('runOnce', () => {
  it('runs a job on the first start only, and keeps its result', async () => {
    const fn = jest.fn().mockResolvedValue({ fixed: 2 });

    expect(await runOnce('job-a', fn)).toEqual({ ran: true, result: { fixed: 2 } });
    expect(await runOnce('job-a', fn)).toEqual({ ran: false });

    expect(fn).toHaveBeenCalledTimes(1);
    expect(await OneTimeJob.findOne({ name: 'job-a' }).lean()).toMatchObject({ status: 'done', result: { fixed: 2 } });
  });

  it('runs only once when several servers start at the same time', async () => {
    const fn = jest.fn(async () => { await new Promise((r) => setTimeout(r, 20)); return 'ok'; });

    const results = await Promise.all([runOnce('job-b', fn), runOnce('job-b', fn), runOnce('job-b', fn)]);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.ran)).toHaveLength(1);
  });

  it('retries on the next start when the job failed', async () => {
    await expect(runOnce('job-c', () => Promise.reject(new Error('db down')))).rejects.toThrow('db down');
    expect(await OneTimeJob.countDocuments({ name: 'job-c' })).toBe(0);

    expect(await runOnce('job-c', async () => 'second try')).toEqual({ ran: true, result: 'second try' });
  });

  it('takes over a run that was interrupted long ago, but not one still in progress', async () => {
    await OneTimeJob.create({ name: 'job-d', startedAt: new Date(Date.now() - STALE_AFTER_MS - 1000) });
    await OneTimeJob.create({ name: 'job-e' }); // started just now on another server

    expect((await runOnce('job-d', async () => 'resumed')).ran).toBe(true);
    expect((await runOnce('job-e', async () => 'nope')).ran).toBe(false);
  });
});

describe('one-time startup repair of orders without an approval chain', () => {
  it('repairs stuck orders on the first start, and does nothing on later starts', async () => {
    const staff = await User.create({ name: 'Staff', email: 's@test.com', password: 'x', role: 'staff', Department: 'waste_management_dep' });
    const manager = await User.create({ name: 'Mgr', email: 'm@test.com', password: 'x', role: 'Waste Management Manager', canApprove: true, Department: 'waste_management_dep' });
    const stuck = await PurchaseOrder.create({ Title: 'Toner', remarks: 'x', staff: staff._id, orderNumber: 'PO-1' });
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});

    const first = await repairApprovalChainsOnce();
    expect(first).toBe('checked 1 order(s), repaired 1, 0 need attention');
    const repaired = await PurchaseOrder.findById(stuck._id).lean();
    expect(repaired.PendingApprovals.map((p) => String(p.Reviewer))).toEqual([String(manager._id)]);

    // A later stuck order is not picked up: the job has run.
    await PurchaseOrder.create({ Title: 'Later', remarks: 'x', staff: staff._id, orderNumber: 'PO-2' });
    expect(await repairApprovalChainsOnce()).toBeNull();
    expect((await OneTimeJob.findOne({ name: REPAIR_APPROVALS_JOB }).lean()).result).toMatchObject({ found: 1, fixed: 1 });
    log.mockRestore();
  });

  it('records orders nobody can approve instead of retrying them on every start', async () => {
    const staff = await User.create({ name: 'Staff', email: 's2@test.com', password: 'x', role: 'staff', Department: 'waste_management_dep' });
    await PurchaseOrder.create({ Title: 'Toner', remarks: 'x', staff: staff._id, orderNumber: 'PO-3' });
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});

    expect(await repairApprovalChainsOnce()).toBe('checked 1 order(s), repaired 0, 1 need attention');
    expect(err).toHaveBeenCalledWith(expect.stringContaining('still have no approvers'), expect.stringContaining('PO-3'));
    expect(await repairApprovalChainsOnce()).toBeNull();

    log.mockRestore();
    err.mockRestore();
  });
});

describe('one-time startup fix of the users email index', () => {
  it('replaces the old plain unique index so several staff can have no email', async () => {
    // An existing database: users.email unique for every document, as before
    await User.createCollection().catch(() => {});
    await User.collection.dropIndexes().catch(() => {});
    await User.collection.createIndex({ email: 1 }, { unique: true, name: 'email_1' });
    await User.collection.insertOne({ name: 'No email 1', hasLogin: false });
    await expect(User.collection.insertOne({ name: 'No email 2', hasLogin: false })).rejects.toMatchObject({ code: 11000 });

    expect(await allowUsersWithoutEmailOnce()).toBe('email index now allows staff without an email');

    await User.collection.insertOne({ name: 'No email 2', hasLogin: false });
    await User.collection.insertOne({ name: 'A', email: 'same@test.com' });
    await expect(User.collection.insertOne({ name: 'B', email: 'same@test.com' })).rejects.toMatchObject({ code: 11000 });
    expect(await allowUsersWithoutEmailOnce()).toBeNull(); // once only
  });
});

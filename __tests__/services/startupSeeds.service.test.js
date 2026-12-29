'use strict';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const KpiTemplate = require('../../models/KpiTemplate');
const LeavePolicy = require('../../models/LeavePolicy');
const User = require('../../models/users_');
const LeaveRequest = require('../../models/LeaveRequest');
const LeaveBalance = require('../../models/LeaveBalance');
const {
  DEFAULT_KPI_TEMPLATES,
  runStartupSeeds,
} = require('../../services/startupSeeds.service');
const { seedStaffLeaveSheet } = require('../../services/staffLeavePolicy.service');

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await KpiTemplate.init(); // build the unique role index
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([KpiTemplate.deleteMany({}), LeavePolicy.deleteMany({})]);
});

describe('runStartupSeeds', () => {
  it('fills an empty database with the default reference data', async () => {
    await runStartupSeeds();

    const roles = (await KpiTemplate.find().lean()).map(t => t.role).sort();
    expect(roles).toEqual(DEFAULT_KPI_TEMPLATES.map(t => t.role).sort());
    expect(await LeavePolicy.countDocuments()).toBe(1);
  });

  it('is idempotent across restarts', async () => {
    await runStartupSeeds();
    await runStartupSeeds();

    expect(await KpiTemplate.countDocuments()).toBe(DEFAULT_KPI_TEMPLATES.length);
    expect(await LeavePolicy.countDocuments()).toBe(1);
  });

  it('never overwrites data that already exists', async () => {
    await KpiTemplate.create({
      role: 'staff',
      metrics: [{ name: 'HR custom metric', target: 1 }],
    });
    await LeavePolicy.create({ Casual: 4, AnnualByCategory: { SENIOR: 16 } });

    await runStartupSeeds();

    const staff = await KpiTemplate.findOne({ role: 'staff' }).lean();
    expect(staff.metrics.map(m => m.name)).toEqual(['HR custom metric']);
    expect(await KpiTemplate.countDocuments()).toBe(DEFAULT_KPI_TEMPLATES.length);

    const policies = await LeavePolicy.find().lean();
    expect(policies).toHaveLength(1);
    expect(policies[0].Casual).toBe(4);
    expect(policies[0].AnnualByCategory.SENIOR).toBe(16);
  });

  it('creates the leave policy from the staff sheet on an empty database', async () => {
    await runStartupSeeds();

    const policy = await LeavePolicy.findOne().lean();
    expect(policy.AnnualByCategory).toMatchObject({ MANAGER: 20, ASSISTANT_MANAGER: 20, SENIOR: 15, JUNIOR: 10 });
    expect(policy).toMatchObject({ Casual: 3, Maternity: 60, Exam: 5, Compassionate: 5 });
  });

  it('upgrades an old flat-Annual policy to the staff sheet, dropping retired fields', async () => {
    await LeavePolicy.collection.insertOne({ Annual: 21, Maternity: 90, Emergency: 3, Paternity: 5, Sick: 10 });

    await runStartupSeeds();

    const policy = await LeavePolicy.collection.findOne({});
    expect(policy.AnnualByCategory.SENIOR).toBe(15);
    expect(policy.Maternity).toBe(60);
    expect(policy).not.toHaveProperty('Annual');
    expect(policy).not.toHaveProperty('Emergency');
    expect(policy).not.toHaveProperty('Paternity');
    expect(policy).not.toHaveProperty('Sick');
  });
});

describe('staff leave sheet at startup', () => {
  const sheet = [
    { line: 2, name: 'Umunna David', category: 'SENIOR' },
    { line: 3, name: 'Faith Okoronkwo', category: 'JUNIOR' },
  ];
  const person = (name, leaveCategory = null) =>
    User.create({ name, email: `${name.replace(/\W/g, '').toLowerCase()}@example.com`, password: 'x'.repeat(60), leaveCategory });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), LeaveRequest.deleteMany({}), LeaveBalance.deleteMany({})]);
  });

  it('gives sheet staff with no category their category, matching names in either order', async () => {
    const david = await person('David Umunna');
    const faith = await person('Faith Okoronkwo');
    const stranger = await person('Not On Sheet');

    const done = await seedStaffLeaveSheet(sheet);

    expect(done.categories).toBe('2 staff given their category');
    expect((await User.findById(david._id)).leaveCategory).toBe('SENIOR');
    expect((await User.findById(faith._id)).leaveCategory).toBe('JUNIOR');
    expect((await User.findById(stranger._id)).leaveCategory).toBeNull();
  });

  it('never overwrites a category HR already set', async () => {
    const faith = await person('Faith Okoronkwo', 'MANAGER'); // HR promoted her since the sheet

    await seedStaffLeaveSheet(sheet);

    expect((await User.findById(faith._id)).leaveCategory).toBe('MANAGER');
  });

  it('leaves an HR-edited policy alone', async () => {
    await LeavePolicy.create({ Casual: 4, AnnualByCategory: { SENIOR: 16 } });

    await seedStaffLeaveSheet(sheet);

    const policy = await LeavePolicy.findOne().lean();
    expect(policy.Casual).toBe(4);
    expect(policy.AnnualByCategory.SENIOR).toBe(16);
  });

  it('moves old Emergency records to Casual only while there are any', async () => {
    await LeavePolicy.create({});
    const u = await person('Someone');
    await LeaveRequest.collection.insertOne({ user: u._id, leaveType: 'Emergency', status: 'Approved', daysRequested: 2 });
    await LeaveBalance.collection.insertOne({ user: u._id, year: 2026, Emergency: { entitlement: 3, taken: 2 }, Casual: { entitlement: 3, taken: 0 } });

    const first = await seedStaffLeaveSheet(sheet);
    expect(first.emergency).toBe('1 request(s) and 1 balance(s) moved to Casual');
    expect((await LeaveRequest.collection.findOne({})).leaveType).toBe('Casual');
    expect((await LeaveBalance.collection.findOne({})).Casual.taken).toBe(2);

    expect(await seedStaffLeaveSheet(sheet)).toBeNull(); // nothing left to do
  });

  it('does nothing on a restart once the data is there', async () => {
    await person('David Umunna');
    await runStartupSeeds();

    expect(await seedStaffLeaveSheet(sheet)).toBeNull();
  });

  it('reads the bundled staff sheet when the server starts', async () => {
    const david = await person('Umunna David');
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});

    await runStartupSeeds();

    expect((await User.findById(david._id)).leaveCategory).toBe('SENIOR');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Seeded staff leave sheet'));
    log.mockRestore();
  });
});

describe('runStartupSeeds failure handling', () => {
  it('logs instead of throwing when a seed fails', async () => {
    const spy = jest.spyOn(KpiTemplate, 'updateOne').mockRejectedValueOnce(new Error('boom'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runStartupSeeds()).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('KPI templates'), 'boom');
    expect(await LeavePolicy.countDocuments()).toBe(1); // later seeds still ran

    spy.mockRestore();
    errSpy.mockRestore();
  });
});

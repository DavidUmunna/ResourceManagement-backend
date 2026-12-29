'use strict';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../../models/users_');
const Counter = require('../../models/Counter');
const {
  formatEmployeeId,
  nextEmployeeId,
  assignMissingEmployeeIds,
  duplicateEmployeeIds,
} = require('../../services/employeeId.service');
const { seedEmployeeIds } = require('../../services/startupSeeds.service');

let mongo;
let seq = 0;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await User.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(() => Promise.all([User.deleteMany({}), Counter.deleteMany({})]));

const newUser = (extra = {}) => {
  seq += 1;
  return User.create({ name: `Person ${seq}`, email: `p${seq}@example.com`, password: 'x'.repeat(60), ...extra });
};

// Users saved without the create hook, as old accounts and bulk imports are
const legacyUsers = async (n) => {
  seq += 1;
  const docs = Array.from({ length: n }, (_, i) => ({
    name: `Old ${i + 1}`,
    email: `old${i + 1}-${seq}@example.com`,
    role: 'staff',
    employeeId: '',
    createdAt: new Date(2020, 0, i + 1),
  }));
  await User.collection.insertMany(docs);
};

describe('employee IDs', () => {
  it('are EMP- plus a 5-digit number', () => {
    expect(formatEmployeeId(1)).toBe('EMP-00001');
    expect(formatEmployeeId(1234)).toBe('EMP-01234');
  });

  it('every new account gets the next one', async () => {
    const a = await newUser();
    const b = await newUser();
    expect(a.employeeId).toBe('EMP-00001');
    expect(b.employeeId).toBe('EMP-00002');
  });

  it('an ID given when the account is created is kept', async () => {
    expect((await newUser({ employeeId: 'HAL-042' })).employeeId).toBe('HAL-042');
  });

  it('skips a number someone already holds (typed in by HR)', async () => {
    await newUser({ employeeId: 'EMP-00001' });
    expect(await nextEmployeeId()).toBe('EMP-00002');
  });

  it('two people cannot hold the same ID', async () => {
    await newUser({ employeeId: 'EMP-00050' });
    await expect(newUser({ employeeId: 'EMP-00050' })).rejects.toMatchObject({ code: 11000 });
  });

  it('many accounts created at once still get different IDs', async () => {
    const users = await Promise.all(Array.from({ length: 10 }, () => newUser()));
    expect(new Set(users.map((u) => u.employeeId)).size).toBe(10);
  });
});

describe('assignMissingEmployeeIds (run on every server start)', () => {
  it('gives an ID to everyone without one, oldest account first, and leaves existing IDs alone', async () => {
    await legacyUsers(3);
    const hr = await newUser({ employeeId: 'HAL-007' });

    const result = await assignMissingEmployeeIds();

    expect(result).toEqual({ found: 3, assigned: 3 });
    const old = await User.find({ name: /^Old/ }).sort({ createdAt: 1 }).lean();
    expect(old.map((u) => u.employeeId)).toEqual(['EMP-00001', 'EMP-00002', 'EMP-00003']);
    expect((await User.findById(hr._id).lean()).employeeId).toBe('HAL-007');
  });

  it('does nothing the second time', async () => {
    await legacyUsers(2);
    await assignMissingEmployeeIds();
    expect(await assignMissingEmployeeIds()).toEqual({ found: 0, assigned: 0 });
  });

  it('two servers starting together do not give anyone two IDs or share one', async () => {
    await legacyUsers(5);
    await Promise.all([assignMissingEmployeeIds(), assignMissingEmployeeIds()]);

    const ids = (await User.find({}).lean()).map((u) => u.employeeId);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(5);
  });

  it('the startup seed reports what it assigned', async () => {
    await legacyUsers(2);
    expect(await seedEmployeeIds()).toBe('assigned 2 employee ID(s)');
    expect(await seedEmployeeIds()).toBeNull();
  });

  it('lists IDs held by more than one person', async () => {
    await User.collection.dropIndex('employeeId_1');
    await User.collection.insertMany([
      { name: 'A', email: 'a@x.co', employeeId: 'HAL-1' },
      { name: 'B', email: 'b@x.co', employeeId: 'HAL-1' },
    ]);
    expect(await duplicateEmployeeIds()).toEqual([{ employeeId: 'HAL-1', users: ['A', 'B'] }]);
    await User.deleteMany({});
    await User.createIndexes();
  });
});

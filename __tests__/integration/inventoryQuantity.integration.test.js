/**
 * Inventory quantity updates (PUT /api/inventory/:id) against a REAL MongoDB,
 * because the bug under test is a lost update between concurrent requests,
 * which mocks can't reproduce.
 *
 * Scenario from the field: a user types a new quantity (e.g. 5 → 9) and then
 * clicks "+". The input's blur sends PUT {quantity: +4} and the click sends
 * PUT {quantity: +1} at the same time. Stock and activity log must agree.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockUserId = new mongoose.Types.ObjectId();
jest.mock('../../middlewares/check-auth', () => (req, _res, next) => {
  req.user = { userId: String(mockUserId), name: 'Store Keeper', Department: 'HSE_dep' };
  next();
});

const InventoryItem = require('../../models/inventory');
const Activity = require('../../models/Activity');
const inventoryRouter = require('../../routes/v1/Inventoy_route');

let mongod;
let app;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = express();
  app.use(express.json());
  app.use('/api/inventory', inventoryRouter);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await InventoryItem.deleteMany({});
  await Activity.deleteMany({});
});

const makeItem = (quantity) =>
  InventoryItem.create({ name: 'Gloves', category: 'HSE_materials', sku: `GLO-${Date.now()}-${Math.random()}`, quantity });

const put = (id, quantity) => request(app).put(`/api/inventory/${id}`).send({ quantity });

const loggedNet = async (itemId) => {
  const logs = await Activity.find({ itemId }).lean();
  return logs.reduce((sum, l) => sum + (l.action === 'Added' ? l.quantity : -l.quantity), 0);
};

describe('PUT /api/inventory/:id', () => {
  test('manual edit and "+" sent together: both increments apply and the log matches stock', async () => {
    const item = await makeItem(5);

    const [a, b] = await Promise.all([put(item._id, 4), put(item._id, 1)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    const saved = await InventoryItem.findById(item._id).lean();
    expect(saved.quantity).toBe(10);
    expect(await loggedNet(item._id)).toBe(saved.quantity - 5);
  });

  test('many concurrent +1 clicks are all counted', async () => {
    const item = await makeItem(0);
    await Promise.all(Array.from({ length: 10 }, () => put(item._id, 1)));

    const saved = await InventoryItem.findById(item._id).lean();
    expect(saved.quantity).toBe(10);
    expect(await Activity.countDocuments({ itemId: item._id, action: 'Added' })).toBe(10);
  });

  test('manual increase is logged as Added with the exact difference', async () => {
    const item = await makeItem(5);
    const res = await put(item._id, 7);

    expect(res.status).toBe(200);
    expect(res.body.data.quantity).toBe(12);
    const [log] = await Activity.find({ itemId: item._id }).lean();
    expect(log).toMatchObject({ action: 'Added', quantity: 7, itemName: 'Gloves', userName: 'Store Keeper' });
    expect(String(log.user)).toBe(String(mockUserId));
  });

  test('removing more than is in stock clamps at 0 and logs only what was removed', async () => {
    const item = await makeItem(3);
    const res = await put(item._id, -10);

    expect(res.body.data.quantity).toBe(0);
    const [log] = await Activity.find({ itemId: item._id }).lean();
    expect(log).toMatchObject({ action: 'Removed', quantity: 3 });
  });

  test('removing from an empty item changes nothing and writes no log', async () => {
    const item = await makeItem(0);
    const res = await put(item._id, -1);

    expect(res.status).toBe(200);
    expect(res.body.data.quantity).toBe(0);
    expect(await Activity.countDocuments({ itemId: item._id })).toBe(0);
  });

  test.each([[0], ['abc'], [1.5], [null], ['']])('rejects invalid quantity %p with 400 and no log', async (q) => {
    const item = await makeItem(5);
    const res = await put(item._id, q);

    expect(res.status).toBe(400);
    expect((await InventoryItem.findById(item._id).lean()).quantity).toBe(5);
    expect(await Activity.countDocuments({ itemId: item._id })).toBe(0);
  });

  test('numeric strings are accepted as numbers, not concatenated', async () => {
    const item = await makeItem(5);
    const res = await put(item._id, '3');

    expect(res.status).toBe(200);
    expect(res.body.data.quantity).toBe(8);
  });

  test('unknown item returns 404', async () => {
    const res = await put(new mongoose.Types.ObjectId(), 1);
    expect(res.status).toBe(404);
  });
});

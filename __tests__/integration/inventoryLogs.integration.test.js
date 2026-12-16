/**
 * Inventory logs are recorded against items from the inventory list
 * (POST/PUT /api/inventorylogs), and admin roles see every category in
 * both inventory and inventory logs.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

let mockUser = { userId: String(new mongoose.Types.ObjectId()), name: 'Store Keeper', role: 'staff', Department: 'HSE_dep' };
jest.mock('../../middlewares/check-auth', () => (req, _res, next) => {
  req.user = mockUser;
  next();
});
// CSRF is not under test here; it would only need a token round trip.
jest.mock('csurf', () => () => (_req, _res, next) => next());

const InventoryItem = require('../../models/inventory');
const InventoryLogs = require('../../models/inventory_logs');
const logsRouter = require('../../routes/v1/inventorylogs_route');
const inventoryRouter = require('../../routes/v1/Inventoy_route');

let mongod;
let app;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = express();
  app.use(express.json());
  app.use('/api/inventorylogs', logsRouter);
  app.use('/api/inventory', inventoryRouter);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

let gloves;
let paper;
beforeEach(async () => {
  mockUser = { ...mockUser, role: 'staff', Department: 'HSE_dep' };
  await InventoryItem.deleteMany({});
  await InventoryLogs.deleteMany({});
  gloves = await InventoryItem.create({ name: 'Gloves', category: 'HSE_materials', sku: 'GLO-1', quantity: 10 });
  paper = await InventoryItem.create({ name: 'A4 Paper', category: 'Office_items', sku: 'A4P-1', quantity: 5 });
});

const baseLog = { Staff_Name: 'Ada', quantity: 2, status: 'pending', Department: 'HSE_dep', purpose: 'Site visit' };

describe('POST /api/inventorylogs/create', () => {
  test('takes the item name and category from the inventory list, not the request', async () => {
    const res = await request(app).post('/api/inventorylogs/create')
      .send({ ...baseLog, item: String(gloves._id), inventory_item: 'Typed name', category: 'lab_items' });

    expect(res.status).toBe(200);
    const saved = await InventoryLogs.findOne().lean();
    expect(String(saved.item)).toBe(String(gloves._id));
    expect(saved.inventory_item).toBe('Gloves');
    expect(saved.category).toBe('HSE_materials');
  });

  test('rejects a log with no item picked', async () => {
    const res = await request(app).post('/api/inventorylogs/create')
      .send({ ...baseLog, inventory_item: 'Typed name', category: 'HSE_materials' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/pick an item/i);
    expect(await InventoryLogs.countDocuments()).toBe(0);
  });

  test.each([['malformed', 'not-an-id'], ['unknown', String(new mongoose.Types.ObjectId())]])(
    'rejects a %s item id', async (_label, id) => {
      const res = await request(app).post('/api/inventorylogs/create').send({ ...baseLog, item: id });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/does not exist/i);
    });

  test('does not change the item stock', async () => {
    await request(app).post('/api/inventorylogs/create').send({ ...baseLog, item: String(gloves._id) });
    expect((await InventoryItem.findById(gloves._id)).quantity).toBe(10);
  });
});

describe('PUT /api/inventorylogs/:id', () => {
  test('switching item re-copies name and category', async () => {
    const log = await InventoryLogs.create({ ...baseLog, item: gloves._id, inventory_item: 'Gloves', category: 'HSE_materials' });
    const res = await request(app).put(`/api/inventorylogs/${log._id}`).send({ item: String(paper._id) });
    expect(res.status).toBe(200);
    const saved = await InventoryLogs.findById(log._id).lean();
    expect(saved.inventory_item).toBe('A4 Paper');
    expect(saved.category).toBe('Office_items');
  });

  test('an older typed-by-hand log keeps its name when no item is sent, and status still saves', async () => {
    const log = await InventoryLogs.create({ ...baseLog, inventory_item: 'Old typed thing', category: 'HSE_materials' });
    const res = await request(app).put(`/api/inventorylogs/${log._id}`)
      .send({ inventory_item: 'Old typed thing', status: 'returned' });
    expect(res.status).toBe(200);
    const saved = await InventoryLogs.findById(log._id).lean();
    expect(saved.inventory_item).toBe('Old typed thing');
    expect(saved.item).toBeUndefined();
    expect(saved.status).toBe('returned');
  });

  test('rejects an unknown item and leaves the log unchanged', async () => {
    const log = await InventoryLogs.create({ ...baseLog, item: gloves._id, inventory_item: 'Gloves', category: 'HSE_materials' });
    const res = await request(app).put(`/api/inventorylogs/${log._id}`).send({ item: String(new mongoose.Types.ObjectId()) });
    expect(res.status).toBe(400);
    expect((await InventoryLogs.findById(log._id)).inventory_item).toBe('Gloves');
  });

  test('404 for a missing log', async () => {
    const res = await request(app).put(`/api/inventorylogs/${new mongoose.Types.ObjectId()}`).send({ status: 'returned' });
    expect(res.status).toBe(404);
  });
});

describe('category access', () => {
  const names = (res) => res.body.data.map((i) => i.name || i.inventory_item).sort();

  test('GET /items: department staff only see their category', async () => {
    const res = await request(app).get('/api/inventorylogs/items');
    expect(res.status).toBe(200);
    expect(names(res)).toEqual(['Gloves']);
  });

  test.each(['admin', 'global_admin', 'Director'])('GET /items: %s sees every category', async (role) => {
    mockUser = { ...mockUser, role, Department: 'Administration' };
    const res = await request(app).get('/api/inventorylogs/items');
    expect(names(res)).toEqual(['A4 Paper', 'Gloves']);
  });

  test.each(['admin', 'Director'])('inventory list: %s in Administration sees every category', async (role) => {
    mockUser = { ...mockUser, role, Department: 'Administration' };
    const res = await request(app).get('/api/inventory/Administration');
    expect(names(res)).toEqual(['A4 Paper', 'Gloves']);
  });

  test('inventory list: non-admin in Administration still sees Office items only', async () => {
    mockUser = { ...mockUser, role: 'staff', Department: 'Administration' };
    const res = await request(app).get('/api/inventory/Administration');
    expect(names(res)).toEqual(['A4 Paper']);
  });

  test('logs list: admin sees logs from every category, non-admin only their own', async () => {
    await InventoryLogs.create([
      { ...baseLog, item: gloves._id, inventory_item: 'Gloves', category: 'HSE_materials' },
      { ...baseLog, item: paper._id, inventory_item: 'A4 Paper', category: 'Office_items' },
    ]);
    mockUser = { ...mockUser, role: 'admin', Department: 'Administration' };
    expect(names(await request(app).get('/api/inventorylogs/Administration'))).toEqual(['A4 Paper', 'Gloves']);

    mockUser = { ...mockUser, role: 'staff', Department: 'Administration' };
    expect(names(await request(app).get('/api/inventorylogs/Administration'))).toEqual(['A4 Paper']);
  });
});

describe('GET /api/inventorylogs/:Department search, filters and order', () => {
  beforeEach(async () => {
    mockUser = { ...mockUser, role: 'admin', Department: 'Administration' };
    const at = (iso) => new Date(iso);
    await InventoryLogs.collection.insertMany([
      { Staff_Name: 'Ada', inventory_item: 'Gloves', category: 'HSE_materials', status: 'pending', purpose: 'Site (A)', createdAt: at('2026-12-01') },
      { Staff_Name: 'Ben', inventory_item: 'A4 Paper', category: 'Office_items', status: 'returned', createdAt: at('2026-12-03') },
      { Staff_Name: 'Cy', inventory_item: 'Gloves', category: 'HSE_materials', status: 'completed', createdAt: at('2026-12-02') },
    ]);
  });
  const get = (query) => request(app).get('/api/inventorylogs/Administration').query(query);
  const staff = (res) => res.body.data.map((l) => l.Staff_Name);

  test('newest first', async () => {
    expect(staff(await get({}))).toEqual(['Ben', 'Cy', 'Ada']);
  });

  test('search covers every page, not just the first', async () => {
    const res = await get({ search: 'gloves', limit: 1, page: 2 });
    expect(res.body.Pagination.total).toBe(2);
    expect(staff(res)).toEqual(['Ada']);
  });

  test('search text is matched literally, not as a pattern', async () => {
    expect(staff(await get({ search: '(A)' }))).toEqual(['Ada']);
    expect(staff(await get({ search: '.*' }))).toEqual([]);
  });

  test('status and category filters; unknown status is ignored', async () => {
    expect(staff(await get({ status: 'returned' }))).toEqual(['Ben']);
    expect(staff(await get({ category: 'HSE_materials' }))).toEqual(['Cy', 'Ada']);
    expect(staff(await get({ status: 'bogus' }))).toHaveLength(3);
  });

  test('a department limited to one category cannot widen it with the filter', async () => {
    mockUser = { ...mockUser, role: 'staff', Department: 'HSE_dep' };
    const res = await request(app).get('/api/inventorylogs/HSE_dep').query({ category: 'Office_items' });
    expect(res.body.data).toEqual([]);
  });
});

describe('POST /api/inventorylogs/export', () => {
  const binary = (res, cb) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  };

  test('returns a spreadsheet and includes logs from the whole end day', async () => {
    await InventoryLogs.collection.insertOne({ Staff_Name: 'Late', inventory_item: 'Gloves', category: 'HSE_materials', status: 'pending', createdAt: new Date('2026-12-05T18:00:00') });
    const res = await request(app).post('/api/inventorylogs/export')
      .send({ startDate: '2026-12-01T00:00:00', endDate: '2026-12-05T00:00:00', status: 'All', category: 'All', filename: 'my report!' })
      .buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/my_report_-\d+\.xlsx/);

    const ExcelJS = require('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(res.body);
    const names = [];
    book.getWorksheet('Inventory logs').eachRow((row, n) => { if (n > 1) names.push(row.getCell(1).value); });
    expect(names).toEqual(['Late']);
  });

  test('rejects an invalid date range', async () => {
    const res = await request(app).post('/api/inventorylogs/export').send({ startDate: 'nope', endDate: 'nope' });
    expect(res.status).toBe(400);
  });
});

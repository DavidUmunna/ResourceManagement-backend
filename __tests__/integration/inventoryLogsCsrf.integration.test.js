/**
 * Inventory log saves and deletes check a CSRF token (the real csurf here,
 * not a stand-in). The frontend reads the XSRF-TOKEN cookie set by
 * GET /api/csrf-token and sends it back as the X-XSRF-TOKEN header.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const cookieParser = require('cookie-parser');
const csrf = require('csurf');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../../middlewares/check-auth', () => (req, _res, next) => {
  req.user = { userId: '64b7f0000000000000000001', name: 'Store Keeper', role: 'admin', Department: 'Administration' };
  next();
});

const InventoryItem = require('../../models/inventory');
const InventoryLogs = require('../../models/inventory_logs');
const logsRouter = require('../../routes/v1/inventorylogs_route');
const { errorHandler } = require('../../middlewares/errorHandler');

let mongod;
let app;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  // As in server.js: hands out the token in the XSRF-TOKEN cookie
  app.get('/api/csrf-token', csrf({ cookie: true }), (req, res) => {
    res.cookie('XSRF-TOKEN', req.csrfToken());
    res.json({ message: 'CSRF token set' });
  });
  app.use('/api/inventorylogs', logsRouter);
  app.use(errorHandler);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

let gloves;
beforeEach(async () => {
  await InventoryItem.deleteMany({});
  await InventoryLogs.deleteMany({});
  gloves = await InventoryItem.create({ name: 'Gloves', category: 'HSE_materials', sku: 'GLO-1', quantity: 10 });
});

const form = () => ({ Staff_Name: 'Ada', item: String(gloves._id), quantity: '2', status: 'pending', Department: 'IT' });

// A browser session: keeps cookies between requests, like withCredentials
async function signedInAgent() {
  const agent = request.agent(app);
  const res = await agent.get('/api/csrf-token');
  const token = res.headers['set-cookie'].find((c) => c.startsWith('XSRF-TOKEN=')).split(';')[0].split('=')[1];
  return { agent, token: decodeURIComponent(token) };
}

test('a save without the token header is refused with 403, and nothing changes', async () => {
  const { agent } = await signedInAgent();
  const res = await agent.post('/api/inventorylogs/create').send(form());

  expect(res.status).toBe(403);
  expect(res.body.error).toMatch(/csrf/i);
  expect(await InventoryLogs.countDocuments()).toBe(0);
  expect((await InventoryItem.findById(gloves._id)).quantity).toBe(10);
});

test('a save with the token from the cookie as X-XSRF-TOKEN goes through', async () => {
  const { agent, token } = await signedInAgent();
  const res = await agent.post('/api/inventorylogs/create').set('X-XSRF-TOKEN', token).send(form());

  expect(res.status).toBe(200);
  expect((await InventoryItem.findById(gloves._id)).quantity).toBe(8);
});

test('edits and deletes take the same header', async () => {
  const { agent, token } = await signedInAgent();
  await agent.post('/api/inventorylogs/create').set('X-XSRF-TOKEN', token).send(form());
  const log = await InventoryLogs.findOne();

  expect((await agent.put(`/api/inventorylogs/${log._id}`).send({ quantity: 3 })).status).toBe(403);
  expect((await agent.put(`/api/inventorylogs/${log._id}`).set('X-XSRF-TOKEN', token).send({ quantity: 3 })).status).toBe(200);
  expect((await agent.delete(`/api/inventorylogs/${log._id}`).set('X-XSRF-TOKEN', token)).status).toBe(200);
  expect((await InventoryItem.findById(gloves._id)).quantity).toBe(10);
});

/**
 * Server fixes:
 *  - a bad CSRF token is a 403 (it was a 500), other client errors keep their 4xx
 *  - unknown routes get a JSON 404
 *  - every /api/scheduling route needs a signed-in user
 */
const express = require('express');
const request = require('supertest');
const cookieParser = require('cookie-parser');
const csrf = require('csurf');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockSessions = {};
const mockRedisClient = {
  connect: jest.fn().mockResolvedValue(),
  get: jest.fn(async (k) => mockSessions[k.replace('session:', '')] || null),
  expire: jest.fn().mockResolvedValue(),
};
jest.mock('redis', () => ({ createClient: jest.fn(() => mockRedisClient) }));

const { errorHandler, notFound, AppError } = require('../../../middlewares/errorHandler');
const schedulingRoutes = require('../../../routes/v1/SchedulingRoutes');

let mongod;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
}, 120000);
afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

describe('error responses', () => {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.post('/protected', csrf({ cookie: true }), (req, res) => res.json({ ok: true }));
  app.post('/json', (req, res) => res.json(req.body));
  app.get('/app-error', (req, res, next) => next(new AppError('Nope', 409)));
  app.get('/boom', () => { throw new Error('secret detail'); });
  app.use(notFound);
  app.use(errorHandler);

  beforeAll(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
  afterAll(() => console.error.mockRestore());

  it('answers a missing CSRF token with 403, not 500', async () => {
    const res = await request(app).post('/protected').send({});
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, error: 'Invalid or missing CSRF token' });
  });

  it('keeps 400 for malformed JSON', async () => {
    const res = await request(app).post('/json').set('Content-Type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('still uses AppError status and hides unexpected errors behind 500', async () => {
    expect((await request(app).get('/app-error')).status).toBe(409);
    const res = await request(app).get('/boom');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('secret detail');
  });

  it('answers unknown routes with a JSON 404', async () => {
    const res = await request(app).get('/api/nothing-here');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: 'Not found: GET /api/nothing-here' });
  });
});

describe('/api/scheduling needs a signed-in user', () => {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/scheduling', schedulingRoutes);
  const id = new mongoose.Types.ObjectId();

  beforeAll(() => {
    mockSessions.acct = JSON.stringify({ userId: String(new mongoose.Types.ObjectId()), role: 'Accountant', name: 'Acct' });
  });

  it.each([
    ['get', '/purchase-orders'],
    ['get', '/disbursement-schedules'],
    ['get', '/disbursement-schedules-unpaged'],
    ['get', `/disbursement-schedules/${id}`],
    ['put', `/disbursement-schedules/${id}`],
    ['patch', `/disbursement-schedules/${id}/review`],
    ['patch', `/disbursement-schedules/${id}/submit`],
    ['get', `/accounts/export-schedule/${id}`],
    ['post', '/disbursement-schedules'],
    ['delete', `/disbursement-schedules/${id}`],
  ])('%s %s → 401 without a session', async (method, path) => {
    const res = await request(app)[method](`/api/scheduling${path}`).send({});
    expect(res.status).toBe(401);
  });

  it('works with a session', async () => {
    const res = await request(app).get('/api/scheduling/disbursement-schedules').set('Cookie', ['sessionId=acct']);
    expect(res.status).toBe(200);
    expect(res.body.schedules).toEqual([]);
  });
});


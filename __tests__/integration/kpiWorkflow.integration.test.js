'use strict';

const express = require('express');
const request = require('supertest');
const cookieParser = require('cookie-parser');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockSessions = {};
const mockRedisClient = {
  connect: jest.fn().mockResolvedValue(),
  get: jest.fn(async key => mockSessions[key.replace('session:', '')] || null),
  expire: jest.fn().mockResolvedValue(),
};
jest.mock('redis', () => ({ createClient: jest.fn(() => mockRedisClient) }));
jest.mock('../../emailnotification/emailNotification', () => ({
  transporter: { sendMail: jest.fn().mockResolvedValue({}) },
}));
jest.mock('../../Global_Functions/firebasePushNotification', () => ({
  sendPushNotification: jest.fn().mockResolvedValue({}),
}));

const User = require('../../models/users_');
const Department = require('../../models/Department');
const Task = require('../../models/tasks');
const ReviewCycle = require('../../models/ReviewCycle');
const Appraisal = require('../../models/Appraisal');
const KpiTemplate = require('../../models/KpiTemplate');
const taskRoutes = require('../../routes/v2/task.routes');
const kpiRoutes = require('../../routes/v2/kpi.routes');

let mongo;
let admin, head, staff, outsider;
let dept, otherDept, cycle;

const app = () => {
  const value = express();
  value.use(express.json());
  value.use(cookieParser());
  value.use('/api/v2/tasks', taskRoutes);
  value.use('/api/v2/performance', kpiRoutes);
  return value;
};

const login = user => {
  const sid = `sid-${user._id}`;
  mockSessions[sid] = JSON.stringify({ userId: String(user._id), role: user.role, name: user.name });
  return [`sessionId=${sid}`];
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}), Department.deleteMany({}), Task.deleteMany({}),
    ReviewCycle.deleteMany({}), Appraisal.deleteMany({}), KpiTemplate.deleteMany({}),
  ]);
  [admin, head, staff, outsider] = await User.create([
    { name: 'Admin', email: 'admin@kpi.test', password: 'hash', role: 'global_admin' },
    { name: 'Head', email: 'head@kpi.test', password: 'hash', role: 'procurement_officer' },
    { name: 'Staff', email: 'staff@kpi.test', password: 'hash', role: 'staff' },
    { name: 'Outsider', email: 'outsider@kpi.test', password: 'hash', role: 'staff' },
  ]);
  dept = await Department.create({
    name: 'Procurement_department', headOfDepartment: { user: head._id, name: head.name },
    users: [{ _id: head._id, name: head.name }, { _id: staff._id, name: staff.name }],
  });
  otherDept = await Department.create({
    name: 'accounts_dep', headOfDepartment: { user: admin._id, name: admin.name },
    users: [{ _id: admin._id, name: admin.name }, { _id: outsider._id, name: outsider.name }],
  });
  cycle = await ReviewCycle.create({
    name: 'Annual review', startDate: new Date('2026-01-01'), endDate: new Date('2026-12-31'),
    departments: [dept._id],
  });
  await KpiTemplate.create({
    role: 'staff',
    metrics: [{ name: 'Delivery', target: 90, direction: 'higher', weight: 1 }],
    bands: [
      { label: 'Needs Improvement', min: 0, max: 64 },
      { label: 'Satisfactory', min: 65, max: 84 },
      { label: 'Outstanding', min: 85, max: 100 },
    ],
  });
  await Task.create([80, 90, 100].map(total => ({
    title: `Scored ${total}`, assignedTo: staff._id, createdBy: head._id,
    department: dept._id, cycle: cycle._id, dueDate: new Date('2026-06-01'),
    status: 'Accepted', size: 'M', score: { total },
  })));
});

describe('cycle-aware task and performance workflow', () => {
  it('persists a valid cycle on task creation and rejects a closed cycle', async () => {
    const created = await request(app()).post('/api/v2/tasks').set('Cookie', login(head)).send({
      title: 'New cycled task', assignedTo: staff._id, department: dept._id,
      dueDate: '2026-10-01', cycle: cycle._id,
    });
    expect(created.status).toBe(201);
    expect(String((await Task.findById(created.body.data._id)).cycle)).toBe(String(cycle._id));

    await ReviewCycle.findByIdAndUpdate(cycle._id, { status: 'closed' });
    const rejected = await request(app()).post('/api/v2/tasks').set('Cookie', login(head)).send({
      title: 'Closed cycle task', assignedTo: staff._id, department: dept._id,
      dueDate: '2026-10-01', cycle: cycle._id,
    });
    expect(rejected.status).toBe(409);
  });

  it('calculates overall performance and template bands without null mismatches', async () => {
    const res = await request(app()).get('/api/v2/performance/me')
      .query({ cycle: String(cycle._id) }).set('Cookie', login(staff));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      taskComponent: 90, scorecard: 90, band: 'Outstanding', tasks: 3,
    });
  });

  it('allows self, HR and scoped heads but denies unrelated performance readers', async () => {
    const otherUser = await request(app()).get(`/api/v2/performance/users/${admin._id}`).set('Cookie', login(staff));
    const otherDeptByStaff = await request(app()).get(`/api/v2/performance/departments/${dept._id}`).set('Cookie', login(staff));
    const userByHead = await request(app()).get(`/api/v2/performance/users/${staff._id}`).set('Cookie', login(head));
    const deptByHead = await request(app()).get(`/api/v2/performance/departments/${dept._id}`).set('Cookie', login(head));
    const userByOutsider = await request(app()).get(`/api/v2/performance/users/${staff._id}`).set('Cookie', login(outsider));

    expect(otherUser.status).toBe(403);
    expect(otherDeptByStaff.status).toBe(403);
    expect(userByHead.status).toBe(200);
    expect(deptByHead.status).toBe(200);
    expect(deptByHead.body.data.members[0].taskComponent).toBe(90);
    expect(userByOutsider.status).toBe(403);
  });

  it('generates, submits and acknowledges an appraisal with real scores', async () => {
    const generated = await request(app())
      .post(`/api/v2/performance/cycles/${cycle._id}/generate-appraisals`)
      .set('Cookie', login(admin));
    expect(generated.status).toBe(200);
    expect(generated.body.data.generated).toBe(1);
    const appraisal = generated.body.data.appraisals[0];
    expect(appraisal.scores).toEqual({ task: 90, overall: 90 });
    expect(appraisal.band).toBe('Outstanding');

    const submitted = await request(app())
      .patch(`/api/v2/performance/appraisals/${appraisal._id}/submit`)
      .set('Cookie', login(admin)).send({ notes: 'Ready for review' });
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.status).toBe('submitted');

    const acknowledged = await request(app())
      .patch(`/api/v2/performance/appraisals/${appraisal._id}/acknowledge`)
      .set('Cookie', login(staff));
    expect(acknowledged.status).toBe(200);
    expect(acknowledged.body.data.status).toBe('acknowledged');
  });

  it('refuses to regenerate appraisals for a closed cycle but still allows submit', async () => {
    const generated = await request(app())
      .post(`/api/v2/performance/cycles/${cycle._id}/generate-appraisals`)
      .set('Cookie', login(admin));
    const appraisalId = generated.body.data.appraisals[0]._id;

    await request(app()).patch(`/api/v2/performance/cycles/${cycle._id}/close`).set('Cookie', login(admin));

    const regenerated = await request(app())
      .post(`/api/v2/performance/cycles/${cycle._id}/generate-appraisals`)
      .set('Cookie', login(admin));
    expect(regenerated.status).toBe(409);

    const submitted = await request(app())
      .patch(`/api/v2/performance/appraisals/${appraisalId}/submit`)
      .set('Cookie', login(admin)).send({});
    expect(submitted.status).toBe(200);
  });

  it('lists only the caller\'s own submitted appraisals, hiding drafts', async () => {
    const generated = await request(app())
      .post(`/api/v2/performance/cycles/${cycle._id}/generate-appraisals`)
      .set('Cookie', login(admin));
    const appraisalId = generated.body.data.appraisals[0]._id;

    const whileDraft = await request(app()).get('/api/v2/performance/appraisals/mine').set('Cookie', login(staff));
    expect(whileDraft.status).toBe(200);
    expect(whileDraft.body.data).toHaveLength(0);

    await request(app()).patch(`/api/v2/performance/appraisals/${appraisalId}/submit`)
      .set('Cookie', login(admin)).send({ notes: 'Strong quarter' });

    const mine = await request(app()).get('/api/v2/performance/appraisals/mine')
      .query({ cycle: String(cycle._id) }).set('Cookie', login(staff));
    expect(mine.body.data).toHaveLength(1);
    expect(mine.body.data[0]).toMatchObject({ status: 'submitted', notes: 'Strong quarter' });
    expect(mine.body.data[0].cycle.name).toBe('Annual review');

    const others = await request(app()).get('/api/v2/performance/appraisals/mine').set('Cookie', login(outsider));
    expect(others.body.data).toHaveLength(0);
  });

  it('validates review-cycle date ranges', async () => {
    const res = await request(app()).post('/api/v2/performance/cycles').set('Cookie', login(admin)).send({
      name: 'Invalid cycle', startDate: '2026-12-31', endDate: '2026-01-01',
    });
    expect(res.status).toBe(400);
  });
});


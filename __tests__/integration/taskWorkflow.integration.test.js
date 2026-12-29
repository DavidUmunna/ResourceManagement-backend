/**
 * Task workflow v2 — integration tests
 * Real MongoDB (mongodb-memory-server), Redis sessions mocked.
 */
'use strict';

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
jest.mock('bcrypt', () => ({
  hash:    jest.fn(async (p) => `hashed_${p}`),
  compare: jest.fn(async (p, h) => h === `hashed_${p}`),
}));
jest.mock('../../emailnotification/emailNotification', () => ({
  transporter: { sendMail: jest.fn().mockResolvedValue({}) },
}));
jest.mock('../../Global_Functions/firebasePushNotification', () => ({
  sendPushNotification: jest.fn().mockResolvedValue({}),
}));

const User       = require('../../models/users_');
const Department = require('../../models/Department');
const Task       = require('../../models/tasks');
const ReviewCycle = require('../../models/ReviewCycle');
const taskRoutes = require('../../routes/v2/task.routes');

let mongo;
let admin, head, otherHead, staff, outsider;
let dept, otherDept;

const app = () => {
  const a = express();
  a.use(express.json());
  a.use(cookieParser());
  a.use('/api/v2/tasks', taskRoutes);
  return a;
};

const login = (user) => {
  const sid = `sid-${user._id}`;
  mockSessions[sid] = JSON.stringify({ userId: String(user._id), role: user.role, name: user.name });
  return [`sessionId=${sid}`];
};

const mkUser = (name, role = 'staff') =>
  User.create({ name, email: `${name.toLowerCase().replace(/\s/g, '_')}@test.com`, password: 'hash', role });

const future = (days = 7) => new Date(Date.now() + days * 86400000).toISOString();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Department.deleteMany({}), Task.deleteMany({})]);
  admin     = await mkUser('Admin User',  'global_admin');
  head      = await mkUser('Head User',   'procurement_officer');
  otherHead = await mkUser('Other Head',  'Accountant');
  staff     = await mkUser('Staff One',   'staff');
  outsider  = await mkUser('Outsider',    'staff');

  dept = await Department.create({
    name: 'Procurement_department',
    headOfDepartment: { user: head._id, name: head.name },
    users: [{ _id: head._id, name: head.name }, { _id: staff._id, name: staff.name }],
  });
  otherDept = await Department.create({
    name: 'accounts_dep',
    headOfDepartment: { user: otherHead._id, name: otherHead.name },
    users: [{ _id: otherHead._id, name: otherHead.name }, { _id: outsider._id, name: outsider.name }],
  });
});

async function createTask(overrides = {}) {
  return Task.create({
    title:      'Test task',
    assignedTo: staff._id,
    department: dept._id,
    createdBy:  head._id,
    dueDate:    future(7),
    statusHistory: [{ to: 'Pending', by: head._id }],
    ...overrides,
  });
}

// ── Auth guard ────────────────────────────────────────────────────────────────

describe('auth guard', () => {
  it('POST / without session → 401', async () => {
    expect((await request(app()).post('/api/v2/tasks').send({})).status).toBe(401);
  });
  it('GET / without session → 401', async () => {
    expect((await request(app()).get('/api/v2/tasks')).status).toBe(401);
  });
});

// ── Create ────────────────────────────────────────────────────────────────────

describe('POST / — create task', () => {
  it('head creates task for dept member → 201', async () => {
    const res = await request(app()).post('/api/v2/tasks').set('Cookie', login(head))
      .send({ title: 'Write report', assignedTo: staff._id, department: dept._id, dueDate: future() });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('Pending');
  });

  it('HR creates task → 201', async () => {
    const res = await request(app()).post('/api/v2/tasks').set('Cookie', login(admin))
      .send({ title: 'HR task', assignedTo: staff._id, department: dept._id, dueDate: future() });
    expect(res.status).toBe(201);
  });

  it('staff cannot create → 403', async () => {
    const res = await request(app()).post('/api/v2/tasks').set('Cookie', login(staff))
      .send({ title: 'x', assignedTo: staff._id, department: dept._id, dueDate: future() });
    expect(res.status).toBe(403);
  });

  it('head of other dept → 403', async () => {
    const res = await request(app()).post('/api/v2/tasks').set('Cookie', login(otherHead))
      .send({ title: 'x', assignedTo: staff._id, department: dept._id, dueDate: future() });
    expect(res.status).toBe(403);
  });

  it('assigning non-member → 400', async () => {
    const res = await request(app()).post('/api/v2/tasks').set('Cookie', login(head))
      .send({ title: 'x', assignedTo: outsider._id, department: dept._id, dueDate: future() });
    expect(res.status).toBe(400);
  });

  it('missing required fields → 400', async () => {
    const res = await request(app()).post('/api/v2/tasks').set('Cookie', login(head)).send({ title: 'No dept' });
    expect(res.status).toBe(400);
  });
});

// ── Allowed transitions ───────────────────────────────────────────────────────

describe('allowed transitions', () => {
  it('Pending → In Progress', async () => {
    const task = await createTask();
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/start`).set('Cookie', login(staff));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('In Progress');
    expect(res.body.data.startedAt).toBeTruthy();
  });

  it('In Progress → Submitted', async () => {
    const task = await createTask({ status: 'In Progress', startedAt: new Date() });
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/submit`).set('Cookie', login(staff)).send({ note: 'Done' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('Submitted');
    expect(res.body.data.submittedAt).toBeTruthy();
  });

  it('Submitted → Accepted with score stored', async () => {
    const task = await createTask({ status: 'Submitted', startedAt: new Date(), submittedAt: new Date() });
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/review`).set('Cookie', login(head))
      .send({ decision: 'accept', rating: 4 });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('Accepted');
    expect(res.body.data.acceptedAt).toBeTruthy();
    const { score } = res.body.data;
    expect(score).toMatchObject({
      quality: expect.any(Number), timeliness: expect.any(Number),
      total: expect.any(Number), lateDays: expect.any(Number),
    });
  });

  it('Submitted → Returned', async () => {
    const task = await createTask({ status: 'Submitted', submittedAt: new Date() });
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/review`).set('Cookie', login(head))
      .send({ decision: 'return', reason: 'Missing data' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('Returned');
    expect(res.body.data.reopenCount).toBe(1);
  });

  it('Returned → In Progress', async () => {
    const task = await createTask({ status: 'Returned', reopenCount: 1 });
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/start`).set('Cookie', login(staff));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('In Progress');
  });

  it('Pending → Cancelled by head', async () => {
    const task = await createTask();
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/cancel`).set('Cookie', login(head))
      .send({ reason: 'No longer needed' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('Cancelled');
  });

  it('In Progress → Cancelled by head', async () => {
    const task = await createTask({ status: 'In Progress', startedAt: new Date() });
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/cancel`).set('Cookie', login(head))
      .send({ reason: 'Reprioritised' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('Cancelled');
  });
});

// ── Disallowed transitions ────────────────────────────────────────────────────

describe('disallowed transitions → 400 / 409', () => {
  it('Pending → Submitted (skips start) → 400', async () => {
    const task = await createTask();
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/submit`).set('Cookie', login(staff))).status).toBe(400);
  });

  it('Pending → review (not Submitted) → 409', async () => {
    const task = await createTask();
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/review`).set('Cookie', login(head))
      .send({ decision: 'accept', rating: 4 });
    expect(res.status).toBe(409);
  });

  it('Accepted → Cancelled → 400', async () => {
    const task = await createTask({ status: 'Accepted', acceptedAt: new Date() });
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/cancel`).set('Cookie', login(head)).send({ reason: 'x' })).status).toBe(400);
  });

  it('Cancelled → start → 400', async () => {
    const task = await createTask({ status: 'Cancelled' });
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/start`).set('Cookie', login(staff))).status).toBe(400);
  });

  it('accept without rating → 400', async () => {
    const task = await createTask({ status: 'Submitted', submittedAt: new Date() });
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/review`).set('Cookie', login(head)).send({ decision: 'accept' })).status).toBe(400);
  });

  it('return without reason → 400', async () => {
    const task = await createTask({ status: 'Submitted', submittedAt: new Date() });
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/review`).set('Cookie', login(head)).send({ decision: 'return' })).status).toBe(400);
  });
});

// ── Permission checks ─────────────────────────────────────────────────────────

describe('permission checks', () => {
  it('staff cannot start another user\'s task → 403', async () => {
    const task = await createTask({ assignedTo: outsider._id });
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/start`).set('Cookie', login(staff))).status).toBe(403);
  });

  it('head of other dept cannot review → 403', async () => {
    const task = await createTask({ status: 'Submitted', submittedAt: new Date() });
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/review`).set('Cookie', login(otherHead)).send({ decision: 'accept', rating: 4 })).status).toBe(403);
  });

  it('assignee cannot review their own task → 403', async () => {
    const task = await createTask({ status: 'Submitted', submittedAt: new Date() });
    // Temporarily make staff the head so they pass manage check but are still assignee
    await Department.findByIdAndUpdate(dept._id, { 'headOfDepartment.user': staff._id });
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/review`).set('Cookie', login(staff)).send({ decision: 'accept', rating: 4 })).status).toBe(403);
  });

  it('staff cannot cancel → 403', async () => {
    const task = await createTask();
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/cancel`).set('Cookie', login(staff)).send({ reason: 'x' })).status).toBe(403);
  });

  it('logged-out → 401', async () => {
    const task = await createTask();
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/start`)).status).toBe(401);
  });
});

// ── Blockers ──────────────────────────────────────────────────────────────────

describe('blockers', () => {
  it('assignee flags blocker on In Progress task', async () => {
    const task = await createTask({ status: 'In Progress', startedAt: new Date() });
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/blockers`).set('Cookie', login(staff))
      .send({ reason: 'Waiting on supplier', waitingOn: 'Acme Ltd' });
    expect(res.status).toBe(200);
    expect(res.body.data.blockers[0].status).toBe('pending');
  });

  it('two open blockers not allowed → 400', async () => {
    const task = await createTask({ status: 'In Progress', startedAt: new Date() });
    await request(app()).post(`/api/v2/tasks/${task._id}/blockers`).set('Cookie', login(staff)).send({ reason: 'First' });
    expect((await request(app()).post(`/api/v2/tasks/${task._id}/blockers`).set('Cookie', login(staff)).send({ reason: 'Second' })).status).toBe(400);
  });

  it('head approves blocker', async () => {
    const task = await createTask({ status: 'In Progress', startedAt: new Date() });
    const r = await request(app()).post(`/api/v2/tasks/${task._id}/blockers`).set('Cookie', login(staff)).send({ reason: 'Waiting' });
    const bid = r.body.data.blockers[0]._id;
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/blockers/${bid}/decision`).set('Cookie', login(head)).send({ decision: 'approve' });
    expect(res.status).toBe(200);
    expect(res.body.data.blockers[0].status).toBe('approved');
  });

  it('does not allow a second unresolved approved blocker', async () => {
    const task = await createTask({ status: 'In Progress', startedAt: new Date() });
    const first = await request(app()).post(`/api/v2/tasks/${task._id}/blockers`)
      .set('Cookie', login(staff)).send({ reason: 'Waiting' });
    const blockerId = first.body.data.blockers[0]._id;
    await request(app()).post(`/api/v2/tasks/${task._id}/blockers/${blockerId}/decision`)
      .set('Cookie', login(head)).send({ decision: 'approve' });
    const second = await request(app()).post(`/api/v2/tasks/${task._id}/blockers`)
      .set('Cookie', login(staff)).send({ reason: 'Another unresolved blocker' });
    expect(second.status).toBe(400);
  });
});

// ── Extensions ────────────────────────────────────────────────────────────────

describe('extensions', () => {
  it('assignee requests extension before due date', async () => {
    const task = await createTask({ status: 'In Progress', startedAt: new Date() });
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/extension`).set('Cookie', login(staff))
      .send({ requestedDue: future(14), reason: 'Need more time' });
    expect(res.status).toBe(200);
    expect(res.body.data.extension.status).toBe('pending');
  });

  it('head approves extension', async () => {
    const task = await createTask({ status: 'In Progress', startedAt: new Date() });
    await request(app()).post(`/api/v2/tasks/${task._id}/extension`).set('Cookie', login(staff)).send({ requestedDue: future(14), reason: 'Need more time' });
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/extension/decision`).set('Cookie', login(head)).send({ decision: 'approve' });
    expect(res.status).toBe(200);
    expect(res.body.data.extension.status).toBe('approved');
  });
});

// ── Queue ─────────────────────────────────────────────────────────────────────

describe('queue', () => {
  it('head sees submitted tasks', async () => {
    await createTask({ status: 'Submitted', submittedAt: new Date() });
    const res = await request(app()).get('/api/v2/tasks/queue').set('Cookie', login(head));
    expect(res.status).toBe(200);
    expect(res.body.data.submitted.length).toBeGreaterThanOrEqual(1);
  });

  it('staff cannot access queue → 403', async () => {
    expect((await request(app()).get('/api/v2/tasks/queue').set('Cookie', login(staff))).status).toBe(403);
  });
});

// ── V1 migration compatibility ────────────────────────────────────────────────

describe('v1 compatibility', () => {
  it('supports legacy Completed creation and status updates', async () => {
    const created = await request(app()).post('/api/v2/tasks').set('Cookie', login(head)).send({
      title: 'Legacy completed', assignedTo: staff._id, department: dept._id,
      dueDate: future(), status: 'Completed',
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe('Completed');
    expect(created.body.data.completedAt).toBeTruthy();

    const task = await createTask();
    const completed = await request(app()).patch(`/api/v2/tasks/${task._id}`)
      .set('Cookie', login(staff)).send({ status: 'Completed' });
    expect(completed.status).toBe(200);
    expect(completed.body.data.status).toBe('Completed');
    expect(completed.body.data.completedAt).toBeTruthy();

    const reopened = await request(app()).patch(`/api/v2/tasks/${task._id}`)
      .set('Cookie', login(staff)).send({ status: 'In Progress' });
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.completedAt).toBeNull();
  });

  it('uses v1 default visibility for staff, heads and administrators', async () => {
    await createTask({ title: 'Department task' });
    await createTask({ title: 'Other department task', department: otherDept._id, assignedTo: outsider._id });

    const adminResult = await request(app()).get('/api/v2/tasks').set('Cookie', login(admin));
    const headResult = await request(app()).get('/api/v2/tasks').set('Cookie', login(head));
    const staffResult = await request(app()).get('/api/v2/tasks').set('Cookie', login(staff));
    expect(adminResult.body.data).toHaveLength(2);
    expect(headResult.body.data.map(t => t.title)).toEqual(['Department task']);
    expect(staffResult.body.data.map(t => t.title)).toEqual(['Department task']);
    expect(headResult.body.pagination).toBeUndefined();
  });

  it('provides v1-compatible user task history and permissions', async () => {
    await createTask({ title: 'Staff history' });
    const self = await request(app()).get(`/api/v2/tasks/users/${staff._id}`).set('Cookie', login(staff));
    const byHead = await request(app()).get(`/api/v2/tasks/users/${staff._id}`).set('Cookie', login(head));
    const denied = await request(app()).get(`/api/v2/tasks/users/${staff._id}`).set('Cookie', login(otherHead));
    expect(self.status).toBe(200);
    expect(self.body.data.map(t => t.title)).toEqual(['Staff history']);
    expect(byHead.status).toBe(200);
    expect(denied.status).toBe(403);
  });

  it('allows heads/admins but not assignees to delete tasks', async () => {
    const task = await createTask();
    expect((await request(app()).delete(`/api/v2/tasks/${task._id}`).set('Cookie', login(staff))).status).toBe(403);
    const deleted = await request(app()).delete(`/api/v2/tasks/${task._id}`).set('Cookie', login(head));
    expect(deleted.status).toBe(200);
    expect(await Task.findById(task._id)).toBeNull();
  });

  it('persists valid cycles and rejects closed or out-of-scope cycles', async () => {
    const cycle = await ReviewCycle.create({
      name: '2026 review', startDate: new Date('2026-01-01'), endDate: new Date('2026-12-31'),
      departments: [dept._id],
    });
    const created = await request(app()).post('/api/v2/tasks').set('Cookie', login(head)).send({
      title: 'Cycled task', assignedTo: staff._id, department: dept._id, dueDate: future(), cycle: cycle._id,
    });
    expect(created.status).toBe(201);
    expect(String((await Task.findById(created.body.data._id)).cycle)).toBe(String(cycle._id));

    const wrongDepartment = await ReviewCycle.create({
      name: 'Other review', startDate: new Date('2026-01-01'), endDate: new Date('2026-12-31'),
      departments: [otherDept._id],
    });
    const mismatch = await request(app()).post('/api/v2/tasks').set('Cookie', login(head)).send({
      title: 'Wrong cycle', assignedTo: staff._id, department: dept._id, dueDate: future(), cycle: wrongDepartment._id,
    });
    expect(mismatch.status).toBe(400);

    await ReviewCycle.findByIdAndUpdate(cycle._id, { status: 'closed' });
    const closed = await request(app()).post('/api/v2/tasks').set('Cookie', login(head)).send({
      title: 'Closed cycle', assignedTo: staff._id, department: dept._id, dueDate: future(), cycle: cycle._id,
    });
    expect(closed.status).toBe(409);
  });

  it('does not allow extensions on terminal tasks', async () => {
    const task = await createTask({ status: 'Accepted', acceptedAt: new Date() });
    const res = await request(app()).post(`/api/v2/tasks/${task._id}/extension`)
      .set('Cookie', login(staff)).send({ requestedDue: future(14), reason: 'Too late' });
    expect(res.status).toBe(409);
  });
});

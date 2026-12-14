'use strict';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../../models/users_');
const { computeApprovers } = require('../../services/approverRouting.service');

let mongo;
let seq = 0;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(() => User.deleteMany({}));

const person = (fields) =>
  User.create({ name: `U${++seq}`, email: `u${seq}@test.com`, password: 'x', Department: 'waste_management_dep', ...fields });

const reviewers = (r) => r.pendingApprovals.map((p) => String(p.Reviewer)).sort();
const ids = (...users) => users.map((u) => String(u._id)).sort();

describe('computeApprovers', () => {
  it('routes to the department manager and second-level approvers, with their levels', async () => {
    const requester = await person({ role: 'staff' });
    const manager = await person({ role: 'Waste Management Manager', canApprove: true });
    const hr = await person({ role: 'human_resources', canApprove: true, Department: 'Human resources' });
    await person({ role: 'Contracts_manager', canApprove: true, Department: 'Contracts_Department' }); // other dept

    const r = await computeApprovers({ requester });

    expect(r.route).toBe('department');
    expect(reviewers(r)).toEqual(ids(manager, hr));
    expect(r.pendingApprovals.find((p) => String(p.Reviewer) === String(hr._id)).Level).toBe(2);
    expect(r.pendingApprovals.find((p) => String(p.Reviewer) === String(manager._id)).Level).toBe(1);
  });

  it('uses the target department instead of the requester\'s own', async () => {
    const requester = await person({ role: 'staff' });
    await person({ role: 'Waste Management Manager', canApprove: true });
    const contracts = await person({ role: 'Contracts_manager', canApprove: true, Department: 'Contracts_Department' });

    const r = await computeApprovers({ requester, targetDepartment: 'Contracts_Department' });

    expect(reviewers(r)).toEqual(ids(contracts));
  });

  it('never makes requesters approve their own order, and skips people on leave or without approval rights', async () => {
    const requester = await person({ role: 'Waste Management Manager', canApprove: true });
    await person({ role: 'Waste Management Manager', canApprove: true, WorkStatus: 'On-Leave' });
    await person({ role: 'Waste Management Manager', canApprove: false });
    const auditor = await person({ role: 'internal_auditor', canApprove: true, Department: 'Administration' });

    const r = await computeApprovers({ requester });

    expect(reviewers(r)).toEqual(ids(auditor));
  });

  it('does not let a Facility Manager approve a Waste Management Manager\'s request', async () => {
    const requester = await person({ role: 'Waste Management Manager' });
    await person({ role: 'Facility Manager', canApprove: true });
    const hr = await person({ role: 'human_resources', canApprove: true, Department: 'Human resources' });

    const r = await computeApprovers({ requester });

    expect(reviewers(r)).toEqual(ids(hr));
  });

  it('falls back to any available approver in the company', async () => {
    const requester = await person({ role: 'staff' });
    const other = await person({ role: 'procurement_officer', canApprove: true, Department: 'Procurement_department' });

    const r = await computeApprovers({ requester });

    expect(r.route).toBe('company');
    expect(reviewers(r)).toEqual(ids(other));
  });

  it('uses global admins as the last resort, even when they are on leave', async () => {
    const requester = await person({ role: 'staff' });
    await person({ role: 'Waste Management Manager', canApprove: true, WorkStatus: 'On-Leave' });
    const admin = await person({ role: 'global_admin', canApprove: true, Department: 'IT', WorkStatus: 'On-Leave' });
    await person({ role: 'global_admin', canApprove: false, Department: 'IT' }); // the approve route would refuse them

    const r = await computeApprovers({ requester });

    expect(r.route).toBe('global_admin');
    expect(reviewers(r)).toEqual(ids(admin));
  });

  it('throws NO_APPROVERS when nobody at all can approve', async () => {
    const requester = await person({ role: 'global_admin', canApprove: true }); // the only approver is the requester
    await person({ role: 'staff' });

    await expect(computeApprovers({ requester })).rejects.toMatchObject({ code: 'NO_APPROVERS' });
  });
});

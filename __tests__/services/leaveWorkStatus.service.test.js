/**
 * WorkStatus follows approved leave: On-Leave from the first to the last day,
 * back On-Site afterwards or when the leave is cancelled/deleted.
 * The purchase-order approver selection skips On-Leave users, so getting this
 * wrong either hides an approver too early or never gives them work back.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../../models/users_');
const LeaveRequest = require('../../models/LeaveRequest');
const LeaveBalance = require('../../models/LeaveBalance');
const leaveService = require('../../services/leave.service');
const { syncLeaveWorkStatus, syncUserWorkStatus } = require('../../services/leaveWorkStatus.service');
const { runLeaveWorkStatus } = require('../../Global_Functions/leaveWorkStatus');

let mongod;
let seq = 0;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await LeaveBalance.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), LeaveRequest.deleteMany({}), LeaveBalance.deleteMany({})]);
});

const makeUser = async (WorkStatus = 'On-Site', extra = {}) => {
  seq += 1;
  return User.create({
    name: `Staff ${seq}`,
    email: `ws${seq}@example.com`,
    password: 'x'.repeat(60),
    role: 'staff',
    WorkStatus,
    ...extra,
  });
};

// Leave dates are calendar days stored at UTC midnight, as the form sends them
const day = (m, d) => new Date(Date.UTC(2027, m - 1, d));
// "Now" on the server: local time, mid-morning
const at = (m, d, h = 10) => new Date(2027, m - 1, d, h, 0);

const leave = (user, from, to, status = 'Approved') =>
  LeaveRequest.create({
    user: user._id,
    leaveType: 'Annual',
    startDate: from,
    endDate: to,
    daysRequested: 3,
    reason: 'Family matters',
    status,
  });

const statusOf = async (user) => (await User.findById(user._id).lean()).WorkStatus;

describe('daily sweep', () => {
  it('puts staff On-Leave from the first day through the last day, then back On-Site', async () => {
    const ada = await makeUser();
    await leave(ada, day(3, 1), day(3, 5)); // Mon–Fri

    await syncLeaveWorkStatus(at(2, 28));
    expect(await statusOf(ada)).toBe('On-Site'); // day before

    await syncLeaveWorkStatus(at(3, 1, 0)); // first day, just after midnight
    expect(await statusOf(ada)).toBe('On-Leave');

    await syncLeaveWorkStatus(at(3, 5, 23)); // last day, late evening
    expect(await statusOf(ada)).toBe('On-Leave');

    await syncLeaveWorkStatus(at(3, 6, 0)); // day after
    expect(await statusOf(ada)).toBe('On-Site');
  });

  it('does not mark anyone On-Leave for future, pending, rejected or cancelled leave', async () => {
    const future = await makeUser();
    const pending = await makeUser();
    const rejected = await makeUser();
    const cancelled = await makeUser();
    await leave(future, day(3, 10), day(3, 12));
    await leave(pending, day(3, 1), day(3, 5), 'Pending');
    await leave(rejected, day(3, 1), day(3, 5), 'Rejected');
    await leave(cancelled, day(3, 1), day(3, 5), 'Cancelled');

    const changed = await syncLeaveWorkStatus(at(3, 3));

    expect(changed).toEqual({ onLeave: 0, returned: 0 });
    for (const u of [future, pending, rejected, cancelled]) expect(await statusOf(u)).toBe('On-Site');
  });

  it('leaves people an admin set by hand alone', async () => {
    const manual = await makeUser('On-Leave'); // no leave request behind it
    const remote = await makeUser('Remote');

    await syncLeaveWorkStatus(at(3, 3));

    expect(await statusOf(manual)).toBe('On-Leave');
    expect(await statusOf(remote)).toBe('Remote');
  });

  it('leaves an admin\'s On-Leave alone even when an earlier leave of theirs has ended', async () => {
    const manual = await makeUser('On-Leave', { WorkStatusSetBy: 'admin' });
    await leave(manual, day(1, 10), day(1, 12)); // approved leave back in January

    await syncLeaveWorkStatus(at(3, 3));

    expect(await statusOf(manual)).toBe('On-Leave');
  });

  it('still brings back someone the leave system put On-Leave', async () => {
    const u = await makeUser();
    await leave(u, day(3, 1), day(3, 2));

    await syncLeaveWorkStatus(at(3, 1));
    expect(await User.findById(u._id).lean()).toMatchObject({ WorkStatus: 'On-Leave', WorkStatusSetBy: 'leave' });

    await syncLeaveWorkStatus(at(3, 3));
    expect(await statusOf(u)).toBe('On-Site');
  });

  it('keeps someone On-Leave when one leave ends and the next has already started', async () => {
    const ada = await makeUser('On-Leave');
    await leave(ada, day(2, 22), day(3, 2));
    await leave(ada, day(3, 3), day(3, 5));

    await syncLeaveWorkStatus(at(3, 3));

    expect(await statusOf(ada)).toBe('On-Leave');
  });

  it('catches up after the server was down (run at startup)', async () => {
    const back = await makeUser('On-Leave');
    const away = await makeUser();
    await leave(back, day(2, 1), day(2, 5)); // ended weeks ago
    await leave(away, day(2, 25), day(3, 10)); // started while the server was down

    const result = await runLeaveWorkStatus(at(3, 3));

    expect(result).toEqual({ onLeave: 1, returned: 1 });
    expect(await statusOf(back)).toBe('On-Site');
    expect(await statusOf(away)).toBe('On-Leave');
  });
});

describe('one user, after their leave changes', () => {
  it('cancelling the leave that has them On-Leave today puts them back On-Site', async () => {
    const ada = await makeUser('On-Leave');
    const req = await leave(ada, day(3, 1), day(3, 5));
    const before = req.toObject(); // as it was when the cancel read it
    await LeaveRequest.updateOne({ _id: req._id }, { status: 'Cancelled' });

    const result = await syncUserWorkStatus(ada._id, { released: before, now: at(3, 3) });

    expect(result).toBe('On-Site');
    expect(await statusOf(ada)).toBe('On-Site');
  });

  it('cancelling a future leave does not touch a status set for another reason', async () => {
    const ada = await makeUser('On-Leave'); // set by hand
    const req = await leave(ada, day(3, 10), day(3, 12));

    await syncUserWorkStatus(ada._id, { released: req.toObject(), now: at(3, 3) });

    expect(await statusOf(ada)).toBe('On-Leave');
  });
});

describe('through the leave service', () => {
  const ADMIN = { userId: String(new mongoose.Types.ObjectId()), role: 'admin', name: 'Admin' };

  // Calendar days around the real today, as UTC midnight
  const fromToday = (offset) => {
    const now = new Date();
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + offset));
  };

  async function approvedUnpaid(user, startOffset, endOffset) {
    const supervisor = await makeUser('On-Site', { role: 'PVT_manager' });
    const { data } = await leaveService.createRequest(String(user._id), {
      leaveType: 'Unpaid', // no allowance needed
      startDate: fromToday(startOffset),
      endDate: fromToday(endOffset),
      reason: 'Family matters to attend to',
      supervisor: String(supervisor._id),
      leaveAddress: '12 Example Street',
      declaration: true,
    });
    for (let i = 0; i < 5; i += 1) {
      const current = await LeaveRequest.findById(data._id);
      if (current.status !== 'Pending') break;
      await leaveService.approveRequest(ADMIN, data._id);
    }
    expect((await LeaveRequest.findById(data._id)).status).toBe('Approved');
    return data;
  }

  it('final approval of leave that has started marks the employee On-Leave', async () => {
    const ada = await makeUser();
    await approvedUnpaid(ada, -3, 3);
    expect(await statusOf(ada)).toBe('On-Leave');
  });

  it('final approval of future leave does not mark them On-Leave yet', async () => {
    const ada = await makeUser();
    await approvedUnpaid(ada, 30, 34);
    expect(await statusOf(ada)).toBe('On-Site');
  });

  it('cancelling approved leave in progress puts them back On-Site', async () => {
    const ada = await makeUser();
    const req = await approvedUnpaid(ada, -3, 3);

    await leaveService.cancelRequest(ADMIN, req._id);

    expect(await statusOf(ada)).toBe('On-Site');
  });

  it('deleting approved leave in progress puts them back On-Site', async () => {
    const ada = await makeUser();
    const req = await approvedUnpaid(ada, -3, 3);

    await leaveService.deleteRequest(ADMIN, req._id);

    expect(await statusOf(ada)).toBe('On-Site');
  });
});

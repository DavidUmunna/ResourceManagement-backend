/**
 * MCP listOrders tool: search and the "awaiting funding" status.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const PurchaseOrder = require('../../../models/PurchaseOrder');
const User = require('../../../models/users_');
const { listOrders } = require('../../../controllers/v2.controllers/mcp.functions');

let mongod;
let admin;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  admin = { userId: String(new mongoose.Types.ObjectId()), role: 'global_admin' };
  const ada = await User.create({ name: 'Ada Obi', email: 'ada@t.com', password: 'x', role: 'staff', Department: 'IT' });
  const ben = await User.create({ name: 'Ben Eze', email: 'ben@t.com', password: 'x', role: 'staff', Department: 'IT' });
  await PurchaseOrder.create([
    { staff: ada._id, Title: 'Laptops', remarks: 'r', orderNumber: 'PO-S-1' },
    { staff: ben._id, Title: 'Diesel', remarks: 'r', orderNumber: 'PO-S-2', status: 'Awaiting Funding' },
  ]);
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

describe('MCP listOrders search', () => {
  it('matches the requester name or the title', async () => {
    expect((await listOrders({ search: 'ada' }, admin)).items.map((o) => o.orderNumber)).toEqual(['PO-S-1']);
    const byTitle = await listOrders({ search: 'diesel' }, admin);
    expect(byTitle.items).toEqual([expect.objectContaining({ orderNumber: 'PO-S-2', staff: { name: 'Ben Eze' } })]);
  });

  it('filters by the new "awaiting funding" status', async () => {
    const res = await listOrders({ status: 'awaiting funding' }, admin);
    expect(res.items.map((o) => o.orderNumber)).toEqual(['PO-S-2']);
  });
});

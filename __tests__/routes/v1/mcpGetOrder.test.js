/**
 * MCP app_get_order: every order with a given title, called through the real MCP server and SDK
 * handler (so the input and output schemas are checked too), with the same authInfo shape that
 * halden_mcp/http.js builds from the session.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createMcpHandler } = require('@modelcontextprotocol/server');
// The JSON Schema validator MCP clients such as the Inspector use on structuredContent
const { AjvJsonSchemaValidator } = require('@modelcontextprotocol/server/validators/ajv');

const { createMcpServer } = require('../../../halden_mcp/server');
const PurchaseOrder = require('../../../models/PurchaseOrder');
const User = require('../../../models/users_');

let mongod;
let admin;
let ada;
let requestId = 0;

// Sends one JSON-RPC request the way an MCP client would and returns its result
async function rpc(method, params, user) {
  const handler = createMcpHandler(createMcpServer);
  const request = new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
  });
  const authInfo = { token: 't', clientId: 'halden-session', scopes: [], extra: { user } };
  const text = await (await handler.fetch(request, { authInfo })).text();
  const dataLine = text.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(dataLine ? dataLine.slice(5) : text).result;
}

const callTool = (user, args, name = 'app_get_order') => rpc('tools/call', { name, arguments: args }, user);

const numbers = (result) => result.structuredContent.orders.map((o) => o.orderNumber);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  const adaDoc = await User.create({ name: 'Ada Obi', email: 'ada@t.com', password: 'x', role: 'staff', Department: 'IT' });
  const ben = await User.create({ name: 'Ben Eze', email: 'ben@t.com', password: 'x', role: 'staff', Department: 'IT' });
  admin = { userId: String(new mongoose.Types.ObjectId()), role: 'global_admin' };
  ada = { userId: String(adaDoc._id), role: 'staff' };

  // Created one after another, so createdAt gives a known newest-first order
  await PurchaseOrder.create({ staff: ben._id, Title: 'Office supplies', remarks: 'r', orderNumber: 'PO-BEN-1' });
  await PurchaseOrder.create({ staff: adaDoc._id, Title: 'office SUPPLIES ', remarks: 'r', orderNumber: 'PO-ADA-1' });
  await PurchaseOrder.create({ staff: ben._id, Title: 'Diesel', remarks: 'r', orderNumber: 'PO-BEN-2' });
  await PurchaseOrder.create({
    staff: adaDoc._id, Title: 'Laptops', remarks: 'r', orderNumber: 'PO-ADA-2',
    products: [{ name: 'ThinkPad', quantity: 2, price: 900 }],
    // Filled in so the schema check also covers real dates and IDs, not just the empty defaults
    escalated: true,
    escalatedAt: new Date('2026-12-01T09:00:00Z'),
    payment: { status: 'paid', reference: 'TX-1', amount: 1800, channel: 'transfer', paidAt: new Date('2026-12-02T10:00:00Z'), paidBy: ben._id },
  });
  await PurchaseOrder.create({ staff: adaDoc._id, Title: 'Toner (black)', remarks: 'r', orderNumber: 'PO-ADA-3' });
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

describe('MCP app_get_order', () => {
  it('returns every order with the title, newest first, ignoring case and surrounding spaces', async () => {
    const result = await callTool(admin, { Title: 'Office Supplies' });

    expect(result.isError).toBeFalsy();
    expect(numbers(result)).toEqual(['PO-ADA-1', 'PO-BEN-1']);
    expect(result.structuredContent.total).toBe(2);
  });

  it('includes the full details of each order', async () => {
    const result = await callTool(admin, { Title: 'laptops' });
    const [order] = result.structuredContent.orders;

    expect(order).toEqual(expect.objectContaining({
      orderNumber: 'PO-ADA-2',
      status: 'pending',
      staff: { name: 'Ada Obi' },
      department: 'IT',
      products: [{ name: 'ThinkPad', quantity: 2, price: 900 }],
      escalated: true,
      escalatedAt: '2026-12-01T09:00:00.000Z',
      payment: expect.objectContaining({ status: 'paid', amount: 1800, paidAt: '2026-12-02T10:00:00.000Z', paidBy: expect.any(String) }),
    }));
    expect(order.createdAt).toEqual(expect.any(String));
  });

  it('gives staff only their own orders with that title', async () => {
    const result = await callTool(ada, { Title: 'Office supplies' });

    expect(numbers(result)).toEqual(['PO-ADA-1']);
    expect(result.structuredContent.total).toBe(1);
  });

  it("returns an empty list, not an error, for someone else's title or one nobody has", async () => {
    for (const [user, Title] of [[ada, 'Diesel'], [admin, 'Generator']]) {
      const result = await callTool(user, { Title });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ orders: [], total: 0 });
    }
  });

  it('matches special characters literally', async () => {
    expect(numbers(await callTool(admin, { Title: 'Toner (black)' }))).toEqual(['PO-ADA-3']);
    expect(numbers(await callTool(admin, { Title: 'Toner .*' }))).toEqual([]);
  });

  it('returns results that match the output schema advertised to clients (as the Inspector checks)', async () => {
    const { tools } = await rpc('tools/list', {}, admin);
    const validator = new AjvJsonSchemaValidator();
    const calls = [
      ['app_get_order', { Title: 'Office supplies' }],
      ['app_get_order', { Title: 'Laptops' }],
      ['app_list_orders', {}],
    ];

    for (const [name, args] of calls) {
      const { outputSchema } = tools.find((t) => t.name === name);
      const result = await callTool(admin, args, name);
      expect(result.isError).toBeFalsy();
      const { valid, errorMessage } = validator.getValidator(outputSchema)(result.structuredContent);
      // name and args are included so a failure says which call broke the schema
      expect({ name, args, valid, errorMessage }).toEqual({ name, args, valid: true, errorMessage: undefined });
    }
  });

  it('rejects an empty title', async () => {
    const result = await callTool(admin, { Title: '   ' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Title/);
  });
});

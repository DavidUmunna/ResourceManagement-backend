'use strict';

// Functions behind the MCP tools (halden_mcp/tools/*). Unlike the HTTP controllers there is no
// req/res: a tool calls e.g. listOrders(filters, user) and gets plain data back. Errors are thrown
// (with a .status) and the MCP server reports them to the client as a failed tool call.

const mongoose = require('mongoose');
const PurchaseOrder = require('../../models/PurchaseOrder');
const User = require('../../models/users_');
const { SUPER_ADMIN_ROLES } = require('../../constants/access.constants');
const { orderSearchCondition } = require('../../services/orderSearch.service');

// Roles that may see everyone's orders (the same list GET /api/orders/:userId allows).
const FULL_ACCESS_ROLES = ['procurement_officer', 'human_resources', 'internal_auditor', ...SUPER_ADMIN_ROLES, 'admin'];

// The tools use lowercase statuses; the database stores them capitalised.
const STATUS_TO_DB = {
  pending: 'Pending',
  approved: 'Approved',
  completed: 'Completed',
  rejected: 'Rejected',
  'more information': 'More Information',
  'awaiting funding': 'Awaiting Funding',
};
const MAX_LIMIT = 50;

const fail = (status, message) => Object.assign(new Error(message), { status });
const canSeeAllOrders = (user) => FULL_ACCESS_ROLES.includes(user.role);

/**
 * Lists purchase orders for an MCP tool.
 *
 * @param {object} filters
 * @param {string} [filters.search]      matches order number, title, department or requester name
 * @param {string} [filters.status]      tool status, e.g. "pending" (see STATUS_TO_DB)
 * @param {string} [filters.department]  e.g. "IT": the order's target department, or its requester's
 * @param {string} [filters.requesterId] user ID of the person who raised the order
 * @param {number} [filters.limit=20]    1..50
 * @param {number} [filters.offset=0]
 * @param {object} user  the signed-in caller (req.user from the session: { userId, role, ... })
 * @returns {Promise<{ items: Array<{orderNumber, status, requesterId, department}>, total: number }>}
 */
async function listOrders(filters = {}, user) {

  if (!user || !user.userId) throw fail(401, 'Sign in to list orders');

  const { search, status, department, requesterId } = filters;
  const limit = Math.min(Math.max(Number.parseInt(filters.limit, 10) || 20, 1), MAX_LIMIT);
  const offset = Math.max(Number.parseInt(filters.offset, 10) || 0, 0);

  const conditions = [];

  // Who: full-access roles see everyone's orders; anyone else only their own.
  if (requesterId) {
    if (!mongoose.Types.ObjectId.isValid(requesterId)) throw fail(400, 'requesterId is not a valid user ID');
    if (!canSeeAllOrders(user) && String(requesterId) !== String(user.userId)) {
      throw fail(403, 'You can only list your own orders');
    }
    conditions.push({ staff: requesterId });
  } else if (!canSeeAllOrders(user)) {
    conditions.push({ staff: user.userId });
  }

  if (status) {
    const dbStatus = STATUS_TO_DB[String(status).toLowerCase()];
    if (!dbStatus) throw fail(400, `status must be one of: ${Object.keys(STATUS_TO_DB).join(', ')}`);
    conditions.push({ status: dbStatus });
  }

  // An order belongs to its targetDepartment when it has one, otherwise to its requester's department
  if (department) {
    const members = await User.find({ Department: department }).select('_id').lean();
    conditions.push({
      $or: [
        { targetDepartment: department },
        { targetDepartment: { $in: [null, ''] }, staff: { $in: members.map((u) => u._id) } },
      ],
    });
  }

  // Same matching as the Requests page search: order number, title, department, requester name
  const searchCondition = await orderSearchCondition(search);
  if (searchCondition) conditions.push(searchCondition);

  const query = conditions.length ? { $and: conditions } : {};
  const [total, orders] = await Promise.all([
    PurchaseOrder.countDocuments(query),
    PurchaseOrder.find(query)
      .sort({ createdAt: -1, _id: -1 })
      .skip(offset)
      .limit(limit)
      .select('orderNumber Title status staff targetDepartment')
      .populate('staff', 'name Department')
      .lean(),
  ]);

  const items = orders.map((o) => ({
    orderNumber: o.orderNumber,
    Title: o.Title || '',
    status: String(o.status || '').toLowerCase(),
    staff:  {  name: o.staff?.name || 'unknown User' } ,
    requesterId: o.staff ? String(o.staff._id || o.staff) : '',
    department: o.targetDepartment || o.staff?.Department || '',
  }));

  return { items, total };
}

// Special characters in a title (e.g. "Toner (black)") are matched literally, not as a pattern
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Dates go out as ISO-8601 text, the type the tool's output schema declares
const isoDate = (value) => (value ? new Date(value).toISOString() : null);

// Everything the tool shows about one order. Must match OrderDetails in halden_mcp/tools/order.tools.js
// field for field: MCP clients reject any field the output schema doesn't list.
function orderDetails(order) {
  return {
    orderNumber: order.orderNumber,
    Title: order.Title || '',
    status: String(order.status || '').toLowerCase(),
    staff: { name: order.staff?.name || 'unknown User' },
    requesterId: order.staff ? String(order.staff._id || order.staff) : '',
    department: order.targetDepartment || order.staff?.Department || '',
    remarks: order.remarks || '',
    escalated: order.escalated || false,
    escalatedAt: isoDate(order.escalatedAt),
    payment: {
      status: order.payment?.status || 'unpaid',
      reference: order.payment?.reference || '',
      amount: order.payment?.amount || 0,
      channel: order.payment?.channel || '',
      paidAt: isoDate(order.payment?.paidAt),
      paidBy: order.payment?.paidBy ? String(order.payment.paidBy) : null,
    },
    isMaintenance: order.isMaintenance || false,
    assetCategory: order.assetCategory || '',
    assetSubCategory: order.assetSubCategory || '',
    maintenanceExpenditureApplied: order.maintenanceExpenditureApplied || false,
    // Older orders have no currency stored; they are naira
    currency: order.currency || 'NGN',
    // Naira per 1 unit of currency, kept from the day the order was made; 1 for naira
    nairaRate: !order.currency || order.currency === 'NGN' ? 1 : (order.nairaRate ?? null),
    // Only these three: the database's own _id per product is not part of the schema
    products: (order.products || []).map((p) => ({
      name: p.name || '',
      quantity: typeof p.quantity === 'number' ? p.quantity : null,
      price: typeof p.price === 'number' ? p.price : null,
    })),
    createdAt: isoDate(order.createdAt),
    updatedAt: isoDate(order.updatedAt),
  };
}

/**
 * All purchase orders with this title (titles are not unique), newest first.
 * The match ignores upper/lower case and surrounding spaces. Callers without a full-access role
 * only get their own orders: other people's simply don't match, so their existence isn't revealed.
 *
 * @param {string} title
 * @param {object} user  the signed-in caller (req.user from the session: { userId, role, ... })
 * @returns {Promise<{ orders: Array<object>, total: number }>}  at most MAX_LIMIT orders; total counts all matches
 */
async function getOrdersByTitle(title, user) {
  if (!user || !user.userId) throw fail(401, 'Sign in to get orders');

  const wanted = String(title ?? '').trim();
  if (!wanted) throw fail(400, 'Title is required');

  const query = { Title: { $regex: `^\\s*${escapeRegex(wanted)}\\s*$`, $options: 'i' } };
  if (!canSeeAllOrders(user)) query.staff = user.userId;

  const [total, found] = await Promise.all([
    PurchaseOrder.countDocuments(query),
    PurchaseOrder.find(query)
      .sort({ createdAt: -1, _id: -1 })
      .limit(MAX_LIMIT)
      .populate('staff', 'name Department')
      .lean(),
  ]);

  
    
  
  return { orders: found.map(orderDetails), total };
  
}


module.exports = { listOrders, getOrdersByTitle, STATUS_TO_DB, FULL_ACCESS_ROLES, MAX_LIMIT };

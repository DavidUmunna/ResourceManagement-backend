'use strict';

// Server-side search and filters for the requests (purchase order) lists.
// A search term matches an order's number, title or target department, or the name or
// department of the staff member who raised it. Status and date range filter on the order
// itself. All of them only ever narrow a list: callers combine them with their own access
// query, so nobody sees more than they could before.

const User = require('../models/users_');

const MAX_SEARCH_LENGTH = 100;
const ORDER_STATUSES = ['Pending', 'Approved', 'Completed', 'Rejected', 'More Information', 'Awaiting Funding'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The trimmed search term from a query string value, or '' when there is none.
function searchTermFrom(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_SEARCH_LENGTH);
}

// 'YYYY-MM-DD' -> the start (or end) of that day, or null when it isn't a real date.
function dayBoundary(value, endOfDay) {
  if (!DAY.test(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    return null; // e.g. 2026-02-31
  }
  // In the server's local time, like the dates the browser's date picker means
  return endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
}

/**
 * Reads ?search=&status=&dateFrom=&dateTo= from a request's query.
 * Returns { filters } or { error } (a message for a 400 response). Empty values mean "no filter".
 */
function parseOrderFilters(query = {}) {
  const filters = { search: searchTermFrom(query.search) };

  const status = typeof query.status === 'string' ? query.status.trim() : '';
  if (status) {
    if (!ORDER_STATUSES.includes(status)) return { error: `status must be one of: ${ORDER_STATUSES.join(', ')}` };
    filters.status = status;
  }

  for (const [key, endOfDay] of [['dateFrom', false], ['dateTo', true]]) {
    const raw = typeof query[key] === 'string' ? query[key].trim() : '';
    if (!raw) continue;
    const date = dayBoundary(raw, endOfDay);
    if (!date) return { error: `${key} must be a date like 2026-01-31` };
    filters[key] = date;
  }
  if (filters.dateFrom && filters.dateTo && filters.dateFrom > filters.dateTo) {
    return { error: 'dateFrom must be on or before dateTo' };
  }
  return { filters };
}

// A Mongo condition for orders matching `term`, or null when there is nothing to search for.
async function orderSearchCondition(term) {
  const search = searchTermFrom(term);
  if (!search) return null;
  const pattern = new RegExp(escapeRegex(search), 'i');

  const staff = await User.find({ $or: [{ name: pattern }, { Department: pattern }] })
    .select('_id')
    .lean();

  return {
    $or: [
      { orderNumber: pattern },
      { Title: pattern },
      { targetDepartment: pattern },
      { staff: { $in: staff.map((u) => u._id) } },
    ],
  };
}

// `query` narrowed by the search term (unchanged when there is no term).
async function withOrderSearch(query, term) {
  const condition = await orderSearchCondition(term);
  return condition ? { $and: [query, condition] } : query;
}

// `query` narrowed by parsed filters (from parseOrderFilters); unchanged when there are none.
async function withOrderFilters(query, filters = {}) {
  const conditions = [];
  const search = await orderSearchCondition(filters.search);
  if (search) conditions.push(search);
  if (filters.status) conditions.push({ status: filters.status });
  if (filters.dateFrom || filters.dateTo) {
    const createdAt = {};
    if (filters.dateFrom) createdAt.$gte = filters.dateFrom;
    if (filters.dateTo) createdAt.$lte = filters.dateTo;
    conditions.push({ createdAt });
  }
  return conditions.length ? { $and: [query, ...conditions] } : query;
}

module.exports = {
  searchTermFrom,
  parseOrderFilters,
  orderSearchCondition,
  withOrderSearch,
  withOrderFilters,
  ORDER_STATUSES,
  MAX_SEARCH_LENGTH,
};

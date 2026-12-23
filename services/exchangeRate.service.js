'use strict';

// Daily exchange rates to naira, and the rate each purchase order keeps.
//
// - fetchAndStoreRates() asks the provider once and saves today's rates.
// - An order copies the rate for the day it was created (nairaRate) and keeps
//   it: its naira value never changes when later rates do.
// - Totals across orders convert each order with its own nairaRate.

const ExchangeRate = require('../models/ExchangeRate');
const PurchaseOrder = require('../models/PurchaseOrder');
const { CURRENCY_CODES, DEFAULT_CURRENCY } = require('../constants/currency.constants');

// Free, no key, updated once a day; returns how much of each currency 1 NGN buys.
const DEFAULT_URL = 'https://open.er-api.com/v6/latest/NGN';
const TIME_ZONE = 'Africa/Lagos';
const FETCH_TIMEOUT_MS = 10000;

const rateUrl = () => process.env.EXCHANGE_RATE_URL || DEFAULT_URL;

// 'YYYY-MM-DD' for a moment, in Lagos time
function lagosDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(date));
}

const isNaira = (code) => !code || code === DEFAULT_CURRENCY;

/**
 * Turn the provider's "1 NGN = x units" into "1 unit = y NGN" for the
 * currencies orders can use. Throws if any of them is missing or not a
 * positive number, so a bad response is never saved.
 */
function toNairaRates(body) {
  if (!body || body.result !== 'success' || body.base_code !== DEFAULT_CURRENCY || !body.rates) {
    throw new Error('Unexpected exchange-rate response');
  }
  const rates = {};
  for (const code of CURRENCY_CODES) {
    if (isNaira(code)) continue;
    const perNaira = Number(body.rates[code]);
    if (!Number.isFinite(perNaira) || perNaira <= 0) throw new Error(`No exchange rate for ${code}`);
    rates[code] = Math.round((1 / perNaira) * 10000) / 10000;
  }
  return rates;
}

/** Fetch today's rates from the provider and save them (replacing today's, if any). */
async function fetchAndStoreRates({ now = new Date(), fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(rateUrl(), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Exchange-rate request failed with status ${res.status}`);
  const body = await res.json();
  const rates = toNairaRates(body);
  const sourceUpdatedAt = body.time_last_update_unix ? new Date(body.time_last_update_unix * 1000) : undefined;

  return ExchangeRate.findOneAndUpdate(
    { day: lagosDay(now) },
    { $set: { rates, source: rateUrl(), sourceUpdatedAt, fetchedAt: new Date() } },
    { upsert: true, new: true, runValidators: true }
  ).lean();
}

/** The rates for a day, or the closest earlier day we have; null if none. */
async function ratesOn(date = new Date()) {
  return ExchangeRate.findOne({ day: { $lte: lagosDay(date) } }).sort({ day: -1 }).lean();
}

/**
 * Naira per 1 unit of `currency` as at `date`: 1 for naira, the stored rate for
 * that day (or the closest earlier one), otherwise the earliest we have.
 * If nothing is stored yet it fetches once. Returns null if no rate can be found,
 * so the order is saved and the daily check fills the rate in later.
 */
async function nairaRateFor(currency, date = new Date(), { fetchImpl } = {}) {
  if (isNaira(currency)) return 1;
  let doc = await ratesOn(date);
  if (!doc) doc = await ExchangeRate.findOne().sort({ day: 1 }).lean();
  if (!doc) {
    try {
      doc = await fetchAndStoreRates({ fetchImpl });
    } catch (err) {
      console.error('[exchange-rates] live fetch failed:', err.message);
      return null;
    }
  }
  const rate = doc?.rates?.[currency];
  return Number.isFinite(rate) ? rate : null;
}

/**
 * Give any non-naira order that has no rate yet (no rate could be found when it
 * was created) the rate for the day it was created. Orders that already have a
 * rate are never touched.
 */
async function fillMissingOrderRates() {
  const noRate = { $or: [{ nairaRate: null }, { nairaRate: { $exists: false } }] };
  const missing = await PurchaseOrder.find({ currency: { $nin: [null, DEFAULT_CURRENCY] }, ...noRate })
    .select('_id currency createdAt').lean();

  let filled = 0;
  for (const order of missing) {
    const rate = await nairaRateFor(order.currency, order.createdAt);
    if (rate == null) continue;
    const r = await PurchaseOrder.updateOne({ _id: order._id, ...noRate }, { $set: { nairaRate: rate } });
    filled += r.modifiedCount || 0;
  }
  return { missing: missing.length, filled };
}

/** Naira per 1 unit of an order's currency, from the rate the order kept. Null if unknown. */
function orderNairaRate(order) {
  if (isNaira(order?.currency)) return 1;
  return Number.isFinite(order?.nairaRate) ? order.nairaRate : null;
}

/**
 * Aggregation expression for the same thing. A non-naira order with no rate
 * yet counts as 0, never at face value as if it were naira; the daily check
 * fills its rate in.
 */
const nairaRateExpr = {
  $cond: [
    { $eq: [{ $ifNull: ['$currency', DEFAULT_CURRENCY] }, DEFAULT_CURRENCY] },
    1,
    { $ifNull: ['$nairaRate', 0] },
  ],
};

module.exports = {
  fetchAndStoreRates,
  ratesOn,
  nairaRateFor,
  fillMissingOrderRates,
  orderNairaRate,
  nairaRateExpr,
  lagosDay,
  _toNairaRates: toNairaRates,
};

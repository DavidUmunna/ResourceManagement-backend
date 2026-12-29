/**
 * Daily exchange rates and the rate each order keeps, against a real MongoDB
 * (mongodb-memory-server). The rate provider is always a fake fetch: these
 * tests never touch the network.
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../../controllers/v1.controllers/notification', () => ({
  StaffResponseAlert: jest.fn(), MoreInformationAlert: jest.fn(),
}));

const ExchangeRate = require('../../models/ExchangeRate');
const PurchaseOrder = require('../../models/PurchaseOrder');
const User = require('../../models/users_');
const svc = require('../../services/exchangeRate.service');
const { runExchangeRateCheck } = require('../../Global_Functions/exchangeRates');
const { getSpendSummary } = require('../../controllers/v1.controllers/RequestsAnalytics');
const { UpdateExistingRequest } = require('../../controllers/v1.controllers/RequestController');

// What the provider returns: how much of each currency 1 NGN buys
const providerBody = (usdPerNaira = 0.0005) => ({
  result: 'success',
  base_code: 'NGN',
  time_last_update_unix: 1773100800,
  rates: { NGN: 1, USD: usdPerNaira, GBP: 0.0004, EUR: 0.0005, CNY: 0.004 },
});
const fakeFetch = (body, ok = true) =>
  jest.fn(async () => ({ ok, status: ok ? 200 : 503, json: async () => body }));
const failingFetch = () => jest.fn(async () => { throw new Error('network down'); });

const DAY1 = new Date('2026-03-10T12:00:00Z'); // Lagos day 2026-03-10
const DAY2 = new Date('2026-03-11T12:00:00Z'); // Lagos day 2026-03-11

let mongod;
let staff;

async function makeOrder({ currency, nairaRate, products, createdAt = DAY1 }) {
  const order = await PurchaseOrder.create({
    Title: 'Spares', remarks: 'r', staff: staff._id, email: staff.email,
    products, ...(currency && { currency }), nairaRate,
  });
  // Set the creation day directly, bypassing timestamps
  await PurchaseOrder.collection.updateOne({ _id: order._id }, { $set: { createdAt } });
  return order;
}

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await ExchangeRate.syncIndexes();
  staff = await User.create({ name: 'Ada', email: 'ada@test.com', password: 'x', Department: 'IT' });
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([ExchangeRate.deleteMany({}), PurchaseOrder.deleteMany({})]);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe('reading the provider', () => {
  it('turns "1 NGN = x" into naira per unit for every order currency', () => {
    expect(svc._toNairaRates(providerBody())).toEqual({ USD: 2000, GBP: 2500, EUR: 2000, CNY: 250 });
  });

  it('refuses a bad response or a missing currency, so nothing wrong is saved', () => {
    expect(() => svc._toNairaRates({ result: 'error' })).toThrow();
    expect(() => svc._toNairaRates({ ...providerBody(), base_code: 'USD' })).toThrow();
    const noGbp = providerBody();
    delete noGbp.rates.GBP;
    expect(() => svc._toNairaRates(noGbp)).toThrow(/GBP/);
  });

  it('saves one document per Lagos day, replacing a same-day refetch', async () => {
    await svc.fetchAndStoreRates({ now: DAY1, fetchImpl: fakeFetch(providerBody(0.0005)) });
    await svc.fetchAndStoreRates({ now: DAY1, fetchImpl: fakeFetch(providerBody(0.0004)) });

    const docs = await ExchangeRate.find().lean();
    expect(docs).toHaveLength(1);
    expect(docs[0].day).toBe('2026-03-10');
    expect(docs[0].rates.USD).toBe(2500);
  });

  it('does not save anything when the provider fails', async () => {
    await expect(svc.fetchAndStoreRates({ now: DAY1, fetchImpl: fakeFetch({}, false) })).rejects.toThrow(/503/);
    expect(await ExchangeRate.countDocuments()).toBe(0);
  });
});

describe('nairaRateFor', () => {
  beforeEach(async () => {
    await ExchangeRate.create([
      { day: '2026-03-10', rates: { USD: 2000, GBP: 2500, EUR: 2000, CNY: 250 } },
      { day: '2026-03-12', rates: { USD: 2200, GBP: 2700, EUR: 2100, CNY: 260 } },
    ]);
  });

  it('is 1 for naira and for no currency', async () => {
    expect(await svc.nairaRateFor('NGN')).toBe(1);
    expect(await svc.nairaRateFor(undefined)).toBe(1);
  });

  it("uses that day's rate, or the closest earlier day when a day was missed", async () => {
    expect(await svc.nairaRateFor('USD', DAY1)).toBe(2000);
    expect(await svc.nairaRateFor('USD', DAY2)).toBe(2000); // 03-11 missing → 03-10
    expect(await svc.nairaRateFor('USD', new Date('2026-03-12T09:00:00Z'))).toBe(2200);
  });

  it('uses the earliest rate for a date before any stored rate', async () => {
    expect(await svc.nairaRateFor('GBP', new Date('2026-01-01T00:00:00Z'))).toBe(2500);
  });

  it('returns null when nothing is stored and the provider is down', async () => {
    await ExchangeRate.deleteMany({});
    expect(await svc.nairaRateFor('USD', DAY1, { fetchImpl: failingFetch() })).toBeNull();
  });
});

describe('daily check', () => {
  it("fetches when today's rates are missing and skips once they are saved", async () => {
    const fetchImpl = fakeFetch(providerBody());
    expect((await runExchangeRateCheck({ now: DAY1, fetchImpl })).fetched).toBe(true);
    expect((await runExchangeRateCheck({ now: DAY1, fetchImpl })).fetched).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    expect((await runExchangeRateCheck({ now: DAY2, fetchImpl })).fetched).toBe(true);
    expect(await ExchangeRate.countDocuments()).toBe(2);
  });

  it("never changes an order's kept rate; a missing rate is filled from the order's own day", async () => {
    await runExchangeRateCheck({ now: DAY1, fetchImpl: fakeFetch(providerBody(0.0005)) }); // $1 = ₦2000
    const kept = await makeOrder({ currency: 'USD', nairaRate: 2000, products: [{ name: 'a', price: 10, quantity: 1 }] });
    const missing = await makeOrder({ currency: 'USD', nairaRate: null, products: [{ name: 'b', price: 10, quantity: 1 }] });
    const naira = await makeOrder({ products: [{ name: 'c', price: 10, quantity: 1 }] });

    // The next day the dollar is dearer
    const next = await runExchangeRateCheck({ now: DAY2, fetchImpl: fakeFetch(providerBody(0.0004)) }); // $1 = ₦2500

    expect(next.filled).toBe(1);
    expect((await PurchaseOrder.findById(kept._id)).nairaRate).toBe(2000);
    expect((await PurchaseOrder.findById(missing._id)).nairaRate).toBe(2000); // day 1, not 2500
    expect((await PurchaseOrder.findById(naira._id)).nairaRate).toBeNull(); // naira needs no rate
  });
});

describe('totals in naira', () => {
  it('converts each order at its own kept rate; no-rate foreign orders count 0, never at face value', async () => {
    await makeOrder({ currency: 'NGN', nairaRate: 1, products: [{ name: 'a', price: 1000, quantity: 2 }] });     // 2,000
    await makeOrder({ currency: 'USD', nairaRate: 2000, products: [{ name: 'b', price: 10, quantity: 3 }] });    // 60,000
    await makeOrder({ currency: 'GBP', nairaRate: 2500, products: [{ name: 'c', price: 4, quantity: 1 }] });     // 10,000
    await makeOrder({ currency: 'EUR', nairaRate: null, products: [{ name: 'd', price: 999, quantity: 1 }] });   // 0 for now
    // An order saved before currencies existed: no currency field at all
    const old = await makeOrder({ products: [{ name: 'e', price: 500, quantity: 1 }] });                        // 500
    await PurchaseOrder.collection.updateOne({ _id: old._id }, { $unset: { currency: '', nairaRate: '' } });

    const res = mockRes();
    await getSpendSummary({ query: {} }, res);

    const { data } = res.json.mock.calls[0][0];
    expect(data.totals.totalOrders).toBe(5);
    expect(data.totals.totalSpend).toBe(72500);
  });
});

describe('editing an order', () => {
  it("a corrected currency takes the rate as at the order's own day; an unchanged one keeps its rate", async () => {
    await ExchangeRate.create([
      { day: '2026-03-10', rates: { USD: 2000, GBP: 2500, EUR: 2000, CNY: 250 } },
      { day: '2026-03-11', rates: { USD: 2600, GBP: 3000, EUR: 2400, CNY: 300 } },
    ]);
    const order = await makeOrder({ currency: 'NGN', nairaRate: 1, products: [{ name: 'a', price: 10, quantity: 1 }] });

    const req = (body) => ({ params: { id: String(order._id) }, user: { userId: String(staff._id) }, body });

    let res = mockRes();
    await UpdateExistingRequest(req({ currency: 'USD' }), res);
    expect(res.status).toHaveBeenCalledWith(200);
    let saved = await PurchaseOrder.findById(order._id).lean();
    expect(saved).toMatchObject({ currency: 'USD', nairaRate: 2000 }); // day 1, not the later 2600

    // A later edit with the same currency does not refresh the rate
    await ExchangeRate.create({ day: svc.lagosDay(), rates: { USD: 9999, GBP: 9999, EUR: 9999, CNY: 9999 } });
    res = mockRes();
    await UpdateExistingRequest(req({ currency: 'USD', remarks: 'fixed typo' }), res);
    saved = await PurchaseOrder.findById(order._id).lean();
    expect(saved).toMatchObject({ currency: 'USD', nairaRate: 2000, remarks: 'fixed typo' });

    res = mockRes();
    await UpdateExistingRequest(req({ currency: 'XYZ' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

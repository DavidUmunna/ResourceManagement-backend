const cron = require("node-cron");
const { fetchAndStoreRates, ratesOn, lagosDay, fillMissingOrderRates } = require("../services/exchangeRate.service");

// Checks exchange rates to naira once a day. The provider updates just after
// midnight UTC, so the first try is 02:15 Lagos time; if it fails, it tries
// again every hour until today's rates are saved. server.js also runs it once
// after the DB connects, so a restart catches up on a missed day.
// Each check also gives a rate to any non-naira order that has none yet.
async function runExchangeRateCheck({ now = new Date(), fetchImpl } = {}) {
  const today = lagosDay(now);
  const latest = await ratesOn(now);
  let fetched = false;
  if (!latest || latest.day !== today) {
    await fetchAndStoreRates({ now, fetchImpl });
    fetched = true;
    console.log(`[exchange-rates] saved rates for ${today}`);
  }
  const { filled } = await fillMissingOrderRates();
  if (filled) console.log(`[exchange-rates] gave ${filled} order(s) their missing rate`);
  return { fetched, filled };
}

// Guarded so importing the module in tests/CLI doesn't schedule.
if (process.env.NODE_ENV !== "test") {
  cron.schedule("15 2-23 * * *", () => {
    runExchangeRateCheck().catch((e) => console.error("[exchange-rates] check failed:", e.message));
  }, { timezone: "Africa/Lagos" });
}

module.exports = { runExchangeRateCheck };

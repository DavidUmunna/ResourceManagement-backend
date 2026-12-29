'use strict';
const mongoose = require('mongoose');
const { Schema } = mongoose;

// One document per day (Africa/Lagos), written by the daily exchange-rate check
// (Global_Functions/exchangeRates.js). Each rate is naira per 1 unit of the
// currency, e.g. rates.USD = 1398.6 means $1 = ₦1,398.60.
// Orders copy the rate when they are created (PurchaseOrder.nairaRate), so a
// later rate never changes an existing order's naira value.
const exchangeRateSchema = new Schema({
  day:             { type: String, required: true, unique: true }, // 'YYYY-MM-DD' in Lagos time
  rates:           { type: Map, of: Number, required: true },
  source:          { type: String },
  sourceUpdatedAt: { type: Date },  // when the provider last updated the rates
  fetchedAt:       { type: Date, default: Date.now },
}, { timestamps: true });

module.exports = mongoose.model('ExchangeRate', exchangeRateSchema);

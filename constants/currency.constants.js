'use strict';

// Currencies a purchase request can be priced in. One currency per request.
// Orders created before currencies existed have no value stored and are naira.
const CURRENCIES = {
  NGN: { symbol: '₦', name: 'Naira' },
  USD: { symbol: '$', name: 'US Dollar' },
  GBP: { symbol: '£', name: 'British Pound' },
  EUR: { symbol: '€', name: 'Euro' },
  CNY: { symbol: '¥', name: 'Chinese Yuan' },
};

const DEFAULT_CURRENCY = 'NGN';
const CURRENCY_CODES = Object.keys(CURRENCIES);

const isValidCurrency = (code) => CURRENCY_CODES.includes(code);

// Symbol for an order's currency; unknown or missing means naira.
const currencySymbol = (code) => (CURRENCIES[code] || CURRENCIES[DEFAULT_CURRENCY]).symbol;

module.exports = { CURRENCIES, CURRENCY_CODES, DEFAULT_CURRENCY, isValidCurrency, currencySymbol };

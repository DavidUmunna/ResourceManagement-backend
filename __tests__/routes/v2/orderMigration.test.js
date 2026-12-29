'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

jest.mock('../../../routes/v1/orders', () => {
  const router = require('express').Router();
  router.get('/parity', (_req, res) => res.json({ source: 'shared-order-router' }));
  return router;
});

const v1Orders = require('../../../routes/v1/orders');
const v2Orders = require('../../../routes/v2/order.routes');

describe('order v1 → v2 migration adapter', () => {
  it('uses the exact same router instead of divergent implementations', () => {
    expect(v2Orders).toBe(v1Orders);
  });

  it('serves the shared implementation from the v2 mount', async () => {
    const app = express();
    app.use('/api/v2/orders', v2Orders);
    const res = await request(app).get('/api/v2/orders/parity');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ source: 'shared-order-router' });
  });

  it('is mounted by the production server', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../../server.js'), 'utf8');
    expect(source).toContain('app.use("/api/v2/orders", orderV2Routes)');
  });
});

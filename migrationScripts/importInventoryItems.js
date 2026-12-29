/**
 * Loads the store's item list (migrationScripts/data/inventory-items.csv, taken from
 * LIST_OF_ITEMS_ERP.docx) into the inventory.
 *
 * CSV columns: name,category,quantity  (category: procurement_items | lab_items | HSE_materials | Office_items)
 * An item that already exists with the same name and category is skipped, never changed,
 * so stock movements recorded since are not overwritten. Safe to re-run.
 * Each new item gets a SKU in the same NAM-12345 style the inventory API uses, and a
 * 'Created' activity entry like an item added from the app.
 *
 * DRY RUN by default — prints what would be added and writes nothing.
 *
 *   node migrationScripts/importInventoryItems.js            # dry run
 *   node migrationScripts/importInventoryItems.js --apply    # add the items
 *   node migrationScripts/importInventoryItems.js --file other.csv
 */
'use strict';

const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const InventoryItem = require('../models/inventory');
const Activity = require('../models/Activity');

const CATEGORIES = InventoryItem.schema.path('category').enumValues;
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const fileArg = args.indexOf('--file');
const file = fileArg !== -1 ? path.resolve(args[fileArg + 1]) : path.join(__dirname, 'data', 'inventory-items.csv');

function parseCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = lines[0].split(',').map((h) => h.trim().toLowerCase());
  const col = (n) => header.indexOf(n);
  const rows = [];
  const errors = [];
  lines.slice(1).forEach((line, i) => {
    const cells = line.split(',').map((c) => c.trim());
    const name = cells[col('name')];
    const category = cells[col('category')];
    const raw = cells[col('quantity')];
    // The sheet writes "NIL" (or leaves the balance blank) for items that are out of stock
    const quantity = raw === '' || /^nil$/i.test(raw) ? 0 : Number(raw);
    if (!name) errors.push(`Line ${i + 2}: no name`);
    else if (!CATEGORIES.includes(category)) errors.push(`Line ${i + 2}: unknown category "${category}" (${name})`);
    else if (!Number.isInteger(quantity) || quantity < 0) errors.push(`Line ${i + 2}: bad quantity "${raw}" (${name})`);
    else rows.push({ name, category, quantity });
  });
  return { rows, errors };
}

async function uniqueSku(name, taken) {
  const prefix = name.replace(/[^a-z0-9]/gi, '').substring(0, 3).toUpperCase();
  for (;;) {
    const sku = `${prefix}-${String(Math.floor(Math.random() * 100000)).padStart(5, '0')}`;
    if (!taken.has(sku) && !(await InventoryItem.exists({ sku }))) {
      taken.add(sku);
      return sku;
    }
  }
}

(async () => {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is not set (looked in the backend .env).');
    process.exit(1);
  }
  const { rows, errors } = parseCsv(fs.readFileSync(file, 'utf8'));
  if (errors.length) {
    errors.forEach((e) => console.error(`  ! ${e}`));
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const existing = await InventoryItem.find().select('name category').lean();
    const key = (r) => `${r.name.toLowerCase()}|${r.category}`;
    const have = new Set(existing.map(key));
    const seen = new Set();
    const toAdd = [];
    const skipped = [];
    for (const r of rows) {
      if (have.has(key(r)) || seen.has(key(r))) skipped.push(r);
      else toAdd.push(r);
      seen.add(key(r));
    }

    console.log(`\n=== ${apply ? 'APPLIED' : 'DRY RUN (nothing written) — add --apply to add the items'} ===\n`);
    if (skipped.length) {
      console.log('Already in inventory (left unchanged):');
      skipped.forEach((r) => console.log(`  = ${r.name} [${r.category}]`));
      console.log();
    }
    console.log(`${apply ? 'Added' : 'Would add'} ${toAdd.length} item(s):`);
    const skus = new Set();
    for (const r of toAdd) {
      if (apply) {
        const item = await InventoryItem.create({ ...r, sku: await uniqueSku(r.name, skus) });
        await Activity.create({
          action: 'Created',
          itemId: item._id,
          itemName: item.name,
          category: item.category,
          quantity: item.quantity,
          userName: 'Stock list import',
        });
        console.log(`  + ${r.name} [${r.category}] qty ${r.quantity}  ${item.sku}`);
      } else {
        console.log(`  + ${r.name} [${r.category}] qty ${r.quantity}`);
      }
    }
    console.log();
  } finally {
    await mongoose.disconnect();
  }
})().catch((err) => {
  console.error('Failed:', err);
  process.exit(1);
});

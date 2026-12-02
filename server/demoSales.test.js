const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { buildSampleSales } = require('./demoSales');

describe('sample sales', () => {
  it('creates the separate sample-sales schema on SQLite', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(fs.readFileSync(path.join(__dirname, 'schema.sqlite.sql'), 'utf8'));

    assert.deepEqual(
      db.prepare('PRAGMA table_info(demo_sales)').all().map((column) => column.name),
      ['id', 'shop_id', 'invoice_number', 'subtotal', 'tax_amount', 'total_amount', 'created_by', 'created_at']
    );
    assert.deepEqual(
      db.prepare('PRAGMA table_info(demo_sale_items)').all().map((column) => column.name),
      ['id', 'sale_id', 'product_id', 'product_name', 'sku', 'quantity', 'unit_price', 'cost_price', 'tax_percentage', 'line_total']
    );
    db.close();
  });

  it('builds a deterministic seven-month history without changing products', () => {
    const products = [
      { id: 1, name: 'Rice', sku: 'RICE-01', purchase_price: 10, selling_price: 15, tax_percentage: 5 },
      { id: 2, name: 'Tea', sku: 'TEA-01', purchase_price: 20, selling_price: 30, tax_percentage: 12 },
    ];
    const originalProducts = structuredClone(products);
    const now = new Date(2026, 11, 2, 20, 0);

    const sales = buildSampleSales(products, now);

    assert.equal(sales.length, 19);
    assert.deepEqual(products, originalProducts);
    assert.equal(new Set(sales.map((sale) => sale.invoice_number)).size, sales.length);
    assert.deepEqual(
      [...new Set(sales.map((sale) => `${sale.created_at.getFullYear()}-${String(sale.created_at.getMonth() + 1).padStart(2, '0')}`))],
      ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']
    );
    assert.ok(sales.every((sale) => sale.created_at <= now && sale.items.length > 0));
    assert.ok(sales.every((sale) => sale.total_amount === sale.subtotal + sale.tax_amount));
    assert.ok(sales.every((sale) => sale.items.every((item) =>
      item.quantity > 0 && item.line_total === item.quantity * item.unit_price)));
  });

  it('skips inactive or invalid products and returns no history when none are eligible', () => {
    assert.deepEqual(buildSampleSales([
      { id: 1, status: 'INACTIVE', purchase_price: 10, selling_price: 15 },
      { id: 2, status: 'ACTIVE', purchase_price: 10, selling_price: 0 },
    ], new Date(2026, 11, 2)), []);
  });

  it('does not place current-month sales in the future', () => {
    const now = new Date(2026, 11, 2, 8, 0);
    const sales = buildSampleSales([
      { id: 1, name: 'Rice', sku: 'RICE-01', purchase_price: 10, selling_price: 15 },
    ], now);

    assert.ok(sales[sales.length - 1].created_at <= now);
  });
});

const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const pad2 = (value) => String(value).padStart(2, '0');

function buildSampleSales(products, now = new Date()) {
  const catalog = products.filter((product) =>
    product.status !== 'INACTIVE'
    && Number.isFinite(Number(product.purchase_price))
    && Number.isFinite(Number(product.selling_price))
    && Number(product.purchase_price) >= 0
    && Number(product.selling_price) > 0
  );
  if (!catalog.length) return [];

  const sales = [];
  for (let month = 0; month < 7; month += 1) {
    const firstOfMonth = new Date(now.getFullYear(), now.getMonth() - (6 - month), 1);
    const lastDay = new Date(firstOfMonth.getFullYear(), firstOfMonth.getMonth() + 1, 0).getDate();
    const days = month === 6 ? [now.getDate()] : [5, 15, 25].map((day) => Math.min(day, lastDay));

    for (let saleInMonth = 0; saleInMonth < days.length; saleInMonth += 1) {
      const day = days[saleInMonth];
      let createdAt = new Date(firstOfMonth.getFullYear(), firstOfMonth.getMonth(), day, 10 + saleInMonth * 3);
      if (createdAt > now) createdAt = new Date(now.getTime() - 60_000);

      const saleNumber = sales.length + 1;
      const itemCount = Math.min(catalog.length, 1 + ((month + saleInMonth) % 3));
      const items = [];
      let subtotal = 0;
      let taxAmount = 0;

      for (let itemIndex = 0; itemIndex < itemCount; itemIndex += 1) {
        const product = catalog[(month * 2 + saleInMonth + itemIndex) % catalog.length];
        const quantity = 1 + ((month + saleInMonth + itemIndex) % 4);
        const unitPrice = round2(Number(product.selling_price));
        const costPrice = round2(Number(product.purchase_price));
        const taxPercentage = Number(product.tax_percentage) || 0;
        const lineTotal = round2(quantity * unitPrice);

        subtotal += lineTotal;
        taxAmount += round2((lineTotal * taxPercentage) / 100);
        items.push({
          product_id: product.id,
          product_name: product.name,
          sku: product.sku,
          quantity,
          unit_price: unitPrice,
          cost_price: costPrice,
          tax_percentage: taxPercentage,
          line_total: lineTotal,
        });
      }

      subtotal = round2(subtotal);
      taxAmount = round2(taxAmount);
      sales.push({
        invoice_number: `SAMPLE-${String(saleNumber).padStart(4, '0')}`,
        created_at: createdAt,
        subtotal,
        tax_amount: taxAmount,
        total_amount: round2(subtotal + taxAmount),
        items,
      });
    }
  }

  return sales;
}

module.exports = { buildSampleSales };

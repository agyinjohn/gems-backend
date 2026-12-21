/**
 * Low-stock alerts.
 *
 * Checked hourly instead of on every sale, so a till never waits on it. Staff
 * hear once when a product runs low in a branch, and again only after it has
 * been restocked above its threshold and run low again (Product.low_alerted
 * remembers where an alert has already gone). Each run sends one notification
 * per branch listing everything that newly ran low, rather than one per product.
 */
const { Product } = require('../models');
const { notify } = require('../services/staffNotifyService');

const MS_HOUR = 60 * 60 * 1000;
const ALL = 'all';

/** Where this product is low right now: branch ids, or 'all' when stock isn't split by branch. */
function lowPlaces(p) {
  const threshold = p.low_stock_threshold ?? 10;
  if (p.branch_stock?.length) {
    return p.branch_stock.filter((b) => b.branch_id && (b.qty || 0) <= threshold).map((b) => String(b.branch_id));
  }
  return (p.stock_qty || 0) <= threshold ? [ALL] : [];
}

function qtyAt(p, place) {
  if (place === ALL) return p.stock_qty || 0;
  return p.branch_stock.find((b) => String(b.branch_id) === place)?.qty || 0;
}

function describe(items) {
  const shown = items.slice(0, 5).map((i) => `${i.name} (${i.qty} left)`).join(', ');
  return items.length > 5 ? `${shown} and ${items.length - 5} more.` : `${shown}.`;
}

async function runLowStockSweep() {
  const groups = new Map(); // `${tenant}|${place}` -> { tenantId, place, items }
  const cursor = Product.find({ is_active: true, item_type: { $nin: ['service', 'bundle'] } })
    .select('+low_alerted tenant_id name stock_qty low_stock_threshold branch_stock')
    .lean()
    .cursor();

  for await (const p of cursor) {
    const low = lowPlaces(p);
    const before = p.low_alerted || [];
    const fresh = low.filter((place) => !before.includes(place));
    const changed = fresh.length || before.some((place) => !low.includes(place));
    if (changed) await Product.updateOne({ _id: p._id }, { $set: { low_alerted: low } });

    for (const place of fresh) {
      const key = `${p.tenant_id}|${place}`;
      if (!groups.has(key)) groups.set(key, { tenantId: p.tenant_id, place, items: [] });
      groups.get(key).items.push({ name: p.name, qty: qtyAt(p, place) });
    }
  }

  let sent = 0;
  for (const { tenantId, place, items } of groups.values()) {
    const out = items.filter((i) => i.qty <= 0).length;
    sent += await notify('low_stock', {
      tenantId,
      branchId: place === ALL ? undefined : place,
      title: items.length === 1
        ? `${items[0].qty <= 0 ? 'Out of stock' : 'Low stock'}: ${items[0].name}`
        : `${items.length} products are running low${out ? ` (${out} out of stock)` : ''}`,
      message: describe(items),
      link: '/inventory',
    });
  }
  return sent;
}

function startLowStockAlerts() {
  const run = () => runLowStockSweep().catch((err) => console.error('[LowStock]', err.message));
  setTimeout(run, 60 * 1000); // shortly after start, once the database is up
  setInterval(run, MS_HOUR);
}

module.exports = { runLowStockSweep, startLowStockAlerts, lowPlaces };

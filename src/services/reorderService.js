/**
 * What to buy next. For every stocked product, how fast it sells, what is on
 * hand, what is already on order, and so how many to order to last until the
 * next delivery and a stretch after it. Turned into draft purchase orders,
 * one per supplier, which then go through approval as any other order does.
 *
 *   sold a day     = units sold over the last `lookback_days` ÷ those days
 *   available      = on hand + still to arrive on open orders
 *   order up to    = sold a day × (lead_days + cover_days), and at least twice
 *                    the reorder level, so slow sellers are kept on the shelf
 *   suggested      = order up to − available, when available is at or under the
 *                    reorder level or would run out before a delivery could come
 */
const mongoose = require('mongoose');
const { Product, Order, PurchaseOrder, Supplier } = require('../models');
const procurement = require('./procurementService');

const OPEN_PO = ['draft', 'pending_approval', 'approved', 'sent', 'partially_received'];
const DAY = 86400000;
const round2 = (n) => Math.round(n * 100) / 100;
const oid = (v) => (v instanceof mongoose.Types.ObjectId ? v : new mongoose.Types.ObjectId(String(v)));

function readSettings(q = {}) {
  const int = (v, d, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  return { cover_days: int(q.cover_days, 30, 1, 365), lead_days: int(q.lead_days, 7, 0, 180), lookback_days: int(q.lookback_days, 90, 7, 365) };
}

const onHand = (p, branchId) => {
  if (!branchId) return p.stock_qty || 0;
  const e = (p.branch_stock || []).find((s) => String(s.branch_id) === String(branchId));
  return e ? e.qty : 0;
};

async function suggestions(tenantId, branchId, query) {
  const s = readSettings(query);
  const since = new Date(Date.now() - s.lookback_days * DAY);
  const T = oid(tenantId);
  const branchMatch = branchId ? { branch_id: oid(branchId) } : {};

  const [products, sold, incoming, lastBought, suppliers] = await Promise.all([
    Product.find({ tenant_id: tenantId, is_active: { $ne: false }, item_type: 'product' })
      .select('name sku unit stock_qty branch_stock low_stock_threshold cost_price preferred_supplier_id createdAt').lean(),
    // Sold: paid or awaiting payment, not cancelled, less what came back.
    Order.aggregate([
      { $match: { tenant_id: T, ...branchMatch, createdAt: { $gte: since }, status: { $ne: 'cancelled' }, payment_status: { $nin: ['failed', 'refunded'] } } },
      { $unwind: '$items' },
      { $match: { 'items.product_id': { $ne: null } } },
      { $group: { _id: '$items.product_id', qty: { $sum: { $subtract: ['$items.quantity', { $ifNull: ['$items.refunded_qty', 0] }] } } } },
    ]),
    PurchaseOrder.aggregate([
      { $match: { tenant_id: T, ...branchMatch, status: { $in: OPEN_PO } } },
      { $unwind: '$items' },
      { $group: { _id: '$items.product_id', qty: { $sum: { $subtract: ['$items.quantity_ordered', { $ifNull: ['$items.quantity_received', 0] }] } }, orders: { $addToSet: '$po_number' } } },
    ]),
    // Who it was last bought from, and for how much.
    PurchaseOrder.aggregate([
      { $match: { tenant_id: T, status: { $ne: 'cancelled' } } },
      { $sort: { createdAt: -1 } },
      { $unwind: '$items' },
      { $group: { _id: '$items.product_id', supplier_id: { $first: '$supplier_id' }, unit_cost: { $first: '$items.unit_cost' }, at: { $first: '$createdAt' } } },
    ]),
    Supplier.find({ tenant_id: tenantId, is_active: { $ne: false } }).select('name phone email').sort('name').lean(),
  ]);

  const soldBy = new Map(sold.map((r) => [String(r._id), Math.max(0, r.qty)]));
  const incomingBy = new Map(incoming.map((r) => [String(r._id), r]));
  const lastBy = new Map(lastBought.map((r) => [String(r._id), r]));
  const supplierBy = new Map(suppliers.map((x) => [String(x._id), x]));

  const items = [];
  for (const p of products) {
    const id = String(p._id);
    const stock = onHand(p, branchId);
    const inc = incomingBy.get(id);
    const onOrder = Math.max(0, inc?.qty || 0);
    const available = stock + onOrder;
    // A product added within the window has sold over fewer days.
    const days = Math.max(7, Math.min(s.lookback_days, (Date.now() - new Date(p.createdAt).getTime()) / DAY));
    const unitsSold = soldBy.get(id) || 0;
    const daily = unitsSold / days;
    const threshold = p.low_stock_threshold || 0;
    const runsOutSoon = daily > 0 && available / daily < s.lead_days;
    if (!(available <= threshold || runsOutSoon)) continue;
    if (daily === 0 && threshold === 0) continue;

    const target = Math.max(Math.ceil(daily * (s.lead_days + s.cover_days)), threshold * 2);
    const suggested = Math.max(0, target - available);
    if (!suggested) continue;

    const last = lastBy.get(id);
    const preferred = p.preferred_supplier_id && supplierBy.get(String(p.preferred_supplier_id));
    const fromLast = last?.supplier_id && supplierBy.get(String(last.supplier_id));
    const supplier = preferred || fromLast || null;
    const daysLeft = daily > 0 ? Math.floor(stock / daily) : null;

    let reason;
    if (stock <= 0) reason = 'Out of stock';
    else if (runsOutSoon) reason = `Runs out in about ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;
    else reason = `At or under the reorder level of ${threshold}`;

    items.push({
      product_id: id, name: p.name, sku: p.sku || '', unit: p.unit || 'piece',
      stock, on_order: onOrder, open_orders: inc?.orders || [], reorder_level: threshold,
      sold: unitsSold, per_day: round2(daily), days_left: daysLeft, suggested,
      unit_cost: round2(last?.unit_cost ?? p.cost_price ?? 0),
      supplier: supplier ? { id: String(supplier._id), name: supplier.name } : null,
      reason, urgent: stock <= 0 || (daysLeft !== null && daysLeft < s.lead_days),
    });
  }
  items.sort((a, b) => (b.urgent - a.urgent) || ((a.days_left ?? 1e9) - (b.days_left ?? 1e9)) || a.name.localeCompare(b.name));
  return { settings: s, items, suppliers: suppliers.map((x) => ({ id: String(x._id), name: x.name })) };
}

/**
 * Make draft purchase orders from the chosen lines: one per supplier. Each
 * product remembers the supplier chosen for it, for next time.
 */
async function createOrders(tenantId, userId, branchId, body) {
  const lines = Array.isArray(body?.lines) ? body.lines : [];
  if (!lines.length) { const e = new Error('Choose at least one product to order.'); e.status = 400; throw e; }
  if (lines.length > 500) { const e = new Error('At most 500 lines at once.'); e.status = 400; throw e; }
  const bySupplier = new Map();
  const seen = new Set();
  for (const l of lines) {
    if (!l || !mongoose.isValidObjectId(l.product_id)) { const e = new Error('A line has no product.'); e.status = 400; throw e; }
    if (!mongoose.isValidObjectId(l.supplier_id)) { const e = new Error('Choose a supplier for every product you are ordering.'); e.status = 400; throw e; }
    if (seen.has(String(l.product_id))) { const e = new Error('A product is listed twice.'); e.status = 400; throw e; }
    seen.add(String(l.product_id));
    const list = bySupplier.get(String(l.supplier_id)) || [];
    list.push({ product_id: l.product_id, quantity_ordered: l.quantity, unit_cost: l.unit_cost });
    bySupplier.set(String(l.supplier_id), list);
  }
  const known = await Supplier.find({ tenant_id: tenantId, _id: { $in: [...bySupplier.keys()] } }).select('name').lean();
  if (known.length !== bySupplier.size) { const e = new Error('A supplier was not found.'); e.status = 400; throw e; }

  const made = [];
  try {
    for (const [supplierId, items] of bySupplier) {
      const po = await procurement.createPurchaseOrder(tenantId, userId, branchId, {
        supplier_id: supplierId, items, expected_date: body.expected_date || null,
        notes: String(body.notes || 'Made from suggested orders').slice(0, 1000),
      });
      made.push(po);
    }
  } catch (err) {
    // All or none: a bad line on the third supplier must not leave two orders behind.
    if (made.length) await PurchaseOrder.deleteMany({ _id: { $in: made.map((p) => p._id) } });
    throw err;
  }
  await Product.bulkWrite(lines.map((l) => ({ updateOne: { filter: { _id: l.product_id, tenant_id: tenantId }, update: { $set: { preferred_supplier_id: l.supplier_id } } } })));
  const names = new Map(known.map((k) => [String(k._id), k.name]));
  return made.map((po) => ({ id: String(po._id), po_number: po.po_number, supplier: names.get(String(po.supplier_id)), lines: po.items.length, total_cost: round2(po.total_cost) }));
}

module.exports = { suggestions, createOrders, readSettings };

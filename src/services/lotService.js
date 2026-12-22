/**
 * Batches with expiry dates, and serial numbers.
 *
 * Batches: stock that arrives with a batch number or expiry date becomes a
 * StockBatch holding what is left of it. Stock that leaves (a sale, a
 * write-off, a transfer out) is taken from the batch that expires first, good
 * stock before expired stock, and the movement records which batches it took
 * from, so a recall can find who bought a batch. Stock with no batch (from
 * before tracking, or received without dates) simply has none to take from;
 * nothing here ever blocks a sale.
 *
 * Serials: a product that tracks serials has one StockSerial per unit. Units
 * come in on receiving, are named at the sale, go back into stock on a refund,
 * and carry the warranty from the day sold.
 */
const { StockBatch, StockSerial, StockMovement } = require('../models');
const { branchQty } = require('../utils/branchStock');
const { notifyLater } = require('./staffNotifyService');

const DAY = 86400000;
const startOfToday = () => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d; };
const httpError = (message, status = 400) => Object.assign(new Error(message), { status });

// ── Batches ──────────────────────────────────────────────────────────────────

function readExpiry(v) {
  if (!v) return null;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00Z` : v);
  return Number.isNaN(+d) ? undefined : d;
}

/**
 * What a receipt of a batch-tracked product must say. Throws when the product
 * keeps batches and no expiry is given; returns null when there is no batch.
 */
function batchFields(product, { batch_number, expiry_date } = {}) {
  const expiry = readExpiry(expiry_date);
  if (expiry === undefined) throw httpError(`The expiry date for ${product.name} is not a date.`);
  const number = String(batch_number || '').trim().slice(0, 60);
  if (product.track_batches && !expiry) throw httpError(`Enter the expiry date for ${product.name}: it is kept by batch.`);
  if (!expiry && !number) return null;
  return { batch_number: number, expiry_date: expiry };
}

/** Batch details when given, for places that never require them. */
function batchFieldsOrNull(body = {}) {
  const expiry = readExpiry(body.expiry_date);
  const number = String(body.batch_number || '').trim().slice(0, 60);
  if (!expiry && !number) return null;
  return { batch_number: number, expiry_date: expiry || null };
}

/** Stock in. Adds to the batch with the same number and expiry at that branch, or starts one. */
async function receive({ tenantId, productId, branchId, qty, batch, cost = null, supplierName = '', reference = '' }) {
  if (!batch || !(qty > 0)) return null;
  const key = { tenant_id: tenantId, product_id: productId, branch_id: branchId || null, batch_number: batch.batch_number || '', expiry_date: batch.expiry_date || null };
  return StockBatch.findOneAndUpdate(
    key,
    { $inc: { received_qty: qty, remaining_qty: qty }, $setOnInsert: { cost_price: cost, supplier_name: supplierName, reference, received_at: new Date() } },
    { upsert: true, new: true },
  );
}

/**
 * Stock out: take `qty` from the batches at the branch, soonest expiry first,
 * good stock before expired. Returns what was taken from each batch.
 */
async function consume({ tenantId, productId, branchId, qty }) {
  if (!(qty > 0)) return [];
  const taken = [];
  let left = qty;
  for (let round = 0; left > 0 && round < 5; round++) {
    const batches = await StockBatch.find({ tenant_id: tenantId, product_id: productId, branch_id: branchId || null, remaining_qty: { $gt: 0 } })
      .select('batch_number expiry_date remaining_qty received_at').lean();
    if (!batches.length) break;
    const today = startOfToday();
    const rank = (b) => (b.expiry_date && b.expiry_date < today ? 1 : 0);
    batches.sort((a, b) => rank(a) - rank(b)
      || (a.expiry_date ? +a.expiry_date : Infinity) - (b.expiry_date ? +b.expiry_date : Infinity)
      || +a.received_at - +b.received_at);
    let raced = false;
    for (const b of batches) {
      if (left <= 0) break;
      const take = Math.min(left, b.remaining_qty);
      const ok = await StockBatch.updateOne({ _id: b._id, remaining_qty: { $gte: take } }, { $inc: { remaining_qty: -take } });
      if (!ok.modifiedCount) { raced = true; continue; }
      taken.push({ batch_id: b._id, batch_number: b.batch_number, expiry_date: b.expiry_date, qty: take });
      left -= take;
    }
    if (!raced) break;
  }
  return taken;
}

/** Put stock back into the batches it was taken from (a refund, an undone sale). */
async function restore({ allocations, qty }) {
  let left = qty;
  const back = [];
  for (const a of [...(allocations || [])].reverse()) {
    if (left <= 0) break;
    const put = Math.min(left, a.qty);
    await StockBatch.updateOne({ _id: a.batch_id }, { $inc: { remaining_qty: put } });
    back.push({ ...a, qty: put });
    left -= put;
  }
  return back;
}

/** After a sale movement is written: take its stock from batches and note which. */
async function onSale(movement, branchId) {
  try {
    const qty = Math.abs(movement.quantity);
    const taken = await consume({ tenantId: movement.tenant_id, productId: movement.product_id, branchId: branchId ?? movement.branch_id, qty });
    if (taken.length) await StockMovement.updateOne({ _id: movement._id }, { $set: { batches: taken } });
    return taken;
  } catch (err) {
    console.error('[batches] could not take a sale from batches:', err.message);
    return [];
  }
}

/** A refund of `qty` of a product on an order: back into the batches the sale came from. */
async function onReturn({ tenantId, orderId, productId, qty }) {
  const sales = await StockMovement.find({ tenant_id: tenantId, order_id: orderId, product_id: productId, type: 'sale', 'batches.0': { $exists: true } }).select('batches').lean();
  const allocations = sales.flatMap((m) => m.batches);
  if (!allocations.length) return [];
  return restore({ allocations, qty });
}

/** Batches with stock left, for a list. `within` days: only those expiring by then (or expired). */
async function listBatches(tenantId, { productId, branchId, within, includeEmpty = false } = {}) {
  const q = { tenant_id: tenantId };
  if (!includeEmpty) q.remaining_qty = { $gt: 0 };
  if (productId) q.product_id = productId;
  if (branchId) q.branch_id = branchId;
  if (within !== undefined) q.expiry_date = { $ne: null, $lte: new Date(Date.now() + within * DAY) };
  const rows = await StockBatch.find(q).sort({ expiry_date: 1, received_at: 1 }).limit(2000)
    .populate('product_id', 'name sku unit').populate('branch_id', 'name').lean();
  const today = startOfToday();
  return rows.filter((b) => b.product_id).map((b) => {
    const daysLeft = b.expiry_date ? Math.round((+b.expiry_date - +today) / DAY) : null;
    return {
      id: String(b._id), product_id: String(b.product_id._id), product_name: b.product_id.name, sku: b.product_id.sku, unit: b.product_id.unit,
      branch_id: b.branch_id ? String(b.branch_id._id) : null, branch_name: b.branch_id?.name || '',
      batch_number: b.batch_number, expiry_date: b.expiry_date, received_qty: b.received_qty, remaining_qty: b.remaining_qty,
      cost_price: b.cost_price, value: b.cost_price != null ? Math.round(b.cost_price * b.remaining_qty * 100) / 100 : null,
      supplier_name: b.supplier_name, reference: b.reference, received_at: b.received_at,
      days_left: daysLeft,
      status: daysLeft === null ? 'ok' : daysLeft < 0 ? 'expired' : daysLeft <= 7 ? 'critical' : daysLeft <= 30 ? 'warning' : 'ok',
    };
  });
}

/** Who received stock from a batch: the sales that took from it. */
async function traceBatch(tenantId, batchId) {
  const moves = await StockMovement.find({ tenant_id: tenantId, 'batches.batch_id': batchId }).sort({ createdAt: -1 }).limit(1000)
    .populate('order_id', 'order_number customer_name customer_phone customer_email source createdAt').lean();
  return moves.map((m) => ({
    at: m.createdAt, type: m.type, reference: m.reference, notes: m.notes || '',
    qty: (m.batches.find((b) => String(b.batch_id) === String(batchId)) || {}).qty || 0,
    order_number: m.order_id?.order_number || '', customer_name: m.order_id?.customer_name || '',
    customer_phone: m.order_id?.customer_phone || '', customer_email: m.order_id?.customer_email || '', channel: m.order_id?.source || '',
  }));
}

/** Tell stock staff, once per batch, when it is within 30 days of expiry. */
async function warnExpiring(now = new Date()) {
  const soon = new Date(+now + 30 * DAY);
  const batches = await StockBatch.find({ remaining_qty: { $gt: 0 }, expiry_date: { $ne: null, $lte: soon }, warned_at: null })
    .populate('product_id', 'name').lean();
  const byTenant = new Map();
  for (const b of batches) {
    if (!b.product_id) continue;
    const list = byTenant.get(String(b.tenant_id)) || [];
    list.push(b);
    byTenant.set(String(b.tenant_id), list);
  }
  for (const [tenantId, list] of byTenant) {
    const expired = list.filter((b) => b.expiry_date < now);
    const names = [...new Set(list.map((b) => b.product_id.name))];
    notifyLater('batch_expiring', {
      tenantId,
      title: expired.length
        ? `${expired.length} batch${expired.length === 1 ? ' has' : 'es have'} expired${list.length > expired.length ? `, ${list.length - expired.length} more expire within 30 days` : ''}`
        : `${list.length} batch${list.length === 1 ? '' : 'es'} expire within 30 days`,
      message: names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : ''),
      link: '/inventory/batches',
    });
    await StockBatch.updateMany({ _id: { $in: list.map((b) => b._id) } }, { $set: { warned_at: now } });
  }
  return byTenant.size;
}

let timer = null;
function startExpiryWatch() {
  if (timer || process.env.NODE_ENV === 'test') return;
  const run = () => warnExpiring().catch((err) => console.error('[batches] expiry check failed:', err.message));
  setTimeout(run, 60 * 1000).unref?.();
  timer = setInterval(run, 6 * 3600 * 1000);
  timer.unref?.();
}

// ── Serial numbers ───────────────────────────────────────────────────────────

/** Clean a list of serials: trimmed, no blanks, no repeats. */
function cleanSerials(list) {
  const raw = Array.isArray(list) ? list : String(list || '').split(/[\n,;]+/);
  const out = [];
  const seen = new Set();
  for (const s of raw) {
    const v = String(s ?? '').trim().slice(0, 80);
    if (!v) continue;
    if (seen.has(v)) throw httpError(`Serial ${v} is listed twice.`);
    seen.add(v);
    out.push(v);
  }
  return out;
}

/** New units in. For a serial-tracked product, exactly one serial per unit, none already known. */
async function checkIncoming(tenantId, product, qty, serials) {
  const list = cleanSerials(serials);
  if (!product.track_serials) {
    if (list.length) throw httpError(`${product.name} does not keep serial numbers. Turn that on for the product first.`);
    return [];
  }
  if (list.length !== qty) throw httpError(`Enter ${qty} serial number${qty === 1 ? '' : 's'} for ${product.name}, one for each unit (${list.length} given).`);
  const known = await StockSerial.find({ tenant_id: tenantId, product_id: product._id, serial: { $in: list } }).select('serial status').lean();
  const live = known.filter((k) => k.status !== 'written_off');
  if (live.length) throw httpError(`Already recorded for ${product.name}: ${live.map((k) => k.serial).join(', ')}.`);
  return list;
}

async function addIncoming({ tenantId, product, branchId, serials, cost = null, reference = '', byName = '' }) {
  for (const serial of serials) {
    await StockSerial.findOneAndUpdate(
      { tenant_id: tenantId, product_id: product._id, serial },
      {
        $set: { branch_id: branchId || null, status: 'in_stock', cost_price: cost, received_at: new Date(), received_ref: reference, order_id: null, order_number: '', customer_id: null, customer_name: '', customer_phone: '', sold_at: null, warranty_until: null },
        $push: { history: { event: 'received', ref: reference, by_name: byName } },
      },
      { upsert: true },
    );
  }
}

/**
 * Units going out on a sale: required for a serial-tracked product, each in
 * stock at that branch. Stock that was on the shelf before serials were
 * turned on has no serial on record; up to that many units can be named for
 * the first time as they are sold.
 */
async function checkOutgoing(tenantId, product, qty, serials, branchId) {
  const list = cleanSerials(serials);
  if (!product.track_serials) return [];
  if (list.length !== qty) throw httpError(`Enter the serial number of each ${product.name} sold (${qty} needed, ${list.length} given).`);
  const units = await StockSerial.find({ tenant_id: tenantId, product_id: product._id, serial: { $in: list } }).select('serial status branch_id').lean();
  const byKey = new Map(units.map((u) => [u.serial, u]));
  const unknown = [];
  for (const s of list) {
    const u = byKey.get(s);
    if (!u) { unknown.push(s); continue; }
    if (u.status !== 'in_stock') throw httpError(`${product.name} ${s} has already been ${u.status === 'sold' ? 'sold' : 'written off'}.`);
    if (branchId && u.branch_id && String(u.branch_id) !== String(branchId)) throw httpError(`${product.name} ${s} is held at another branch.`);
  }
  if (unknown.length) {
    const onShelf = branchId ? branchQty(product, branchId) : (product.stock_qty || 0);
    const named = await StockSerial.countDocuments({ tenant_id: tenantId, product_id: product._id, status: 'in_stock', ...(branchId ? { branch_id: branchId } : {}) });
    const unnamed = Math.max(0, onShelf - named);
    if (unknown.length > unnamed) {
      throw httpError(unnamed
        ? `${product.name} ${unknown.join(', ')}: not on record, and only ${unnamed} unit${unnamed === 1 ? ' is' : 's are'} in stock without a serial.`
        : `${product.name} ${unknown[0]} is not in stock. Check the number, or receive it first.`);
    }
    // First time these are named: on the shelf all along.
    for (const s of unknown) {
      await StockSerial.updateOne(
        { tenant_id: tenantId, product_id: product._id, serial: s },
        { $setOnInsert: { branch_id: branchId || null, status: 'in_stock', received_ref: 'On the shelf before serials were kept', history: [{ event: 'received', note: 'Named when sold' }] } },
        { upsert: true },
      );
    }
  }
  return list;
}

/** Mark units sold on an order. Returns the serials that could not be claimed (taken a moment ago). */
async function markSold({ tenantId, product, serials, order, byName = '' }) {
  const months = product.warranty_months || Number(product.attributes?.warranty_months) || 0;
  const now = new Date();
  const until = months > 0 ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months, now.getUTCDate())) : null;
  const missed = [];
  for (const serial of serials) {
    const r = await StockSerial.updateOne(
      { tenant_id: tenantId, product_id: product._id, serial, status: 'in_stock' },
      {
        $set: { status: 'sold', order_id: order._id, order_number: order.order_number, customer_id: order.customer_id || null, customer_name: order.customer_name || '', customer_phone: order.customer_phone || '', sold_at: now, warranty_until: until },
        $push: { history: { event: 'sold', ref: order.order_number, by_name: byName } },
      },
    );
    if (!r.modifiedCount) missed.push(serial);
  }
  return missed;
}

/** Undo a claim when the sale fails after the units were taken. */
async function releaseSold({ tenantId, productId, serials }) {
  if (!serials?.length) return;
  await StockSerial.updateMany(
    { tenant_id: tenantId, product_id: productId, serial: { $in: serials }, status: 'sold' },
    { $set: { status: 'in_stock', order_id: null, order_number: '', customer_id: null, customer_name: '', customer_phone: '', sold_at: null, warranty_until: null }, $pop: { history: 1 } },
  );
}

/** Units coming back on a refund go back into stock. */
async function markReturned({ tenantId, productId, orderId, qty, serials, ref, byName = '' }) {
  const onOrder = await StockSerial.find({ tenant_id: tenantId, product_id: productId, order_id: orderId, status: 'sold' }).select('serial').lean();
  if (!onOrder.length) return [];
  let pick = cleanSerials(serials).filter((s) => onOrder.some((u) => u.serial === s));
  if (!pick.length) pick = onOrder.slice(0, qty).map((u) => u.serial);
  pick = pick.slice(0, qty);
  await StockSerial.updateMany(
    { tenant_id: tenantId, product_id: productId, order_id: orderId, serial: { $in: pick } },
    { $set: { status: 'in_stock', order_id: null, order_number: '', customer_id: null, customer_name: '', customer_phone: '', sold_at: null, warranty_until: null }, $push: { history: { event: 'returned', ref, by_name: byName } } },
  );
  return pick;
}

function serialView(u) {
  const now = new Date();
  return {
    id: String(u._id), serial: u.serial, status: u.status,
    product_id: String(u.product_id?._id || u.product_id), product_name: u.product_id?.name || '', sku: u.product_id?.sku || '',
    branch_name: u.branch_id?.name || '', cost_price: u.cost_price, received_at: u.received_at, received_ref: u.received_ref,
    order_id: u.order_id ? String(u.order_id) : null, order_number: u.order_number, customer_name: u.customer_name, customer_phone: u.customer_phone,
    sold_at: u.sold_at, warranty_until: u.warranty_until,
    warranty: u.status !== 'sold' ? null : !u.warranty_until ? 'none' : u.warranty_until >= now ? 'active' : 'expired',
    history: (u.history || []).slice().reverse(),
  };
}

module.exports = {
  batchFields, batchFieldsOrNull, receive, consume, restore, onSale, onReturn, listBatches, traceBatch, warnExpiring, startExpiryWatch,
  cleanSerials, checkIncoming, addIncoming, checkOutgoing, markSold, releaseSold, markReturned, serialView,
  httpError,
};

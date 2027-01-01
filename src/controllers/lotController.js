/**
 * Batches and expiry, serial numbers and warranty.
 *
 *   GET  /inventory/batches              batches with stock left (?within=days, product_id, branch_id, all=1)
 *   GET  /inventory/batches/:id/trace    who received stock from a batch (for a recall)
 *   POST /inventory/batches/:id/write-off  take expired or damaged stock out of a batch
 *   GET  /serials                        units by serial (?product_id, status, q)
 *   GET  /serials/lookup?serial=         one unit, its sale and warranty
 *   POST /serials/:id/events             log warranty work on a unit (claim, repaired, replaced, note)
 *   POST /orders/:id/serials             name the units on an order line (online and invoice orders)
 */
const mongoose = require('mongoose');
const { StockBatch, StockSerial, StockMovement, Product, Order, Account } = require('../models');
const lots = require('../services/lotService');
const accounting = require('../services/accountingService');
const { adjustBranchStock } = require('../utils/branchStock');
const audit = require('../utils/audit');

const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });
const round2 = (n) => Math.round(n * 100) / 100;
const str = (v, max = 300) => String(v ?? '').trim().slice(0, max);

/** An org-level user can look at one branch; a branch-bound one sees only theirs. */
function branchOf(req) {
  if (req.user.branch_id && !['business_owner', 'accountant'].includes(req.user.role)) return req.user.branch_id;
  return mongoose.isValidObjectId(req.query.branch_id) ? req.query.branch_id : null;
}

exports.listBatches = async (req, res) => {
  const within = req.query.within !== undefined && req.query.within !== '' ? Math.max(0, Math.min(3650, parseInt(req.query.within, 10) || 0)) : undefined;
  const data = await lots.listBatches(req.tenant_id, {
    productId: mongoose.isValidObjectId(req.query.product_id) ? req.query.product_id : null,
    branchId: branchOf(req),
    within,
    includeEmpty: req.query.all === '1',
  });
  const live = data.filter((b) => b.remaining_qty > 0);
  const sum = (rows) => round2(rows.reduce((s, b) => s + (b.value || 0), 0));
  const expired = live.filter((b) => b.status === 'expired');
  const soon = live.filter((b) => b.status === 'critical' || b.status === 'warning');
  res.json({
    success: true,
    data,
    summary: {
      batches: live.length,
      expired: expired.length, expired_value: sum(expired),
      expiring: soon.length, expiring_value: sum(soon),
    },
  });
};

exports.traceBatch = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Batch not found.', 404);
  const batch = await StockBatch.findOne({ _id: req.params.id, tenant_id: req.tenant_id }).populate('product_id', 'name sku unit').lean();
  if (!batch) return bad(res, 'Batch not found.', 404);
  const moves = await lots.traceBatch(req.tenant_id, batch._id);
  res.json({
    success: true,
    data: {
      batch: { id: String(batch._id), product_name: batch.product_id?.name || '', batch_number: batch.batch_number, expiry_date: batch.expiry_date, received_qty: batch.received_qty, remaining_qty: batch.remaining_qty, supplier_name: batch.supplier_name, reference: batch.reference, received_at: batch.received_at },
      movements: moves,
      sold: moves.filter((m) => m.type === 'sale').reduce((s, m) => s + m.qty, 0),
    },
  });
};

/** Correct a batch's label: its number, expiry date or supplier. Quantities move only through stock. */
exports.updateBatch = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Batch not found.', 404);
  const batch = await StockBatch.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!batch) return bad(res, 'Batch not found.', 404);
  if (req.user.branch_id && !['business_owner', 'accountant'].includes(req.user.role) && String(batch.branch_id || '') !== String(req.user.branch_id)) {
    return bad(res, 'Batch not found.', 404);
  }
  const b = req.body || {};
  const before = { batch_number: batch.batch_number, expiry_date: batch.expiry_date };
  if (b.batch_number !== undefined) batch.batch_number = str(b.batch_number, 60);
  if (b.supplier_name !== undefined) batch.supplier_name = str(b.supplier_name, 120);
  if (b.expiry_date !== undefined) {
    const d = b.expiry_date ? new Date(b.expiry_date) : null;
    if (d && Number.isNaN(+d)) return bad(res, 'The expiry date is not valid.');
    batch.expiry_date = d;
    batch.warned_at = null; // a new date earns a fresh warning
  }
  await batch.save();
  await audit(req, 'UPDATE_BATCH', 'inventory', `${req.user.name} corrected batch ${batch.batch_number || String(batch._id).slice(-6)}`, { before, after: { batch_number: batch.batch_number, expiry_date: batch.expiry_date } });
  res.json({ success: true, message: 'Batch updated.', data: batch });
};

/** Correct a serial number typed wrongly, or its warranty date. The unit's history stays with it. */
exports.updateSerial = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Unit not found.', 404);
  const unit = await StockSerial.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!unit) return bad(res, 'Unit not found.', 404);
  const b = req.body || {};
  const notes = [];
  if (b.serial !== undefined) {
    const serial = str(b.serial, 80);
    if (!serial) return bad(res, 'Enter the serial number.');
    if (serial !== unit.serial) {
      if (await StockSerial.exists({ tenant_id: req.tenant_id, product_id: unit.product_id, serial, _id: { $ne: unit._id } })) return bad(res, 'Another unit of this product already has that serial number.', 409);
      notes.push(`Serial corrected from ${unit.serial} to ${serial}`);
      unit.serial = serial;
    }
  }
  if (b.warranty_until !== undefined) {
    const d = b.warranty_until ? new Date(b.warranty_until) : null;
    if (d && Number.isNaN(+d)) return bad(res, 'The warranty date is not valid.');
    notes.push(`Warranty set to ${d ? d.toISOString().slice(0, 10) : 'none'}`);
    unit.warranty_until = d;
  }
  if (notes.length) unit.history.push({ at: new Date(), event: 'note', note: notes.join('. '), by_name: req.user.name });
  await unit.save();
  const full = await StockSerial.findById(unit._id).populate('product_id', 'name sku').populate('branch_id', 'name').lean();
  res.json({ success: true, message: 'Unit updated.', data: lots.serialView(full) });
};

/** Expired or damaged stock out of one batch, at its cost, as a loss. */
exports.writeOff = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Batch not found.', 404);
  const batch = await StockBatch.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!batch) return bad(res, 'Batch not found.', 404);
  if (req.user.branch_id && !['business_owner', 'accountant'].includes(req.user.role) && String(batch.branch_id || '') !== String(req.user.branch_id)) {
    return bad(res, 'Batch not found.', 404);
  }
  const qty = req.body.qty === undefined || req.body.qty === '' ? batch.remaining_qty : Number(req.body.qty);
  if (!(qty > 0) || !Number.isFinite(qty)) return bad(res, 'Enter how many to write off.');
  const reason = str(req.body.reason, 200) || (batch.expiry_date && batch.expiry_date < new Date() ? 'Expired' : 'Damaged');

  const product = await Product.findOne({ _id: batch.product_id, tenant_id: req.tenant_id });
  if (!product) return bad(res, 'Product not found.', 404);

  const taken = await StockBatch.updateOne({ _id: batch._id, remaining_qty: { $gte: qty } }, { $inc: { remaining_qty: -qty } });
  if (!taken.modifiedCount) return bad(res, `Only ${batch.remaining_qty} left in this batch.`, 409);

  await adjustBranchStock(Product, product._id, batch.branch_id || null, -qty);
  const label = batch.batch_number ? `batch ${batch.batch_number}` : `the batch expiring ${batch.expiry_date ? batch.expiry_date.toISOString().slice(0, 10) : ''}`.trim();
  const ref = `WO-${Date.now()}`;
  await StockMovement.create({
    tenant_id: req.tenant_id, branch_id: batch.branch_id || null, product_id: product._id,
    type: 'adjustment', source: 'manual', quantity: -qty, reference: ref,
    notes: `Written off from ${label}: ${reason}`,
    batch_number: batch.batch_number, expiry_date: batch.expiry_date,
    batches: [{ batch_id: batch._id, batch_number: batch.batch_number, expiry_date: batch.expiry_date, qty }],
    created_by: req.user._id,
  });

  // The loss in the books, at what the stock cost.
  const unitCost = batch.cost_price != null ? batch.cost_price : (product.cost_price || 0);
  const value = round2(unitCost * qty);
  let posted = false;
  if (value > 0 && await Account.exists({ tenant_id: req.tenant_id, code: '1120' })) {
    try {
      await accounting.postJournalEntry({
        tenantId: req.tenant_id,
        description: `Stock written off: ${qty} × ${product.name} (${label}) — ${reason}`,
        date: new Date(),
        lines: [
          { accountCode: '5900', debit: value, credit: 0, description: `Stock written off — ${reason}` },
          { accountCode: '1120', debit: 0, credit: value, description: product.name },
        ],
        source: 'manual', reference: ref, createdBy: req.user._id,
      });
      posted = true;
    } catch (err) {
      console.error('[batches] write-off journal failed:', err.message);
    }
  }

  audit(req, 'WRITE_OFF', 'inventory', `${req.user.name} wrote off ${qty} × ${product.name} from ${label} (${reason})`, { batch_id: batch._id, qty, value });
  res.json({ success: true, message: `${qty} ${product.unit || ''} written off.`.replace(/\s+\./, '.'), data: { qty, value, posted } });
};

// ── Serials ──────────────────────────────────────────────────────────────────

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

exports.listSerials = async (req, res) => {
  const q = { tenant_id: req.tenant_id };
  if (mongoose.isValidObjectId(req.query.product_id)) q.product_id = req.query.product_id;
  if (['in_stock', 'sold', 'written_off'].includes(req.query.status)) q.status = req.query.status;
  const b = branchOf(req);
  if (b) q.branch_id = b;
  const term = str(req.query.q, 80);
  if (term) q.$or = [{ serial: new RegExp(escape(term), 'i') }, { customer_name: new RegExp(escape(term), 'i') }, { customer_phone: new RegExp(escape(term), 'i') }, { order_number: new RegExp(escape(term), 'i') }];
  const rows = await StockSerial.find(q).sort({ updatedAt: -1 }).limit(500)
    .populate('product_id', 'name sku').populate('branch_id', 'name').lean();
  res.json({ success: true, data: rows.map(lots.serialView) });
};

exports.lookup = async (req, res) => {
  const serial = str(req.query.serial, 80);
  if (!serial) return bad(res, 'Enter a serial number.');
  let rows = await StockSerial.find({ tenant_id: req.tenant_id, serial }).populate('product_id', 'name sku').populate('branch_id', 'name').lean();
  if (!rows.length) {
    rows = await StockSerial.find({ tenant_id: req.tenant_id, serial: new RegExp(`^${escape(serial)}$`, 'i') }).limit(10)
      .populate('product_id', 'name sku').populate('branch_id', 'name').lean();
  }
  if (!rows.length) return bad(res, `No unit with serial ${serial} on record.`, 404);
  res.json({ success: true, data: rows.map(lots.serialView) });
};

const EVENTS = ['warranty_claim', 'repaired', 'replaced', 'note'];

exports.addEvent = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Unit not found.', 404);
  const event = EVENTS.includes(req.body.event) ? req.body.event : null;
  if (!event) return bad(res, 'Choose what happened.');
  const note = str(req.body.note, 500);
  if (!note && event !== 'repaired') return bad(res, 'Add a short note.');
  const unit = await StockSerial.findOneAndUpdate(
    { _id: req.params.id, tenant_id: req.tenant_id },
    { $push: { history: { event, note, by_name: req.user.name, ref: str(req.body.ref, 60) } } },
    { new: true },
  ).populate('product_id', 'name sku').populate('branch_id', 'name').lean();
  if (!unit) return bad(res, 'Unit not found.', 404);
  audit(req, 'UPDATE', 'inventory', `${req.user.name} logged ${event.replace('_', ' ')} on ${unit.product_id?.name || 'unit'} ${unit.serial}`);
  res.json({ success: true, data: lots.serialView(unit) });
};

/** Name the units on a line of an order that was taken without them (online, invoice). */
exports.assignToOrder = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Order not found.', 404);
  const order = await Order.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!order) return bad(res, 'Order not found.', 404);
  if (order.payment_status !== 'paid') return bad(res, 'Name the units once the order is paid.');
  const line = order.items.find((i) => String(i.product_id) === String(req.body.product_id));
  if (!line) return bad(res, 'That product is not on this order.');
  const product = await Product.findOne({ _id: line.product_id, tenant_id: req.tenant_id });
  if (!product?.track_serials) return bad(res, `${line.product_name} does not keep serial numbers.`);
  const have = line.serials?.length || 0;
  const open = line.quantity - (line.refunded_qty || 0) - have;
  let serials;
  try {
    serials = lots.cleanSerials(req.body.serials);
    if (!serials.length) return bad(res, 'Enter the serial numbers.');
    if (serials.length > open) return bad(res, open > 0 ? `Only ${open} more unit${open === 1 ? '' : 's'} to name on this line.` : 'Every unit on this line already has its serial.');
    await lots.checkOutgoing(req.tenant_id, product, serials.length, serials, order.branch_id || null);
  } catch (err) {
    return bad(res, err.message, err.status || 400);
  }
  const missed = await lots.markSold({ tenantId: req.tenant_id, product, serials, order, byName: req.user.name });
  const done = serials.filter((s) => !missed.includes(s));
  line.serials = [...(line.serials || []), ...done];
  order.markModified('items');
  await order.save();
  if (missed.length) return bad(res, `${missed.join(', ')} ${missed.length === 1 ? 'was' : 'were'} sold a moment ago.`, 409);
  audit(req, 'UPDATE', 'orders', `${req.user.name} recorded serials ${done.join(', ')} on ${order.order_number}`);
  res.json({ success: true, data: { serials: line.serials } });
};

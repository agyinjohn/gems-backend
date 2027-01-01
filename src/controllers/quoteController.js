/**
 * Quotes and proforma invoices.
 *
 * Sales staff, branch managers, accountants and the owner write a quote,
 * send the customer a private link (by email or text) where they can read,
 * print, accept or decline it, and turn an accepted quote into an ordinary
 * draft invoice with the same lines. Nothing touches the books until that
 * invoice is sent, exactly as if it had been typed in by hand.
 */
const crypto = require('crypto');
const lastNumber = require('../utils/lastNumber');
const { Quote, Invoice, Customer, Tenant, User } = require('../models');
const { notifyLater, money } = require('../services/staffNotifyService');
const { resolveWriteBranchId } = require('../middleware/branchScope');
const audit = require('../utils/audit');

const WRITERS = ['business_owner', 'branch_manager', 'sales_staff', 'accountant'];
// Making an invoice stays with those who may make one by hand.
const INVOICERS = ['business_owner', 'accountant', 'sales_staff'];
const DAY = 86400000;
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const isId = (v) => /^[a-f\d]{24}$/i.test(String(v || ''));
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const round2 = (n) => Math.round(n * 100) / 100;
const today = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); };
const asDay = (v) => { const d = new Date(`${String(v).slice(0, 10)}T00:00:00Z`); return Number.isNaN(d.getTime()) ? null : d; };
const frontend = () => (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
const linkFor = (q) => (q.public_token ? `${frontend()}/q/${q.public_token}` : null);

/** Lines as sent, checked and totalled. */
function buildLines(raw) {
  if (!Array.isArray(raw) || !raw.length) return { error: 'Add at least one line.' };
  if (raw.length > 200) return { error: 'A quote can have at most 200 lines.' };
  const lines = [];
  for (const [i, l] of raw.entries()) {
    const description = clean(l.description, 500);
    const quantity = Number(l.quantity);
    const unit_price = Number(l.unit_price);
    const tax_rate = Number(l.tax_rate || 0);
    if (!description) return { error: `Line ${i + 1} needs a description.` };
    if (!(quantity > 0)) return { error: `Line ${i + 1} needs a quantity above zero.` };
    if (!(unit_price >= 0)) return { error: `Line ${i + 1} needs a price.` };
    if (!(tax_rate >= 0 && tax_rate <= 100)) return { error: `Line ${i + 1} has a tax rate that is not between 0 and 100.` };
    const net = round2(quantity * unit_price);
    lines.push({ description, quantity, unit_price, tax_rate, total: round2(net * (1 + tax_rate / 100)), product_id: isId(l.product_id) ? l.product_id : null });
  }
  const subtotal = round2(lines.reduce((s, l) => s + l.quantity * l.unit_price, 0));
  const total = round2(lines.reduce((s, l) => s + l.total, 0));
  return { lines, subtotal, tax_amount: round2(total - subtotal), total };
}

/** Customer details: from the customer record when one is chosen, else as typed. */
async function customerFrom(req, body) {
  if (isId(body.customer_id)) {
    const c = await Customer.findOne({ _id: body.customer_id, tenant_id: req.tenant_id }).select('name company email phone').lean();
    if (!c) return { error: 'That customer was not found.' };
    return {
      customer_id: c._id,
      customer_name: clean(body.customer_name, 150) || c.company || c.name,
      customer_email: clean(body.customer_email ?? c.email, 200),
      customer_phone: clean(body.customer_phone ?? c.phone, 40),
    };
  }
  const name = clean(body.customer_name, 150);
  if (!name) return { error: 'Who is the quote for? Choose a customer or type a name.' };
  return { customer_id: null, customer_name: name, customer_email: clean(body.customer_email, 200), customer_phone: clean(body.customer_phone, 40) };
}

/** Quotes past their date are marked expired when anyone looks. */
async function expireOld(tenantId) {
  await Quote.updateMany({ tenant_id: tenantId, status: 'sent', valid_until: { $lt: today() } }, { $set: { status: 'expired' } });
}

async function nextNumber(tenantId, kind) {
  const prefix = kind === 'proforma' ? 'PF' : 'QT';
  const last = await Quote.findOne({ tenant_id: tenantId, quote_number: new RegExp(`^${prefix}-\\d+$`) }).sort({ createdAt: -1 }).select('quote_number').lean();
  const n = last ? Number(last.quote_number.split('-')[1]) + 1 : 1;
  return `${prefix}-${String(n).padStart(5, '0')}`;
}

function view(q) {
  const o = typeof q.toJSON === 'function' ? q.toJSON() : { ...q, id: String(q._id) };
  delete o.public_token;
  return { ...o, link: linkFor(q) };
}

async function load(req, res) {
  if (!isId(req.params.id)) { fail(res, 404, 'Quote not found.'); return null; }
  const q = await Quote.findOne({ _id: req.params.id, tenant_id: req.tenant_id, ...(req.branchFilter || {}) });
  if (!q) { fail(res, 404, 'Quote not found.'); return null; }
  return q;
}

const writer = (req, res) => {
  if (WRITERS.includes(req.user.role)) return true;
  // A custom role reaching here has already been held to its accounting rights.
  if (req.user.role === 'custom') return true;
  fail(res, 403, 'Your role cannot write quotes.');
  return false;
};

// ── Staff ────────────────────────────────────────────────────────────────────

/** GET /quotes?status=&q= */
const listQuotes = async (req, res) => {
  await expireOld(req.tenant_id);
  const filter = { tenant_id: req.tenant_id, ...(req.branchFilter || {}) };
  if (req.query.status) filter.status = { $in: String(req.query.status).split(',') };
  if (req.query.customer_id && isId(req.query.customer_id)) filter.customer_id = req.query.customer_id;
  const q = clean(req.query.q, 80);
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ quote_number: rx }, { customer_name: rx }];
  }
  const list = await Quote.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  const all = await Quote.aggregate([
    { $match: { tenant_id: req.tenant_id, ...(req.branchFilter || {}) } },
    { $group: { _id: '$status', count: { $sum: 1 }, total: { $sum: '$total' } } },
  ]);
  res.json({ success: true, data: list.map(view), summary: Object.fromEntries(all.map((s) => [s._id, { count: s.count, total: round2(s.total) }])) });
};

/** GET /quotes/:id */
const getQuote = async (req, res) => {
  await expireOld(req.tenant_id);
  const q = await load(req, res); if (!q) return;
  const invoice = q.invoice_id ? await Invoice.findById(q.invoice_id).select('invoice_number status').lean() : null;
  res.json({ success: true, data: { ...view(q), invoice: invoice && { id: String(invoice._id), invoice_number: invoice.invoice_number, status: invoice.status } } });
};

/** POST /quotes */
const createQuote = async (req, res) => {
  if (!writer(req, res)) return;
  const b = req.body;
  const kind = b.kind === 'proforma' ? 'proforma' : 'quote';
  const who = await customerFrom(req, b); if (who.error) return fail(res, 400, who.error);
  const built = buildLines(b.lines); if (built.error) return fail(res, 400, built.error);
  const issue = b.issue_date ? asDay(b.issue_date) : today();
  const valid = b.valid_until ? asDay(b.valid_until) : new Date(issue.getTime() + 30 * DAY);
  if (!issue || !valid) return fail(res, 400, 'A date is not valid.');
  if (valid < issue) return fail(res, 400, 'The quote cannot run out before it is issued.');

  const branch_id = await resolveWriteBranchId(req);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const q = await Quote.create({
        tenant_id: req.tenant_id, branch_id, kind, quote_number: await nextNumber(req.tenant_id, kind),
        ...who, ...built, issue_date: issue, valid_until: valid,
        notes: clean(b.notes, 2000), terms: clean(b.terms, 4000),
        created_by: req.user._id, created_by_name: req.user.name,
      });
      return res.status(201).json({ success: true, data: view(q) });
    } catch (err) {
      if (err.code !== 11000) throw err;   // two made at once: take the next number
    }
  }
  return fail(res, 409, 'Could not number the quote. Please try again.');
};

/** PUT /quotes/:id — while it has not been answered. A sent quote stays sent. */
const updateQuote = async (req, res) => {
  if (!writer(req, res)) return;
  const q = await load(req, res); if (!q) return;
  if (!['draft', 'sent', 'expired'].includes(q.status)) return fail(res, 400, `This quote is ${q.status} and can no longer be changed. Duplicate it to make a new one.`);
  const b = req.body;
  if (b.customer_id !== undefined || b.customer_name !== undefined) {
    const who = await customerFrom(req, { ...q.toObject(), customer_id: b.customer_id === undefined ? q.customer_id : b.customer_id, ...b });
    if (who.error) return fail(res, 400, who.error);
    Object.assign(q, who);
  } else {
    if (b.customer_email !== undefined) q.customer_email = clean(b.customer_email, 200);
    if (b.customer_phone !== undefined) q.customer_phone = clean(b.customer_phone, 40);
  }
  if (b.lines !== undefined) { const built = buildLines(b.lines); if (built.error) return fail(res, 400, built.error); Object.assign(q, built); }
  if (b.issue_date !== undefined) { const d = asDay(b.issue_date); if (!d) return fail(res, 400, 'The issue date is not valid.'); q.issue_date = d; }
  if (b.valid_until !== undefined) { const d = asDay(b.valid_until); if (!d) return fail(res, 400, 'The valid-until date is not valid.'); q.valid_until = d; }
  if (q.valid_until < q.issue_date) return fail(res, 400, 'The quote cannot run out before it is issued.');
  if (b.notes !== undefined) q.notes = clean(b.notes, 2000);
  if (b.terms !== undefined) q.terms = clean(b.terms, 4000);
  // A new date brings an expired quote back.
  if (q.status === 'expired' && q.valid_until >= today()) q.status = 'sent';
  await q.save();
  res.json({ success: true, data: view(q) });
};

/** POST /quotes/:id/send { channel: 'email' | 'sms' | 'link' } — marks it sent and gives the customer their link. */
const sendQuote = async (req, res) => {
  if (!writer(req, res)) return;
  const q = await load(req, res); if (!q) return;
  if (!['draft', 'sent', 'expired'].includes(q.status)) return fail(res, 400, `This quote is ${q.status}.`);
  if (q.valid_until < today()) return fail(res, 400, 'This quote has run out. Give it a new valid-until date first.');
  const channel = ['email', 'sms', 'link'].includes(req.body.channel) ? req.body.channel : 'link';
  if (channel === 'email' && !q.customer_email) return fail(res, 400, 'Add the customer\'s email address first.');
  if (channel === 'sms' && !q.customer_phone) return fail(res, 400, 'Add the customer\'s phone number first.');

  if (!q.public_token) q.public_token = crypto.randomBytes(18).toString('base64url');
  q.status = 'sent';
  q.sent_at = new Date();
  await q.save();

  const tenant = await Tenant.findById(req.tenant_id).select('business_name').lean();
  const what = q.kind === 'proforma' ? 'proforma invoice' : 'quote';
  const link = linkFor(q);
  let delivery = { sent: true, channel: 'link' };
  if (channel === 'email') {
    const { sendEmail } = require('../services/emailService');
    delivery = await sendEmail({
      tenantId: req.tenant_id, to: q.customer_email, userId: req.user._id, source: 'quote',
      subject: `${tenant.business_name}: ${what} ${q.quote_number}`,
      body: [
        `<p>Dear ${escapeHtml(q.customer_name)},</p>`,
        `<p>Please find our ${what} <strong>${q.quote_number}</strong> for <strong>${money(q.total)}</strong>, valid until ${q.valid_until.toDateString()}.</p>`,
        `<p><a href="${link}">View, print or accept it here</a>.</p>`,
        `<p>Thank you,<br>${escapeHtml(tenant.business_name)}</p>`,
      ].join(''),
    });
  } else if (channel === 'sms') {
    const { sendSms } = require('../services/smsService');
    delivery = await sendSms({
      tenantId: req.tenant_id, to: q.customer_phone, userId: req.user._id, source: 'quote',
      body: `${tenant.business_name}: your ${what} ${q.quote_number} for ${money(q.total)} is ready. View or accept it: ${link}`,
    });
  }
  audit(req, 'SEND_QUOTE', 'sales', `Sent ${q.quote_number} to ${q.customer_name} by ${channel}`, { quote_id: String(q._id), delivered: !!delivery?.sent });
  res.json({ success: true, data: view(q), delivery: { channel, sent: !!delivery?.sent, reason: delivery?.reason || null } });
};

const escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** POST /quotes/:id/decision { decision: 'accepted' | 'declined', reason } — the customer answered in person or by phone. */
const recordDecision = async (req, res) => {
  if (!writer(req, res)) return;
  const q = await load(req, res); if (!q) return;
  const decision = req.body.decision;
  if (!['accepted', 'declined'].includes(decision)) return fail(res, 400, 'Say whether it was accepted or declined.');
  if (!['draft', 'sent', 'expired', 'accepted', 'declined'].includes(q.status)) return fail(res, 400, `This quote is ${q.status}.`);
  q.status = decision;
  q.decided_at = new Date();
  q.decided_by_name = req.user.name;
  q.decided_online = false;
  q.decline_reason = decision === 'declined' ? clean(req.body.reason, 1000) : '';
  await q.save();
  res.json({ success: true, data: view(q) });
};

/** POST /quotes/:id/convert { due_date } — an accepted (or sent) quote becomes a draft invoice. */
const convertQuote = async (req, res) => {
  if (!INVOICERS.includes(req.user.role)) return fail(res, 403, 'Only the owner, an accountant or sales staff can make invoices.');
  const q = await load(req, res); if (!q) return;
  if (q.status === 'converted') return fail(res, 400, 'This quote has already been turned into an invoice.');
  if (!['accepted', 'sent', 'draft'].includes(q.status)) return fail(res, 400, `A ${q.status} quote cannot become an invoice.`);
  const due = req.body.due_date ? asDay(req.body.due_date) : new Date(today().getTime() + 14 * DAY);
  if (!due) return fail(res, 400, 'The due date is not valid.');

  // Claim the quote first so two clicks cannot make two invoices.
  const claimed = await Quote.findOneAndUpdate(
    { _id: q._id, status: q.status, invoice_id: null },
    { $set: { status: 'converted', converted_at: new Date() } },
    { new: true },
  );
  if (!claimed) return fail(res, 409, 'This quote changed a moment ago. Refresh and try again.');

  try {
    // Numbered as the invoices screen numbers them.
    let invoice = null;
    for (let attempt = 0; attempt < 5 && !invoice; attempt++) {
      const count = await lastNumber(Invoice, req.tenant_id, 'invoice_number', 'INV-');
      try {
        invoice = await Invoice.create({
          tenant_id: req.tenant_id,
          branch_id: q.branch_id,
          invoice_number: `INV-${String(count + 1 + attempt).padStart(5, '0')}`,
          customer_id: q.customer_id, customer_name: q.customer_name, customer_email: q.customer_email || undefined,
          issue_date: today(), due_date: due,
          lines: q.lines.map((l) => ({ description: l.description, quantity: l.quantity, unit_price: l.unit_price, tax_rate: l.tax_rate, total: l.total })),
          subtotal: q.subtotal, tax_amount: q.tax_amount, total: q.total,
          amount_paid: 0, amount_due: q.total,
          status: 'draft',
          notes: [`From ${q.kind === 'proforma' ? 'proforma' : 'quote'} ${q.quote_number}.`, q.notes].filter(Boolean).join(' '),
          quote_id: q._id,
          created_by: req.user._id,
        });
      } catch (err) { if (err.code !== 11000) throw err; }
    }
    if (!invoice) throw new Error('Could not number the invoice.');
    claimed.invoice_id = invoice._id;
    await claimed.save();
    audit(req, 'CONVERT_QUOTE', 'sales', `Turned ${q.quote_number} into invoice ${invoice.invoice_number}`, { quote_id: String(q._id), invoice_id: String(invoice._id) });
    res.status(201).json({ success: true, data: { quote: view(claimed), invoice: { id: String(invoice._id), invoice_number: invoice.invoice_number, status: invoice.status, total: invoice.total } } });
  } catch (err) {
    await Quote.updateOne({ _id: q._id }, { $set: { status: q.status, converted_at: null } });
    throw err;
  }
};

/** POST /quotes/:id/duplicate — a fresh draft with the same customer and lines. */
const duplicateQuote = async (req, res) => {
  if (!writer(req, res)) return;
  const q = await load(req, res); if (!q) return;
  req.body = {
    kind: q.kind, customer_id: q.customer_id, customer_name: q.customer_name, customer_email: q.customer_email, customer_phone: q.customer_phone,
    lines: q.lines.map((l) => ({ ...l.toObject?.() ?? l })), notes: q.notes, terms: q.terms,
  };
  return createQuote(req, res);
};

/**
 * DELETE /quotes/:id — any quote that has not become an invoice. Once it has,
 * the invoice points back at it, so it stays as that invoice's record. A sent
 * quote's link stops working for the customer.
 */
const deleteQuote = async (req, res) => {
  if (!writer(req, res)) return;
  const q = await load(req, res); if (!q) return;
  if (q.status === 'converted' || q.invoice_id) return fail(res, 400, 'This quote became an invoice, so it is kept with that invoice. Void the invoice instead if the sale is off.');
  await q.deleteOne();
  res.json({ success: true });
};

// ── The customer's link ──────────────────────────────────────────────────────

async function byToken(token) {
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(String(token || ''))) return null;
  const q = await Quote.findOne({ public_token: token });
  if (q && q.status === 'sent' && q.valid_until < today()) { q.status = 'expired'; await q.save(); }
  return q;
}

function publicView(q, tenant) {
  return {
    quote_number: q.quote_number, kind: q.kind, status: q.status,
    customer_name: q.customer_name, issue_date: q.issue_date, valid_until: q.valid_until,
    lines: q.lines.map((l) => ({ description: l.description, quantity: l.quantity, unit_price: l.unit_price, tax_rate: l.tax_rate, total: l.total })),
    subtotal: q.subtotal, tax_amount: q.tax_amount, total: q.total, notes: q.notes, terms: q.terms,
    decided_at: q.decided_at, decided_by_name: q.decided_online ? q.decided_by_name : '',
    business: { name: tenant.business_name, logo: tenant.logo || null, phone: tenant.phone || '', email: tenant.email || '', address: tenant.address || '' },
  };
}

/** GET /quote-link/:token — the customer reads it. */
const publicQuote = async (req, res) => {
  const q = await byToken(req.params.token);
  if (!q || q.status === 'draft') return fail(res, 404, 'This link is not valid, or the quote has been withdrawn.');
  if (!q.viewed_at) { q.viewed_at = new Date(); await q.save(); }
  const tenant = await Tenant.findById(q.tenant_id).select('business_name logo phone email address').lean();
  res.json({ success: true, data: publicView(q, tenant) });
};

/** POST /quote-link/:token/respond { decision, name, reason } — the customer accepts or declines. */
const publicRespond = async (req, res) => {
  const q = await byToken(req.params.token);
  if (!q || q.status === 'draft') return fail(res, 404, 'This link is not valid, or the quote has been withdrawn.');
  if (q.status === 'expired') return fail(res, 400, 'This quote has run out. Please ask us for a new one.');
  if (q.status !== 'sent') return fail(res, 400, `This quote has already been ${q.status === 'converted' ? 'accepted' : q.status}.`);
  const decision = req.body.decision;
  if (!['accepted', 'declined'].includes(decision)) return fail(res, 400, 'Choose to accept or decline.');
  const name = clean(req.body.name, 120);
  if (!name) return fail(res, 400, 'Please type your name.');

  const done = await Quote.findOneAndUpdate(
    { _id: q._id, status: 'sent' },
    { $set: { status: decision, decided_at: new Date(), decided_by_name: name, decided_online: true, decline_reason: decision === 'declined' ? clean(req.body.reason, 1000) : '' } },
    { new: true },
  );
  if (!done) return fail(res, 409, 'This quote was just answered. Refresh the page.');

  const owners = await User.find({ tenant_id: q.tenant_id, role: 'business_owner', is_active: true }).select('_id').lean();
  notifyLater('quote_answered', {
    tenantId: q.tenant_id,
    users: [...new Set([String(q.created_by), ...owners.map((o) => String(o._id))].filter((x) => x && x !== 'undefined'))],
    title: `${q.quote_number} ${decision === 'accepted' ? 'accepted' : 'declined'} by ${q.customer_name}`,
    message: decision === 'accepted'
      ? `${name} accepted ${money(q.total)}. Turn it into an invoice when you are ready.`
      : `${name} declined it${done.decline_reason ? `: “${done.decline_reason.slice(0, 140)}”` : '.'}`,
    link: `/quotes?open=${q._id}`,
  });
  const tenant = await Tenant.findById(q.tenant_id).select('business_name logo phone email address').lean();
  res.json({ success: true, data: publicView(done, tenant) });
};

module.exports = {
  listQuotes, getQuote, createQuote, updateQuote, sendQuote, recordDecision, convertQuote, duplicateQuote, deleteQuote,
  publicQuote, publicRespond,
};

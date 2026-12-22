/**
 * Receivables: who owes the business, customer statements, payment reminders
 * and recurring invoices. The money itself still lives on invoices; nothing
 * here posts to the books except sending an invoice, which goes through the
 * same posting as the invoices screen.
 */
const { Invoice, Customer, CreditNote, RecurringInvoice, ReceivableSettings } = require('../models');
const svc = require('../services/receivablesService');
const { money } = require('../services/staffNotifyService');
const { resolveWriteBranchId } = require('../middleware/branchScope');
const audit = require('../utils/audit');

const VIEWERS = ['business_owner', 'accountant', 'branch_manager'];
const MANAGERS = ['business_owner', 'accountant'];
const DAY = 86400000;
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const isId = (v) => /^[a-f\d]{24}$/i.test(String(v || ''));
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const round2 = (n) => Math.round(n * 100) / 100;
const utcDay = (d) => { const x = new Date(d); return new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate())); };
const asDay = (v) => { if (!v) return null; const d = new Date(`${String(v).slice(0, 10)}T00:00:00Z`); return Number.isNaN(d.getTime()) ? null : d; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dayText = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const { holdsAny } = require('../config/customRolePolicy');

const may = (req, res, roles) => {
  if (roles.includes(req.user.role) || (req.user.role === 'custom' && holdsAny(req.permissions || [], ['/receivables']))) return true;
  fail(res, 403, 'Your role cannot do this.');
  return false;
};

const BUCKETS = [
  { key: 'current', label: 'Not yet due' },
  { key: 'd1_30', label: '1–30 days' },
  { key: 'd31_60', label: '31–60 days' },
  { key: 'd61_90', label: '61–90 days' },
  { key: 'd90', label: 'Over 90 days' },
];
const bucketOf = (days) => (days <= 0 ? 'current' : days <= 30 ? 'd1_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90');
const emptyBuckets = () => Object.fromEntries(BUCKETS.map((b) => [b.key, 0]));
const daysLate = (due, today) => Math.floor((today - utcDay(due)) / DAY);

/** Which invoices belong to "this customer": by record when there is one, else by name. */
function customerMatch(q) {
  if (isId(q.customer_id)) return { customer_id: q.customer_id };
  const name = clean(q.name, 200);
  if (name) return { customer_id: null, customer_name: name };
  return null;
}

// ── Who owes what ────────────────────────────────────────────────────────────

/** GET /receivables — open balances by customer, with ageing. */
const summary = async (req, res) => {
  if (!may(req, res, VIEWERS)) return;
  const today = utcDay(new Date());
  const open = await Invoice.find({ tenant_id: req.tenant_id, ...(req.branchFilter || {}), status: { $in: svc.OPEN }, amount_due: { $gt: 0.009 } })
    .select('customer_id customer_name invoice_number due_date amount_due total reminders_paused reminder_log').lean();

  const byCustomer = new Map();
  const totals = { due: 0, overdue: 0, invoices: open.length, ...emptyBuckets() };
  for (const inv of open) {
    const key = inv.customer_id ? String(inv.customer_id) : `name:${inv.customer_name.toLowerCase()}`;
    if (!byCustomer.has(key)) {
      byCustomer.set(key, { key, customer_id: inv.customer_id ? String(inv.customer_id) : null, name: inv.customer_name, invoices: 0, due: 0, overdue: 0, oldest_days: 0, last_reminded_at: null, ...emptyBuckets() });
    }
    const c = byCustomer.get(key);
    const late = daysLate(inv.due_date, today);
    const b = bucketOf(late);
    c.invoices += 1; c.due += inv.amount_due; c[b] += inv.amount_due;
    totals.due += inv.amount_due; totals[b] += inv.amount_due;
    if (late > 0) { c.overdue += inv.amount_due; totals.overdue += inv.amount_due; c.oldest_days = Math.max(c.oldest_days, late); }
    for (const r of inv.reminder_log || []) if (r.sent && (!c.last_reminded_at || r.at > c.last_reminded_at)) c.last_reminded_at = r.at;
  }

  const ids = [...byCustomer.values()].map((c) => c.customer_id).filter(Boolean);
  const people = await Customer.find({ _id: { $in: ids }, tenant_id: req.tenant_id }).select('name company email phone').lean();
  const contact = new Map(people.map((p) => [String(p._id), p]));
  const rows = [...byCustomer.values()].map((c) => {
    const p = c.customer_id && contact.get(c.customer_id);
    const out = { ...c, email: p?.email || '', phone: p?.phone || '' };
    for (const k of ['due', 'overdue', ...BUCKETS.map((b) => b.key)]) out[k] = round2(out[k]);
    return out;
  }).sort((a, b) => b.overdue - a.overdue || b.due - a.due);
  for (const k of ['due', 'overdue', ...BUCKETS.map((b) => b.key)]) totals[k] = round2(totals[k]);

  res.json({ success: true, data: { customers: rows, totals, buckets: BUCKETS } });
};

/** GET /receivables/invoices?customer_id|name — a customer's open invoices with their reminder history. */
const customerInvoices = async (req, res) => {
  if (!may(req, res, VIEWERS)) return;
  const match = customerMatch(req.query);
  if (!match) return fail(res, 400, 'Choose a customer.');
  const today = utcDay(new Date());
  const list = await Invoice.find({ tenant_id: req.tenant_id, ...(req.branchFilter || {}), ...match, status: { $in: svc.OPEN }, amount_due: { $gt: 0.009 } })
    .sort({ due_date: 1 }).select('invoice_number issue_date due_date total amount_due status reminders_paused reminder_log').lean();
  res.json({ success: true, data: list.map((i) => ({
    id: String(i._id), invoice_number: i.invoice_number, issue_date: i.issue_date, due_date: i.due_date, total: i.total, amount_due: i.amount_due,
    days_late: Math.max(0, daysLate(i.due_date, today)), reminders_paused: !!i.reminders_paused,
    reminders: (i.reminder_log || []).filter((r) => r.reason !== 'skipped').slice(-10).reverse(),
  })) });
};

// ── Statements ───────────────────────────────────────────────────────────────

/**
 * A customer's account over a period: what they owed at the start, every
 * invoice, payment and refund in between, and what they owe at the end.
 * The closing balance equals the amount still due on their invoices.
 */
async function buildStatement(req, query) {
  const match = customerMatch(query);
  if (!match) return { error: 'Choose a customer.' };
  const to = asDay(query.to) || utcDay(new Date());
  const from = asDay(query.from) || new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() - 2, 1));
  if (from > to) return { error: 'The start date is after the end date.' };
  const end = new Date(to.getTime() + DAY);   // the whole of the last day

  const invoices = await Invoice.find({ tenant_id: req.tenant_id, ...(req.branchFilter || {}), ...match, status: { $nin: ['draft', 'void'] }, issue_date: { $lt: end } })
    .select('invoice_number issue_date due_date total amount_due payments customer_name customer_email customer_id').lean();
  const credits = await CreditNote.find({ tenant_id: req.tenant_id, invoice_id: { $in: invoices.map((i) => i._id) }, status: 'applied', createdAt: { $lt: end } })
    .select('credit_note_number amount createdAt invoice_id reason').lean();
  const numberOf = new Map(invoices.map((i) => [String(i._id), i.invoice_number]));

  const moves = [];
  for (const inv of invoices) {
    moves.push({ date: inv.issue_date, type: 'invoice', ref: inv.invoice_number, description: `Invoice, due ${dayText(inv.due_date)}`, debit: inv.total, credit: 0 });
    for (const p of inv.payments || []) {
      if (new Date(p.date) < end) moves.push({ date: p.date, type: 'payment', ref: inv.invoice_number, description: `Payment${p.method ? ` (${String(p.method).replace('_', ' ')})` : ''}${p.reference ? ` ${p.reference}` : ''}`, debit: 0, credit: p.amount });
    }
  }
  // A credit note here gives money back, so the invoice is owed again.
  for (const cn of credits) moves.push({ date: cn.createdAt, type: 'refund', ref: cn.credit_note_number, description: `Refund on ${numberOf.get(String(cn.invoice_id))}`, debit: cn.amount, credit: 0 });
  moves.sort((a, b) => new Date(a.date) - new Date(b.date) || (a.type === 'invoice' ? -1 : 1));

  let opening = 0;
  const lines = [];
  let balance = 0;
  for (const m of moves) {
    if (new Date(m.date) < from) { opening += m.debit - m.credit; continue; }
    if (!lines.length) balance = opening;
    balance += m.debit - m.credit;
    lines.push({ ...m, debit: round2(m.debit), credit: round2(m.credit), balance: round2(balance) });
  }
  const closing = round2(lines.length ? balance : opening);

  const today = utcDay(new Date());
  const aging = emptyBuckets();
  const open = invoices.filter((i) => i.amount_due > 0.009).sort((a, b) => new Date(a.due_date) - new Date(b.due_date)).map((i) => {
    const late = daysLate(i.due_date, today);
    aging[bucketOf(late)] += i.amount_due;
    return { invoice_number: i.invoice_number, issue_date: i.issue_date, due_date: i.due_date, total: i.total, amount_due: round2(i.amount_due), days_late: Math.max(0, late) };
  });
  for (const k of Object.keys(aging)) aging[k] = round2(aging[k]);

  let customer = { name: invoices[0]?.customer_name || match.customer_name || '', email: invoices.find((i) => i.customer_email)?.customer_email || '', phone: '' };
  if (match.customer_id) {
    const c = await Customer.findOne({ _id: match.customer_id, tenant_id: req.tenant_id }).select('name company email phone address').lean();
    if (!c && !invoices.length) return { error: 'That customer was not found.', status: 404 };
    if (c) customer = { name: c.company || c.name, email: c.email || customer.email, phone: c.phone || '', address: c.address || '' };
  }
  const biz = await svc.businessOf(req.tenant_id);
  return {
    data: {
      customer, business: { name: biz.business_name, phone: biz.phone || '', email: biz.email || '', address: biz.address || '', logo: biz.logo || null },
      from, to, opening: round2(opening), lines, closing, aging, buckets: BUCKETS, open_invoices: open,
      outstanding: round2(open.reduce((s, i) => s + i.amount_due, 0)),
    },
  };
}

/** GET /receivables/statement?customer_id|name&from&to */
const statement = async (req, res) => {
  if (!may(req, res, VIEWERS)) return;
  const r = await buildStatement(req, req.query);
  if (r.error) return fail(res, r.status || 400, r.error);
  res.json({ success: true, data: r.data });
};

/** POST /receivables/statement/send { customer_id|name, from, to, channel: email|sms } */
const sendStatement = async (req, res) => {
  if (!may(req, res, VIEWERS)) return;
  const r = await buildStatement(req, req.body);
  if (r.error) return fail(res, r.status || 400, r.error);
  const st = r.data;
  const channel = req.body.channel === 'sms' ? 'sms' : 'email';
  const to = clean(req.body.to_address, 200) || (channel === 'sms' ? st.customer.phone : st.customer.email);
  if (!to) return fail(res, 400, channel === 'sms' ? 'This customer has no phone number. Add one to their record.' : 'This customer has no email address. Add one to their record.');

  let result;
  if (channel === 'sms') {
    const { sendSms } = require('../services/smsService');
    const overdue = st.open_invoices.filter((i) => i.days_late > 0).reduce((s, i) => s + i.amount_due, 0);
    result = await sendSms({
      tenantId: req.tenant_id, to, source: 'statement', userId: req.user._id,
      body: `${st.business.name}: your balance is ${money(st.closing)}${overdue > 0 ? `, of which ${money(overdue)} is overdue` : ''}. ${st.open_invoices.length} unpaid invoice${st.open_invoices.length === 1 ? '' : 's'}. ${st.business.phone ? `Questions? Call ${st.business.phone}.` : ''}`.trim(),
    });
  } else {
    const { sendEmail } = require('../services/emailService');
    const cell = 'padding:6px 8px;border-bottom:1px solid #eee;';
    const num = `${cell}text-align:right;white-space:nowrap;`;
    const rows = st.lines.map((l) => `<tr><td style="${cell}">${dayText(l.date)}</td><td style="${cell}">${esc(l.ref)}</td><td style="${cell}">${esc(l.description)}</td><td style="${num}">${l.debit ? money(l.debit) : ''}</td><td style="${num}">${l.credit ? money(l.credit) : ''}</td><td style="${num}">${money(l.balance)}</td></tr>`).join('');
    const body = [
      `<p>Dear ${esc(st.customer.name)},</p>`,
      `<p>Here is your statement from ${dayText(st.from)} to ${dayText(st.to)}. The balance is <strong>${money(st.closing)}</strong>.</p>`,
      `<table style="border-collapse:collapse;font-size:13px;width:100%"><thead><tr style="text-align:left;color:#666"><th style="${cell}">Date</th><th style="${cell}">Ref</th><th style="${cell}">Details</th><th style="${num}">Charged</th><th style="${num}">Paid</th><th style="${num}">Balance</th></tr></thead><tbody>`,
      `<tr><td style="${cell}" colspan="5">Balance brought forward</td><td style="${num}">${money(st.opening)}</td></tr>`,
      rows,
      `<tr><td style="${cell}font-weight:bold" colspan="5">Balance</td><td style="${num}font-weight:bold">${money(st.closing)}</td></tr></tbody></table>`,
      st.open_invoices.length ? `<p>Unpaid: ${st.open_invoices.map((i) => `${esc(i.invoice_number)} ${money(i.amount_due)}${i.days_late ? ` (${i.days_late} days late)` : ''}`).join('; ')}.</p>` : '<p>Nothing is outstanding. Thank you.</p>',
      clean(req.body.note, 1000) ? `<p style="white-space:pre-wrap">${esc(clean(req.body.note, 1000))}</p>` : '',
      `<p>Thank you,<br>${esc(st.business.name)}${st.business.phone ? `<br>${esc(st.business.phone)}` : ''}</p>`,
    ].join('');
    result = await sendEmail({ tenantId: req.tenant_id, to, subject: `Statement from ${st.business.name}: balance ${money(st.closing)}`, body, source: 'statement', userId: req.user._id });
  }
  audit(req, 'SEND_STATEMENT', 'accounting', `Sent a statement to ${st.customer.name} by ${channel}`, { delivered: !!result?.sent });
  if (!result?.sent) return fail(res, 502, `The statement could not be sent (${result?.reason || 'unknown reason'}). Check your ${channel === 'sms' ? 'SMS' : 'email'} settings.`);
  res.json({ success: true, data: { channel, to } });
};

// ── Reminders ────────────────────────────────────────────────────────────────

async function loadInvoice(req, res) {
  if (!isId(req.params.id)) { fail(res, 404, 'Invoice not found.'); return null; }
  const inv = await Invoice.findOne({ _id: req.params.id, tenant_id: req.tenant_id, ...(req.branchFilter || {}) });
  if (!inv) fail(res, 404, 'Invoice not found.');
  return inv;
}

/** POST /receivables/invoices/:id/remind { channel } — send a reminder now. */
const remindNow = async (req, res) => {
  if (!may(req, res, VIEWERS)) return;
  const inv = await loadInvoice(req, res); if (!inv) return;
  if (!svc.OPEN.includes(inv.status) || inv.amount_due <= 0.009) return fail(res, 400, 'Nothing is owed on this invoice.');
  const channel = req.body.channel === 'sms' ? 'sms' : 'email';
  const s = await svc.settingsFor(req.tenant_id);
  const late = utcDay(new Date()) > utcDay(inv.due_date);
  const r = await svc.messageCustomer(inv, { kind: late ? 'after' : 'before', channel, note: s.note, userId: req.user._id });
  inv.reminder_log.push({ step: 'manual', at: new Date(), channel, sent: r.sent, reason: r.reason || '', by_name: req.user.name });
  await inv.save();
  if (!r.sent) {
    const why = { no_email: 'The customer has no email address.', no_phone: 'The customer has no phone number.' }[r.reason] || `It could not be sent (${r.reason}). Check your ${channel === 'sms' ? 'SMS' : 'email'} settings.`;
    return fail(res, 400, why);
  }
  res.json({ success: true, data: { channel } });
};

/** PUT /receivables/invoices/:id/reminders { paused } — e.g. a customer on a payment plan. */
const pauseReminders = async (req, res) => {
  if (!may(req, res, VIEWERS)) return;
  const inv = await loadInvoice(req, res); if (!inv) return;
  inv.reminders_paused = !!req.body.paused;
  await inv.save();
  res.json({ success: true, data: { reminders_paused: inv.reminders_paused } });
};

/** GET /receivables/invoices/:id/link — the customer's link, to share by hand. */
const shareLink = async (req, res) => {
  if (!may(req, res, VIEWERS)) return;
  const inv = await loadInvoice(req, res); if (!inv) return;
  if (inv.status === 'draft' || inv.status === 'void') return fail(res, 400, `A ${inv.status} invoice cannot be shared.`);
  res.json({ success: true, data: { link: await svc.invoiceLink(inv) } });
};

/** GET /receivables/settings */
const getSettings = async (req, res) => {
  if (!may(req, res, VIEWERS)) return;
  res.json({ success: true, data: await svc.settingsFor(req.tenant_id) });
};

/** PUT /receivables/settings */
const putSettings = async (req, res) => {
  if (!may(req, res, MANAGERS)) return;
  const b = req.body;
  const set = { updated_by_name: req.user.name };
  if (b.reminders_on !== undefined) set.reminders_on = !!b.reminders_on;
  if (b.by_email !== undefined) set.by_email = !!b.by_email;
  if (b.by_sms !== undefined) set.by_sms = !!b.by_sms;
  if (b.before_days !== undefined) {
    const n = Number(b.before_days);
    if (!Number.isInteger(n) || n < 0 || n > 30) return fail(res, 400, 'Days before must be between 0 and 30.');
    set.before_days = n;
  }
  if (b.after_days !== undefined) {
    const list = (Array.isArray(b.after_days) ? b.after_days : String(b.after_days).split(','))
      .map((x) => Number(String(x).trim())).filter((x) => x !== 0);
    if (list.some((n) => !Number.isInteger(n) || n < 1 || n > 365)) return fail(res, 400, 'Days after the due date must be whole numbers from 1 to 365.');
    if (list.length > 8) return fail(res, 400, 'At most 8 reminders after the due date.');
    set.after_days = [...new Set(list)].sort((x, y) => x - y);
  }
  if (b.note !== undefined) set.note = clean(b.note, 600);
  const doc = await ReceivableSettings.findOneAndUpdate({ tenant_id: req.tenant_id }, { $set: set, $setOnInsert: { tenant_id: req.tenant_id } }, { new: true, upsert: true });
  if (!doc.by_email && !doc.by_sms && doc.reminders_on) {
    doc.reminders_on = false; await doc.save();
    return fail(res, 400, 'Choose email, text or both for reminders.');
  }
  audit(req, 'UPDATE_REMINDER_SETTINGS', 'accounting', `Customer reminders ${doc.reminders_on ? 'on' : 'off'}`, {});
  res.json({ success: true, data: doc });
};

// ── Recurring invoices ───────────────────────────────────────────────────────

function readProfile(b, existing) {
  const out = {};
  if (b.name !== undefined) out.name = clean(b.name, 120);
  if (b.lines !== undefined) {
    if (!Array.isArray(b.lines) || !b.lines.length) return { error: 'Add at least one line.' };
    if (b.lines.length > 100) return { error: 'At most 100 lines.' };
    const lines = [];
    for (const [i, l] of b.lines.entries()) {
      const description = clean(l.description, 500), quantity = Number(l.quantity), unit_price = Number(l.unit_price), tax_rate = Number(l.tax_rate || 0);
      if (!description) return { error: `Line ${i + 1} needs a description.` };
      if (!(quantity > 0)) return { error: `Line ${i + 1} needs a quantity above zero.` };
      if (!(unit_price >= 0)) return { error: `Line ${i + 1} needs a price.` };
      if (!(tax_rate >= 0 && tax_rate <= 100)) return { error: `Line ${i + 1} has a tax rate that is not between 0 and 100.` };
      const net = round2(quantity * unit_price);
      lines.push({ description, quantity, unit_price, tax_rate, total: round2(net * (1 + tax_rate / 100)) });
    }
    out.lines = lines;
    out.subtotal = round2(lines.reduce((s, l) => s + l.quantity * l.unit_price, 0));
    out.total = round2(lines.reduce((s, l) => s + l.total, 0));
    out.tax_amount = round2(out.total - out.subtotal);
  } else if (!existing) return { error: 'Add at least one line.' };
  if (b.frequency !== undefined) {
    if (!['weekly', 'monthly', 'quarterly', 'yearly'].includes(b.frequency)) return { error: 'Choose how often.' };
    out.frequency = b.frequency;
  }
  if (b.every !== undefined) {
    const n = Number(b.every);
    if (!Number.isInteger(n) || n < 1 || n > 12) return { error: '"Every" must be 1 to 12.' };
    out.every = n;
  }
  if (b.start_date !== undefined) {
    const d = asDay(b.start_date);
    if (!d) return { error: 'The start date is not valid.' };
    // Starting in the past would make every missed invoice at once.
    if (d < utcDay(new Date()) && (!existing || +d !== +utcDay(existing.start_date))) return { error: 'The first invoice date cannot be in the past.' };
    out.start_date = d;
  }
  else if (!existing) out.start_date = utcDay(new Date());
  if (b.end_date !== undefined) { if (b.end_date) { const d = asDay(b.end_date); if (!d) return { error: 'The end date is not valid.' }; out.end_date = d; } else out.end_date = null; }
  if (b.max_count !== undefined) {
    if (b.max_count === null || b.max_count === '') out.max_count = null;
    else { const n = Number(b.max_count); if (!Number.isInteger(n) || n < 1 || n > 1000) return { error: 'The number of invoices must be 1 to 1000.' }; out.max_count = n; }
  }
  if (b.due_days !== undefined) { const n = Number(b.due_days); if (!Number.isInteger(n) || n < 0 || n > 365) return { error: 'Payment terms must be 0 to 365 days.' }; out.due_days = n; }
  if (b.mode !== undefined) { if (!['draft', 'send'].includes(b.mode)) return { error: 'Choose draft or send.' }; out.mode = b.mode; }
  if (b.send_by !== undefined) { if (!['none', 'email', 'sms'].includes(b.send_by)) return { error: 'Choose how to tell the customer.' }; out.send_by = b.send_by; }
  if (b.notes !== undefined) out.notes = clean(b.notes, 2000);
  const start = out.start_date || existing?.start_date, end = out.end_date === undefined ? existing?.end_date : out.end_date;
  if (end && start && end < start) return { error: 'The schedule cannot end before it starts.' };
  return { out };
}

async function customerFields(req, b) {
  if (isId(b.customer_id)) {
    const c = await Customer.findOne({ _id: b.customer_id, tenant_id: req.tenant_id }).select('name company email phone').lean();
    if (!c) return { error: 'That customer was not found.' };
    return { customer_id: c._id, customer_name: clean(b.customer_name, 150) || c.company || c.name, customer_email: clean(b.customer_email ?? c.email, 200), customer_phone: clean(b.customer_phone ?? c.phone, 40) };
  }
  const name = clean(b.customer_name, 150);
  if (!name) return { error: 'Who is it for? Choose a customer or type a name.' };
  return { customer_id: null, customer_name: name, customer_email: clean(b.customer_email, 200), customer_phone: clean(b.customer_phone, 40) };
}

const profileView = (p) => {
  const o = typeof p.toJSON === 'function' ? p.toJSON() : p;
  return o;
};

/** GET /recurring-invoices */
const listRecurring = async (req, res) => {
  if (!may(req, res, VIEWERS)) return;
  const list = await RecurringInvoice.find({ tenant_id: req.tenant_id, ...(req.branchFilter || {}) }).sort({ status: 1, next_run: 1 }).lean();
  res.json({ success: true, data: list.map((p) => ({ ...p, id: String(p._id), _id: undefined, __v: undefined })) });
};

/** GET /recurring-invoices/:id — with the invoices it has made. */
const getRecurring = async (req, res) => {
  if (!may(req, res, VIEWERS)) return;
  if (!isId(req.params.id)) return fail(res, 404, 'Not found.');
  const p = await RecurringInvoice.findOne({ _id: req.params.id, tenant_id: req.tenant_id, ...(req.branchFilter || {}) });
  if (!p) return fail(res, 404, 'Not found.');
  const made = await Invoice.find({ tenant_id: req.tenant_id, recurring_id: p._id }).sort({ issue_date: -1 }).limit(50)
    .select('invoice_number issue_date due_date total amount_due status').lean();
  const upcoming = [];
  for (let n = p.count; upcoming.length < 3; n++) { const at = svc.nextAfter(p, n); if (!at) break; upcoming.push(at); }
  res.json({ success: true, data: { ...profileView(p), invoices: made.map((i) => ({ ...i, id: String(i._id), _id: undefined })), upcoming } });
};

/** POST /recurring-invoices */
const createRecurring = async (req, res) => {
  if (!may(req, res, MANAGERS)) return;
  const who = await customerFields(req, req.body); if (who.error) return fail(res, 400, who.error);
  const { out, error } = readProfile(req.body, null); if (error) return fail(res, 400, error);
  if (out.mode === 'send' && out.send_by === 'email' && !who.customer_email) return fail(res, 400, 'Add the customer\'s email address, or choose another way to tell them.');
  if (out.mode === 'send' && out.send_by === 'sms' && !who.customer_phone) return fail(res, 400, 'Add the customer\'s phone number, or choose another way to tell them.');
  const p = new RecurringInvoice({ tenant_id: req.tenant_id, branch_id: await resolveWriteBranchId(req), ...who, ...out, created_by: req.user._id, created_by_name: req.user.name });
  p.next_run = svc.nextAfter(p, 0);
  if (!p.next_run) return fail(res, 400, 'That schedule never makes an invoice.');
  await p.save();
  audit(req, 'CREATE_RECURRING_INVOICE', 'accounting', `Recurring invoice for ${p.customer_name}, ${money(p.total)} ${p.frequency}`, { id: String(p._id) });
  res.status(201).json({ success: true, data: profileView(p) });
  // One due today is made straight away rather than at the next pass.
  if (p.next_run <= new Date()) svc.runRecurring().catch(() => {});
};

/** PUT /recurring-invoices/:id — future invoices only; ones already made are left alone. */
const updateRecurring = async (req, res) => {
  if (!may(req, res, MANAGERS)) return;
  if (!isId(req.params.id)) return fail(res, 404, 'Not found.');
  const p = await RecurringInvoice.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!p) return fail(res, 404, 'Not found.');
  if (p.status === 'ended') return fail(res, 400, 'This schedule has ended. Make a new one.');
  if (req.body.customer_id !== undefined || req.body.customer_name !== undefined) {
    const who = await customerFields(req, req.body); if (who.error) return fail(res, 400, who.error);
    Object.assign(p, who);
  } else {
    if (req.body.customer_email !== undefined) p.customer_email = clean(req.body.customer_email, 200);
    if (req.body.customer_phone !== undefined) p.customer_phone = clean(req.body.customer_phone, 40);
  }
  const { out, error } = readProfile(req.body, p); if (error) return fail(res, 400, error);
  if (out.start_date && p.count > 0 && +out.start_date !== +p.start_date) return fail(res, 400, 'The start date cannot change once invoices have been made. End this schedule and start a new one.');
  Object.assign(p, out);
  if (p.mode === 'send' && p.send_by === 'email' && !p.customer_email) return fail(res, 400, 'Add the customer\'s email address, or choose another way to tell them.');
  if (p.mode === 'send' && p.send_by === 'sms' && !p.customer_phone) return fail(res, 400, 'Add the customer\'s phone number, or choose another way to tell them.');
  p.next_run = svc.nextAfter(p, p.count);
  if (!p.next_run) p.status = 'ended';
  await p.save();
  res.json({ success: true, data: profileView(p) });
};

/** POST /recurring-invoices/:id/status { status: active|paused|ended } */
const setRecurringStatus = async (req, res) => {
  if (!may(req, res, MANAGERS)) return;
  if (!isId(req.params.id)) return fail(res, 404, 'Not found.');
  const p = await RecurringInvoice.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!p) return fail(res, 404, 'Not found.');
  const want = req.body.status;
  if (!['active', 'paused', 'ended'].includes(want)) return fail(res, 400, 'Choose active, paused or ended.');
  if (p.status === 'ended') return fail(res, 400, 'This schedule has ended. Make a new one.');
  if (want === 'active') {
    // Resuming does not back-fill the invoices skipped while paused.
    const today = utcDay(new Date());
    let n = p.count;
    let at = svc.nextAfter(p, n);
    while (at && at < today) { n += 1; at = svc.nextAfter(p, n); }
    if (!at) return fail(res, 400, 'Nothing is left on this schedule.');
    p.count = n; p.next_run = at;
  }
  p.status = want;
  await p.save();
  res.json({ success: true, data: profileView(p) });
};

/** POST /recurring-invoices/:id/run — make the next invoice now, ahead of its date. */
const runNow = async (req, res) => {
  if (!may(req, res, MANAGERS)) return;
  if (!isId(req.params.id)) return fail(res, 404, 'Not found.');
  const p = await RecurringInvoice.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!p) return fail(res, 404, 'Not found.');
  if (p.status !== 'active' || !p.next_run) return fail(res, 400, `This schedule is ${p.status}.`);
  const after = svc.nextAfter(p, p.count + 1);
  const claimed = await RecurringInvoice.findOneAndUpdate(
    { _id: p._id, count: p.count, next_run: p.next_run },
    { $set: { next_run: after, status: after ? 'active' : 'ended', last_run_at: new Date() }, $inc: { count: 1 } }, { new: true },
  );
  if (!claimed) return fail(res, 409, 'It was just made. Refresh.');
  try {
    const { invoice, delivered } = await svc.makeFromProfile(p, utcDay(new Date()), req.user._id);
    claimed.last_invoice_id = invoice._id; claimed.last_error = delivered && !delivered.sent ? `Not delivered: ${delivered.reason}` : '';
    await claimed.save();
    res.status(201).json({ success: true, data: { invoice: { id: String(invoice._id), invoice_number: invoice.invoice_number, status: invoice.status, total: invoice.total }, delivered, profile: profileView(claimed) } });
  } catch (err) {
    await RecurringInvoice.updateOne({ _id: p._id }, { $set: { next_run: p.next_run, status: 'active' }, $inc: { count: -1 } });
    throw err;
  }
};

/** DELETE /recurring-invoices/:id — one that has made nothing; otherwise end it. */
const deleteRecurring = async (req, res) => {
  if (!may(req, res, MANAGERS)) return;
  if (!isId(req.params.id)) return fail(res, 404, 'Not found.');
  const p = await RecurringInvoice.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!p) return fail(res, 404, 'Not found.');
  if (p.count > 0) return fail(res, 400, 'This schedule has made invoices. End it instead, so the history stays.');
  await p.deleteOne();
  res.json({ success: true });
};

// ── The customer's invoice link ──────────────────────────────────────────────

/** GET /invoice-link/:token */
const publicInvoice = async (req, res) => {
  const token = String(req.params.token || '');
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token)) return fail(res, 404, 'This link is not valid.');
  const inv = await Invoice.findOne({ public_token: token }).lean();
  if (!inv || inv.status === 'draft') return fail(res, 404, 'This link is not valid.');
  const biz = await svc.businessOf(inv.tenant_id);
  const settings = await svc.settingsFor(inv.tenant_id);
  res.json({ success: true, data: {
    invoice_number: inv.invoice_number, status: ['sent', 'partially_paid'].includes(inv.status) && utcDay(inv.due_date) < utcDay(new Date()) && inv.amount_due > 0 ? 'overdue' : inv.status,
    customer_name: inv.customer_name, issue_date: inv.issue_date, due_date: inv.due_date,
    lines: (inv.lines || []).map((l) => ({ description: l.description, quantity: l.quantity, unit_price: l.unit_price, tax_rate: l.tax_rate || 0, total: l.total })),
    subtotal: inv.subtotal, tax_amount: inv.tax_amount, total: inv.total, amount_paid: inv.amount_paid, amount_due: inv.amount_due,
    payments: (inv.payments || []).map((p) => ({ date: p.date, amount: p.amount })),
    notes: inv.notes || '', how_to_pay: settings.note || '',
    business: { name: biz.business_name, logo: biz.logo || null, phone: biz.phone || '', email: biz.email || '', address: biz.address || '' },
  } });
};

module.exports = {
  summary, customerInvoices, statement, sendStatement, remindNow, pauseReminders, shareLink, getSettings, putSettings,
  listRecurring, getRecurring, createRecurring, updateRecurring, setRecurringStatus, runNow, deleteRecurring,
  publicInvoice, buildStatement,
};

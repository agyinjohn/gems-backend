/**
 * Money customers owe: payment reminders sent to them, invoices that repeat
 * on a schedule, and the pieces both share (numbering, posting a sent
 * invoice, the customer's private invoice link, reaching the customer).
 *
 * Reminders: each business chooses whether to remind, by email and/or text,
 * how many days before the due date, and on which days after it. Every step
 * is sent once per invoice; when several steps have passed together (the
 * reminders were just switched on, or the server was down) only the latest
 * is sent and the earlier ones are noted as skipped, so nobody gets three
 * texts in one morning.
 */
const crypto = require('crypto');
const lastNumber = require('../utils/lastNumber');
const { Invoice, Customer, Tenant, User, RecurringInvoice, ReceivableSettings } = require('../models');
const accounting = require('./accountingService');
const { notify, money } = require('./staffNotifyService');

const DAY = 86400000;
const SEND_HOUR = 8;          // reminders go out from 08:00 (UTC, which is Ghana time)
const OPEN = ['sent', 'partially_paid', 'overdue'];
const round2 = (n) => Math.round(n * 100) / 100;
const frontend = () => (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
const dayText = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const utcDay = (d) => { const x = new Date(d); return new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate())); };

// ── Shared ───────────────────────────────────────────────────────────────────

/** Create an invoice with the next number, taking the one after if two are made at once. */
async function createNumbered(fields) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const count = await lastNumber(Invoice, fields.tenant_id, 'invoice_number', 'INV-');
    try {
      return await Invoice.create({ ...fields, invoice_number: `INV-${String(count + 1 + attempt).padStart(5, '0')}` });
    } catch (err) {
      if (err.code !== 11000) throw err;
    }
  }
  throw new Error('Could not number the invoice.');
}

/** Send a draft invoice: it becomes money owed and is posted to the books. */
async function issueInvoice(inv, userId) {
  if (inv.status !== 'draft') throw Object.assign(new Error('Only draft invoices can be sent.'), { status: 400 });
  inv.status = 'sent';
  const entry = await accounting.postSaleEntry({
    tenantId: inv.tenant_id, amount: inv.total, cogsAmount: 0,
    taxAmount: inv.tax_amount, reference: inv.invoice_number,
    date: inv.issue_date, sourceId: inv._id, createdBy: userId, isCredit: true,
  });
  inv.journal_entry_id = entry._id;
  await inv.save();
  return inv;
}

/** The customer's private link to the invoice, made the first time it is needed. */
async function invoiceLink(inv) {
  let token = inv.public_token;
  if (!token) {
    const doc = await Invoice.findById(inv._id).select('+public_token').lean();
    token = doc?.public_token;
  }
  if (!token) {
    token = crypto.randomBytes(18).toString('base64url');
    const r = await Invoice.updateOne({ _id: inv._id, public_token: { $exists: false } }, { $set: { public_token: token } });
    if (!r.modifiedCount) token = (await Invoice.findById(inv._id).select('+public_token').lean()).public_token;
  }
  return `${frontend()}/i/${token}`;
}

/** Where to reach the customer on an invoice: what it carries, else their record. */
async function contactFor(inv) {
  let email = inv.customer_email || '';
  let phone = inv.customer_phone || '';
  if ((!email || !phone) && inv.customer_id) {
    const c = await Customer.findById(inv.customer_id).select('email phone').lean();
    email = email || c?.email || '';
    phone = phone || c?.phone || '';
  }
  return { email, phone };
}

const tenantCache = new Map();
async function businessOf(tenantId) {
  const hit = tenantCache.get(String(tenantId));
  if (hit && hit.at > Date.now() - 60000) return hit.t;
  const t = await Tenant.findById(tenantId).select('business_name phone email address logo').lean();
  tenantCache.set(String(tenantId), { t, at: Date.now() });
  return t;
}

/**
 * Tell the customer about an invoice: a new one, a reminder before it is due,
 * or one that is late. Returns { sent, channel, reason }.
 */
async function messageCustomer(inv, { kind, channel, note = '', userId = null }) {
  const biz = await businessOf(inv.tenant_id);
  const { email, phone } = await contactFor(inv);
  const link = await invoiceLink(inv);
  const due = dayText(inv.due_date);
  const late = Math.floor((utcDay(new Date()) - utcDay(inv.due_date)) / DAY);
  const owed = money(inv.amount_due);

  if (channel === 'sms') {
    if (!phone) return { sent: false, channel, reason: 'no_phone' };
    const { sendSms } = require('./smsService');
    const body = kind === 'new'
      ? `${biz.business_name}: invoice ${inv.invoice_number} for ${owed} is due ${due}. View it: ${link}`
      : kind === 'before'
        ? `${biz.business_name}: a reminder that invoice ${inv.invoice_number} (${owed}) is due ${due}. ${link}`
        : `${biz.business_name}: invoice ${inv.invoice_number} has ${owed} unpaid, due ${due}${late > 0 ? ` (${late} day${late === 1 ? '' : 's'} ago)` : ''}. Please pay or call us${biz.phone ? ` on ${biz.phone}` : ''}. ${link}`;
    const r = await sendSms({ tenantId: inv.tenant_id, to: phone, body, source: 'invoice_reminder', userId });
    return { sent: !!r?.sent, channel, reason: r?.sent ? '' : (r?.reason || 'not_sent') };
  }

  if (!email) return { sent: false, channel: 'email', reason: 'no_email' };
  const { sendEmail } = require('./emailService');
  const subject = kind === 'new'
    ? `Invoice ${inv.invoice_number} from ${biz.business_name}`
    : kind === 'before'
      ? `Reminder: invoice ${inv.invoice_number} is due ${due}`
      : `Invoice ${inv.invoice_number} is overdue`;
  const lead = kind === 'new'
    ? `Please find invoice <strong>${esc(inv.invoice_number)}</strong> for <strong>${owed}</strong>, due on ${due}.`
    : kind === 'before'
      ? `This is a friendly reminder that invoice <strong>${esc(inv.invoice_number)}</strong> for <strong>${owed}</strong> is due on ${due}.`
      : `Our records show <strong>${owed}</strong> still unpaid on invoice <strong>${esc(inv.invoice_number)}</strong>, which was due on ${due}${late > 0 ? ` (${late} day${late === 1 ? '' : 's'} ago)` : ''}. If you have already paid, thank you, and please let us know so we can match it.`;
  const body = [
    `<p>Dear ${esc(inv.customer_name)},</p>`,
    `<p>${lead}</p>`,
    `<p><a href="${link}">View the invoice</a></p>`,
    note ? `<p style="white-space:pre-wrap">${esc(note)}</p>` : '',
    `<p>Thank you,<br>${esc(biz.business_name)}${biz.phone ? `<br>${esc(biz.phone)}` : ''}</p>`,
  ].join('');
  const r = await sendEmail({ tenantId: inv.tenant_id, to: email, subject, body, source: 'invoice_reminder', userId });
  return { sent: !!r?.sent, channel: 'email', reason: r?.sent ? '' : (r?.reason || 'not_sent') };
}

// ── Reminders ────────────────────────────────────────────────────────────────

async function settingsFor(tenantId) {
  return (await ReceivableSettings.findOne({ tenant_id: tenantId }).lean())
    || { tenant_id: tenantId, reminders_on: false, by_email: true, by_sms: false, before_days: 3, after_days: [1, 7, 14, 30], note: '' };
}

/** The reminder steps for an invoice with their send times, earliest first. */
function stepsFor(inv, s) {
  const due = utcDay(inv.due_date).getTime() + SEND_HOUR * 3600000;
  const steps = [];
  if (s.before_days > 0) steps.push({ step: 'before', kind: 'before', at: new Date(due - s.before_days * DAY) });
  for (const d of [...new Set(s.after_days)].filter((n) => n > 0).sort((a, b) => a - b)) {
    steps.push({ step: `after:${d}`, kind: 'after', at: new Date(due + d * DAY) });
  }
  return steps;
}

/** One pass over every business with reminders switched on. */
async function runCustomerReminders(now = new Date()) {
  const businesses = await ReceivableSettings.find({ reminders_on: true }).lean();
  let sent = 0, skipped = 0;
  for (const s of businesses) {
    const channels = [s.by_email && 'email', s.by_sms && 'sms'].filter(Boolean);
    if (!channels.length) continue;
    const longest = Math.max(0, ...s.after_days);
    const invoices = await Invoice.find({
      tenant_id: s.tenant_id, status: { $in: OPEN }, amount_due: { $gt: 0.009 }, reminders_paused: { $ne: true },
      due_date: { $lte: new Date(now.getTime() + (s.before_days + 1) * DAY), $gte: new Date(now.getTime() - (longest + 60) * DAY) },   // past the last step: one last reminder, up to two months on
    });
    for (const inv of invoices) {
      const done = new Set((inv.reminder_log || []).map((r) => r.step));
      const passed = stepsFor(inv, s).filter((st) => st.at <= now && !done.has(st.step));
      if (!passed.length) continue;
      const latest = passed[passed.length - 1];
      // A 'before' reminder is pointless once the invoice is already due.
      if (latest.kind === 'before' && utcDay(now) > utcDay(inv.due_date)) { passed.forEach((p) => inv.reminder_log.push({ step: p.step, at: now, channel: '', sent: false, reason: 'skipped' })); await inv.save(); continue; }
      for (const p of passed.slice(0, -1)) { inv.reminder_log.push({ step: p.step, at: now, channel: '', sent: false, reason: 'skipped' }); skipped++; }
      for (const channel of channels) {
        const r = await messageCustomer(inv, { kind: latest.kind, channel, note: s.note }).catch((e) => ({ sent: false, channel, reason: e.message }));
        inv.reminder_log.push({ step: latest.step, at: now, channel, sent: r.sent, reason: r.reason || '' });
        if (r.sent) sent++;
      }
      await inv.save();
    }
  }
  return { sent, skipped };
}

// ── Recurring invoices ───────────────────────────────────────────────────────

const MONTHS = { monthly: 1, quarterly: 3, yearly: 12 };

/** The date of the n-th invoice (0 = the first), keeping the start's day of the month. */
function occurrence(profile, n) {
  const start = utcDay(profile.start_date);
  const every = profile.every || 1;
  if (profile.frequency === 'weekly') return new Date(start.getTime() + n * 7 * every * DAY);
  const months = MONTHS[profile.frequency] * every * n;
  const y = start.getUTCFullYear(), m = start.getUTCMonth() + months, d = start.getUTCDate();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, last)));
}

/** When the next invoice is due to be made, or null when the schedule is over. */
function nextAfter(profile, count) {
  if (profile.max_count && count >= profile.max_count) return null;
  const at = occurrence(profile, count);
  if (profile.end_date && at > utcDay(profile.end_date)) return null;
  return at;
}

/** Make one invoice from a profile, for the date given. */
async function makeFromProfile(p, date, actorId) {
  const inv = await createNumbered({
    tenant_id: p.tenant_id, branch_id: p.branch_id,
    customer_id: p.customer_id, customer_name: p.customer_name, customer_email: p.customer_email || undefined, customer_phone: p.customer_phone || undefined,
    issue_date: date, due_date: new Date(date.getTime() + (p.due_days || 0) * DAY),
    lines: p.lines.map((l) => ({ description: l.description, quantity: l.quantity, unit_price: l.unit_price, tax_rate: l.tax_rate, total: l.total })),
    subtotal: p.subtotal, tax_amount: p.tax_amount, total: p.total, amount_paid: 0, amount_due: p.total,
    status: 'draft', notes: p.notes || '', recurring_id: p._id, created_by: actorId || p.created_by,
    ...(p.project_id ? { project_id: p.project_id, work_value: p.subtotal } : {}),
  });
  let delivered = null;
  if (p.mode === 'send') {
    await issueInvoice(inv, actorId || p.created_by);
    if (p.send_by !== 'none') {
      delivered = await messageCustomer(inv, { kind: 'new', channel: p.send_by, userId: actorId }).catch((e) => ({ sent: false, reason: e.message }));
      inv.reminder_log.push({ step: 'new', at: new Date(), channel: p.send_by, sent: !!delivered.sent, reason: delivered.reason || '' });
      await inv.save();
    }
  }
  return { invoice: inv, delivered };
}

/**
 * Make every invoice that has fallen due. A profile is claimed by moving its
 * next_run forward before the invoice is made, so two runs at once cannot
 * make the same invoice twice. At most 24 per profile per run.
 */
async function runRecurring(now = new Date()) {
  const due = await RecurringInvoice.find({ status: 'active', next_run: { $ne: null, $lte: now } }).select('_id').lean();
  let made = 0;
  for (const { _id } of due) {
    for (let i = 0; i < 24; i++) {
      const p = await RecurringInvoice.findById(_id);
      if (!p || p.status !== 'active' || !p.next_run || p.next_run > now) break;
      const date = p.next_run;
      const after = nextAfter(p, p.count + 1);
      const claimed = await RecurringInvoice.findOneAndUpdate(
        { _id, next_run: date, count: p.count, status: 'active' },
        { $set: { next_run: after, status: after ? 'active' : 'ended', last_run_at: new Date() }, $inc: { count: 1 } },
        { new: true },
      );
      if (!claimed) break;
      try {
        const { invoice, delivered } = await makeFromProfile(p, date, null);
        await RecurringInvoice.updateOne({ _id }, { $set: { last_invoice_id: invoice._id, last_error: delivered && !delivered.sent ? `Not delivered: ${delivered.reason}` : '' } });
        made++;
        notify('recurring_invoice', {
          tenantId: p.tenant_id, users: [String(p.created_by)],
          title: p.mode === 'send' ? `Invoice ${invoice.invoice_number} sent to ${p.customer_name}` : `Invoice ${invoice.invoice_number} for ${p.customer_name} is ready to send`,
          message: `${p.name || 'Recurring invoice'}: ${money(p.total)}${p.mode === 'send' ? (delivered && !delivered.sent ? '. It could not be delivered to the customer; send them the link.' : '.') : '. Check it and send it from Accounting.'}`,
          link: '/receivables?tab=recurring',
        }).catch(() => {});
      } catch (err) {
        // Give the claim back so the invoice is tried again next time.
        await RecurringInvoice.updateOne({ _id }, { $set: { next_run: date, status: 'active', last_error: err.message }, $inc: { count: -1 } });
        console.error('[Recurring]', String(_id), err.message);
        break;
      }
    }
  }
  return { made };
}

const startReceivables = () => {
  if (process.env.NODE_ENV === 'test') return;
  const run = async () => {
    await runRecurring().catch((err) => console.error('[Recurring]', err.message));
    await runCustomerReminders().catch((err) => console.error('[Reminders]', err.message));
  };
  setTimeout(run, 2 * 60 * 1000);
  setInterval(run, 30 * 60 * 1000);
};

module.exports = {
  OPEN, createNumbered, issueInvoice, invoiceLink, contactFor, businessOf, messageCustomer,
  settingsFor, stepsFor, runCustomerReminders, occurrence, nextAfter, makeFromProfile, runRecurring, startReceivables,
};

const mongoose = require('mongoose');
const models = require('../models');

/**
 * Clearing a business's data, for the owner: all of one kind of record, either
 * for all time or for dates they pick.
 *
 * Records that posted to the books take their journal entries with them, so the
 * accounts, the reports and the business analysis stay in step with what is
 * left. Nothing is cleared inside a closed accounting period: those figures have
 * been signed off, so the period is reopened first.
 *
 * Clearing is for records of what happened (sales, bills, messages). It does
 * not touch set-up such as products, customers, staff or the chart of accounts,
 * and it does not change stock on hand: the goods were sold or received.
 */

const { JournalEntry, AccountingPeriod } = models;

// Each part: the table, the date that places a record in a period, an optional
// extra filter, and whether its records posted to the books.
const CATEGORIES = [
  {
    key: 'sales', label: 'Sales and orders',
    detail: 'Orders from the counter, the store and staff, till shifts and their payment records.',
    parts: [
      { model: 'Order', date: 'createdAt', filter: { source: { $ne: 'service_request' } }, books: true },
      { model: 'PaymentLog', date: 'createdAt', filter: { source: { $in: ['storefront', 'pos', 'internal_order'] } }, books: true },
      { model: 'PosShift', date: 'opened_at' },
    ],
  },
  {
    key: 'service_requests', label: 'Service requests',
    detail: 'Requests sent from the services page, with their quotes and payments.',
    parts: [{ model: 'Order', date: 'createdAt', filter: { source: 'service_request' }, books: true }],
  },
  {
    key: 'money_received', label: 'Payments recorded by hand',
    detail: 'Money taken outside the till or store and recorded on the Payments page.',
    parts: [{ model: 'PaymentLog', date: 'received_at', fallbackDate: 'createdAt', filter: { source: 'received' }, books: true }],
  },
  {
    key: 'invoices', label: 'Invoices, quotes and credit notes',
    detail: 'Customer invoices and their payments, quotes and credit notes. Repeating invoices go only when clearing all time.',
    parts: [
      { model: 'Invoice', date: 'issue_date', books: true },
      { model: 'CreditNote', date: 'createdAt', books: true },
      { model: 'Quote', date: 'issue_date' },
      { model: 'RecurringInvoice', allTimeOnly: true },
    ],
  },
  {
    key: 'expenses', label: 'Expenses and petty cash',
    detail: 'Expenses, expense requests and petty cash entries.',
    parts: [
      { model: 'Expense', date: 'expense_date', books: true },
      { model: 'ExpenseRequest', date: 'expense_date' },
      { model: 'PettyCashEntry', date: 'date', books: true },
    ],
  },
  {
    key: 'purchases', label: 'Purchases and supplier bills',
    detail: 'Purchase orders, supplier bills and their payments.',
    parts: [
      { model: 'PurchaseOrder', date: 'createdAt', books: true },
      { model: 'VendorBill', date: 'issue_date', books: true },
      { model: 'PaymentLog', date: 'createdAt', filter: { source: 'purchase_order' }, books: true },
    ],
  },
  {
    key: 'payroll', label: 'Payroll runs',
    detail: 'Payroll batches and payslips, with their payment records.',
    parts: [
      { model: 'PayrollBatch', date: 'createdAt', books: true },
      { model: 'PayrollRun', date: 'createdAt' },
      { model: 'PaymentLog', date: 'createdAt', filter: { source: 'payroll' }, books: true },
    ],
  },
  {
    key: 'journal', label: 'Manual journal entries',
    detail: 'Entries typed into the journal by hand. Entries made by sales, bills and other records go with those records.',
    parts: [{ model: 'JournalEntry', date: 'entry_date', filter: { source: 'manual', source_id: null }, books: true, isJournal: true }],
  },
  {
    key: 'stock_history', label: 'Stock movement history',
    detail: 'The log of stock going in and out. Stock on hand stays as it is.',
    parts: [{ model: 'StockMovement', date: 'createdAt' }],
  },
  {
    key: 'attendance', label: 'Attendance and leave',
    detail: 'Clock-ins and leave requests.',
    parts: [
      { model: 'Attendance', date: 'date' },
      { model: 'LeaveRequest', date: 'start_date' },
    ],
  },
  {
    key: 'crm', label: 'Leads and contact notes',
    detail: 'Sales leads and the notes of calls and visits. Customers stay.',
    parts: [
      { model: 'Lead', date: 'createdAt' },
      { model: 'ContactHistory', date: 'contact_date' },
    ],
  },
  {
    key: 'messages', label: 'Sent messages and notifications',
    detail: 'The log of texts and emails sent, and in-app notifications.',
    parts: [
      { model: 'SmsMessage', date: 'createdAt' },
      { model: 'EmailMessage', date: 'createdAt' },
      { model: 'Notification', date: 'createdAt' },
    ],
  },
];

const byKey = new Map(CATEGORIES.map((c) => [c.key, c]));
const touchesBooks = (c) => c.parts.some((p) => p.books);

/** The categories as the screen shows them. */
const listCategories = () => CATEGORIES.map(({ key, label, detail }) => ({ key, label, detail }));

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Reads the request's choice. Returns { keys, range } where range is null for
 * all time, or { from, to } covering whole days. Throws a message for the user.
 */
function readChoice(body = {}) {
  const keys = [...new Set(Array.isArray(body.categories) ? body.categories : [])];
  if (!keys.length) throw new Error('Choose what to clear.');
  const unknown = keys.filter((k) => !byKey.has(k));
  if (unknown.length) throw new Error(`Unknown data: ${unknown.join(', ')}.`);

  if (body.period === 'all') return { keys, range: null };
  if (body.period !== 'range') throw new Error('Choose all time or a period.');
  if (!DAY.test(body.from || '') || !DAY.test(body.to || '')) throw new Error('Choose the first and last day of the period.');
  const from = new Date(`${body.from}T00:00:00.000Z`);
  const to = new Date(`${body.to}T23:59:59.999Z`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new Error('Those dates are not valid.');
  if (from > to) throw new Error('The period ends before it starts.');
  return { keys, range: { from, to } };
}

const oid = (id) => new mongoose.Types.ObjectId(String(id));

function partFilter(tenantId, part, range) {
  const f = { tenant_id: oid(tenantId), ...(part.filter || {}) };
  if (!range) return f;
  const span = { $gte: range.from, $lte: range.to };
  if (part.fallbackDate) {
    return { ...f, $or: [{ [part.date]: span }, { [part.date]: null, [part.fallbackDate]: span }] };
  }
  return { ...f, [part.date]: span };
}

/** Parts that apply: an all-time-only part is skipped when a period is chosen. */
const partsFor = (category, range) => category.parts.filter((p) => !(range && p.allTimeOnly));

/** Closed accounting periods the choice would reach into, if it touches the books. */
async function closedPeriodsHit(tenantId, keys, range) {
  if (!keys.some((k) => touchesBooks(byKey.get(k)))) return [];
  const q = { tenant_id: oid(tenantId), status: 'closed' };
  if (range) Object.assign(q, { start_date: { $lte: range.to }, end_date: { $gte: range.from } });
  return AccountingPeriod.find(q).select('name start_date end_date').lean();
}

/** How many records each chosen category holds for the period. */
async function preview(tenantId, keys, range) {
  const counts = {};
  for (const key of keys) {
    let n = 0;
    for (const part of partsFor(byKey.get(key), range)) {
      n += await models[part.model].countDocuments(partFilter(tenantId, part, range));
    }
    counts[key] = n;
  }
  const closed = await closedPeriodsHit(tenantId, keys, range);
  return { counts, total: Object.values(counts).reduce((a, b) => a + b, 0), closed_periods: closed };
}

/**
 * Deletes the chosen records and the journal entries they made. Journal entries
 * go first: if the server stopped part-way, a record left without its entry is
 * safer than an entry left without its record.
 */
async function clear(tenantId, keys, range) {
  const tid = oid(tenantId);
  const counts = {};
  let journalEntries = 0;
  for (const key of keys) {
    let n = 0;
    for (const part of partsFor(byKey.get(key), range)) {
      const Model = models[part.model];
      const filter = partFilter(tenantId, part, range);
      if (part.books) {
        const ids = await Model.find(filter).distinct('_id');
        for (let i = 0; i < ids.length; i += 5000) {
          const chunk = ids.slice(i, i + 5000);
          // The entries these records made, then the reversal notes of those entries.
          const made = part.isJournal ? chunk : await JournalEntry.find({ tenant_id: tid, source_id: { $in: chunk } }).distinct('_id');
          if (made.length) {
            const rev = await JournalEntry.deleteMany({ tenant_id: tid, source: 'manual', source_id: { $in: made } });
            journalEntries += rev.deletedCount;
            if (!part.isJournal) journalEntries += (await JournalEntry.deleteMany({ tenant_id: tid, _id: { $in: made } })).deletedCount;
          }
          n += (await Model.deleteMany({ tenant_id: tid, _id: { $in: chunk } })).deletedCount;
        }
      } else {
        n += (await Model.deleteMany(filter)).deletedCount;
      }
    }
    counts[key] = n;
  }
  return { counts, total: Object.values(counts).reduce((a, b) => a + b, 0), journal_entries: journalEntries };
}

module.exports = { CATEGORIES, listCategories, readChoice, preview, clear, closedPeriodsHit, byKey };

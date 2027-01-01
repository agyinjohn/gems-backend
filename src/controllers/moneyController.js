/**
 * Recording money by hand, on the Payments page, on every plan.
 *
 *  - Money received: cash, MoMo, a transfer or a cheque taken outside the till
 *    and the online store (a service, a deposit). It is logged with the other
 *    payments and, when the business has a ledger, posted as income.
 *  - Expenses: the owner and accountant record them straight away. A branch
 *    manager's (or a custom role's) expense waits as an ExpenseRequest until
 *    the owner or accountant approves it; only then does it become an Expense,
 *    so every report that totals expenses counts approved ones only.
 *
 * Branch-bound users always record for, and see, their own branch.
 */
const { PaymentLog, Expense, ExpenseRequest, Account, Branch, Project, Job, Contract } = require('../models');
const accounting = require('../services/accountingService');
const { resolveWriteBranchId } = require('../middleware/branchScope');
const { notifyLater, money } = require('../services/staffNotifyService');

const RECORDERS = ['business_owner', 'accountant', 'branch_manager'];
const APPROVERS = ['business_owner', 'accountant'];
const { holdsRight } = require('../config/rights');

const METHODS = [
  { value: 'cash', label: 'Cash' },
  { value: 'mobile_money', label: 'Mobile money' },
  { value: 'bank_transfer', label: 'Bank transfer' },
  { value: 'card', label: 'Card' },
  { value: 'cheque', label: 'Cheque' },
];
const KINDS = [
  { value: 'service', label: 'Service or job', account_code: '4010' },
  { value: 'sale', label: 'Goods sold', account_code: '4001' },
  { value: 'deposit', label: 'Deposit or advance', account_code: '4900' },
  { value: 'other', label: 'Other income', account_code: '4900' },
];
const CATEGORIES = accounting.EXPENSE_CATEGORIES.filter((c) => !['cogs', 'depreciation', 'payroll'].includes(c.value));

const MAX_AMOUNT = 1e9;
const MAX_RECEIPT_CHARS = 3 * 1024 * 1024; // a data URL of roughly 2 MB
const RECEIPT_TYPES = /^(image\/(png|jpe?g|webp|gif|heic)|application\/pdf)$/;

const isApprover = (u) => APPROVERS.includes(u.role) || u.role === 'platform_admin';
const canRecord = (u) => isApprover(u) || RECORDERS.includes(u.role)
  || (u.role === 'custom' && u.custom_role_id?.is_active && holdsRight(u.custom_role_id.permissions || [], 'accounting', 'create'));

const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });

function parseAmount(v) {
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT) return null;
  return Math.round(n * 100) / 100;
}

/** 'YYYY-MM-DD' or ISO; not in the future (a day's grace for time zones); defaults to now. */
function parseWhen(v) {
  if (v === undefined || v === null || v === '') return new Date();
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T12:00:00Z` : v);
  if (Number.isNaN(+d)) return undefined;
  if (+d > Date.now() + 86400000) return undefined;
  return d;
}

function cleanReceipt(r) {
  if (!r) return null;
  if (typeof r !== 'object' || typeof r.file !== 'string' || !r.file.startsWith('data:')) return undefined;
  if (r.file.length > MAX_RECEIPT_CHARS) return undefined;
  const mime = String(r.mime_type || r.file.slice(5, r.file.indexOf(';')));
  if (!RECEIPT_TYPES.test(mime)) return undefined;
  return { file: r.file, mime_type: mime, name: String(r.name || 'receipt').slice(0, 120) };
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** The business has a ledger to post to (every business gets one at sign-up; old test data may not). */
const hasLedger = async (tenantId) => !!(await Account.exists({ tenant_id: tenantId, code: '1001' }));

async function branchNames(tenantId) {
  const rows = await Branch.find({ tenant_id: tenantId }).select('name').lean();
  return Object.fromEntries(rows.map((b) => [String(b._id), b.name]));
}

// ── options ─────────────────────────────────────────────────────────────────
exports.options = async (req, res) => {
  const record = canRecord(req.user);
  let pending = 0;
  if (record) {
    const q = { tenant_id: req.tenant_id, status: 'pending', ...(req.branchFilter || {}) };
    if (!isApprover(req.user)) q.created_by = req.user._id;
    pending = await ExpenseRequest.countDocuments(q);
  }
  res.json({
    success: true,
    data: {
      can_record: record,
      can_approve: isApprover(req.user),
      expenses_need_approval: record && !isApprover(req.user),
      branch_locked: !!req.user.branch_id,
      pending_expenses: pending,
      methods: METHODS,
      kinds: KINDS.map(({ value, label }) => ({ value, label })),
      categories: CATEGORIES.map(({ value, label }) => ({ value, label })),
    },
  });
};

// ── money received ──────────────────────────────────────────────────────────
exports.recordReceived = async (req, res) => {
  if (!canRecord(req.user)) return bad(res, 'You cannot record payments.', 403);
  const b = req.body || {};
  const amount = parseAmount(b.amount);
  if (amount === null) return bad(res, 'Enter an amount greater than zero.');
  const payer = str(b.payer_name, 120);
  if (!payer) return bad(res, 'Who paid? Enter their name.');
  const method = METHODS.some((m) => m.value === b.method) ? b.method : null;
  if (!method) return bad(res, 'Choose how they paid.');
  const kind = KINDS.find((k) => k.value === (b.kind || 'other'));
  if (!kind) return bad(res, 'Choose what the money is for.');
  const when = parseWhen(b.received_at);
  if (when === undefined) return bad(res, 'The date is not valid or is in the future.');

  const branchId = await resolveWriteBranchId(req);
  const description = str(b.description, 500);
  const reference = str(b.reference, 60) || `RCV-${Date.now().toString(36).toUpperCase()}`;
  const log = await PaymentLog.create({
    tenant_id: req.tenant_id,
    branch_id: branchId,
    source: 'received',
    reference,
    amount,
    method,
    status: 'success',
    kind: kind.value,
    payer_name: payer,
    payer_phone: str(b.payer_phone, 30) || undefined,
    description: description || `${kind.label} — paid by ${payer}`,
    received_at: when,
    recorded_by: req.user._id,
    recorded_by_name: req.user.name,
  });

  if (await hasLedger(req.tenant_id)) {
    try {
      const entry = await accounting.postJournalEntry({
        tenantId: req.tenant_id,
        description: `Money received — ${payer} (${reference})`,
        date: when,
        lines: [
          { accountCode: '1001', debit: amount, credit: 0, description: `Received from ${payer}` },
          { accountCode: kind.account_code, debit: 0, credit: amount, description: kind.label },
        ],
        source: 'receipt',
        sourceId: log._id,
        createdBy: req.user._id,
        reference: `RCV-${String(log._id).slice(-8).toUpperCase()}`,
      });
      log.journal_entry_id = entry._id;
      await log.save();
    } catch (err) {
      await PaymentLog.deleteOne({ _id: log._id });
      return bad(res, err.message || 'Could not post this payment to the books.');
    }
  }
  res.status(201).json({ success: true, data: log });
};

exports.voidReceived = async (req, res) => {
  if (!isApprover(req.user)) return bad(res, 'Only the owner or accountant can cancel a recorded payment.', 403);
  const log = await PaymentLog.findOne({ _id: req.params.id, tenant_id: req.tenant_id, ...(req.branchFilter || {}) });
  if (!log || log.source !== 'received') return bad(res, 'Payment not found.', 404);
  if (log.status === 'voided') return bad(res, 'This payment is already cancelled.');
  const reason = str(req.body?.reason, 300);
  if (!reason) return bad(res, 'Say why it is being cancelled.');
  try {
    await accounting.voidJournalEntriesBySource(req.tenant_id, 'receipt', log._id, req.user._id, `Payment cancelled: ${reason}`);
  } catch (err) {
    return bad(res, err.message || 'Could not reverse this payment in the books.');
  }
  log.status = 'voided';
  log.voided_at = new Date();
  log.voided_by = req.user._id;
  log.void_reason = reason;
  await log.save();
  res.json({ success: true, data: log });
};

/**
 * Correct a recorded payment. Who paid and the note change in place. When the
 * amount, what it was for or the date changes, the old ledger entry is voided
 * and a new one posted, so the books always match what the list shows.
 */
exports.updateReceived = async (req, res) => {
  if (!isApprover(req.user)) return bad(res, 'Only the owner or accountant can change a recorded payment.', 403);
  const log = await PaymentLog.findOne({ _id: req.params.id, tenant_id: req.tenant_id, ...(req.branchFilter || {}) });
  if (!log || log.source !== 'received') return bad(res, 'Payment not found.', 404);
  if (log.status === 'voided') return bad(res, 'A cancelled payment cannot be changed.');
  const b = req.body || {};

  const amount = b.amount !== undefined ? parseAmount(b.amount) : log.amount;
  if (amount === null) return bad(res, 'Enter an amount greater than zero.');
  const payer = b.payer_name !== undefined ? str(b.payer_name, 120) : log.payer_name;
  if (!payer) return bad(res, 'Who paid? Enter their name.');
  const method = b.method !== undefined ? (METHODS.some((m) => m.value === b.method) ? b.method : null) : log.method;
  if (!method) return bad(res, 'Choose how they paid.');
  const kind = KINDS.find((k) => k.value === (b.kind !== undefined ? b.kind : (log.kind || 'other')));
  if (!kind) return bad(res, 'Choose what the money is for.');
  const when = b.received_at !== undefined ? parseWhen(b.received_at) : (log.received_at || log.createdAt);
  if (when === undefined) return bad(res, 'The date is not valid or is in the future.');

  const rebook = amount !== log.amount || kind.value !== (log.kind || 'other')
    || new Date(when).getTime() !== new Date(log.received_at || log.createdAt).getTime();

  if (rebook && await hasLedger(req.tenant_id)) {
    try {
      await accounting.voidJournalEntriesBySource(req.tenant_id, 'receipt', log._id, req.user._id, 'Payment corrected');
      const entry = await accounting.postJournalEntry({
        tenantId: req.tenant_id,
        description: `Money received — ${payer} (${log.reference})`,
        date: when,
        lines: [
          { accountCode: '1001', debit: amount, credit: 0, description: `Received from ${payer}` },
          { accountCode: kind.account_code, debit: 0, credit: amount, description: kind.label },
        ],
        source: 'receipt',
        sourceId: log._id,
        createdBy: req.user._id,
        reference: `RCV-${String(log._id).slice(-8).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`,
      });
      log.journal_entry_id = entry._id;
    } catch (err) {
      return bad(res, err.message || 'Could not update this payment in the books.');
    }
  }

  log.amount = amount;
  log.payer_name = payer;
  if (b.payer_phone !== undefined) log.payer_phone = str(b.payer_phone, 30) || undefined;
  log.method = method;
  log.kind = kind.value;
  log.received_at = when;
  if (b.description !== undefined) log.description = str(b.description, 500) || `${kind.label} — paid by ${payer}`;
  await log.save();
  res.json({ success: true, message: 'Payment updated.', data: log });
};

// ── expenses ────────────────────────────────────────────────────────────────
// What an expense can be for: the work whose cost it adds to.
const WORK = {
  project: { field: 'project_id', model: () => Project, open: { status: { $nin: ['cancelled', 'closed'] } }, name: (d) => `${d.code ? `${d.code} · ` : ''}${d.name}`, select: 'code name status' },
  job: { field: 'job_id', model: () => Job, open: { status: { $ne: 'cancelled' } }, name: (d) => `${d.code ? `${d.code} · ` : ''}${d.title}`, select: 'code title status' },
  contract: { field: 'contract_id', model: () => Contract, open: { status: { $nin: ['terminated', 'cancelled'] } }, name: (d) => `${d.contract_number ? `${d.contract_number} · ` : ''}${d.title}`, select: 'contract_number title status' },
};

/** Reads { for_type, for_id } into the field to store, checking the work is this business's. */
async function readWork(tenantId, body) {
  const b = body || {};
  if (!b.for_type && !b.for_id) return {};
  const w = WORK[b.for_type];
  if (!w || !b.for_id || !/^[a-f0-9]{24}$/i.test(String(b.for_id))) return { error: 'Choose the project, job or contract this is for.' };
  const found = await w.model().exists({ _id: b.for_id, tenant_id: tenantId });
  if (!found) return { error: 'That project, job or contract was not found.' };
  return { [w.field]: found._id };
}

/** Names for the work that a list of expenses is for. */
async function workNames(rows) {
  const out = {};
  for (const [type, w] of Object.entries(WORK)) {
    const ids = [...new Set(rows.map((r) => r[w.field]).filter(Boolean).map(String))];
    if (!ids.length) continue;
    const docs = await w.model().find({ _id: { $in: ids } }).select(w.select).lean();
    for (const d of docs) out[String(d._id)] = { type, id: String(d._id), name: w.name(d) };
  }
  return out;
}
const workOf = (r, names) => {
  const id = r.project_id || r.job_id || r.contract_id;
  return id ? names[String(id)] || null : null;
};

/** Open projects, jobs and contracts to pick from when recording an expense. */
exports.expenseWork = async (req, res) => {
  if (!canRecord(req.user)) return bad(res, 'You cannot record expenses.', 403);
  const data = {};
  for (const [type, w] of Object.entries(WORK)) {
    const docs = await w.model().find({ tenant_id: req.tenant_id, ...w.open }).select(w.select).sort({ createdAt: -1 }).limit(300).lean();
    data[type] = docs.map((d) => ({ id: String(d._id), name: w.name(d) }));
  }
  res.json({ success: true, data });
};

/** The expenses booked against one job, contract or project, with their total. */
exports.expensesForWork = async (req, res) => {
  if (!canRecord(req.user)) return bad(res, 'You cannot see expenses.', 403);
  const w = WORK[req.params.type];
  if (!w) return bad(res, 'Unknown kind of work.', 404);
  if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return bad(res, 'Not found.', 404);
  const rows = await Expense.find({ tenant_id: req.tenant_id, [w.field]: req.params.id })
    .select('-receipt.file').populate('created_by', 'name').sort({ expense_date: -1 }).limit(500).lean();
  const waiting = await ExpenseRequest.find({ tenant_id: req.tenant_id, [w.field]: req.params.id, status: 'pending' }).select('-receipt.file').sort({ createdAt: -1 }).lean();
  const total = Math.round(rows.reduce((t, e) => t + e.amount, 0) * 100) / 100;
  res.json({
    success: true,
    data: {
      total,
      expenses: rows.map((e) => ({ id: String(e._id), title: e.title, category: e.category || 'other', amount: e.amount, method: e.method || null, date: e.expense_date, recorded_by: e.created_by?.name || '', has_receipt: !!e.receipt?.name })),
      pending: waiting.map((r) => ({ id: String(r._id), title: r.title, amount: r.amount, date: r.expense_date, recorded_by: r.created_by_name || '' })),
    },
  });
};

function readExpense(body) {
  const b = body || {};
  const title = str(b.title, 200);
  if (!title) return { error: 'What was the money spent on? Enter a short title.' };
  const amount = parseAmount(b.amount);
  if (amount === null) return { error: 'Enter an amount greater than zero.' };
  const category = CATEGORIES.find((c) => c.value === (b.category || 'other'));
  if (!category) return { error: 'Choose a category.' };
  const method = METHODS.some((m) => m.value === (b.method || 'cash')) ? (b.method || 'cash') : null;
  if (!method) return { error: 'Choose how it was paid.' };
  const when = parseWhen(b.expense_date);
  if (when === undefined) return { error: 'The date is not valid or is in the future.' };
  const receipt = cleanReceipt(b.receipt);
  if (receipt === undefined) return { error: 'The receipt must be a picture or PDF under 2 MB.' };
  return { title, amount, category: category.value, method, expense_date: when, receipt, description: str(b.description, 2000) };
}

/** Create the Expense and post it to the ledger; undo it if the ledger refuses. */
async function bookExpense(tenantId, branchId, fields, createdBy, approvedBy) {
  const expense = await Expense.create({
    tenant_id: tenantId,
    branch_id: branchId,
    title: fields.title,
    category: fields.category,
    amount: fields.amount,
    description: fields.description,
    expense_date: fields.expense_date,
    receipt: fields.receipt || null,
    method: fields.method,
    project_id: fields.project_id || undefined,
    job_id: fields.job_id || undefined,
    contract_id: fields.contract_id || undefined,
    created_by: createdBy,
    approved_by: approvedBy || undefined,
  });
  if (await hasLedger(tenantId)) {
    try {
      const code = (CATEGORIES.find((c) => c.value === fields.category) || {}).account_code || '5900';
      const entry = await accounting.postExpenseEntry({
        tenantId,
        amount: fields.amount,
        accountCode: code,
        reference: `${String(expense._id)}-${Date.now()}`,
        date: fields.expense_date,
        sourceId: expense._id,
        createdBy: approvedBy || createdBy,
      });
      expense.journal_entry_id = entry._id;
      await expense.save();
    } catch (err) {
      await Expense.deleteOne({ _id: expense._id });
      throw err;
    }
  }
  return expense;
}

exports.recordExpense = async (req, res) => {
  if (!canRecord(req.user)) return bad(res, 'You cannot record expenses.', 403);
  const fields = readExpense(req.body);
  if (fields.error) return bad(res, fields.error);
  const work = await readWork(req.tenant_id, req.body);
  if (work.error) return bad(res, work.error);
  Object.assign(fields, work);
  const branchId = await resolveWriteBranchId(req);

  if (isApprover(req.user)) {
    try {
      const expense = await bookExpense(req.tenant_id, branchId, fields, req.user._id, req.user._id);
      return res.status(201).json({ success: true, data: { status: 'approved', expense } });
    } catch (err) {
      return bad(res, err.message || 'Could not post this expense to the books.');
    }
  }

  const request = await ExpenseRequest.create({
    tenant_id: req.tenant_id,
    branch_id: branchId,
    ...fields,
    status: 'pending',
    created_by: req.user._id,
    created_by_name: req.user.name,
  });
  notifyLater('expense_pending', {
    tenantId: req.tenant_id,
    branchId,
    actor: req.user,
    title: `${req.user.name} recorded an expense to approve: ${money(fields.amount)}`,
    message: fields.title,
    link: '/payment-logs?view=expenses',
  });
  res.status(201).json({ success: true, data: { status: 'pending', request } });
};

const requestView = (r, names) => ({
  id: String(r._id),
  kind: 'request',
  status: r.status,
  title: r.title,
  category: r.category,
  amount: r.amount,
  method: r.method,
  description: r.description || '',
  date: r.expense_date,
  has_receipt: !!r.receipt?.name,
  branch_id: r.branch_id ? String(r.branch_id) : null,
  branch_name: r.branch_id ? names[String(r.branch_id)] || null : null,
  recorded_by: r.created_by_name || '',
  reviewed_by: r.reviewed_by_name || '',
  review_note: r.review_note || '',
  created_at: r.createdAt,
});

/**
 * Expenses for the Payments page: the waiting ones first, then booked
 * expenses (and recent rejections for whoever recorded them) for the range.
 */
exports.listExpenses = async (req, res) => {
  if (!canRecord(req.user)) return bad(res, 'You cannot see expenses.', 403);
  const bf = req.branchFilter || {};
  const approver = isApprover(req.user);
  const mineOnly = approver ? {} : { created_by: req.user._id };
  // Up to the end of today: a date picked on the form is stored at midday, so
  // "now" would hide this morning's expenses until noon.
  const endOfToday = new Date(); endOfToday.setUTCHours(23, 59, 59, 999);
  const to = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : endOfToday;
  const from = req.query.from ? new Date(`${req.query.from}T00:00:00Z`) : new Date(+to - 30 * 86400000);
  if (Number.isNaN(+from) || Number.isNaN(+to)) return bad(res, 'Dates are not valid.');

  const names = await branchNames(req.tenant_id);
  const [pending, decided, expenses] = await Promise.all([
    ExpenseRequest.find({ tenant_id: req.tenant_id, status: 'pending', ...bf, ...mineOnly }).select('-receipt.file').sort({ createdAt: -1 }).limit(200).lean(),
    ExpenseRequest.find({ tenant_id: req.tenant_id, status: 'rejected', ...bf, ...mineOnly, reviewed_at: { $gte: from, $lte: to } }).select('-receipt.file').sort({ reviewed_at: -1 }).limit(100).lean(),
    Expense.find({ tenant_id: req.tenant_id, ...bf, expense_date: { $gte: from, $lte: to } })
      .select('-receipt.file').populate('created_by', 'name').sort({ expense_date: -1 }).limit(500).lean(),
  ]);
  const work = await workNames([...pending, ...decided, ...expenses]);
  const booked = expenses.map((e) => ({
    for: workOf(e, work),
    id: String(e._id),
    kind: 'expense',
    status: 'approved',
    title: e.title,
    category: e.category || 'other',
    amount: e.amount,
    method: e.method || null,
    description: e.description || '',
    date: e.expense_date,
    has_receipt: !!e.receipt?.name,
    branch_id: e.branch_id ? String(e.branch_id) : null,
    branch_name: e.branch_id ? names[String(e.branch_id)] || null : null,
    recorded_by: e.created_by?.name || '',
    created_at: e.createdAt,
  }));
  const total = Math.round(booked.reduce((s, e) => s + e.amount, 0) * 100) / 100;
  const byCategory = {};
  for (const e of booked) byCategory[e.category] = (byCategory[e.category] || 0) + e.amount;
  res.json({
    success: true,
    data: {
      from, to,
      pending: pending.map((r) => ({ ...requestView(r, names), for: workOf(r, work) })),
      rejected: decided.map((r) => ({ ...requestView(r, names), for: workOf(r, work) })),
      expenses: booked,
      total,
      pending_total: Math.round(pending.reduce((s, r) => s + r.amount, 0) * 100) / 100,
      by_category: Object.entries(byCategory).map(([category, amount]) => ({ category, amount: Math.round(amount * 100) / 100 })).sort((a, b) => b.amount - a.amount),
    },
  });
};

/** The receipt file, fetched on its own so lists stay small. */
exports.receipt = async (req, res) => {
  if (!canRecord(req.user)) return bad(res, 'You cannot see expenses.', 403);
  const bf = req.branchFilter || {};
  const Model = req.params.kind === 'request' ? ExpenseRequest : req.params.kind === 'expense' ? Expense : null;
  if (!Model) return bad(res, 'Not found.', 404);
  const q = { _id: req.params.id, tenant_id: req.tenant_id, ...bf };
  if (Model === ExpenseRequest && !isApprover(req.user)) q.created_by = req.user._id;
  const doc = await Model.findOne(q).select('receipt').lean().catch(() => null);
  if (!doc?.receipt?.file) return bad(res, 'No receipt.', 404);
  res.json({ success: true, data: doc.receipt });
};

async function pendingRequest(req, res) {
  if (!isApprover(req.user)) { bad(res, 'Only the owner or accountant can approve expenses.', 403); return null; }
  const r = await ExpenseRequest.findOne({ _id: req.params.id, tenant_id: req.tenant_id, ...(req.branchFilter || {}) }).catch(() => null);
  if (!r) { bad(res, 'Expense not found.', 404); return null; }
  if (r.status !== 'pending') { bad(res, `This expense was already ${r.status}.`, 409); return null; }
  return r;
}

exports.approveExpense = async (req, res) => {
  const r = await pendingRequest(req, res);
  if (!r) return;
  // Claim it first so two approvers clicking at once can't book it twice.
  const claimed = await ExpenseRequest.findOneAndUpdate(
    { _id: r._id, status: 'pending' },
    { status: 'approved', reviewed_by: req.user._id, reviewed_by_name: req.user.name, reviewed_at: new Date(), review_note: str(req.body?.note, 500) },
    { new: true },
  );
  if (!claimed) return bad(res, 'This expense was already decided.', 409);
  let expense;
  try {
    expense = await bookExpense(r.tenant_id, r.branch_id, r.toObject(), r.created_by, req.user._id);
  } catch (err) {
    await ExpenseRequest.updateOne({ _id: r._id }, { status: 'pending', $unset: { reviewed_by: 1, reviewed_by_name: 1, reviewed_at: 1, review_note: 1 } });
    return bad(res, err.message || 'Could not post this expense to the books.');
  }
  claimed.expense_id = expense._id;
  await claimed.save();
  notifyLater('expense_decided', {
    tenantId: req.tenant_id,
    users: [r.created_by],
    actor: req.user,
    title: `Expense approved: ${r.title} (${money(r.amount)})`,
    message: `${req.user.name} approved it.${claimed.review_note ? ` “${claimed.review_note}”` : ''}`,
    link: '/payment-logs?view=expenses',
  });
  res.json({ success: true, data: { request: claimed, expense } });
};

exports.rejectExpense = async (req, res) => {
  const r = await pendingRequest(req, res);
  if (!r) return;
  const note = str(req.body?.note, 500);
  if (!note) return bad(res, 'Say why, so the person who recorded it knows.');
  const claimed = await ExpenseRequest.findOneAndUpdate(
    { _id: r._id, status: 'pending' },
    { status: 'rejected', reviewed_by: req.user._id, reviewed_by_name: req.user.name, reviewed_at: new Date(), review_note: note },
    { new: true },
  );
  if (!claimed) return bad(res, 'This expense was already decided.', 409);
  notifyLater('expense_decided', {
    tenantId: req.tenant_id,
    users: [r.created_by],
    actor: req.user,
    title: `Expense not approved: ${r.title} (${money(r.amount)})`,
    message: `${req.user.name}: “${note}”`,
    link: '/payment-logs?view=expenses',
  });
  res.json({ success: true, data: claimed });
};

/** The recorder can withdraw their own expense while it is still waiting. */
exports.withdrawExpense = async (req, res) => {
  const r = await ExpenseRequest.findOneAndDelete({ _id: req.params.id, tenant_id: req.tenant_id, created_by: req.user._id, status: 'pending' }).catch(() => null);
  if (!r) return bad(res, 'Expense not found, or already decided.', 404);
  res.json({ success: true });
};

exports._test = { canRecord, isApprover, parseAmount, parseWhen, cleanReceipt };

// Shared with petty cash, which records expenses the same way.
exports.helpers = { parseAmount, parseWhen, cleanReceipt, CATEGORIES, str };

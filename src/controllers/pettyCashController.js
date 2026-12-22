/**
 * Petty cash: a box of cash for small spending, kept at a set float.
 *
 *  - Top up: cash drawn from the bank into the box (Dr 1005 Petty Cash, Cr 1001).
 *  - Spend: paid out of the box, booked as an expense like any other so
 *    reports count it (Dr the expense account, Cr 1005).
 *  - Count: the cash in the box is counted; a difference is posted as a loss
 *    or a gain and the box is set to what was counted.
 *  - Return: cash put back into the bank (Dr 1001, Cr 1005).
 *
 * The owner and accountant run every box. A box's custodian, and the manager of
 * its branch, can spend from it and count it. Without a chart of accounts the
 * box still keeps its own record; nothing is posted.
 */
const mongoose = require('mongoose');
const { PettyCashBox, PettyCashEntry, Expense, Account, User, Branch } = require('../models');
const accounting = require('../services/accountingService');
const { notifyLater, money } = require('../services/staffNotifyService');
const { helpers } = require('./moneyController');
const audit = require('../utils/audit');

const { parseAmount, parseWhen, cleanReceipt, CATEGORIES, str } = helpers;
const MANAGERS = ['business_owner', 'accountant'];
const PETTY = '1005';
const round2 = (n) => Math.round(n * 100) / 100;
const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });
const isManager = (u) => MANAGERS.includes(u.role);

/** May this person spend from and count this box? */
function canUse(user, box) {
  if (isManager(user)) return true;
  if (box.custodian_id && String(box.custodian_id) === String(user._id)) return true;
  return user.role === 'branch_manager' && box.branch_id && String(box.branch_id) === String(user.branch_id);
}

async function hasLedger(tenantId) {
  return !!(await Account.exists({ tenant_id: tenantId, code: '1001' }));
}

/** Make the Petty Cash account when the business keeps books and does not have one. */
async function ensurePettyAccount(tenantId) {
  if (!(await hasLedger(tenantId))) return false;
  if (await Account.exists({ tenant_id: tenantId, code: PETTY })) return true;
  const parent = await Account.findOne({ tenant_id: tenantId, code: '1100' }).select('_id').lean();
  await Account.updateOne(
    { tenant_id: tenantId, code: PETTY },
    { $setOnInsert: { tenant_id: tenantId, code: PETTY, name: 'Petty Cash', type: 'asset', level: 3, is_group: false, parent_id: parent?._id || null, description: 'Cash kept in petty cash boxes' } },
    { upsert: true },
  );
  return true;
}

async function findBox(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) { bad(res, 'Petty cash box not found.', 404); return null; }
  const box = await PettyCashBox.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!box || !canUse(req.user, box)) { bad(res, 'Petty cash box not found.', 404); return null; }
  return box;
}

/** Move the balance, refusing to take out more than is there. Returns the box after, or null. */
async function move(box, change) {
  const filter = { _id: box._id, is_active: true };
  if (change < 0) filter.balance = { $gte: round2(-change) - 0.001 };
  return PettyCashBox.findOneAndUpdate(filter, { $inc: { balance: round2(change) } }, { new: true });
}
const undoMove = (box, change) => PettyCashBox.updateOne({ _id: box._id }, { $inc: { balance: round2(-change) } });

const entryView = (e) => {
  const o = e.toJSON ? e.toJSON() : e;
  const has = !!(o.receipt && (o.receipt.file || o.receipt.name));
  return { ...o, receipt: undefined, has_receipt: has, receipt_name: has ? o.receipt.name : '' };
};

async function boxView(box, user) {
  const o = box.toJSON ? box.toJSON() : box;
  const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  const [spent] = await PettyCashEntry.aggregate([
    { $match: { box_id: box._id, kind: 'spend', voided: false, date: { $gte: monthStart } } },
    { $group: { _id: null, total: { $sum: '$amount' }, n: { $sum: 1 } } },
  ]);
  return {
    ...o,
    spent_this_month: round2(spent?.total || 0), spends_this_month: spent?.n || 0,
    top_up_needed: Math.max(0, round2((o.float || 0) - (o.balance || 0))),
    low: o.float > 0 && o.balance < o.float * 0.25,
    can_manage: isManager(user),
  };
}

// ── Boxes ────────────────────────────────────────────────────────────────────

exports.list = async (req, res) => {
  const filter = { tenant_id: req.tenant_id };
  if (req.query.all !== 'true') filter.is_active = true;
  if (!isManager(req.user)) {
    filter.$or = [{ custodian_id: req.user._id }];
    if (req.user.role === 'branch_manager' && req.user.branch_id) filter.$or.push({ branch_id: req.user.branch_id });
  } else if (req.branchFilter?.branch_id) {
    filter.branch_id = req.branchFilter.branch_id;
  }
  const boxes = await PettyCashBox.find(filter).sort({ is_active: -1, name: 1 });
  const branches = await Branch.find({ tenant_id: req.tenant_id }).select('name').lean();
  const names = new Map(branches.map((b) => [String(b._id), b.name]));
  const data = await Promise.all(boxes.map(async (b) => ({ ...(await boxView(b, req.user)), branch_name: names.get(String(b.branch_id)) || '' })));
  res.json({ success: true, data: { boxes: data, can_manage: isManager(req.user), categories: CATEGORIES.map(({ value, label }) => ({ value, label })), books: await hasLedger(req.tenant_id) } });
};

async function readBox(req, body) {
  const name = str(body.name, 120);
  if (!name) return { error: 'Give the box a name, like "Main shop petty cash".' };
  const float = body.float === '' || body.float === undefined ? 0 : parseAmount(body.float);
  if (float === null) return { error: 'The float must be an amount greater than zero.' };
  const limit = body.spend_limit === '' || body.spend_limit === undefined || Number(body.spend_limit) === 0 ? 0 : parseAmount(body.spend_limit);
  if (limit === null) return { error: 'The spending limit must be an amount, or empty for none.' };
  let custodian = null;
  if (body.custodian_id) {
    if (!mongoose.isValidObjectId(body.custodian_id)) return { error: 'That person was not found.' };
    custodian = await User.findOne({ _id: body.custodian_id, tenant_id: req.tenant_id, is_active: { $ne: false } }).select('name').lean();
    if (!custodian) return { error: 'That person was not found.' };
  }
  let branchId = null;
  if (body.branch_id) {
    if (!mongoose.isValidObjectId(body.branch_id) || !(await Branch.exists({ _id: body.branch_id, tenant_id: req.tenant_id }))) return { error: 'That branch was not found.' };
    branchId = body.branch_id;
  }
  return { name, float, spend_limit: limit, custodian_id: custodian?._id || null, custodian_name: custodian?.name || '', branch_id: branchId };
}

exports.create = async (req, res) => {
  if (!isManager(req.user)) return bad(res, 'Only the owner or accountant can set up petty cash.', 403);
  const f = await readBox(req, req.body || {});
  if (f.error) return bad(res, f.error);
  await ensurePettyAccount(req.tenant_id);
  const box = await PettyCashBox.create({ ...f, tenant_id: req.tenant_id, created_by: req.user._id });
  audit(req, 'CREATE', 'petty_cash', `Set up petty cash "${box.name}" with a float of ${money(box.float)}`);
  res.status(201).json({ success: true, data: await boxView(box, req.user) });
};

exports.update = async (req, res) => {
  if (!isManager(req.user)) return bad(res, 'Only the owner or accountant can change petty cash.', 403);
  const box = await findBox(req, res); if (!box) return;
  if (req.body?.is_active === false || req.body?.is_active === true) {
    if (req.body.is_active === false && Math.abs(box.balance) > 0.004) return bad(res, `There is still ${money(box.balance)} in this box. Return it to the bank or spend it before closing the box.`);
    box.is_active = req.body.is_active;
  } else {
    const f = await readBox(req, req.body || {});
    if (f.error) return bad(res, f.error);
    Object.assign(box, f);
  }
  await box.save();
  res.json({ success: true, data: await boxView(box, req.user) });
};

exports.entries = async (req, res) => {
  const box = await findBox(req, res); if (!box) return;
  const q = { box_id: box._id };
  const from = req.query.from ? parseWhen(req.query.from) : null;
  const to = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : null;
  if (from || (to && !Number.isNaN(+to))) q.date = { ...(from ? { $gte: new Date(`${req.query.from}T00:00:00Z`) } : {}), ...(to && !Number.isNaN(+to) ? { $lte: to } : {}) };
  const limit = Math.min(500, parseInt(req.query.limit, 10) || 200);
  const list = await PettyCashEntry.find(q).select('-receipt.file').sort({ date: -1, createdAt: -1 }).limit(limit);
  res.json({ success: true, data: { box: await boxView(box, req.user), entries: list.map(entryView) } });
};

exports.receipt = async (req, res) => {
  const box = await findBox(req, res); if (!box) return;
  if (!mongoose.isValidObjectId(req.params.entryId)) return bad(res, 'Not found.', 404);
  const e = await PettyCashEntry.findOne({ _id: req.params.entryId, box_id: box._id }).select('receipt').lean();
  if (!e?.receipt?.file) return bad(res, 'This entry has no receipt.', 404);
  res.json({ success: true, data: e.receipt });
};

// ── Money in and out ─────────────────────────────────────────────────────────

async function post(tenantId, { description, date, lines, source, sourceId, createdBy, reference }) {
  return accounting.postJournalEntry({ tenantId, description, date, lines, source, sourceId, createdBy, reference });
}

function warnIfLow(req, box) {
  if (!(box.float > 0) || box.balance >= box.float * 0.25) return;
  if (box.low_warned_at && Date.now() - box.low_warned_at < 12 * 3600 * 1000) return;
  PettyCashBox.updateOne({ _id: box._id }, { $set: { low_warned_at: new Date() } }).catch(() => {});
  notifyLater('petty_cash_low', {
    tenantId: req.tenant_id, branchId: box.branch_id,
    title: `${box.name} is down to ${money(box.balance)}`,
    message: `A top-up of ${money(box.float - box.balance)} brings it back to its float of ${money(box.float)}.`,
    link: `/petty-cash?box=${box._id}`,
  });
}

exports.spend = async (req, res) => {
  const box = await findBox(req, res); if (!box) return;
  if (!box.is_active) return bad(res, 'This box is closed.');
  const b = req.body || {};
  const title = str(b.title, 200);
  if (!title) return bad(res, 'What was the money spent on?');
  const amount = parseAmount(b.amount);
  if (amount === null) return bad(res, 'Enter an amount greater than zero.');
  const category = CATEGORIES.find((c) => c.value === (b.category || 'other'));
  if (!category) return bad(res, 'Choose a category.');
  const when = parseWhen(b.date);
  if (when === undefined) return bad(res, 'The date is not valid or is in the future.');
  const receipt = cleanReceipt(b.receipt);
  if (receipt === undefined) return bad(res, 'The receipt must be a picture or PDF under 2 MB.');
  if (!isManager(req.user) && box.spend_limit > 0 && amount > box.spend_limit) {
    return bad(res, `Spends from this box are limited to ${money(box.spend_limit)} each. Ask the owner or accountant for anything larger.`);
  }

  const after = await move(box, -amount);
  if (!after) return bad(res, `There is only ${money((await PettyCashBox.findById(box._id).select('balance').lean())?.balance || 0)} in this box.`);
  let expense = null;
  try {
    const paidTo = str(b.paid_to, 120);
    expense = await Expense.create({
      tenant_id: req.tenant_id, branch_id: box.branch_id, title, category: category.value, amount,
      description: [`Paid from petty cash: ${box.name}`, paidTo && `to ${paidTo}`, str(b.description, 1000)].filter(Boolean).join(' · '),
      expense_date: when, receipt: receipt || null, method: 'cash', created_by: req.user._id, approved_by: req.user._id,
    });
    let journalId = null;
    if (await ensurePettyAccount(req.tenant_id)) {
      const entry = await accounting.postExpenseEntry({
        tenantId: req.tenant_id, amount, accountCode: category.account_code || '5900', paidFrom: PETTY,
        reference: `PC-${String(expense._id)}`, date: when, sourceId: expense._id, createdBy: req.user._id,
      });
      journalId = entry._id;
      expense.journal_entry_id = entry._id; await expense.save();
    }
    const e = await PettyCashEntry.create({
      tenant_id: req.tenant_id, box_id: box._id, kind: 'spend', amount, change: -amount, balance_after: after.balance,
      title, category: category.value, paid_to: paidTo, description: str(b.description, 1000), date: when, receipt: receipt || undefined,
      expense_id: expense._id, journal_entry_id: journalId, by: req.user._id, by_name: req.user.name,
    });
    warnIfLow(req, after);
    res.status(201).json({ success: true, data: { entry: entryView(e), balance: after.balance } });
  } catch (err) {
    await undoMove(box, -amount);
    if (expense) {
      await accounting.voidJournalEntriesBySource(req.tenant_id, 'expense', expense._id, req.user._id, 'Petty cash spend not saved').catch(() => {});
      await Expense.deleteOne({ _id: expense._id });
    }
    return bad(res, err.message || 'The spend could not be saved.');
  }
};

/** Top up from the bank, or return cash to it. */
async function bankMove(req, res, kind) {
  if (!isManager(req.user)) return bad(res, 'Only the owner or accountant can move money between the bank and petty cash.', 403);
  const box = await findBox(req, res); if (!box) return;
  if (!box.is_active) return bad(res, 'This box is closed.');
  const amount = parseAmount(req.body?.amount);
  if (amount === null) return bad(res, 'Enter an amount greater than zero.');
  const when = parseWhen(req.body?.date);
  if (when === undefined) return bad(res, 'The date is not valid or is in the future.');
  const change = kind === 'top_up' ? amount : -amount;
  const after = await move(box, change);
  if (!after) return bad(res, `There is only ${money(box.balance)} in this box to return.`);
  const entryId = new mongoose.Types.ObjectId();
  try {
    let journalId = null;
    if (await ensurePettyAccount(req.tenant_id)) {
      const lines = kind === 'top_up'
        ? [{ accountCode: PETTY, debit: amount, credit: 0, description: `Top-up ${box.name}` }, { accountCode: '1001', debit: 0, credit: amount, description: `To petty cash ${box.name}` }]
        : [{ accountCode: '1001', debit: amount, credit: 0, description: `From petty cash ${box.name}` }, { accountCode: PETTY, debit: 0, credit: amount, description: `Returned from ${box.name}` }];
      const j = await post(req.tenant_id, {
        description: kind === 'top_up' ? `Petty cash top-up — ${box.name}` : `Petty cash returned to bank — ${box.name}`,
        date: when, lines, source: 'manual', sourceId: entryId, createdBy: req.user._id, reference: `PC-${String(entryId)}`,
      });
      journalId = j._id;
    }
    const e = await PettyCashEntry.create({
      _id: entryId, tenant_id: req.tenant_id, box_id: box._id, kind, amount, change, balance_after: after.balance,
      title: kind === 'top_up' ? 'Top-up from the bank' : 'Returned to the bank', description: str(req.body?.description, 500),
      date: when, journal_entry_id: journalId, by: req.user._id, by_name: req.user.name,
    });
    if (kind === 'top_up') await PettyCashBox.updateOne({ _id: box._id }, { $set: { low_warned_at: null } });
    res.status(201).json({ success: true, data: { entry: entryView(e), balance: after.balance } });
  } catch (err) {
    await undoMove(box, change);
    return bad(res, err.message || 'Could not record this.');
  }
}
exports.topUp = (req, res) => bankMove(req, res, 'top_up');
exports.returnToBank = (req, res) => bankMove(req, res, 'return');

/** Count the cash. A difference is a loss or gain, and the box is set to the count. */
exports.count = async (req, res) => {
  const box = await findBox(req, res); if (!box) return;
  if (!box.is_active) return bad(res, 'This box is closed.');
  const raw = req.body?.counted;
  const counted = raw === 0 || raw === '0' ? 0 : parseAmount(raw);
  if (counted === null) return bad(res, 'Enter the cash counted.');
  const diff = round2(counted - box.balance);
  const note = str(req.body?.description, 500);
  if (diff < 0 && !note) return bad(res, `The count is ${money(-diff)} short. Say what you know about it.`);
  // Only if nothing moved since the balance was read.
  const after = await PettyCashBox.findOneAndUpdate(
    { _id: box._id, balance: box.balance },
    { $set: { balance: counted, last_count: { at: new Date(), counted, difference: diff, by_name: req.user.name } } },
    { new: true },
  );
  if (!after) return bad(res, 'The box changed while you were counting. Open it again and count once more.', 409);
  const entryId = new mongoose.Types.ObjectId();
  let journalId = null;
  try {
    if (diff && (await ensurePettyAccount(req.tenant_id))) {
      const lines = diff < 0
        ? [{ accountCode: '5900', debit: -diff, credit: 0, description: `Petty cash short ${box.name}` }, { accountCode: PETTY, debit: 0, credit: -diff, description: `Count ${box.name}` }]
        : [{ accountCode: PETTY, debit: diff, credit: 0, description: `Count ${box.name}` }, { accountCode: '4900', debit: 0, credit: diff, description: `Petty cash over ${box.name}` }];
      const j = await post(req.tenant_id, {
        description: `Petty cash count — ${box.name}`, date: new Date(), lines, source: 'manual', sourceId: entryId, createdBy: req.user._id, reference: `PC-${String(entryId)}`,
      });
      journalId = j._id;
    }
  } catch (err) {
    await PettyCashBox.updateOne({ _id: box._id }, { $set: { balance: box.balance, last_count: box.last_count } });
    return bad(res, err.message || 'Could not record the count.');
  }
  const e = await PettyCashEntry.create({
    _id: entryId, tenant_id: req.tenant_id, box_id: box._id, kind: 'count', amount: Math.abs(diff), change: diff, balance_after: counted, counted,
    title: diff === 0 ? 'Counted: correct' : diff < 0 ? `Counted: ${money(-diff)} short` : `Counted: ${money(diff)} over`,
    description: note, date: new Date(), journal_entry_id: journalId, by: req.user._id, by_name: req.user.name,
  });
  if (diff < 0) {
    notifyLater('petty_cash_short', {
      tenantId: req.tenant_id, branchId: box.branch_id, actor: req.user,
      title: `${box.name} counted ${money(-diff)} short`, message: `${req.user.name}: ${note}`, link: `/petty-cash?box=${box._id}`,
    });
  }
  warnIfLow(req, after);
  res.status(201).json({ success: true, data: { entry: entryView(e), balance: counted } });
};

/** Undo an entry made by mistake. Counts are corrected with another count. */
exports.voidEntry = async (req, res) => {
  if (!isManager(req.user)) return bad(res, 'Only the owner or accountant can undo petty cash entries.', 403);
  const box = await findBox(req, res); if (!box) return;
  if (!mongoose.isValidObjectId(req.params.entryId)) return bad(res, 'Not found.', 404);
  const reason = str(req.body?.reason, 300);
  if (!reason) return bad(res, 'Say why this is being undone.');
  const e = await PettyCashEntry.findOne({ _id: req.params.entryId, box_id: box._id });
  if (!e) return bad(res, 'Not found.', 404);
  if (e.kind === 'count') return bad(res, 'A count cannot be undone. Count again to correct it.');
  const claimed = await PettyCashEntry.findOneAndUpdate({ _id: e._id, voided: false }, { $set: { voided: true, voided_at: new Date(), voided_by_name: req.user.name, void_reason: reason } }, { new: true });
  if (!claimed) return bad(res, 'This entry was already undone.');
  const after = await move(box, -e.change);
  if (!after) {
    await PettyCashEntry.updateOne({ _id: e._id }, { $set: { voided: false, voided_at: null, voided_by_name: '', void_reason: '' } });
    return bad(res, 'Undoing this would take the box below zero.');
  }
  if (e.kind === 'spend' && e.expense_id) {
    await accounting.voidJournalEntriesBySource(req.tenant_id, 'expense', e.expense_id, req.user._id, `Petty cash undone: ${reason}`).catch(() => {});
    await Expense.deleteOne({ _id: e.expense_id, tenant_id: req.tenant_id });
  } else if (e.journal_entry_id) {
    await accounting.voidJournalEntriesBySource(req.tenant_id, 'manual', e._id, req.user._id, `Petty cash undone: ${reason}`).catch(() => {});
  }
  audit(req, 'VOID', 'petty_cash', `Undid ${e.title} (${money(e.amount)}) in ${box.name}: ${reason}`);
  res.json({ success: true, data: { entry: entryView(claimed), balance: after.balance } });
};

exports.ensurePettyAccount = ensurePettyAccount;

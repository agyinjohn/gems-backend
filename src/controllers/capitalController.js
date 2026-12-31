/**
 * Capital and investment.
 *
 * Capital is money the owners, partners and investors put into the business
 * (a contribution) or take out of it (a withdrawal, or "drawings"). It is not
 * income: it goes to equity, so it never inflates sales or profit.
 *
 * Investments are money the business puts to work elsewhere: a fixed deposit,
 * treasury bills, shares. Returns (interest, dividends) are investment income;
 * a cash-out settles the sum invested first and anything above it is a gain;
 * an investment closed for less than was put in records the shortfall as a loss.
 *
 * Every money action posts one journal entry, and voiding reverses it, so the
 * balance sheet, cash flow and business analysis always agree with this page.
 */
const { CapitalEntry, Investment } = require('../models');
const accounting = require('../services/accountingService');
const audit = require('../utils/audit');
const { resolveWriteBranchId } = require('../middleware/branchScope');

const CASH = '1001';
const ACC = {
  ownerCapital: '3010', investorCapital: '3020', drawings: '3100',
  investments: '1310', income: '4910', losses: '5910',
};
// Every account these entries touch, with the groups above them, so a business
// whose chart predates them gets them on first use.
const NEEDED = ['1000', '1100', '1001', '1200', '1310', '3000', '3010', '3020', '3100', '4000', '4910', '5000', '5910'];

const METHODS = [
  { value: 'bank_transfer', label: 'Bank transfer' },
  { value: 'cash', label: 'Cash' },
  { value: 'mobile_money', label: 'Mobile money' },
  { value: 'cheque', label: 'Cheque' },
  { value: 'card', label: 'Card' },
];
const CONTRIBUTOR_KINDS = [
  { value: 'owner', label: 'Owner' },
  { value: 'partner', label: 'Partner' },
  { value: 'investor', label: 'Investor / shareholder' },
];
const INVESTMENT_KINDS = [
  { value: 'fixed_deposit', label: 'Fixed deposit' },
  { value: 'treasury_bill', label: 'Treasury bill' },
  { value: 'bonds', label: 'Bonds' },
  { value: 'shares', label: 'Shares / stocks' },
  { value: 'mutual_fund', label: 'Mutual fund' },
  { value: 'property', label: 'Property' },
  { value: 'business', label: 'Stake in another business' },
  { value: 'other', label: 'Other' },
];

const MAX_AMOUNT = 1e11;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });

function amountOf(v) {
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : Number(v);
  return Number.isFinite(n) && n > 0 && n <= MAX_AMOUNT ? round2(n) : null;
}
/** A date no later than tomorrow; '' means today. undefined when not valid. */
function dateOf(v, { future = false } = {}) {
  if (v === undefined || v === null || v === '') return future ? null : new Date();
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T12:00:00Z` : v);
  if (Number.isNaN(+d)) return undefined;
  if (!future && +d > Date.now() + 86400000) return undefined;
  return d;
}
const methodOf = (v) => (METHODS.some((m) => m.value === v) ? v : null);

const post = (req, { source, sourceId, date, description, lines, reference }) => accounting.postJournalEntry({
  tenantId: req.tenant_id, source, sourceId, date, description, lines, reference, createdBy: req.user._id,
});
const reverse = (req, source, sourceId, reason) => accounting.voidJournalEntriesBySource(req.tenant_id, source, sourceId, req.user._id, reason);

// ── capital ─────────────────────────────────────────────────────────────────

function capitalLines(e) {
  const equity = e.type === 'withdrawal' ? ACC.drawings : (e.contributor_kind === 'investor' ? ACC.investorCapital : ACC.ownerCapital);
  return e.type === 'withdrawal'
    ? [
      { accountCode: equity, debit: e.amount, credit: 0, description: `Drawings — ${e.contributor_name}` },
      { accountCode: CASH, debit: 0, credit: e.amount, description: `Capital withdrawn by ${e.contributor_name}` },
    ]
    : [
      { accountCode: CASH, debit: e.amount, credit: 0, description: `Capital from ${e.contributor_name}` },
      { accountCode: equity, debit: 0, credit: e.amount, description: `Capital — ${e.contributor_name}` },
    ];
}

async function postCapital(req, e) {
  const entry = await post(req, {
    source: 'capital', sourceId: e._id, date: e.entry_date,
    description: `${e.type === 'withdrawal' ? 'Capital withdrawn' : 'Capital put in'} — ${e.contributor_name}`,
    lines: capitalLines(e),
    reference: `CAP-${String(e._id).slice(-8).toUpperCase()}-${Date.now().toString(36).slice(-4).toUpperCase()}`,
  });
  e.journal_entry_id = entry._id;
}

function readCapital(b) {
  const type = ['contribution', 'withdrawal'].includes(b.type) ? b.type : null;
  if (!type) return { error: 'Choose whether money came in or went out.' };
  const contributor_name = str(b.contributor_name, 120);
  if (!contributor_name) return { error: 'Whose money is it? Enter a name.' };
  const contributor_kind = CONTRIBUTOR_KINDS.some((k) => k.value === b.contributor_kind) ? b.contributor_kind : 'owner';
  const amount = amountOf(b.amount);
  if (amount === null) return { error: 'Enter an amount greater than zero.' };
  const method = methodOf(b.method || 'bank_transfer');
  if (!method) return { error: 'Choose how the money moved.' };
  const entry_date = dateOf(b.entry_date);
  if (entry_date === undefined) return { error: 'The date is not valid or is in the future.' };
  return { value: { type, contributor_name, contributor_kind, amount, method, entry_date, reference: str(b.reference, 60), notes: str(b.notes, 1000) } };
}

function capitalSummary(entries) {
  const live = entries.filter((e) => e.status === 'posted');
  const people = new Map();
  for (const e of live) {
    const key = e.contributor_name.toLowerCase();
    const p = people.get(key) || { name: e.contributor_name, kind: e.contributor_kind, put_in: 0, taken_out: 0 };
    if (e.type === 'contribution') p.put_in += e.amount; else p.taken_out += e.amount;
    people.set(key, p);
  }
  const put_in = round2(live.filter((e) => e.type === 'contribution').reduce((s, e) => s + e.amount, 0));
  const taken_out = round2(live.filter((e) => e.type === 'withdrawal').reduce((s, e) => s + e.amount, 0));
  const totalIn = put_in || 1;
  const by_contributor = [...people.values()]
    .map((p) => ({ ...p, put_in: round2(p.put_in), taken_out: round2(p.taken_out), net: round2(p.put_in - p.taken_out), share_pct: Math.round((p.put_in / totalIn) * 1000) / 10 }))
    .sort((a, b) => b.put_in - a.put_in);
  return { put_in, taken_out, net: round2(put_in - taken_out), by_contributor };
}

exports.listCapital = async (req, res) => {
  const entries = await CapitalEntry.find({ tenant_id: req.tenant_id }).sort({ entry_date: -1, createdAt: -1 }).limit(1000);
  res.json({ success: true, data: { entries, summary: capitalSummary(entries), methods: METHODS, contributor_kinds: CONTRIBUTOR_KINDS } });
};

exports.createCapital = async (req, res) => {
  const { value, error } = readCapital(req.body || {});
  if (error) return bad(res, error);
  await accounting.ensureStandardAccounts(req.tenant_id, NEEDED);
  const e = new CapitalEntry({
    ...value, tenant_id: req.tenant_id, branch_id: await resolveWriteBranchId(req),
    created_by: req.user._id, created_by_name: req.user.name,
  });
  try { await postCapital(req, e); } catch (err) { return bad(res, err.message || 'Could not post this to the books.'); }
  await e.save();
  await audit(req, 'CREATE_CAPITAL', 'accounting', `${req.user.name} recorded ${value.type === 'withdrawal' ? 'capital withdrawn by' : 'capital from'} ${value.contributor_name}: ${value.amount}`, { id: e._id });
  res.status(201).json({ success: true, data: e });
};

/** Change an entry. A change to the money (type, amount, date, kind) reverses the old posting and posts afresh. */
exports.updateCapital = async (req, res) => {
  const e = await CapitalEntry.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!e) return bad(res, 'Entry not found.', 404);
  if (e.status === 'voided') return bad(res, 'This entry was cancelled and cannot be changed.');
  const { value, error } = readCapital({ ...e.toObject(), entry_date: e.entry_date.toISOString(), ...req.body });
  if (error) return bad(res, error);
  const moneyChanged = value.type !== e.type || value.amount !== e.amount || value.contributor_kind !== e.contributor_kind
    || +value.entry_date !== +e.entry_date || value.contributor_name !== e.contributor_name;
  const before = { amount: e.amount, type: e.type };
  const original = e.toObject();
  Object.assign(e, value);
  if (moneyChanged) {
    await accounting.ensureStandardAccounts(req.tenant_id, NEEDED);
    try {
      await reverse(req, 'capital', e._id, 'Capital entry changed');
    } catch (err) { return bad(res, err.message || 'Could not update the books.'); }
    try {
      await postCapital(req, e);
    } catch (err) {
      // The new posting was refused (a closed period, say): put the old one back.
      Object.assign(e, original);
      await postCapital(req, e).catch(() => {});
      await CapitalEntry.updateOne({ _id: e._id }, { journal_entry_id: e.journal_entry_id });
      return bad(res, err.message || 'Could not update the books.');
    }
  }
  await e.save();
  await audit(req, 'UPDATE_CAPITAL', 'accounting', `${req.user.name} changed a capital entry for ${e.contributor_name}`, { id: e._id, before });
  res.json({ success: true, data: e });
};

exports.voidCapital = async (req, res) => {
  const e = await CapitalEntry.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!e) return bad(res, 'Entry not found.', 404);
  if (e.status === 'voided') return bad(res, 'This entry is already cancelled.');
  const reason = str(req.body?.reason, 300);
  if (!reason) return bad(res, 'Say why it is being cancelled.');
  try { await reverse(req, 'capital', e._id, `Capital entry cancelled: ${reason}`); } catch (err) { return bad(res, err.message || 'Could not reverse this in the books.'); }
  Object.assign(e, { status: 'voided', void_reason: reason, voided_at: new Date(), voided_by: req.user._id });
  await e.save();
  await audit(req, 'VOID_CAPITAL', 'accounting', `${req.user.name} cancelled a capital entry for ${e.contributor_name}: ${reason}`, { id: e._id });
  res.json({ success: true, data: e });
};

// ── investments ─────────────────────────────────────────────────────────────

/** What the investment stands at: the sum still out, what it has paid back, gains and losses. */
function position(inv) {
  const live = (inv.movements || []).filter((m) => m.status === 'posted');
  const settled = live.filter((m) => m.type !== 'return').reduce((s, m) => s + (m.principal_part || 0), 0);
  const returns = live.filter((m) => m.type === 'return').reduce((s, m) => s + m.amount, 0);
  const gains = live.filter((m) => m.type === 'cash_out').reduce((s, m) => s + (m.gain_part || 0), 0);
  const losses = live.filter((m) => m.type === 'write_off').reduce((s, m) => s + m.amount, 0);
  const received = live.filter((m) => m.type !== 'write_off').reduce((s, m) => s + m.amount, 0);
  const outstanding = round2(Math.max(0, inv.amount - settled));
  const days = inv.maturity_date ? Math.ceil((new Date(inv.maturity_date) - Date.now()) / 86400000) : null;
  return {
    outstanding, returns: round2(returns), gains: round2(gains), losses: round2(losses), received: round2(received),
    profit: round2(returns + gains - losses), days_to_maturity: days,
  };
}
const withPosition = (inv) => ({ ...inv.toJSON(), position: position(inv) });

function investmentSummary(list) {
  const live = list.filter((i) => i.status !== 'voided');
  const active = live.filter((i) => i.status === 'active');
  const pos = live.map((i) => position(i));
  const soon = active
    .map((i) => ({ id: i._id, name: i.name, maturity_date: i.maturity_date, outstanding: position(i).outstanding, days: position(i).days_to_maturity }))
    .filter((i) => i.days !== null && i.days <= 30)
    .sort((a, b) => a.days - b.days);
  return {
    active_count: active.length,
    outstanding: round2(active.reduce((s, i) => s + position(i).outstanding, 0)),
    invested_total: round2(live.reduce((s, i) => s + i.amount, 0)),
    returns: round2(pos.reduce((s, p) => s + p.returns, 0)),
    gains: round2(pos.reduce((s, p) => s + p.gains, 0)),
    losses: round2(pos.reduce((s, p) => s + p.losses, 0)),
    profit: round2(pos.reduce((s, p) => s + p.profit, 0)),
    maturing_soon: soon,
  };
}

function readInvestment(b) {
  const name = str(b.name, 150);
  if (!name) return { error: 'Give the investment a name, such as "GCB fixed deposit".' };
  const kind = INVESTMENT_KINDS.some((k) => k.value === b.kind) ? b.kind : 'other';
  const amount = amountOf(b.amount);
  if (amount === null) return { error: 'Enter the amount invested.' };
  const method = methodOf(b.method || 'bank_transfer');
  if (!method) return { error: 'Choose how the money was paid.' };
  const invested_on = dateOf(b.invested_on);
  if (invested_on === undefined) return { error: 'The date invested is not valid or is in the future.' };
  const maturity_date = dateOf(b.maturity_date, { future: true });
  if (maturity_date === undefined) return { error: 'The maturity date is not valid.' };
  if (maturity_date && maturity_date < invested_on) return { error: 'The maturity date is before the date invested.' };
  const rate = b.rate_pct === '' || b.rate_pct === undefined || b.rate_pct === null ? undefined : Number(b.rate_pct);
  if (rate !== undefined && (!Number.isFinite(rate) || rate < 0 || rate > 1000)) return { error: 'The rate must be a percentage between 0 and 1000.' };
  return { value: { name, kind, institution: str(b.institution, 150), amount, method, invested_on, maturity_date, rate_pct: rate, reference: str(b.reference, 60), notes: str(b.notes, 1000) } };
}

async function postPlacement(req, inv) {
  const entry = await post(req, {
    source: 'investment', sourceId: inv._id, date: inv.invested_on,
    description: `Investment placed — ${inv.name}`,
    lines: [
      { accountCode: ACC.investments, debit: inv.amount, credit: 0, description: `Invested in ${inv.name}` },
      { accountCode: CASH, debit: 0, credit: inv.amount, description: `Paid into ${inv.name}` },
    ],
    reference: `INV-${String(inv._id).slice(-8).toUpperCase()}-${Date.now().toString(36).slice(-4).toUpperCase()}`,
  });
  inv.journal_entry_id = entry._id;
}

exports.listInvestments = async (req, res) => {
  const list = await Investment.find({ tenant_id: req.tenant_id }).sort({ invested_on: -1 }).limit(500);
  res.json({ success: true, data: { investments: list.map(withPosition), summary: investmentSummary(list), methods: METHODS, kinds: INVESTMENT_KINDS } });
};

exports.createInvestment = async (req, res) => {
  const { value, error } = readInvestment(req.body || {});
  if (error) return bad(res, error);
  await accounting.ensureStandardAccounts(req.tenant_id, NEEDED);
  const inv = new Investment({ ...value, tenant_id: req.tenant_id, branch_id: await resolveWriteBranchId(req), created_by: req.user._id, created_by_name: req.user.name });
  try { await postPlacement(req, inv); } catch (err) { return bad(res, err.message || 'Could not post this to the books.'); }
  await inv.save();
  await audit(req, 'CREATE_INVESTMENT', 'accounting', `${req.user.name} recorded an investment: ${value.name}, ${value.amount}`, { id: inv._id });
  res.status(201).json({ success: true, data: withPosition(inv) });
};

exports.updateInvestment = async (req, res) => {
  const inv = await Investment.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!inv) return bad(res, 'Investment not found.', 404);
  if (inv.status === 'voided') return bad(res, 'This investment was cancelled and cannot be changed.');
  const cur = inv.toObject();
  const { value, error } = readInvestment({
    ...cur, invested_on: inv.invested_on.toISOString(), maturity_date: inv.maturity_date ? inv.maturity_date.toISOString() : '', ...req.body,
  });
  if (error) return bad(res, error);
  const moneyChanged = value.amount !== inv.amount || +value.invested_on !== +inv.invested_on || value.name !== inv.name;
  const hasMovements = inv.movements.some((m) => m.status === 'posted');
  if ((value.amount !== inv.amount || +value.invested_on !== +inv.invested_on) && hasMovements) {
    return bad(res, 'Money has already come back from this investment, so its amount and date cannot change. Cancel those returns first.');
  }
  const original = { amount: inv.amount, invested_on: inv.invested_on, name: inv.name };
  Object.assign(inv, value);
  if (moneyChanged) {
    await accounting.ensureStandardAccounts(req.tenant_id, NEEDED);
    try {
      await reverse(req, 'investment', inv._id, 'Investment changed');
    } catch (err) { return bad(res, err.message || 'Could not update the books.'); }
    try {
      await postPlacement(req, inv);
    } catch (err) {
      Object.assign(inv, original);
      await postPlacement(req, inv).catch(() => {});
      await Investment.updateOne({ _id: inv._id }, { journal_entry_id: inv.journal_entry_id });
      return bad(res, err.message || 'Could not update the books.');
    }
  }
  await inv.save();
  await audit(req, 'UPDATE_INVESTMENT', 'accounting', `${req.user.name} changed the investment ${inv.name}`, { id: inv._id });
  res.json({ success: true, data: withPosition(inv) });
};

exports.voidInvestment = async (req, res) => {
  const inv = await Investment.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!inv) return bad(res, 'Investment not found.', 404);
  if (inv.status === 'voided') return bad(res, 'This investment is already cancelled.');
  if (inv.movements.some((m) => m.status === 'posted')) return bad(res, 'Cancel the returns and cash-outs recorded on this investment first.');
  const reason = str(req.body?.reason, 300);
  if (!reason) return bad(res, 'Say why it is being cancelled.');
  try { await reverse(req, 'investment', inv._id, `Investment cancelled: ${reason}`); } catch (err) { return bad(res, err.message || 'Could not reverse this in the books.'); }
  Object.assign(inv, { status: 'voided', void_reason: reason, voided_at: new Date(), voided_by: req.user._id });
  await inv.save();
  await audit(req, 'VOID_INVESTMENT', 'accounting', `${req.user.name} cancelled the investment ${inv.name}: ${reason}`, { id: inv._id });
  res.json({ success: true, data: withPosition(inv) });
};

/**
 * Money back from an investment, or a loss on it.
 *   return     interest or a dividend; the sum invested stays out
 *   cash_out   money back; it settles the sum still out first, the rest is a gain.
 *              With close, whatever is still out after it is written off.
 *   write_off  part or all of the sum still out is lost
 */
exports.addMovement = async (req, res) => {
  const inv = await Investment.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!inv) return bad(res, 'Investment not found.', 404);
  if (inv.status !== 'active') return bad(res, 'This investment is closed.');
  const b = req.body || {};
  const type = ['return', 'cash_out', 'write_off'].includes(b.type) ? b.type : null;
  if (!type) return bad(res, 'Choose what happened.');
  const amount = amountOf(b.amount);
  if (amount === null) return bad(res, 'Enter an amount greater than zero.');
  const movement_date = dateOf(b.movement_date);
  if (movement_date === undefined) return bad(res, 'The date is not valid or is in the future.');
  if (movement_date < inv.invested_on) return bad(res, 'The date is before the money was invested.');
  const method = methodOf(b.method || 'bank_transfer');
  if (!method) return bad(res, 'Choose how the money came back.');
  const notes = str(b.notes, 500);
  const { outstanding } = position(inv);
  if (type === 'write_off' && amount > outstanding + 0.001) return bad(res, `Only ${outstanding.toFixed(2)} of this investment is still out.`);

  await accounting.ensureStandardAccounts(req.tenant_id, NEEDED);
  const plan = [];
  if (type === 'return') {
    plan.push({ type, amount, principal_part: 0, gain_part: 0, lines: [
      { accountCode: CASH, debit: amount, credit: 0, description: `Return from ${inv.name}` },
      { accountCode: ACC.income, debit: 0, credit: amount, description: `Investment income — ${inv.name}` },
    ] });
  } else if (type === 'cash_out') {
    const principal = round2(Math.min(amount, outstanding));
    const gain = round2(amount - principal);
    const lines = [{ accountCode: CASH, debit: amount, credit: 0, description: `Cashed out from ${inv.name}` }];
    if (principal > 0) lines.push({ accountCode: ACC.investments, debit: 0, credit: principal, description: `Investment settled — ${inv.name}` });
    if (gain > 0) lines.push({ accountCode: ACC.income, debit: 0, credit: gain, description: `Gain on ${inv.name}` });
    plan.push({ type, amount, principal_part: principal, gain_part: gain, lines });
    const left = round2(outstanding - principal);
    if (b.close && left > 0) {
      plan.push({ type: 'write_off', amount: left, principal_part: left, gain_part: 0, notes: 'Shortfall when the investment was closed', lines: [
        { accountCode: ACC.losses, debit: left, credit: 0, description: `Loss on ${inv.name}` },
        { accountCode: ACC.investments, debit: 0, credit: left, description: `Written off — ${inv.name}` },
      ] });
    }
  } else {
    plan.push({ type, amount, principal_part: amount, gain_part: 0, lines: [
      { accountCode: ACC.losses, debit: amount, credit: 0, description: `Loss on ${inv.name}` },
      { accountCode: ACC.investments, debit: 0, credit: amount, description: `Written off — ${inv.name}` },
    ] });
  }

  const posted = [];
  try {
    for (const p of plan) {
      inv.movements.push({ type: p.type, amount: p.amount, principal_part: p.principal_part, gain_part: p.gain_part, movement_date, method, notes: p.notes || notes, created_by: req.user._id, created_by_name: req.user.name });
      const m = inv.movements[inv.movements.length - 1];
      const label = { return: 'Investment return', cash_out: 'Investment cashed out', write_off: 'Investment loss' }[p.type];
      const entry = await post(req, {
        source: 'investment', sourceId: m._id, date: movement_date, description: `${label} — ${inv.name}`, lines: p.lines,
        reference: `INVM-${String(m._id).slice(-8).toUpperCase()}`,
      });
      m.journal_entry_id = entry._id;
      posted.push(m._id);
    }
  } catch (err) {
    for (const id of posted) await reverse(req, 'investment', id, 'Posting failed part-way').catch(() => {});
    return bad(res, err.message || 'Could not post this to the books.');
  }
  if (position(inv).outstanding <= 0.001) inv.status = 'closed';
  await inv.save();
  await audit(req, 'INVESTMENT_MOVEMENT', 'accounting', `${req.user.name} recorded ${type.replace('_', ' ')} of ${amount} on ${inv.name}`, { id: inv._id });
  res.status(201).json({ success: true, data: withPosition(inv) });
};

exports.voidMovement = async (req, res) => {
  const inv = await Investment.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!inv) return bad(res, 'Investment not found.', 404);
  const m = inv.movements.id(req.params.movementId);
  if (!m) return bad(res, 'Entry not found.', 404);
  if (m.status === 'voided') return bad(res, 'This entry is already cancelled.');
  const reason = str(req.body?.reason, 300);
  if (!reason) return bad(res, 'Say why it is being cancelled.');
  try { await reverse(req, 'investment', m._id, `Investment entry cancelled: ${reason}`); } catch (err) { return bad(res, err.message || 'Could not reverse this in the books.'); }
  m.status = 'voided'; m.void_reason = reason;
  if (inv.status === 'closed' && position(inv).outstanding > 0.001) inv.status = 'active';
  await inv.save();
  await audit(req, 'VOID_INVESTMENT_MOVEMENT', 'accounting', `${req.user.name} cancelled a ${m.type.replace('_', ' ')} on ${inv.name}: ${reason}`, { id: inv._id });
  res.json({ success: true, data: withPosition(inv) });
};

/**
 * For business analysis: capital and investments over a period, and where
 * things stand now. Read-only; nothing here is income from trading.
 */
exports.capitalForPeriod = async (tenantId, from, to) => {
  const [entries, investments] = await Promise.all([
    CapitalEntry.find({ tenant_id: tenantId, status: 'posted' }).lean(),
    Investment.find({ tenant_id: tenantId, status: { $ne: 'voided' } }),
  ]);
  const inRange = (d) => d >= from && d < to;
  const periodEntries = entries.filter((e) => inRange(new Date(e.entry_date)));
  const moves = investments.flatMap((i) => i.movements.filter((m) => m.status === 'posted' && inRange(new Date(m.movement_date))));
  return {
    period: {
      put_in: round2(periodEntries.filter((e) => e.type === 'contribution').reduce((s, e) => s + e.amount, 0)),
      taken_out: round2(periodEntries.filter((e) => e.type === 'withdrawal').reduce((s, e) => s + e.amount, 0)),
      invested: round2(investments.filter((i) => inRange(new Date(i.invested_on))).reduce((s, i) => s + i.amount, 0)),
      investment_income: round2(moves.filter((m) => m.type === 'return').reduce((s, m) => s + m.amount, 0) + moves.filter((m) => m.type === 'cash_out').reduce((s, m) => s + (m.gain_part || 0), 0)),
      cashed_out: round2(moves.filter((m) => m.type === 'cash_out').reduce((s, m) => s + m.amount, 0)),
    },
    capital: capitalSummary(entries),
    investments: investmentSummary(investments),
  };
};

exports._test = { position, capitalSummary, investmentSummary, readCapital, readInvestment };

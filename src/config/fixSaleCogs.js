/**
 * Correct the cost of goods on online and internal sales already in the ledger.
 *
 * Until this fix, a paid storefront order, service request or internal order
 * posted its cost of goods as the full selling price (Dr COGS / Cr Inventory
 * for the order subtotal). Profit on those sales read as roughly nothing and
 * Inventory was run down too far. POS sales were not affected.
 *
 * For each such sale this works out what the goods did cost (cost prices on
 * file today — the only cost on record) and posts one adjusting entry for the
 * difference. Nothing is edited or deleted; the original entries stay as they
 * were, so the books still show what happened and when it was put right.
 *
 * Each adjustment has the reference COGSFIX-<order number>, so running this
 * again does nothing for a sale already put right.
 *
 *   npm run db:fix-sale-cogs              # show what would change
 *   npm run db:fix-sale-cogs -- --apply   # post the adjustments
 *   ... -- --tenant <id>                  # one business only
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { Order, JournalEntry, Account, AccountingPeriod } = require('../models');
const accounting = require('../services/accountingService');
const { costOfItems } = require('../services/costOfSales');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function periodOpen(tenantId, date) {
  const closed = await AccountingPeriod.findOne({ tenant_id: tenantId, status: 'closed', start_date: { $lte: date }, end_date: { $gte: date } }).lean();
  return !closed;
}

async function fixTenant(tenantId, { apply, log }) {
  const cogsAcc = await Account.findOne({ tenant_id: tenantId, code: '5001' }).select('_id').lean();
  if (!cogsAcc) return { checked: 0, fixed: 0, amount: 0 };
  const entries = await JournalEntry.find({ tenant_id: tenantId, source: 'sale', status: 'posted', 'lines.account_id': cogsAcc._id }).lean();
  const orders = await Order.find({ tenant_id: tenantId, _id: { $in: entries.map((e) => e.source_id).filter(Boolean) }, source: { $in: ['storefront', 'internal', 'service_request'] } })
    .select('order_number items').lean();
  const byId = new Map(orders.map((o) => [String(o._id), o]));
  const done = new Set((await JournalEntry.find({ tenant_id: tenantId, reference: /^COGSFIX-/ }).select('reference').lean()).map((e) => e.reference));

  let fixed = 0; let amount = 0;
  for (const e of entries) {
    const order = byId.get(String(e.source_id));
    if (!order) continue;
    const reference = `COGSFIX-${order.order_number}`;
    if (done.has(reference)) continue;
    const booked = round2(e.lines.filter((l) => String(l.account_id) === String(cogsAcc._id)).reduce((s, l) => s + (l.debit || 0) - (l.credit || 0), 0));
    const { total: actual } = await costOfItems(tenantId, order.items);
    const diff = round2(booked - actual);
    if (Math.abs(diff) < 0.01) continue;
    fixed += 1; amount = round2(amount + diff);
    log(`  ${order.order_number}: cost booked ${booked.toFixed(2)}, should be ${actual.toFixed(2)} → ${diff > 0 ? 'reduce' : 'increase'} by ${Math.abs(diff).toFixed(2)}`);
    if (!apply) continue;
    // On the sale's own date where that period is still open; otherwise today.
    const date = (await periodOpen(tenantId, e.entry_date)) ? e.entry_date : new Date();
    const lines = diff > 0
      ? [{ accountCode: '1120', debit: diff, credit: 0 }, { accountCode: '5001', debit: 0, credit: diff }]
      : [{ accountCode: '5001', debit: -diff, credit: 0 }, { accountCode: '1120', debit: 0, credit: -diff }];
    await accounting.postJournalEntry({
      tenantId, date, lines, source: 'sale', sourceId: order._id, reference,
      description: `Cost of goods corrected — ${order.order_number}`,
    });
  }
  return { checked: entries.length, fixed, amount };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const ti = process.argv.indexOf('--tenant');
  const only = ti > -1 ? process.argv[ti + 1] : null;
  await mongoose.connect(process.env.MONGO_URI);
  const tenants = only ? [only] : await JournalEntry.distinct('tenant_id', { source: 'sale' });
  console.log(apply ? 'Posting corrections.' : 'Dry run: nothing will be written. Add --apply to post the corrections.');
  let total = 0; let count = 0;
  for (const t of tenants) {
    const r = await fixTenant(t, { apply, log: console.log });
    if (r.fixed) console.log(`Business ${t}: ${r.fixed} sale(s), cost of goods ${r.amount >= 0 ? 'down' : 'up'} by ${Math.abs(r.amount).toFixed(2)}`);
    total = round2(total + r.amount); count += r.fixed;
  }
  console.log(`${count} sale(s) ${apply ? 'corrected' : 'to correct'}; cost of goods ${total >= 0 ? 'down' : 'up'} by ${Math.abs(total).toFixed(2)} in all.`);
  await mongoose.disconnect();
}

if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });

module.exports = { fixTenant };

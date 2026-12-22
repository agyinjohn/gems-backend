/**
 * Stop voided journal entries from being reversed twice.
 *
 * Until this fix, voiding an entry did two things: it marked the entry voided,
 * which every balance and report leaves out, and it posted a reversing entry,
 * which they all count. So a voided GHS 180 expense showed as GHS 180 of
 * income: the money came back twice. Voids happen on refunds, cancelled
 * receipts, deleted expenses and bills, and more.
 *
 * This marks each of those reversing entries (reference VOID-…, pointing at an
 * entry that is voided) as voided too, so the pair nets to nothing, as it
 * should. Nothing is deleted; the reversal stays in the journal as the record
 * of when and why the entry was undone. Running it again changes nothing.
 *
 *   npm run db:fix-void-reversals              # show what would change
 *   npm run db:fix-void-reversals -- --apply   # make the change
 *   ... -- --tenant <id>                       # one business only
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { JournalEntry } = require('../models');

const NOTE = 'Record of a reversal. The entry it reverses is voided and left out of the books.';

async function run({ apply, tenant, log = console.log }) {
  const filter = { status: 'posted', source: 'manual', reference: /^VOID-/, source_id: { $ne: null } };
  if (tenant) filter.tenant_id = new mongoose.Types.ObjectId(tenant);
  const reversals = await JournalEntry.find(filter).select('tenant_id reference source_id total_debit entry_date').lean();
  const originals = await JournalEntry.find({ _id: { $in: reversals.map((r) => r.source_id) }, status: 'voided' }).select('_id tenant_id').lean();
  const voided = new Map(originals.map((o) => [String(o._id), String(o.tenant_id)]));
  const todo = reversals.filter((r) => voided.get(String(r.source_id)) === String(r.tenant_id));
  const byTenant = new Map();
  for (const r of todo) {
    const t = byTenant.get(String(r.tenant_id)) || { n: 0, amount: 0 };
    t.n += 1; t.amount += r.total_debit || 0;
    byTenant.set(String(r.tenant_id), t);
  }
  for (const [t, v] of byTenant) log(`  business ${t}: ${v.n} reversal${v.n === 1 ? '' : 's'}, ${v.amount.toFixed(2)} counted twice`);
  log(`${todo.length} reversal${todo.length === 1 ? '' : 's'} to correct across ${byTenant.size} business${byTenant.size === 1 ? '' : 'es'}.`);
  if (apply && todo.length) {
    const res = await JournalEntry.updateMany(
      { _id: { $in: todo.map((r) => r._id) }, status: 'posted' },
      { $set: { status: 'voided', voided_at: new Date(), void_reason: NOTE } },
    );
    log(`Corrected ${res.modifiedCount}.`);
  } else if (todo.length) {
    log('Nothing changed. Run again with --apply to correct them.');
  }
  return todo.length;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const at = args.indexOf('--tenant');
  const tenant = at >= 0 ? args[at + 1] : null;
  mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI)
    .then(() => run({ apply, tenant }))
    .then(() => mongoose.disconnect())
    .catch((err) => { console.error(err); process.exit(1); });
}

module.exports = { run };

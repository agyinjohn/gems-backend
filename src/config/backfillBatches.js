/**
 * Turn stock received with an expiry date before batches were kept into batches.
 *
 * Until now an expiry date was written on the receiving movement and nothing
 * more: the expiry list showed every dated delivery ever made, sold or not.
 * This makes a batch for each dated delivery still on the shelf. What is left
 * of each is worked out from the stock on hand, taken as the latest deliveries
 * (older stock is assumed sold first), so it never adds more than the branch
 * holds. Products that already have batches are left alone, so running it
 * again changes nothing.
 *
 *   npm run db:backfill-batches              # show what would be made
 *   npm run db:backfill-batches -- --apply   # make them
 *   ... -- --tenant <id>                     # one business only
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { StockMovement, StockBatch, Product } = require('../models');
const { branchQty } = require('../utils/branchStock');

async function run({ apply, tenant, log = console.log }) {
  const filter = { quantity: { $gt: 0 }, $or: [{ expiry_date: { $ne: null } }, { batch_number: { $nin: [null, ''] } }] };
  if (tenant) filter.tenant_id = new mongoose.Types.ObjectId(tenant);
  const moves = await StockMovement.find(filter).sort({ createdAt: -1 })
    .select('tenant_id product_id branch_id quantity batch_number expiry_date cost_price supplier_name reference createdAt').lean();

  const groups = new Map();
  for (const m of moves) {
    const k = `${m.product_id}|${m.branch_id || ''}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m);
  }

  let made = 0;
  let units = 0;
  for (const list of groups.values()) {
    const first = list[0];
    if (await StockBatch.exists({ tenant_id: first.tenant_id, product_id: first.product_id })) continue;
    const product = await Product.findById(first.product_id).select('stock_qty branch_stock').lean();
    if (!product) continue;
    let onShelf = first.branch_id ? branchQty(product, first.branch_id) : (product.branch_stock?.length ? branchQty(product, null) : product.stock_qty || 0);
    for (const m of list) {
      if (onShelf <= 0) break;
      const left = Math.min(onShelf, m.quantity);
      onShelf -= left;
      made += 1;
      units += left;
      if (apply) {
        await StockBatch.create({
          tenant_id: m.tenant_id, product_id: m.product_id, branch_id: m.branch_id || null,
          batch_number: m.batch_number || '', expiry_date: m.expiry_date || null,
          received_qty: m.quantity, remaining_qty: left, cost_price: m.cost_price ?? null,
          supplier_name: m.supplier_name || '', reference: m.reference || '', received_at: m.createdAt,
        });
      }
    }
  }
  log(`${made} batch${made === 1 ? '' : 'es'} holding ${units} unit${units === 1 ? '' : 's'} ${apply ? 'made' : 'to make'}.`);
  if (!apply && made) log('Nothing changed. Run again with --apply to make them.');
  return { made, units };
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

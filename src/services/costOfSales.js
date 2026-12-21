/**
 * What the goods on a sale cost the business.
 *
 * Every sale posts its cost to the ledger (Dr Cost of Goods Sold, Cr Inventory),
 * so this has to say what actually left the shelf:
 *
 *   - a product: its cost price for each one sold;
 *   - a bundle: the cost of its parts, since the parts are what leave stock
 *     (its own cost price only if it has no parts on file);
 *   - a service: nothing, because no stock leaves and Inventory must not move.
 *
 * Costs are the cost price on file when the sale is booked. A product with no
 * cost price counts as zero, the same as the till has always done.
 */
const { Product } = require('../models');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function unitCost(product, byId) {
  if (!product || product.item_type === 'service') return 0;
  if (product.item_type === 'bundle' && product.bundle_items?.length) {
    return product.bundle_items.reduce((s, c) => s + (byId.get(String(c.product_id))?.cost_price || 0) * (c.quantity || 1), 0);
  }
  return product.cost_price || 0;
}

/**
 * @param tenantId
 * @param items  order lines: { product_id, quantity, item_type? }
 * @returns {{ total: number, lines: number[] }}  the cost of each line, and of all of them
 */
async function costOfItems(tenantId, items = []) {
  const ids = items.map((i) => i.product_id).filter(Boolean).map(String);
  const products = ids.length
    ? await Product.find({ tenant_id: tenantId, _id: { $in: ids } }).select('item_type cost_price bundle_items').lean()
    : [];
  const byId = new Map(products.map((p) => [String(p._id), p]));
  const parts = products.flatMap((p) => (p.item_type === 'bundle' ? (p.bundle_items || []).map((c) => String(c.product_id)) : []))
    .filter((id) => !byId.has(id));
  if (parts.length) {
    const more = await Product.find({ tenant_id: tenantId, _id: { $in: parts } }).select('item_type cost_price').lean();
    more.forEach((p) => byId.set(String(p._id), p));
  }
  const lines = items.map((i) => {
    if (i.item_type === 'service') return 0;
    return round2(unitCost(byId.get(String(i.product_id)), byId) * (Number(i.quantity) || 0));
  });
  return { total: round2(lines.reduce((s, c) => s + c, 0)), lines };
}

module.exports = { costOfItems, unitCost };

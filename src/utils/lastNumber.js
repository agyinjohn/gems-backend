/**
 * The highest number already used for a document series, such as INV-00012 → 12.
 *
 * Numbering by how many documents exist breaks once any are deleted or cleared:
 * the count drops and the next number is one that is still in use. Taking the
 * highest number in use never repeats one.
 */
const mongoose = require('mongoose');

async function lastNumber(Model, tenantId, field, prefix) {
  const [row] = await Model.aggregate([
    { $match: { tenant_id: new mongoose.Types.ObjectId(String(tenantId)), [field]: { $regex: `^${prefix}[0-9]{1,9}$` } } },
    { $group: { _id: null, n: { $max: { $toLong: { $substrCP: [`$${field}`, prefix.length, 9] } } } } },
  ]);
  return Number(row?.n || 0);
}

module.exports = lastNumber;

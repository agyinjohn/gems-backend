const { StorageLocation, Asset, AssetCategory, AssetLog, Product, JournalEntry, Account } = require('../models');
const accounting = require('../services/accountingService');
const audit = require('../utils/audit');
const { resolveWriteBranchId } = require('../middleware/branchScope');
const { searchPattern } = require('../utils/searchPattern');

// ── STORAGE LOCATIONS ─────────────────────────────────────────────────────────

const getLocations = async (req, res) => {
  const data = await StorageLocation.find({ tenant_id: req.tenant_id, ...(req.branchFilter || {}), is_active: true })
    .populate('branch_id', 'name')
    .sort('name');
  res.json({ success: true, data });
};

const createLocation = async (req, res) => {
  const { name, code, type, description, branch_id } = req.body;
  if (!name) return res.status(400).json({ success: false, message: 'name is required.' });
  const loc = await StorageLocation.create({
    tenant_id: req.tenant_id,
    branch_id: branch_id || null,
    name, code: code?.trim() || undefined, type, description,
  });
  await audit(req, 'CREATE_LOCATION', 'inventory', `${req.user.name} created location "${name}"`);
  res.status(201).json({ success: true, data: loc });
};

const updateLocation = async (req, res) => {
  const { name, code, type, description, branch_id, is_active } = req.body;
  const loc = await StorageLocation.findOneAndUpdate(
    { _id: req.params.id, tenant_id: req.tenant_id },
    { name, code: code?.trim() || undefined, type, description, branch_id: branch_id || null, is_active },
    { new: true }
  );
  if (!loc) return res.status(404).json({ success: false, message: 'Location not found.' });
  res.json({ success: true, data: loc });
};

const deleteLocation = async (req, res) => {
  const inUse = await Product.countDocuments({ tenant_id: req.tenant_id, location_id: req.params.id, is_active: true });
  if (inUse > 0) return res.status(400).json({ success: false, message: `Cannot delete — ${inUse} product(s) are assigned to this location.` });
  await StorageLocation.findOneAndUpdate({ _id: req.params.id, tenant_id: req.tenant_id }, { is_active: false });
  res.json({ success: true, message: 'Location deactivated.' });
};

// ── ASSET CATEGORIES ──────────────────────────────────────────────────────────

const getAssetCategories = async (req, res) => {
  const data = await AssetCategory.find({ tenant_id: req.tenant_id }).sort('name');
  res.json({ success: true, data });
};

const createAssetCategory = async (req, res) => {
  const { name, description } = req.body;
  if (!name) return res.status(400).json({ success: false, message: 'name is required.' });
  const cat = await AssetCategory.create({ tenant_id: req.tenant_id, name, description });
  res.status(201).json({ success: true, data: cat });
};

const updateAssetCategory = async (req, res) => {
  const { name, description } = req.body;
  const cat = await AssetCategory.findOneAndUpdate(
    { _id: req.params.id, tenant_id: req.tenant_id },
    { name, description }, { new: true }
  );
  if (!cat) return res.status(404).json({ success: false, message: 'Category not found.' });
  res.json({ success: true, data: cat });
};

const deleteAssetCategory = async (req, res) => {
  const inUse = await Asset.countDocuments({ tenant_id: req.tenant_id, category_id: req.params.id });
  if (inUse > 0) return res.status(400).json({ success: false, message: `Cannot delete — ${inUse} asset(s) use this category.` });
  await AssetCategory.findOneAndDelete({ _id: req.params.id, tenant_id: req.tenant_id });
  res.json({ success: true, message: 'Category deleted.' });
};

// ── ASSETS ────────────────────────────────────────────────────────────────────

const getAssets = async (req, res) => {
  const { search, category_id, status, condition } = req.query;
  const filter = { tenant_id: req.tenant_id, ...(req.branchFilter || {}) };
  if (search) filter.$or = [{ name: searchPattern(search) }, { asset_code: searchPattern(search) }, { serial_number: searchPattern(search) }];
  if (category_id) filter.category_id = category_id;
  if (status) filter.status = status;
  if (condition) filter.condition = condition;
  const data = await Asset.find(filter)
    .populate('category_id', 'name')
    .populate('location_id', 'name code type')
    .populate('assigned_to', 'name employee_code')
    .populate('branch_id', 'name')
    .sort({ createdAt: -1 });
  res.json({ success: true, data });
};

const getAsset = async (req, res) => {
  const asset = await Asset.findOne({ _id: req.params.id, tenant_id: req.tenant_id })
    .populate('category_id', 'name')
    .populate('location_id', 'name code type')
    .populate('assigned_to', 'name employee_code')
    .populate('branch_id', 'name');
  if (!asset) return res.status(404).json({ success: false, message: 'Asset not found.' });
  const logs = await AssetLog.find({ asset_id: asset._id })
    .populate('created_by', 'name')
    .populate('to_location', 'name')
    .populate('from_location', 'name')
    .populate('to_employee', 'name')
    .populate('from_employee', 'name')
    .sort({ createdAt: -1 });
  res.json({ success: true, data: { ...asset.toJSON(), logs } });
};

const PAID_WITH = ['cash', 'credit', 'owner'];
const DAY = 24 * 60 * 60 * 1000;
// Something bought more than a month ago was almost always paid for before
// GEMS was in use, so it should not come out of today's cash.
const defaultPaidWith = (purchaseDate) => {
  const d = purchaseDate ? new Date(purchaseDate) : null;
  return d && !Number.isNaN(+d) && d < new Date(Date.now() - 30 * DAY) ? 'owner' : 'cash';
};
const readPaidWith = (v, purchaseDate) => (PAID_WITH.includes(v) ? v : defaultPaidWith(purchaseDate));
// Every account an acquisition can touch, with the groups above them.
const ASSET_ACCOUNTS = ['1000', '1100', '1001', '1200', '1210', '2000', '2100', '2001', '3000', '3010'];

/** Post what an asset cost, against whoever paid for it. */
async function postAcquisition(req, asset) {
  const amount = parseFloat(asset.purchase_value);
  if (!(amount > 0)) return;
  // Only for a business that keeps books in GEMS.
  if (!(await Account.exists({ tenant_id: req.tenant_id, code: '1001' }))) return;
  await accounting.ensureStandardAccounts(req.tenant_id, ASSET_ACCOUNTS);
  // Journal references are unique, so a re-posting after an edit is numbered.
  const earlier = await JournalEntry.countDocuments({ tenant_id: req.tenant_id, source_id: asset._id, reference: /^ASSET-/ });
  await accounting.postAssetAcquisitionEntry({
    tenantId: req.tenant_id,
    amount,
    reference: earlier ? `${asset.asset_code}-${earlier + 1}` : asset.asset_code,
    date: asset.purchase_date ? new Date(asset.purchase_date) : new Date(),
    sourceId: asset._id,
    createdBy: req.user._id,
    paidWith: asset.paid_with || 'cash',
  });
}

/** Reverse the acquisition posting only (never depreciation). */
async function voidAcquisition(req, asset, reason) {
  const entries = await JournalEntry.find({ tenant_id: req.tenant_id, source_id: asset._id, status: 'posted', reference: /^ASSET-/ }).select('_id');
  for (const e of entries) await accounting.voidJournalEntry(e._id, req.tenant_id, req.user._id, reason);
}

const createAsset = async (req, res) => {
  const { name, category_id, description, purchase_date, purchase_value, condition, status, assigned_to, location_id, serial_number, warranty_expiry, notes, images, branch_id } = req.body;
  const paid_with = readPaidWith(req.body.paid_with, purchase_date);
  if (!name) return res.status(400).json({ success: false, message: 'name is required.' });
  const asset_code = `AST-${Date.now().toString().slice(-6)}`;
  const asset = await Asset.create({
    tenant_id: req.tenant_id,
    branch_id: branch_id || await resolveWriteBranchId(req),
    asset_code, name, category_id: category_id || null,
    description, purchase_date: purchase_date || null,
    purchase_value: purchase_value || 0,
    paid_with,
    current_value: purchase_value || 0,
    condition: condition || 'good',
    status: status || 'active',
    assigned_to: assigned_to || null,
    location_id: location_id || null,
    serial_number, warranty_expiry: warranty_expiry || null,
    notes, images: images || [],
    created_by: req.user._id,
  });
  await audit(req, 'CREATE_ASSET', 'assets', `${req.user.name} added asset "${name}"`, { asset_code });
  await postAcquisition(req, asset).catch((err) => console.error('[Assets] GL acquisition failed:', err.message));
  res.status(201).json({ success: true, data: asset });
};

const updateAsset = async (req, res) => {
  const allowed = ['name','category_id','description','purchase_date','purchase_value','current_value','condition','status','assigned_to','location_id','serial_number','warranty_expiry','notes','images','branch_id'];
  const update = {};
  allowed.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
  // The form sends '' for a blank choice or date; that means "none".
  for (const k of ['category_id', 'assigned_to', 'location_id', 'branch_id', 'purchase_date', 'warranty_expiry']) {
    if (update[k] === '') update[k] = null;
  }
  if (update.branch_id === null) delete update.branch_id;
  if (update.purchase_value === '' || update.purchase_value === null) update.purchase_value = 0;
  if (req.body.paid_with !== undefined) {
    if (!PAID_WITH.includes(req.body.paid_with)) return res.status(400).json({ success: false, message: 'Choose how the asset was paid for.' });
    update.paid_with = req.body.paid_with;
  }
  const before = await Asset.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!before) return res.status(404).json({ success: false, message: 'Asset not found.' });

  // A change to what it cost, when, or who paid moves money in the books.
  const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');
  const moneyChanged =
    (update.purchase_value !== undefined && Number(update.purchase_value || 0) !== Number(before.purchase_value || 0))
    || (update.purchase_date !== undefined && day(update.purchase_date) !== day(before.purchase_date))
    || (update.paid_with !== undefined && update.paid_with !== (before.paid_with || 'cash'));
  if (moneyChanged) {
    const depreciated = await JournalEntry.exists({ tenant_id: req.tenant_id, source_id: before._id, status: 'posted', reference: /^DEPR-/ });
    if (depreciated) {
      return res.status(409).json({ success: false, message: 'This asset has been depreciated in your accounts, so what it cost and how it was paid can no longer change.' });
    }
  }

  let asset;
  if (moneyChanged) {
    // Books first, record second: if the new posting is refused (a closed
    // period, say) the old one is put back and nothing changes.
    const old = { purchase_value: before.purchase_value, purchase_date: before.purchase_date, paid_with: before.paid_with || 'cash' };
    before.set(update);
    if (!before.paid_with) before.paid_with = 'cash';
    try {
      await voidAcquisition(req, before, `Asset ${before.asset_code} changed`);
    } catch (err) {
      return res.status(err.status || 409).json({ success: false, message: err.message });
    }
    try {
      await postAcquisition(req, before);
    } catch (err) {
      await postAcquisition(req, { ...before.toObject(), ...old }).catch(() => {});
      return res.status(err.status || 409).json({ success: false, message: err.message });
    }
    asset = await before.save();
  } else {
    asset = await Asset.findOneAndUpdate({ _id: req.params.id, tenant_id: req.tenant_id }, update, { new: true });
  }
  await audit(req, 'UPDATE_ASSET', 'assets', `${req.user.name} updated asset "${asset.name}"`);
  res.json({ success: true, data: asset });
};

// POST /assets/:id/log — add a maintenance/transfer/repair log entry
const addAssetLog = async (req, res) => {
  const { type, notes, cost, to_location, from_location, to_employee, from_employee } = req.body;
  if (!type || !notes) return res.status(400).json({ success: false, message: 'type and notes are required.' });
  const asset = await Asset.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!asset) return res.status(404).json({ success: false, message: 'Asset not found.' });

  const log = await AssetLog.create({
    tenant_id: req.tenant_id,
    asset_id: asset._id,
    type, notes, cost: cost || 0,
    to_location: to_location || null,
    from_location: from_location || null,
    to_employee: to_employee || null,
    from_employee: from_employee || null,
    created_by: req.user._id,
  });

  // Apply side effects
  if (type === 'transfer') {
    const upd = {};
    if (to_location) upd.location_id = to_location;
    if (to_employee) upd.assigned_to = to_employee;
    await Asset.findByIdAndUpdate(asset._id, upd);
  }
  if (type === 'disposal') {
    await Asset.findByIdAndUpdate(asset._id, { status: 'disposed', condition: 'disposed' });
  }
  if (type === 'condition_change' && req.body.new_condition) {
    await Asset.findByIdAndUpdate(asset._id, { condition: req.body.new_condition });
  }

  res.status(201).json({ success: true, data: log });
};

/**
 * Delete an asset entered by mistake. Its purchase entry in the books is
 * reversed and its history removed. An asset that has been depreciated is in
 * past accounts as a real asset: that one is disposed of, not deleted.
 */
const deleteAsset = async (req, res) => {
  const asset = await Asset.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!asset) return res.status(404).json({ success: false, message: 'Asset not found.' });
  const depreciated = await JournalEntry.countDocuments({ tenant_id: req.tenant_id, source_id: asset._id, status: 'posted', reference: /^DEPR-/ });
  if (depreciated > 0) {
    return res.status(409).json({ success: false, message: 'This asset has been depreciated in your accounts, so it cannot be deleted. Record a disposal instead.' });
  }
  try {
    await accounting.voidJournalEntriesBySource(req.tenant_id, 'manual', asset._id, req.user._id, `Asset ${asset.asset_code} deleted`);
  } catch (err) {
    return res.status(409).json({ success: false, message: err.message });
  }
  await AssetLog.deleteMany({ tenant_id: req.tenant_id, asset_id: asset._id });
  await asset.deleteOne();
  await audit(req, 'DELETE_ASSET', 'assets', `${req.user.name} deleted asset "${asset.name}"`, { asset_code: asset.asset_code });
  res.json({ success: true, message: 'Asset deleted.' });
};

module.exports = {
  deleteAsset,
  getLocations, createLocation, updateLocation, deleteLocation,
  getAssetCategories, createAssetCategory, updateAssetCategory, deleteAssetCategory,
  getAssets, getAsset, createAsset, updateAsset, addAssetLog,
};

const procurement = require('../services/procurementService');
const { resolveWriteBranchId } = require('../middleware/branchScope');
const { notifyLater } = require('../services/staffNotifyService');

const money = (n) => `GHS ${Number(n || 0).toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function handleError(res, err) {
  const status = err.status || 500;
  res.status(status).json({ success: false, message: err.message || 'Request failed.' });
}

const listSuppliers = async (req, res) => {
  try {
    const data = await procurement.listSuppliers(req.tenant_id, req.query.status);
    res.json({ success: true, data });
  } catch (err) { handleError(res, err); }
};

const createSupplier = async (req, res) => {
  try {
    const data = await procurement.createSupplier(req.tenant_id, req.body);
    res.status(201).json({ success: true, data });
  } catch (err) { handleError(res, err); }
};

const updateSupplier = async (req, res) => {
  try {
    const data = await procurement.updateSupplier(req.tenant_id, req.params.id, req.body);
    res.json({ success: true, data });
  } catch (err) { handleError(res, err); }
};

const deactivateSupplier = async (req, res) => {
  try {
    await procurement.deactivateSupplier(req.tenant_id, req.params.id);
    res.json({ success: true, message: 'Supplier deactivated.' });
  } catch (err) { handleError(res, err); }
};

const restoreSupplier = async (req, res) => {
  try {
    const data = await procurement.restoreSupplier(req.tenant_id, req.params.id);
    res.json({ success: true, data, message: 'Supplier restored.' });
  } catch (err) { handleError(res, err); }
};

const deletePurchaseOrder = async (req, res) => {
  try {
    const po = await procurement.deletePurchaseOrder(req.tenant_id, req.params.id);
    res.json({ success: true, message: `${po.po_number} deleted.` });
  } catch (err) { handleError(res, err); }
};

const listPurchaseOrders = async (req, res) => {
  try {
    const data = await procurement.listPurchaseOrders(req.tenant_id, req.query, req.branchFilter);
    res.json({ success: true, data });
  } catch (err) { handleError(res, err); }
};

const getPurchaseOrder = async (req, res) => {
  try {
    const data = await procurement.getPurchaseOrder(req.tenant_id, req.params.id);
    res.json({ success: true, data });
  } catch (err) { handleError(res, err); }
};

const createPurchaseOrder = async (req, res) => {
  try {
    const data = await procurement.createPurchaseOrder(
      req.tenant_id,
      req.user._id,
      await resolveWriteBranchId(req),
      req.body,
    );
    res.status(201).json({ success: true, data });
  } catch (err) { handleError(res, err); }
};

const updatePurchaseOrder = async (req, res) => {
  try {
    const data = await procurement.updatePurchaseOrder(req.tenant_id, req.params.id, req.body);
    res.json({ success: true, data });
  } catch (err) { handleError(res, err); }
};

const submitPurchaseOrder = async (req, res) => {
  try {
    const data = await procurement.submitPurchaseOrder(req.tenant_id, req.params.id);
    res.json({ success: true, data, message: 'PO submitted for approval.' });
    notifyLater('po_submitted', {
      tenantId: req.tenant_id,
      branchId: data.branch_id,
      actor: req.user,
      title: `${data.po_number} needs approval`,
      message: `${req.user.name} submitted a purchase order for ${money(data.total_cost)}.`,
      link: '/procurement',
    });
  } catch (err) { handleError(res, err); }
};

const approvePurchaseOrder = async (req, res) => {
  try {
    const data = await procurement.approvePurchaseOrder(req.tenant_id, req.user._id, req.params.id);
    res.json({ success: true, data });
    notifyLater('po_approved', {
      tenantId: req.tenant_id,
      users: [data.created_by],
      actor: req.user,
      title: `${data.po_number} was approved`,
      message: `${req.user.name} approved it. It can now be sent to the supplier.`,
      link: '/procurement',
    });
  } catch (err) { handleError(res, err); }
};

const sendPurchaseOrder = async (req, res) => {
  try {
    const data = await procurement.sendPurchaseOrder(req.tenant_id, req.params.id);
    res.json({ success: true, data });
  } catch (err) { handleError(res, err); }
};

const cancelPurchaseOrder = async (req, res) => {
  try {
    const data = await procurement.cancelPurchaseOrder(req.tenant_id, req.params.id, req.body.reason);
    res.json({ success: true, data, message: 'PO cancelled.' });
    notifyLater('po_cancelled', {
      tenantId: req.tenant_id,
      users: [data.created_by],
      actor: req.user,
      title: `${data.po_number} was cancelled`,
      message: `${req.user.name} cancelled it.${req.body.reason ? ` Reason: ${req.body.reason}` : ''}`,
      link: '/procurement',
    });
  } catch (err) { handleError(res, err); }
};

const receiveGoods = async (req, res) => {
  try {
    await procurement.receiveGoods(req.tenant_id, req.user._id, req.params.id, req.body.items);
    res.json({ success: true, message: 'Goods received.' });
    const { PurchaseOrder } = require('../models');
    const po = await PurchaseOrder.findOne({ _id: req.params.id, tenant_id: req.tenant_id }).select('po_number status created_by branch_id total_cost amount_paid').lean();
    if (po) {
      const owed = Math.max(0, (po.total_cost || 0) - (po.amount_paid || 0));
      notifyLater('po_received', {
        tenantId: req.tenant_id,
        branchId: po.branch_id,
        users: [po.created_by],
        actor: req.user,
        title: `Goods received for ${po.po_number}`,
        message: `${po.status === 'completed' ? 'Everything has arrived' : 'Part of the order has arrived'}, checked in by ${req.user.name}.${owed ? ` ${money(owed)} is still to pay.` : ''}`,
        link: '/procurement',
      });
    }
  } catch (err) { handleError(res, err); }
};

const payPurchaseOrder = async (req, res) => {
  try {
    const result = await procurement.payPurchaseOrder(req.tenant_id, req.user._id, req.params.id, req.body);
    res.json({ success: true, data: result.po, paid: result.paid, outstanding: result.outstanding });
  } catch (err) { handleError(res, err); }
};

module.exports = {
  restoreSupplier,
  deletePurchaseOrder,
  listSuppliers,
  createSupplier,
  updateSupplier,
  deactivateSupplier,
  listPurchaseOrders,
  getPurchaseOrder,
  createPurchaseOrder,
  updatePurchaseOrder,
  submitPurchaseOrder,
  approvePurchaseOrder,
  sendPurchaseOrder,
  cancelPurchaseOrder,
  receiveGoods,
  payPurchaseOrder,
};

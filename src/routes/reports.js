const express = require('express');
const router = express.Router();
const { authenticate, requireTenant } = require('../middleware/auth');
const { requireFeature } = require('../middleware/featureFlags');
const reports = require('../controllers/reportsController');
const { Branch } = require('../models');
const { analyseBusiness } = require('../services/insightsService');

router.use(authenticate, requireTenant, requireFeature('reports'));

router.get('/reports/branches', reports.getBranches);
router.get('/reports/daily', reports.getDaily);
router.get('/reports/overview', reports.getOverview);
router.get('/reports/sales', reports.getSales);
router.get('/reports/inventory', reports.getInventory);
router.get('/reports/finance', reports.getFinance);
router.get('/reports/hr', reports.getHr);
router.get('/reports/procurement', reports.getProcurement);
router.get('/reports/crm', reports.getCrm);

// Business analysis. The owner and branch managers by default, and custom roles
// given the page (customRolePolicy has already checked that). Anyone tied to a
// branch sees only that branch, whatever they ask for.
router.get('/insights', async (req, res) => {
  if (!['business_owner', 'branch_manager', 'custom', 'platform_admin'].includes(req.user.role)) {
    return res.status(403).json({ success: false, message: 'Business analysis is not part of your role.' });
  }
  let branchId = req.user.branch_id || null;
  if (!branchId && req.query.branch_id) {
    const branch = await Branch.findOne({ _id: req.query.branch_id, tenant_id: req.tenant_id }).select('_id').lean().catch(() => null);
    if (!branch) return res.status(404).json({ success: false, message: 'Branch not found.' });
    branchId = branch._id;
  }
  const data = await analyseBusiness(req.tenant_id, { branchId, days: req.query.days });
  res.json({ success: true, data: { ...data, branch_locked: !!req.user.branch_id } });
});

module.exports = router;

const express = require('express');
const router = express.Router();
const { authenticate, requireTenant } = require('../middleware/auth');
const { requireFeature } = require('../middleware/featureFlags');
const reports = require('../controllers/reportsController');
const { Branch } = require('../models');
const { analyseBusiness } = require('../services/insightsService');
const { holdsAny } = require('../config/customRolePolicy');

// Mounted at the root: scoped to its own paths so it does not sign in (and
// audit-log) every later request a second time.
router.use(['/reports', '/insights'], authenticate, requireTenant, requireFeature('reports'));

/**
 * Who may read which report. These follow the pages that show them: the
 * Reports page (owner, accountant, HR manager) and Daily Sales (owner, branch
 * managers, sales staff, accountant). A custom role needs the page itself;
 * customRolePolicy only checks the /reports prefix, which both pages share.
 */
const REPORTS_PAGE = { roles: ['business_owner', 'accountant'], pages: ['/reports'] };
// The HR manager sees only the people and payroll part of Reports.
const HR_REPORT = { roles: ['business_owner', 'accountant', 'hr_manager'], pages: ['/reports'] };
const DAILY_PAGE = { roles: ['business_owner', 'branch_manager', 'sales_staff', 'accountant'], pages: ['/daily-sales', '/reports'] };

function allowed(user, rule) {
  if (user.role === 'platform_admin' || rule.roles.includes(user.role)) return true;
  if (user.role !== 'custom' || !user.custom_role_id?.is_active) return false;
  return holdsAny(user.custom_role_id.permissions || [], rule.pages, ['reports.view']);
}

const only = (...rules) => (req, res, next) => {
  if (rules.some((r) => allowed(req.user, r))) return next();
  return res.status(403).json({ success: false, message: 'This report is not part of your role.' });
};

/** Someone tied to a branch gets that branch's figures, whatever they ask for. */
function pinBranch(req, res, next) {
  if (req.user.branch_id) req.query.branch_id = String(req.user.branch_id);
  next();
}

router.get('/reports/branches', only(REPORTS_PAGE, HR_REPORT, DAILY_PAGE), reports.getBranches);
router.get('/reports/daily', only(DAILY_PAGE), pinBranch, reports.getDaily);
router.get('/reports/overview', only(REPORTS_PAGE), pinBranch, reports.getOverview);
router.get('/reports/sales', only(REPORTS_PAGE), pinBranch, reports.getSales);
router.get('/reports/inventory', only(REPORTS_PAGE), pinBranch, reports.getInventory);
router.get('/reports/finance', only(REPORTS_PAGE), pinBranch, reports.getFinance);
router.get('/reports/hr', only(HR_REPORT), pinBranch, reports.getHr);
router.get('/reports/procurement', only(REPORTS_PAGE), pinBranch, reports.getProcurement);
router.get('/reports/crm', only(REPORTS_PAGE), pinBranch, reports.getCrm);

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

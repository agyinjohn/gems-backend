const jwt = require('jsonwebtoken');
const { User } = require('../models');
const { resolveTenantForUser } = require('../services/tenantService');
const { applyBranchScope } = require('./branchScope');
const auditMiddleware = require('./auditMiddleware');
const { customRoleAllows, governedByRights } = require('../config/customRolePolicy');
const { STAFF_ROLES } = require('../config/rights');

const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ success: false, message: 'Access denied. No token provided.' });
    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    // A shopper's token or any other kind of pass is not a staff session.
    if (decoded.type || decoded.purpose) return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
    const user = await User.findById(decoded.id, '-password_hash').populate('custom_role_id', 'name permissions is_active');
    if (!user || !user.is_active) return res.status(401).json({ success: false, message: 'User not found or deactivated.' });
    if ((decoded.tv ?? 0) !== (user.token_version || 0)) return res.status(401).json({ success: false, message: 'Session expired. Please log in again.' });

    req.user = user;
    req.permissions = user.custom_role_id?.permissions || [];

    // A custom role reaches only the API its pages use. Checked here, once,
    // rather than on each route, so a new route cannot forget it.
    if (user.role === 'custom') {
      const role = user.custom_role_id;
      const allowed = role?.is_active && customRoleAllows(req.permissions, req.method, (req.originalUrl || '').replace(/^\/api/, ''));
      if (!allowed) return res.status(403).json({ success: false, message: 'Your role does not include access to this.' });
    }

    if (user.tenant_id) {
      const apiPath = req.originalUrl?.replace(/^\/api/, '') || req.path || '';
      const tenantContext = await resolveTenantForUser(user, apiPath);
      if (tenantContext.error) {
        return res.status(tenantContext.error.status).json({ success: false, message: tenantContext.error.message });
      }
      req.tenant = tenantContext.tenant;
      req.tenant_id = tenantContext.tenant_id;
    }

    // Resolve branch scope now that req.user (and tenant) are populated.
    applyBranchScope(req);

    // Audit logging must run after auth (needs req.user); wrap the response here.
    return auditMiddleware(req, res, next);
  } catch {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  }
};

// authorize by role string OR by permission key on a custom role
const authorize = (...roles) => (req, res, next) => {
  // business_owner always passes
  if (req.user.role === 'business_owner' || req.user.role === 'platform_admin') return next();
  // standard role match
  if (roles.includes(req.user.role)) return next();
  // custom role — where an area's rights govern the path, authenticate() has
  // already held the request against the role's pages and its create/edit/
  // delete right. So a route open to any built-in staff role is open to it too.
  // Elsewhere, and on a route kept for the owner, it needs a key the route
  // names: a page, or a right such as inventory.delete.
  if (req.user.role === 'custom' && req.user.custom_role_id?.is_active) {
    const perms = req.user.custom_role_id.permissions || [];
    const apiPath = (req.originalUrl || '').replace(/^\/api/, '');
    if (roles.some(r => STAFF_ROLES.includes(r)) && governedByRights(apiPath)) return next();
    // Named keys must be held as written: a role saved before rights existed
    // does not gain a delete that used to be the owner's alone.
    if (roles.some(r => perms.includes(r))) return next();
  }
  return res.status(403).json({ success: false, message: 'Access denied.' });
};

// permission-based check (used for fine-grained routes)
const requirePermission = (...perms) => (req, res, next) => {
  if (req.user.role === 'business_owner' || req.user.role === 'platform_admin') return next();
  const userPerms = req.permissions || [];
  if (perms.some(p => userPerms.includes(p))) return next();
  return res.status(403).json({ success: false, message: 'Access denied. Missing permission.' });
};

const platformAdminOnly = authorize('platform_admin');
const businessOwnerOnly = authorize('platform_admin', 'business_owner');
const superAdminOnly    = authorize('platform_admin', 'business_owner');

const requireTenant = (req, res, next) => {
  if (!req.tenant_id) return res.status(403).json({ success: false, message: 'No business account associated with this user.' });
  next();
};

const authenticateStoreCustomer = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ success: false, message: 'Access denied.' });
    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.type !== 'store_customer') return res.status(401).json({ success: false, message: 'Invalid customer token.' });

    const { StoreCustomer } = require('../models');
    const customer = await StoreCustomer.findById(decoded.id);
    if (!customer) return res.status(401).json({ success: false, message: 'Customer not found.' });

    req.storeCustomer = customer;
    req.tenant_id = customer.tenant_id;
    next();
  } catch {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  }
};

module.exports = { authenticate, authorize, requirePermission, platformAdminOnly, businessOwnerOnly, superAdminOnly, requireTenant, authenticateStoreCustomer };

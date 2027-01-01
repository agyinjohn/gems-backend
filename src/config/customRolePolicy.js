/**
 * What a custom role may reach on the API.
 *
 * Custom roles are built from pages (see the frontend's lib/pagePermissions.ts)
 * and a handful of action keys. This turns those into API access so the rules
 * hold when somebody skips the UI and calls an endpoint directly.
 *
 * An API prefix is reachable when the role holds at least one of the pages that
 * use it. Writing additionally needs the area's right for what the request
 * does — create, edit or delete (see rights.js) — or, for payroll, hr.payroll. A path no rule covers is refused — a new
 * endpoint is closed to custom roles until it is listed here.
 *
 * Roles saved before page-level access carry module keys ("hr.view") instead
 * of page keys and no PAGES_V2 marker; their `legacy` key keeps them working.
 */
const PAGES_V2 = 'pages.v2';
const { holdsRight, rightFor } = require('./rights');

const RULES = [
  // ── Open to every signed-in user ─────────────────────────────────────────
  { prefixes: ['/auth', '/tasks', '/todos', '/notifications', '/my-tenant', '/plan-prices', '/chat', '/marketplace', '/billing/status', '/announcements', '/staff-chat', '/calendar', '/documents'], open: true },
  // Pick-lists other screens need to render.
  { prefixes: ['/branches', '/departments', '/categories', '/locations'], openRead: true },
  { prefixes: ['/branches'], pages: ['/branches'], legacy: ['branches.manage'] },
  { prefixes: ['/departments'], pages: ['/hr/*', '/departments'], legacy: ['hr.view'], area: 'hr' },

  // ── Sales ────────────────────────────────────────────────────────────────
  { prefixes: ['/pos'], pages: ['/pos', '/pos/shifts'], legacy: ['pos.view'] },
  { prefixes: ['/orders', '/coupons', '/promotions', '/banners', '/print-requests', '/service-requests', '/reviews'],
    pages: ['/orders', '/service-requests', '/reviews', '/store-settings'], readPages: ['/pos', '/crm', '/daily-sales', '/jobs'], legacy: ['orders.view'], area: 'orders' },
  { prefixes: ['/daily-sales', '/reports'], pages: ['/reports', '/daily-sales'], legacy: ['reports.view'] },
  { prefixes: ['/dashboard'], pages: ['/dashboard'], legacy: ['dashboard.view'] },
  { prefixes: ['/insights'], pages: ['/insights'], legacy: ['reports.view'] },

  // ── Stock ────────────────────────────────────────────────────────────────
  { prefixes: ['/products', '/product-info', '/stock-movements', '/inventory', '/serials', '/categories', '/locations', '/asset-categories', '/assets'],
    pages: ['/inventory', '/assets', '/service-catalog'],
    readPages: ['/pos', '/orders', '/procurement', '/store-settings', '/projects', '/jobs', '/contracts', '/crm', '/service-requests'],
    legacy: ['inventory.view'], area: 'inventory' },
  { prefixes: ['/purchase-orders', '/suppliers', '/reorder'], pages: ['/procurement'], readPages: ['/inventory', '/accounting/*'], legacy: ['procurement.view'], area: 'procurement',
    // Approving needs its own right, so whoever raises an order cannot also approve it.
    special: [{ match: /^\/purchase-orders\/[^/]+\/approve$/, key: 'procurement.approve' }] },

  // ── Customers & work ─────────────────────────────────────────────────────
  { prefixes: ['/customers', '/leads', '/contact-history'], pages: ['/crm'],
    readPages: ['/orders', '/pos', '/projects', '/contracts', '/jobs', '/service-requests', '/accounting/*'], legacy: ['crm.view'], area: 'crm' },
  { prefixes: ['/sms', '/email'], pages: ['/messaging', '/crm'], action: null },
  { prefixes: ['/projects', '/contracts', '/jobs', '/labour'], pages: ['/projects', '/contracts', '/jobs', '/labour'], area: 'work' },

  // ── People ───────────────────────────────────────────────────────────────
  { prefixes: ['/payroll', '/loans'], pages: ['/hr/*'], legacy: ['hr.view'], action: 'hr.payroll' },
  { prefixes: ['/employees', '/appraisals', '/leave-types', '/leave-requests', '/holidays', '/attendance', '/hr', '/rota'],
    pages: ['/hr/*'], readPages: ['/projects'], legacy: ['hr.view'], area: 'hr' },
  { prefixes: ['/ess'], pages: ['/ess'], legacy: ['ess.view'] },

  // ── Money ────────────────────────────────────────────────────────────────
  { prefixes: ['/accounting', '/accounts', '/budgets', '/credit-notes', '/expenses', '/invoices', '/journal-entries', '/tax-rates', '/vendor-bills', '/payment-logs', '/refunds', '/money', '/quotes', '/receivables', '/recurring-invoices', '/petty-cash', '/capital', '/investments'],
    pages: ['/accounting/*', '/payment-logs', '/refunds', '/approvals', '/quotes', '/receivables', '/petty-cash'], readPages: ['/orders', '/projects', '/contracts'], legacy: ['accounting.view'], area: 'accounting' },
  { prefixes: ['/payouts', '/payout-methods', '/paystack'], pages: ['/payouts'] },

  // ── Settings ─────────────────────────────────────────────────────────────
  { prefixes: ['/storefront/settings', '/storefront/domain'], pages: ['/store-settings'], legacy: ['branches.manage'] },
  { prefixes: ['/billing'], pages: ['/billing'], legacy: ['billing.view'] },
  { prefixes: ['/audit-logs'], pages: ['/activity'] },
];

const matches = (apiPath, prefix) => apiPath === prefix || apiPath.startsWith(prefix + '/');
const longest = (apiPath, rule) => Math.max(...rule.prefixes.filter((p) => matches(apiPath, p)).map((p) => p.length), -1);

function holdsPage(perms, page) {
  return page.endsWith('/*')
    ? perms.some((p) => p.startsWith(`page:${page.slice(0, -1)}`))
    : perms.includes(`page:${page}`);
}

function holdsAny(perms, pages = [], legacy = []) {
  if (pages.some((p) => holdsPage(perms, p))) return true;
  return !perms.includes(PAGES_V2) && legacy.some((l) => perms.includes(l));
}

/**
 * @param {string[]} perms   the custom role's permission keys
 * @param {string}   method  HTTP method
 * @param {string}   apiPath the path after /api, query string allowed
 */
function customRoleAllows(perms, method, apiPath) {
  const path = String(apiPath || '').split('?')[0].replace(/\/+$/, '') || '/';
  const isRead = method === 'GET' || method === 'HEAD';

  // The most specific prefix decides. Rules sharing that prefix (a pick-list
  // that anyone may read, and the page that owns writes) are each given a say.
  const best = Math.max(...RULES.map((r) => longest(path, r)));
  if (best < 0) return false;
  const tied = RULES.filter((r) => longest(path, r) === best);

  return tied.some((r) => {
    if (r.open) return true;
    if (isRead && r.openRead) return true;
    const pages = isRead ? [...(r.pages || []), ...(r.readPages || [])] : (r.pages || []);
    if (!holdsAny(perms, pages, r.legacy)) return false;
    if (isRead) return true;
    if (r.action) return perms.includes(r.action);
    const special = (r.special || []).find((x) => x.match.test(path));
    if (special) return perms.includes(special.key);
    if (r.area) return holdsRight(perms, r.area, rightFor(method, path));
    return true;
  });
}

/** Is this path decided by an area's create/edit/delete rights (not a page alone, or a key like hr.payroll)? */
function governedByRights(apiPath) {
  const path = String(apiPath || '').split('?')[0].replace(/\/+$/, '') || '/';
  const best = Math.max(...RULES.map((r) => longest(path, r)));
  if (best < 0) return false;
  return RULES.filter((r) => longest(path, r) === best).some((r) => r.area && !r.open);
}

module.exports = { customRoleAllows, governedByRights, holdsAny, PAGES_V2 };

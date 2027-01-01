/**
 * What a custom role may change, area by area.
 *
 * Each area has three rights, stored on the role as keys:
 *   <area>.create   add new records
 *   <area>.edit     change existing records (and act on them: approve, receive…)
 *   <area>.delete   delete, archive, void or cancel records
 *
 * Roles saved by the role builder carry RIGHTS_V1 and are judged by those keys
 * alone. Roles saved earlier carry one "<area>.manage" key, which keeps giving
 * all three rights; an area that had no manage key (projects and jobs) stays
 * open to their page holders, as it was.
 *
 * The business owner always has every right; built-in staff roles are judged
 * by the routes themselves, as before.
 */
const RIGHTS_V1 = 'rights.v1';
const RIGHTS = ['create', 'edit', 'delete'];

const AREAS = {
  inventory:   { legacy: 'inventory.manage' },
  orders:      { legacy: 'orders.manage' },
  procurement: { legacy: 'procurement.manage' },
  crm:         { legacy: 'crm.manage' },
  work:        { legacy: null },
  hr:          { legacy: 'hr.manage' },
  accounting:  { legacy: 'accounting.manage' },
};

const STAFF_ROLES = ['branch_manager', 'sales_staff', 'warehouse_staff', 'accountant', 'hr_manager', 'procurement_officer', 'employee'];

/** Does this set of permission keys give `right` in `area`? */
function holdsRight(perms = [], area, right) {
  if (!AREAS[area]) return false;
  if (perms.includes(`${area}.${right}`)) return true;
  if (perms.includes(RIGHTS_V1)) return false;
  const legacy = AREAS[area].legacy;
  return legacy ? perms.includes(legacy) : true;
}

/** "inventory.delete" → ['inventory', 'delete'], or null for any other key. */
function parseRightKey(key) {
  const [area, right, extra] = String(key).split('.');
  return !extra && AREAS[area] && RIGHTS.includes(right) ? [area, right] : null;
}

// A POST that ends in one of these removes or reverses a record…
const DELETE_VERBS = /\/(void|cancel|withdraw|write-off|archive|bulk-delete|reverse)(\/|$)/;
// …and one that ends in one of these acts on a record that exists.
const EDIT_VERBS = /\/(approve|reject|receive|status|convert|decision|signoff|accept|ship|start|complete|publish|restore|adjust-stock|deactivate|reactivate)(\/|$)/;

/** Which right a request needs. */
function rightFor(method, apiPath) {
  const path = String(apiPath || '').split('?')[0];
  if (method === 'DELETE' || DELETE_VERBS.test(path)) return 'delete';
  if (method === 'PUT' || method === 'PATCH' || EDIT_VERBS.test(path)) return 'edit';
  return 'create';
}

module.exports = { RIGHTS_V1, RIGHTS, AREAS, STAFF_ROLES, holdsRight, parseRightKey, rightFor };

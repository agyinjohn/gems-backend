// Create / edit / delete rights for custom roles, as the API judges them.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { holdsRight, rightFor, RIGHTS_V1 } = require(path.join(__dirname, '../src/config/rights'));
const { customRoleAllows } = require(path.join(__dirname, '../src/config/customRolePolicy'));

const ID = '64b7f0c2a1b2c3d4e5f60718';

test('which right a request needs', () => {
  assert.equal(rightFor('POST', '/products'), 'create');
  assert.equal(rightFor('POST', `/projects/${ID}/tasks`), 'create');
  assert.equal(rightFor('PUT', `/products/${ID}`), 'edit');
  assert.equal(rightFor('PATCH', `/leave-requests/${ID}`), 'edit');
  assert.equal(rightFor('POST', `/purchase-orders/${ID}/receive`), 'edit');
  assert.equal(rightFor('POST', `/products/${ID}/adjust-stock`), 'edit');
  assert.equal(rightFor('DELETE', `/products/${ID}`), 'delete');
  assert.equal(rightFor('POST', `/money/received/${ID}/void`), 'delete');
  assert.equal(rightFor('POST', '/customers/bulk-delete'), 'delete');
});

test('a role from the new builder holds only the rights ticked', () => {
  const perms = ['pages.v2', RIGHTS_V1, 'page:/inventory', 'inventory.create', 'inventory.edit'];
  assert.ok(holdsRight(perms, 'inventory', 'create'));
  assert.ok(holdsRight(perms, 'inventory', 'edit'));
  assert.ok(!holdsRight(perms, 'inventory', 'delete'));
  assert.ok(customRoleAllows(perms, 'GET', '/products'));
  assert.ok(customRoleAllows(perms, 'POST', '/products'));
  assert.ok(customRoleAllows(perms, 'PUT', `/products/${ID}`));
  assert.ok(!customRoleAllows(perms, 'DELETE', `/products/${ID}`));
});

test('view-only: the page opens, nothing can be changed', () => {
  const perms = ['pages.v2', RIGHTS_V1, 'page:/crm'];
  assert.ok(customRoleAllows(perms, 'GET', '/customers'));
  assert.ok(!customRoleAllows(perms, 'POST', '/customers'));
  assert.ok(!customRoleAllows(perms, 'PUT', `/customers/${ID}`));
  assert.ok(!customRoleAllows(perms, 'DELETE', `/customers/${ID}`));
});

test('delete alone, without edit', () => {
  const perms = ['pages.v2', RIGHTS_V1, 'page:/crm', 'crm.delete'];
  assert.ok(!customRoleAllows(perms, 'PUT', `/customers/${ID}`));
  assert.ok(customRoleAllows(perms, 'DELETE', `/customers/${ID}`));
});

test('projects and jobs are now governed by rights for new roles', () => {
  const perms = ['pages.v2', RIGHTS_V1, 'page:/projects', 'work.edit'];
  assert.ok(customRoleAllows(perms, 'PUT', `/projects/${ID}`));
  assert.ok(!customRoleAllows(perms, 'POST', '/projects'));
  assert.ok(!customRoleAllows(perms, 'DELETE', `/projects/${ID}/tasks/${ID}`));
});

test('roles saved before rights keep what they had', () => {
  const manage = ['pages.v2', 'page:/inventory', 'inventory.manage'];
  assert.ok(customRoleAllows(manage, 'POST', '/products'));
  assert.ok(customRoleAllows(manage, 'DELETE', `/categories/${ID}`));
  const viewOnly = ['pages.v2', 'page:/inventory'];
  assert.ok(!customRoleAllows(viewOnly, 'POST', '/products'));
  const projects = ['pages.v2', 'page:/projects'];
  assert.ok(customRoleAllows(projects, 'PUT', `/projects/${ID}`), 'projects had no manage key and stay open');
});

test('payroll still needs its own key', () => {
  const perms = ['pages.v2', RIGHTS_V1, 'page:/hr/payroll', 'hr.create', 'hr.edit', 'hr.delete'];
  assert.ok(!customRoleAllows(perms, 'POST', '/payroll'));
  assert.ok(customRoleAllows([...perms, 'hr.payroll'], 'POST', '/payroll'));
});

test('only paths under an area\'s rights let a custom role through built-in-role routes', () => {
  const { governedByRights } = require(path.join(__dirname, '../src/config/customRolePolicy'));
  assert.ok(governedByRights(`/products/${ID}`));
  assert.ok(governedByRights('/customers'));
  assert.ok(!governedByRights('/pos/shifts/open'));
  assert.ok(!governedByRights('/payroll'));
  assert.ok(!governedByRights('/users'));
});

test('approving a purchase order needs its own right', () => {
  const perms = ['pages.v2', RIGHTS_V1, 'page:/procurement', 'procurement.create', 'procurement.edit', 'procurement.delete'];
  assert.ok(customRoleAllows(perms, 'PATCH', `/purchase-orders/${ID}/submit`));
  assert.ok(!customRoleAllows(perms, 'PATCH', `/purchase-orders/${ID}/approve`));
  assert.ok(customRoleAllows([...perms, 'procurement.approve'], 'PATCH', `/purchase-orders/${ID}/approve`));
  // Deleting a draft and archiving a supplier are deletes; restoring is an edit.
  assert.ok(!customRoleAllows(['pages.v2', RIGHTS_V1, 'page:/procurement', 'procurement.edit'], 'DELETE', `/purchase-orders/${ID}`));
  assert.ok(customRoleAllows(['pages.v2', RIGHTS_V1, 'page:/procurement', 'procurement.edit'], 'PATCH', `/suppliers/${ID}/restore`));
});

// A large business to measure against: about two years of a busy shop with
// three branches. Not a test; a fixture for test/load/timeEndpoints.js.
//
//   node test/load/seedBig.js mongodb://127.0.0.1:27018/gems_load?directConnection=true [scale]
//
// scale 1 (the default) is 60,000 orders; 0.1 is a quick run. Prints the
// owner's email and a throwaway password as JSON on the last line.
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));

const DAY = 86400000;
const pick = (a, i) => a[i % a.length];
// Deterministic, so two runs measure the same business.
let seed = 42;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

async function inBatches(Model, docs, size = 5000) {
  for (let i = 0; i < docs.length; i += size) {
    await Model.insertMany(docs.slice(i, i + size), { ordered: false, lean: true });
  }
}

async function main() {
  const uri = process.argv[2];
  const scale = Number(process.argv[3] || 1);
  if (!uri) throw new Error('usage: seedBig.js <mongo uri> [scale]');
  const n = (x) => Math.max(1, Math.round(x * scale));
  await mongoose.connect(uri);
  const M = require(path.join(ROOT, 'src/models'));
  const accounting = require(path.join(ROOT, 'src/services/accountingService'));
  await Promise.all(Object.values(M).filter((m) => m?.syncIndexes).map((m) => m.syncIndexes().catch(() => {})));

  const now = Date.now();
  const SPAN = 730 * DAY;
  const when = () => new Date(now - Math.floor(rnd() * SPAN));
  const password = require(path.join(ROOT, 'test/e2e/throwawayLogin'))();
  const hash = await bcrypt.hash(password, 10);

  const tenant = await M.Tenant.create({ business_name: 'Load Test Mart', slug: `load-${now}`, email: `load-${now}@load.test`, plan: 'enterprise', subscription_status: 'active', subscription_expires_at: new Date(now + 365 * DAY), max_users: 999 });
  const T = tenant._id;
  await accounting.seedChartOfAccounts(T);
  const acct = Object.fromEntries((await M.Account.find({ tenant_id: T }).lean()).map((a) => [a.code, a._id]));
  const branches = await M.Branch.insertMany(['Main', 'Kumasi', 'Takoradi'].map((name, i) => ({ tenant_id: T, name, slug: i ? name.toLowerCase() : 'main' })));
  const B = branches.map((b) => b._id);
  const owner = await M.User.create({ tenant_id: T, name: 'Owner', email: `owner-${now}@load.test`, password_hash: hash, role: 'business_owner' });

  // Catalogue
  const cats = await M.Category.insertMany(Array.from({ length: 40 }, (_, i) => ({ tenant_id: T, name: `Category ${i + 1}` })));
  const products = Array.from({ length: n(1500) }, (_, i) => {
    const price = int(5, 500);
    const qty = int(0, 300);
    return { _id: new mongoose.Types.ObjectId(), tenant_id: T, branch_id: pick(B, i), category_id: pick(cats, i)._id, name: `Product ${i + 1}`, sku: `SKU-${i + 1}`, price, cost_price: Math.round(price * 0.6), stock_qty: qty, low_stock_threshold: 10, is_active: i % 20 !== 0, item_type: i % 50 === 0 ? 'service' : 'product', branch_stock: B.map((b, j) => ({ branch_id: b, qty: j === 0 ? qty : int(0, 50) })) };
  });
  await inBatches(M.Product, products);

  // People
  const customers = Array.from({ length: n(8000) }, (_, i) => ({ _id: new mongoose.Types.ObjectId(), tenant_id: T, branch_id: pick(B, i), name: `Customer ${i + 1}`, phone: `024${String(i).padStart(7, '0')}`, email: i % 3 ? `c${i}@load.test` : undefined, createdAt: when() }));
  await inBatches(M.Customer, customers);
  const employees = Array.from({ length: n(60) }, (_, i) => ({ _id: new mongoose.Types.ObjectId(), tenant_id: T, branch_id: pick(B, i), employee_code: `EMP-${i + 1}`, name: `Employee ${i + 1}`, gross_salary: int(1500, 8000), status: 'active' }));
  await inBatches(M.Employee, employees);

  // Orders, their stock movements and their ledger entries
  const orders = []; const moves = []; const entries = []; const logs = [];
  for (let i = 0; i < n(60000); i++) {
    const created = when();
    const items = Array.from({ length: int(1, 4) }, () => {
      const p = pick(products, int(0, products.length - 1));
      const quantity = int(1, 3);
      return { product_id: p._id, product_name: p.name, quantity, unit_price: p.price, total: p.price * quantity, item_type: p.item_type };
    });
    const total = items.reduce((s, x) => s + x.total, 0);
    const source = i % 10 < 7 ? 'pos' : (i % 10 < 9 ? 'storefront' : 'internal');
    const paid = i % 25 !== 0;
    const _id = new mongoose.Types.ObjectId();
    const branch = pick(B, i);
    orders.push({ _id, tenant_id: T, branch_id: branch, order_number: `ORD-${i + 1}`, customer_name: pick(customers, i).name, customer_id: i % 4 ? pick(customers, i)._id : undefined, items, subtotal: total, total, payment_status: paid ? 'paid' : 'pending', status: paid ? 'completed' : 'pending', source, payment_method: 'cash', created_by: owner._id, createdAt: created, updatedAt: created });
    for (const it of items) if (it.item_type === 'product') moves.push({ tenant_id: T, branch_id: branch, product_id: it.product_id, type: 'sale', quantity: -it.quantity, source, reference: `ORD-${i + 1}`, createdAt: created });
    if (paid) {
      const cogs = Math.round(total * 0.6);
      entries.push({ tenant_id: T, reference: `SALE-${i + 1}`, description: `Sale ORD-${i + 1}`, source: 'sale', source_id: _id, entry_date: created, status: 'posted', total_debit: total + cogs, total_credit: total + cogs,
        lines: [{ account_id: acct['1001'], debit: total, credit: 0 }, { account_id: acct['4001'], debit: 0, credit: total }, { account_id: acct['5001'], debit: cogs, credit: 0 }, { account_id: acct['1120'], debit: 0, credit: cogs }], createdAt: created });
      if (source === 'storefront') logs.push({ tenant_id: T, branch_id: branch, source: 'storefront', reference: `PL-${i + 1}`, amount: total, method: 'paystack', status: 'success', createdAt: created });
    }
  }
  await inBatches(M.Order, orders);
  await inBatches(M.StockMovement, moves);
  await inBatches(M.JournalEntry, entries);
  await inBatches(M.PaymentLog, logs);

  // Money out and owed
  await inBatches(M.Expense, Array.from({ length: n(5000) }, (_, i) => ({ tenant_id: T, branch_id: pick(B, i), title: `Expense ${i + 1}`, category: pick(['Rent', 'Utilities', 'Transport', 'Supplies'], i), amount: int(20, 2000), expense_date: when(), method: 'cash' })));
  await inBatches(M.Invoice, Array.from({ length: n(3000) }, (_, i) => { const d = when(); const total = int(100, 5000); const st = pick(['sent', 'paid', 'paid', 'partially_paid', 'draft'], i); return { tenant_id: T, branch_id: pick(B, i), invoice_number: `INV-${i + 1}`, customer_name: pick(customers, i).name, customer_id: pick(customers, i)._id, issue_date: d, due_date: new Date(+d + 30 * DAY), total, amount_paid: st === 'paid' ? total : 0, amount_due: st === 'paid' ? 0 : total, status: st }; }));
  await inBatches(M.VendorBill, Array.from({ length: n(1000) }, (_, i) => { const d = when(); const total = int(100, 8000); const st = pick(['posted', 'paid', 'paid', 'partially_paid'], i); return { tenant_id: T, branch_id: pick(B, i), bill_number: `BILL-${i + 1}`, vendor_name: `Supplier ${i % 30}`, issue_date: d, due_date: new Date(+d + 30 * DAY), total, amount_due: st === 'paid' ? 0 : total, status: st }; }));
  const suppliers = await M.Supplier.insertMany(Array.from({ length: 30 }, (_, i) => ({ tenant_id: T, name: `Supplier ${i}` })));
  await inBatches(M.PurchaseOrder, Array.from({ length: n(1000) }, (_, i) => ({ tenant_id: T, branch_id: pick(B, i), po_number: `PO-${i + 1}`, supplier_id: pick(suppliers, i)._id, status: pick(['completed', 'completed', 'sent', 'draft'], i), payment_status: pick(['paid', 'unpaid'], i), total_amount: int(500, 20000), items: [{ product_id: pick(products, i)._id, product_name: pick(products, i).name, quantity: 10, unit_cost: 5, total_cost: 50 }], createdAt: when() })));

  // Staff
  const att = [];
  for (const e of employees) for (let d = 0; d < Math.round(500 * Math.min(scale, 1)); d++) att.push({ tenant_id: T, branch_id: e.branch_id, employee_id: e._id, date: new Date(now - d * DAY), status: d % 17 ? 'present' : 'absent' });
  await inBatches(M.Attendance, att);
  await inBatches(M.Lead, Array.from({ length: n(2000) }, (_, i) => ({ tenant_id: T, branch_id: pick(B, i), title: `Lead ${i + 1}`, stage: pick(['new', 'contacted', 'qualified', 'won', 'lost'], i), value: int(100, 9000), createdAt: when() })));
  await inBatches(M.AuditLog, Array.from({ length: n(50000) }, (_, i) => ({ tenant_id: T, user_id: owner._id, action: pick(['CREATE_ORDER', 'UPDATE_PRODUCT', 'LOGIN'], i), module: pick(['orders', 'inventory', 'auth'], i), description: `Action ${i}`, createdAt: when() })));

  const counts = { orders: orders.length, stock_movements: moves.length, journal_entries: entries.length, products: products.length, customers: customers.length, attendance: att.length };
  console.error(JSON.stringify(counts));
  console.log(JSON.stringify({ email: owner.email, password }));
  await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });

/**
 * Bringing a business's existing records into GEMS from a spreadsheet.
 *
 * Every kind of import follows the same two steps. `check` reads each row,
 * says what would happen (a new record, an update to one already here, or
 * why the row cannot be used) and changes nothing. `run` checks again and
 * applies the rows that passed. The browser reads the file and matches its
 * columns; this file decides what each column means and what is allowed.
 *
 * Opening balances are posted against Owner's Equity (3001), as the chart of
 * accounts' own opening balances are, so the books stay balanced and the
 * customer and supplier balances sit on real invoices and bills that can be
 * paid off in the ordinary way.
 */
const {
  Product, Category, StockMovement, Branch, Customer, Supplier, Employee, Department,
  Invoice, VendorBill, Account, JournalEntry,
} = require('../models');
const lastNumber = require('../utils/lastNumber');
const accounting = require('./accountingService');
const { uniqueSlug } = require('../utils/slug');
const { adjustBranchStock } = require('../utils/branchStock');
const { createNumbered } = require('./receivablesService');

const MAX_ROWS = 5000;
const DAY = 86400000;
const round2 = (n) => Math.round(n * 100) / 100;
const lower = (s) => String(s ?? '').trim().toLowerCase();
const text = (v, max = 500) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const blank = (v) => v === undefined || v === null || String(v).trim() === '';
const escRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const phoneKey = (v) => { const d = String(v ?? '').replace(/\D/g, ''); return d.length >= 9 ? d.slice(-9) : ''; };

/** "GHS 1,234.50", "1 234,5"? No: "1,234.50", "(500)" → -500. Returns NaN when it is not a number. */
function num(v) {
  if (typeof v === 'number') return v;
  let s = String(v ?? '').trim();
  if (!s) return NaN;
  const negative = /^\(.*\)$/.test(s) || /^-/.test(s.replace(/[^\d.\-()]/g, ''));
  s = s.replace(/[^\d.]/g, '');
  if (!s || (s.match(/\./g) || []).length > 1) return NaN;
  const n = parseFloat(s);
  return negative ? -n : n;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
/** 2026-01-31, 31/01/2026, 31-01-2026, 31 Jan 2026, or an Excel day number. Day first, as written in Ghana. */
function date(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : new Date(Date.UTC(v.getUTCFullYear(), v.getUTCMonth(), v.getUTCDate()));
  const s = String(v ?? '').trim();
  if (!s) return null;
  let m;
  const make = (y, mo, d) => {
    if (y < 100) y += 2000;
    const out = new Date(Date.UTC(y, mo, d));
    return out.getUTCMonth() === mo && out.getUTCDate() === d && y > 1900 && y < 2200 ? out : null;
  };
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s))) return make(+m[1], +m[2] - 1, +m[3]);
  if ((m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s))) return make(+m[3], +m[2] - 1, +m[1]);
  if ((m = /^(\d{1,2})[\s-]([a-z]{3,4})[a-z]*[\s,-]+(\d{2,4})$/i.exec(s)) && MONTHS[m[2].toLowerCase()] !== undefined) return make(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);
  if (/^\d{5}(\.\d+)?$/.test(s)) { const n = Math.floor(+s); if (n > 20000 && n < 80000) return new Date(Date.UTC(1899, 11, 30) + n * DAY); }
  return null;
}

/** Pick one of a set of values from what people actually type: "Full time", "full-time", "FT". */
function choice(v, options) {
  const k = lower(v).replace(/[\s-]+/g, '_');
  if (!k) return undefined;
  for (const [value, words] of Object.entries(options)) if (value === k || words.includes(k)) return value;
  return null;
}

// ── The kinds of import ──────────────────────────────────────────────────────
//
// fields: what the spreadsheet may hold. `aliases` are other headings that
// mean the same, so a file from another system or a hand-made sheet lines up
// by itself. prepare() loads what the checks compare against, once;
// check() decides one row; apply() does it.

const KINDS = {};

KINDS.products = {
  label: 'Products and services', roles: ['business_owner'],
  hint: 'Your catalogue with prices, and how many of each you have now. Rows whose SKU, barcode or name is already here update that item; stock is only set for new items.',
  fields: [
    { key: 'name', label: 'Name', required: true, aliases: ['product', 'product name', 'item', 'item name', 'description'], example: 'Cement 50kg' },
    { key: 'sku', label: 'SKU / code', aliases: ['code', 'item code', 'product code', 'sku code'], example: 'CEM-50' },
    { key: 'barcode', label: 'Barcode', aliases: ['ean', 'upc'], example: '6001234567890' },
    { key: 'category', label: 'Category', aliases: ['group', 'type', 'department'], example: 'Building' },
    { key: 'price', label: 'Selling price', required: true, aliases: ['price', 'selling price', 'unit price', 'retail price', 'sale price'], example: '95.00' },
    { key: 'cost_price', label: 'Cost price', aliases: ['cost', 'buying price', 'purchase price', 'unit cost'], example: '80.00' },
    { key: 'quantity', label: 'Quantity in stock', aliases: ['qty', 'stock', 'quantity', 'stock qty', 'on hand', 'opening stock'], example: '120' },
    { key: 'low_stock_threshold', label: 'Reorder level', aliases: ['reorder level', 'reorder point', 'minimum', 'min stock', 'low stock'], example: '20' },
    { key: 'unit', label: 'Unit', aliases: ['uom', 'unit of measure'], example: 'bag' },
    { key: 'item_type', label: 'Product or service', aliases: ['item type', 'kind'], example: 'product', help: '"service" for work you sell with no stock; anything else is a product.' },
    { key: 'brand', label: 'Brand', aliases: ['make', 'manufacturer'], example: 'Ghacem' },
    { key: 'description', label: 'Details', aliases: ['notes', 'long description'], example: '' },
  ],
  async prepare(ctx) {
    const items = await Product.find({ tenant_id: ctx.tenantId }).select('name sku barcode price cost_price category_id low_stock_threshold unit brand description item_type').lean();
    ctx.bySku = new Map(items.filter((p) => p.sku).map((p) => [lower(p.sku), p]));
    ctx.byBarcode = new Map(items.filter((p) => p.barcode).map((p) => [lower(p.barcode), p]));
    ctx.byName = new Map(items.map((p) => [lower(p.name), p]));
    const cats = await Category.find({ tenant_id: ctx.tenantId }).select('name').lean();
    ctx.categories = new Map(cats.map((c) => [lower(c.name), c]));
    ctx.catNames = new Map(cats.map((c) => [String(c._id), c.name]));
  },
  check(r, ctx) {
    const errors = [], notes = [];
    const name = text(r.name, 200);
    if (!name) errors.push('A name is needed.');
    const price = num(r.price);
    if (!(price >= 0)) errors.push('The selling price is not a number.');
    const cost = blank(r.cost_price) ? undefined : num(r.cost_price);
    if (cost !== undefined && !(cost >= 0)) errors.push('The cost price is not a number.');
    const qty = blank(r.quantity) ? 0 : num(r.quantity);
    if (!(qty >= 0)) errors.push('The quantity must be zero or more.');
    const reorder = blank(r.low_stock_threshold) ? undefined : num(r.low_stock_threshold);
    if (reorder !== undefined && !(reorder >= 0)) errors.push('The reorder level is not a number.');
    const kind = choice(r.item_type, { product: ['goods', 'item', 'stock'], service: ['services', 'labour', 'labor', 'work'] });
    if (kind === null) notes.push(`"${r.item_type}" read as a product.`);
    const sku = text(r.sku, 80), barcode = text(r.barcode, 80);

    for (const [key, value, what] of [['sku', sku, 'SKU'], ['barcode', barcode, 'barcode'], ['name', name, 'name']]) {
      if (!value) continue;
      const seenKey = `${key}:${lower(value)}`;
      if (ctx.seen.has(seenKey)) { errors.push(`The same ${what} is on row ${ctx.seen.get(seenKey)}.`); break; }
    }
    if (errors.length) return { errors, label: name || '(no name)' };
    for (const [key, value] of [['sku', sku], ['barcode', barcode], ['name', name]]) if (value) ctx.seen.set(`${key}:${lower(value)}`, ctx.rowNo);

    const existing = (sku && ctx.bySku.get(lower(sku))) || (barcode && ctx.byBarcode.get(lower(barcode))) || ctx.byName.get(lower(name));
    const catName = text(r.category, 80);
    if (catName && !ctx.categories.has(lower(catName)) && !(ctx.newCats ||= new Set()).has(lower(catName))) {
      notes.push(`New category "${catName}".`);
      ctx.newCats.add(lower(catName));
    }

    if (existing) {
      const set = {}, changes = [];
      const diff = (field, value, show = value) => {
        if (value === undefined || value === '' || value === existing[field]) return;
        set[field] = value; changes.push(`${field.replace('_', ' ')} ${existing[field] ?? '—'} → ${show}`);
      };
      if (name !== existing.name) diff('name', name);
      diff('price', round2(price));
      if (cost !== undefined) diff('cost_price', round2(cost));
      if (reorder !== undefined) diff('low_stock_threshold', reorder);
      if (barcode && barcode !== existing.barcode) diff('barcode', barcode);
      if (text(r.unit, 30)) diff('unit', text(r.unit, 30));
      if (text(r.brand, 80)) diff('brand', text(r.brand, 80));
      if (text(r.description, 2000)) diff('description', text(r.description, 2000), '(new text)');
      if (catName && lower(ctx.catNames.get(String(existing.category_id))) !== lower(catName)) { changes.push(`category → ${catName}`); }
      if (qty > 0) notes.push('Stock is not changed for items already here. Use a stock count for that.');
      if (!changes.length) return { status: 'same', label: existing.name, notes };
      return { status: 'update', label: existing.name, changes, notes, plan: { id: existing._id, set, catName } };
    }
    return {
      status: 'new', label: name, notes: qty > 0 && kind !== 'service' ? [...notes, `${qty} in stock.`] : notes,
      plan: {
        doc: {
          name, sku: sku || null, barcode: barcode || undefined, price: round2(price), cost_price: round2(cost || 0),
          low_stock_threshold: kind === 'service' ? 0 : (reorder ?? 10), unit: text(r.unit, 30) || 'piece',
          item_type: kind || 'product', brand: text(r.brand, 80), description: text(r.description, 2000),
          ...(kind === 'service' ? { unit_type: 'fixed' } : {}),
        },
        qty: kind === 'service' ? 0 : qty, catName,
      },
    };
  },
  async apply(plan, ctx) {
    let category_id;
    if (plan.catName) {
      let cat = ctx.categories.get(lower(plan.catName));
      if (!cat) {
        cat = await Category.create({ tenant_id: ctx.tenantId, name: plan.catName, scope: plan.doc?.item_type === 'service' ? 'service' : 'product' });
        ctx.categories.set(lower(plan.catName), cat);
      }
      category_id = cat._id;
    }
    if (plan.id) {
      await Product.updateOne({ _id: plan.id, tenant_id: ctx.tenantId }, { $set: { ...plan.set, ...(category_id ? { category_id } : {}) } });
      return 'updated';
    }
    const d = plan.doc;
    const product = await Product.create({
      ...d, tenant_id: ctx.tenantId, branch_id: ctx.branchId, category_id,
      sku: d.sku || `SKU-${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1296).toString(36).toUpperCase()}`,
      slug: await uniqueSlug(Product, { tenant_id: ctx.tenantId, name: d.name, fallback: 'item' }),
      stock_qty: 0, created_by: ctx.userId,
    });
    if (plan.qty > 0) {
      await adjustBranchStock(Product, product._id, ctx.branchId, plan.qty);
      await StockMovement.create({ tenant_id: ctx.tenantId, branch_id: ctx.branchId, product_id: product._id, type: 'adjustment', quantity: plan.qty, notes: 'Opening stock (import)', created_by: ctx.userId });
    }
    return 'created';
  },
};

const contactFields = (who) => [
  { key: 'name', label: 'Name', required: true, aliases: [`${who} name`, 'full name', 'contact', 'contact name'], example: who === 'customer' ? 'Ama Mensah' : 'Ghacem Ltd' },
  ...(who === 'customer' ? [{ key: 'company', label: 'Company', aliases: ['business', 'organisation', 'organization', 'company name'], example: 'Mensah Builders' }] : []),
  { key: 'phone', label: 'Phone', aliases: ['mobile', 'phone number', 'tel', 'telephone', 'contact number'], example: '024 411 1222' },
  { key: 'email', label: 'Email', aliases: ['email address', 'e-mail'], example: 'ama@example.com' },
  { key: 'address', label: 'Address', aliases: ['location', 'city', 'town'], example: 'Kumasi' },
  ...(who === 'supplier' ? [{ key: 'payment_terms', label: 'Payment terms', aliases: ['terms'], example: '30 days' }] : []),
  { key: 'notes', label: 'Notes', aliases: ['remarks', 'comment'], example: '' },
];
const emailOk = (e) => !e || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

KINDS.customers = {
  label: 'Customers', roles: ['business_owner', 'accountant'],
  hint: 'People and businesses you sell to. A row with the phone number or email of a customer already here updates them.',
  fields: contactFields('customer'),
  async prepare(ctx) {
    const list = await Customer.find({ tenant_id: ctx.tenantId }).select('name company phone email address notes').lean();
    ctx.byPhone = new Map(list.filter((c) => phoneKey(c.phone)).map((c) => [phoneKey(c.phone), c]));
    ctx.byEmail = new Map(list.filter((c) => c.email).map((c) => [lower(c.email), c]));
  },
  check(r, ctx) {
    const name = text(r.name, 150), phone = text(r.phone, 40), email = lower(r.email).slice(0, 200);
    const errors = [];
    if (!name) errors.push('A name is needed.');
    if (!emailOk(email)) errors.push('The email address does not look right.');
    const dupe = (phoneKey(phone) && ctx.seen.get(`p:${phoneKey(phone)}`)) || (email && ctx.seen.get(`e:${email}`));
    if (dupe) errors.push(`The same phone or email is on row ${dupe}.`);
    if (errors.length) return { errors, label: name || '(no name)' };
    if (phoneKey(phone)) ctx.seen.set(`p:${phoneKey(phone)}`, ctx.rowNo);
    if (email) ctx.seen.set(`e:${email}`, ctx.rowNo);
    const doc = { name, company: text(r.company, 150), phone, email, address: text(r.address, 300), notes: text(r.notes, 1000) };
    const existing = (phoneKey(phone) && ctx.byPhone.get(phoneKey(phone))) || (email && ctx.byEmail.get(email));
    if (existing) {
      const set = {}; const changes = [];
      for (const [k, v] of Object.entries(doc)) if (v && v !== (existing[k] || '')) { set[k] = v; changes.push(`${k} → ${v}`); }
      return changes.length ? { status: 'update', label: existing.company || existing.name, changes, plan: { id: existing._id, set } } : { status: 'same', label: existing.company || existing.name };
    }
    return { status: 'new', label: doc.company || name, plan: { doc } };
  },
  async apply(plan, ctx) {
    if (plan.id) { await Customer.updateOne({ _id: plan.id, tenant_id: ctx.tenantId }, { $set: plan.set }); return 'updated'; }
    await Customer.create({ ...plan.doc, tenant_id: ctx.tenantId, branch_id: ctx.branchId, segment: 'general', created_by: ctx.userId });
    return 'created';
  },
};

KINDS.suppliers = {
  label: 'Suppliers', roles: ['business_owner', 'accountant'],
  hint: 'Who you buy from. A row with the name of a supplier already here updates them.',
  fields: contactFields('supplier'),
  async prepare(ctx) {
    const list = await Supplier.find({ tenant_id: ctx.tenantId }).select('name phone email address payment_terms notes').lean();
    ctx.byName = new Map(list.map((s) => [lower(s.name), s]));
  },
  check(r, ctx) {
    const name = text(r.name, 150), email = lower(r.email).slice(0, 200);
    const errors = [];
    if (!name) errors.push('A name is needed.');
    if (!emailOk(email)) errors.push('The email address does not look right.');
    if (name && ctx.seen.has(lower(name))) errors.push(`The same supplier is on row ${ctx.seen.get(lower(name))}.`);
    if (errors.length) return { errors, label: name || '(no name)' };
    ctx.seen.set(lower(name), ctx.rowNo);
    const doc = { name, phone: text(r.phone, 40), email, address: text(r.address, 300), payment_terms: text(r.payment_terms, 80), notes: text(r.notes, 1000) };
    const existing = ctx.byName.get(lower(name));
    if (existing) {
      const set = {}; const changes = [];
      for (const [k, v] of Object.entries(doc)) if (v && v !== (existing[k] || '') && k !== 'name') { set[k] = v; changes.push(`${k} → ${v}`); }
      return changes.length ? { status: 'update', label: existing.name, changes, plan: { id: existing._id, set } } : { status: 'same', label: existing.name };
    }
    return { status: 'new', label: name, plan: { doc } };
  },
  async apply(plan, ctx) {
    if (plan.id) { await Supplier.updateOne({ _id: plan.id, tenant_id: ctx.tenantId }, { $set: plan.set }); return 'updated'; }
    await Supplier.create({ ...plan.doc, tenant_id: ctx.tenantId });
    return 'created';
  },
};

const EMPLOYMENT = { full_time: ['fulltime', 'ft', 'permanent', 'full'], part_time: ['parttime', 'pt', 'part'], contract: ['contractor', 'casual', 'temporary', 'temp'], intern: ['internship', 'national_service', 'nss', 'attachment'] };
const PAY_BY = { bank: ['bank_transfer', 'transfer'], momo: ['mobile_money', 'mobile', 'mtn', 'momo_number'], cash: [] };

KINDS.employees = {
  label: 'Employees', roles: ['business_owner', 'hr_manager'],
  hint: 'Your staff with salaries and payment details, ready for payroll. A row with the employee code or email of someone already here updates them.',
  fields: [
    { key: 'name', label: 'Full name', required: true, aliases: ['employee', 'employee name', 'staff name', 'full name'], example: 'Kofi Boateng' },
    { key: 'employee_code', label: 'Employee code', aliases: ['code', 'staff id', 'staff number', 'employee id', 'emp no'], example: 'EMP-0001', help: 'Left empty, one is given.' },
    { key: 'job_title', label: 'Job title', aliases: ['position', 'role', 'title', 'designation'], example: 'Storekeeper' },
    { key: 'department', label: 'Department', aliases: ['dept', 'unit', 'section'], example: 'Warehouse' },
    { key: 'branch', label: 'Branch', aliases: ['location', 'shop', 'site'], example: 'Main' },
    { key: 'gross_salary', label: 'Monthly gross salary', required: true, aliases: ['salary', 'gross', 'gross pay', 'basic salary', 'monthly salary', 'pay'], example: '3500' },
    { key: 'start_date', label: 'Start date', aliases: ['hire date', 'date joined', 'joined', 'employment date', 'date of employment'], example: '01/03/2024' },
    { key: 'employment_type', label: 'Employment type', aliases: ['type', 'contract type'], example: 'Full time' },
    { key: 'phone', label: 'Phone', aliases: ['mobile', 'phone number', 'tel'], example: '024 000 0000' },
    { key: 'email', label: 'Email', aliases: ['email address'], example: 'kofi@example.com' },
    { key: 'payment_method', label: 'Paid by', aliases: ['payment method', 'pay method'], example: 'Bank', help: 'Bank, MoMo or cash.' },
    { key: 'bank_name', label: 'Bank', aliases: ['bank name'], example: 'GCB' },
    { key: 'bank_branch', label: 'Bank branch', aliases: [], example: 'Adum' },
    { key: 'bank_account_name', label: 'Account name', aliases: [], example: 'Kofi Boateng' },
    { key: 'bank_account_number', label: 'Account number', aliases: ['account no', 'account number', 'acct no'], example: '1234567890' },
    { key: 'momo_number', label: 'MoMo number', aliases: ['momo', 'mobile money number', 'mobile money'], example: '' },
    { key: 'ssnit_number', label: 'SSNIT number', aliases: ['ssnit', 'ssnit no'], example: 'C123456789012' },
    { key: 'tin', label: 'TIN', aliases: ['tax id', 'tax number', 'ghana card', 'tin number'], example: '' },
    { key: 'national_id', label: 'Ghana Card number', aliases: ['ghana card number', 'national id', 'id number'], example: 'GHA-000000000-0' },
    { key: 'date_of_birth', label: 'Date of birth', aliases: ['dob', 'birth date', 'birthday'], example: '' },
    { key: 'gender', label: 'Gender', aliases: ['sex'], example: '' },
    { key: 'address', label: 'Address', aliases: ['residence', 'home address'], example: '' },
  ],
  async prepare(ctx) {
    const list = await Employee.find({ tenant_id: ctx.tenantId }).select('-photo -documents').lean();
    ctx.byCode = new Map(list.map((e) => [lower(e.employee_code), e]));
    ctx.byEmail = new Map(list.filter((e) => e.email).map((e) => [lower(e.email), e]));
    ctx.codes = new Set(list.map((e) => lower(e.employee_code)));
    const depts = await Department.find({ tenant_id: ctx.tenantId }).select('name').lean();
    ctx.departments = new Map(depts.map((d) => [lower(d.name), d]));
    const branches = await Branch.find({ tenant_id: ctx.tenantId }).select('name slug').lean();
    ctx.branches = new Map([...branches.map((b) => [lower(b.name), b]), ...branches.map((b) => [lower(b.slug), b])]);
    ctx.nextCode = list.reduce((m, e) => { const x = /^EMP-(\d+)$/i.exec(e.employee_code || ''); return x ? Math.max(m, +x[1]) : m; }, 0);
  },
  check(r, ctx) {
    const errors = [], notes = [];
    const name = text(r.name, 150);
    if (!name) errors.push('A name is needed.');
    const salary = num(r.gross_salary);
    if (!(salary >= 0)) errors.push('The salary is not a number.');
    const email = lower(r.email).slice(0, 200);
    if (!emailOk(email)) errors.push('The email address does not look right.');
    const start = blank(r.start_date) ? null : date(r.start_date);
    if (!blank(r.start_date) && !start) errors.push(`The start date "${r.start_date}" is not a date. Use 31/01/2024 or 2024-01-31.`);
    const dob = blank(r.date_of_birth) ? null : date(r.date_of_birth);
    if (!blank(r.date_of_birth) && !dob) errors.push(`The date of birth "${r.date_of_birth}" is not a date.`);
    const type = choice(r.employment_type, EMPLOYMENT);
    if (type === null) errors.push(`Employment type "${r.employment_type}": use full time, part time, contract or intern.`);
    const pay = choice(r.payment_method, PAY_BY);
    if (pay === null) errors.push(`Paid by "${r.payment_method}": use bank, MoMo or cash.`);
    const gender = choice(r.gender, { male: ['m'], female: ['f'], other: [] });
    const branchName = text(r.branch, 80);
    const branch = branchName ? ctx.branches.get(lower(branchName)) : null;
    if (branchName && !branch) errors.push(`There is no branch called "${branchName}".`);
    let code = text(r.employee_code, 40);
    if (code && ctx.seen.has(`c:${lower(code)}`)) errors.push(`The same employee code is on row ${ctx.seen.get(`c:${lower(code)}`)}.`);
    if (email && ctx.seen.has(`e:${email}`)) errors.push(`The same email is on row ${ctx.seen.get(`e:${email}`)}.`);
    if (errors.length) return { errors, label: name || '(no name)' };
    if (code) ctx.seen.set(`c:${lower(code)}`, ctx.rowNo);
    if (email) ctx.seen.set(`e:${email}`, ctx.rowNo);

    const dept = text(r.department, 80);
    if (dept && !ctx.departments.has(lower(dept)) && !ctx.newDepts?.has(lower(dept))) { notes.push(`New department "${dept}".`); (ctx.newDepts ||= new Set()).add(lower(dept)); }
    const doc = {
      name, email: email || undefined, phone: text(r.phone, 40) || undefined, job_title: text(r.job_title, 100) || undefined,
      gross_salary: round2(salary), start_date: start || undefined, employment_type: type || undefined,
      payment_method: pay || (text(r.momo_number, 40) && !text(r.bank_account_number, 40) ? 'momo' : undefined),
      bank_name: text(r.bank_name, 80) || undefined, bank_branch: text(r.bank_branch, 80) || undefined,
      bank_account_name: text(r.bank_account_name, 120) || undefined, bank_account_number: text(r.bank_account_number, 40) || undefined,
      momo_number: text(r.momo_number, 40) || undefined, ssnit_number: text(r.ssnit_number, 40) || undefined, tin: text(r.tin, 40) || undefined,
      national_id: text(r.national_id, 40) || undefined, date_of_birth: dob || undefined, gender: gender || undefined, address: text(r.address, 300) || undefined,
      branch_id: branch?._id,
    };
    for (const k of Object.keys(doc)) if (doc[k] === undefined) delete doc[k];

    const existing = (code && ctx.byCode.get(lower(code))) || (email && ctx.byEmail.get(email));
    if (existing) {
      const changes = Object.keys(doc).filter((k) => k !== 'name' || doc.name !== existing.name)
        .filter((k) => !['branch_id'].includes(k) && String(doc[k] instanceof Date ? doc[k].toISOString().slice(0, 10) : doc[k]) !== String(existing[k] ?? ''))
        .map((k) => (k === 'gross_salary' ? `salary ${existing.gross_salary} → ${doc.gross_salary}` : k.replace(/_/g, ' ')));
      if (dept) changes.push(`department → ${dept}`);
      if (!changes.length) return { status: 'same', label: existing.name };
      return { status: 'update', label: existing.name, changes, plan: { id: existing._id, set: doc, dept } };
    }
    if (!code) {
      do { ctx.nextCode += 1; code = `EMP-${String(ctx.nextCode).padStart(4, '0')}`; } while (ctx.codes.has(lower(code)));
      notes.push(`Given code ${code}.`);
    }
    ctx.codes.add(lower(code));
    return { status: 'new', label: name, notes, plan: { doc: { ...doc, employee_code: code }, dept } };
  },
  async apply(plan, ctx) {
    let department_id;
    if (plan.dept) {
      let d = ctx.departments.get(lower(plan.dept));
      if (!d) {
        d = await Department.findOneAndUpdate({ tenant_id: ctx.tenantId, name: plan.dept }, { $setOnInsert: { tenant_id: ctx.tenantId, name: plan.dept } }, { upsert: true, new: true });
        ctx.departments.set(lower(plan.dept), d);
      }
      department_id = d._id;
    }
    if (plan.id) {
      await Employee.updateOne({ _id: plan.id, tenant_id: ctx.tenantId }, { $set: { ...plan.set, ...(department_id ? { department_id } : {}) } });
      return 'updated';
    }
    await Employee.create({ ...plan.doc, tenant_id: ctx.tenantId, branch_id: plan.doc.branch_id || ctx.branchId, department_id });
    return 'created';
  },
};

// Opening balances. `as_of` is the day the business starts using GEMS for its books.

const balanceNote = (ref) => `Opening balance brought forward${ref ? ` (${ref})` : ''}.`;

KINDS.customer_balances = {
  label: 'What customers owe you', roles: ['business_owner', 'accountant'], balances: true,
  hint: 'Unpaid amounts from before you started on GEMS, one row per unpaid invoice or one per customer. Each becomes an unpaid invoice you can take payment on, remind about and see on statements.',
  fields: [
    { key: 'customer', label: 'Customer', required: true, aliases: ['name', 'customer name', 'client', 'debtor'], example: 'Mensah Builders' },
    { key: 'amount', label: 'Amount owed', required: true, aliases: ['balance', 'amount', 'outstanding', 'amount due', 'owed'], example: '2450.00' },
    { key: 'reference', label: 'Their invoice number', aliases: ['invoice', 'invoice number', 'invoice no', 'ref', 'reference'], example: 'OLD-0192' },
    { key: 'invoice_date', label: 'Invoice date', aliases: ['date', 'issue date', 'invoice date'], example: '15/11/2026' },
    { key: 'due_date', label: 'Due date', aliases: ['due', 'due on', 'payment due'], example: '15/12/2026' },
    { key: 'phone', label: 'Phone', aliases: ['mobile', 'phone number'], example: '024 411 1222' },
    { key: 'email', label: 'Email', aliases: ['email address'], example: '' },
  ],
  async prepare(ctx) {
    await KINDS.customers.prepare(ctx);
    const list = await Customer.find({ tenant_id: ctx.tenantId }).select('name company phone email').lean();
    ctx.byCustName = new Map();
    for (const c of list) { ctx.byCustName.set(lower(c.name), c); if (c.company) ctx.byCustName.set(lower(c.company), c); }
    const already = await Invoice.find({ tenant_id: ctx.tenantId, notes: /^Opening balance brought forward/ }).select('customer_name notes total').lean();
    ctx.already = new Set(already.map((i) => `${lower(i.customer_name)}|${i.notes}|${i.total}`));
  },
  check(r, ctx) {
    const errors = [], notes = [];
    const name = text(r.customer, 150);
    if (!name) errors.push('Whose balance is it? A customer name is needed.');
    const amount = num(r.amount);
    if (!(amount > 0)) errors.push(blank(r.amount) ? 'The amount is missing.' : amount === 0 ? 'The amount is zero; leave the row out.' : amount < 0 ? 'The amount is negative. A customer you owe money to is not handled here.' : 'The amount is not a number.');
    const issue = blank(r.invoice_date) ? ctx.asOf : date(r.invoice_date);
    if (!issue) errors.push(`The invoice date "${r.invoice_date}" is not a date.`);
    const due = blank(r.due_date) ? (issue || ctx.asOf) : date(r.due_date);
    if (!due) errors.push(`The due date "${r.due_date}" is not a date.`);
    if (issue && issue > ctx.asOf) errors.push('The invoice date is after the opening date.');
    if (errors.length) return { errors, label: name || '(no name)' };
    const ref = text(r.reference, 60);
    const phone = text(r.phone, 40), email = lower(r.email);
    const existing = (phoneKey(phone) && ctx.byPhone.get(phoneKey(phone))) || (email && ctx.byEmail.get(email)) || ctx.byCustName.get(lower(name));
    const label = existing ? (existing.company || existing.name) : name;
    const key = `${lower(label)}|${balanceNote(ref)}|${round2(amount)}`;
    if (ctx.already.has(key)) return { errors: ['This balance was imported before.'], label };
    if (ctx.seen.has(key)) return { errors: [`The same balance is on row ${ctx.seen.get(key)}.`], label };
    ctx.seen.set(key, ctx.rowNo);
    if (!existing) notes.push('New customer.');
    if (due < ctx.asOf) notes.push(`${Math.round((ctx.asOf - due) / DAY)} days overdue at the opening date.`);
    ctx.total = round2((ctx.total || 0) + amount);
    return { status: 'new', label, amount: round2(amount), notes, plan: { customerId: existing?._id, name, phone, email, amount: round2(amount), ref, issue, due } };
  },
  async apply(p, ctx) {
    let customerId = p.customerId;
    let customerName = p.name;
    if (!customerId) {
      const key = lower(p.name);
      let c = ctx.byCustName.get(key);
      if (!c) { c = await Customer.create({ tenant_id: ctx.tenantId, branch_id: ctx.branchId, name: p.name, phone: p.phone, email: p.email || undefined, created_by: ctx.userId }); ctx.byCustName.set(key, c); }
      customerId = c._id; customerName = c.company || c.name;
    } else {
      const c = await Customer.findById(customerId).select('name company email').lean();
      customerName = c.company || c.name;
    }
    const inv = await createNumbered({
      tenant_id: ctx.tenantId, branch_id: ctx.branchId, customer_id: customerId, customer_name: customerName, customer_email: p.email || undefined,
      issue_date: p.issue, due_date: p.due,
      lines: [{ description: p.ref ? `Opening balance, invoice ${p.ref}` : 'Opening balance', quantity: 1, unit_price: p.amount, tax_rate: 0, total: p.amount }],
      subtotal: p.amount, tax_amount: 0, total: p.amount, amount_paid: 0, amount_due: p.amount,
      status: p.due < ctx.today ? 'overdue' : 'sent', notes: balanceNote(p.ref), created_by: ctx.userId,
    });
    // Owed to the business, against the owner's equity rather than this year's sales.
    const entry = await accounting.postJournalEntry({
      tenantId: ctx.tenantId, description: `Opening balance — ${customerName}`, date: ctx.asOf, source: 'sale', sourceId: inv._id, createdBy: ctx.userId,
      reference: `OB-${inv.invoice_number}`,
      lines: [
        { accountCode: '1110', debit: p.amount, credit: 0, description: `Opening balance ${inv.invoice_number}` },
        { accountCode: '3001', debit: 0, credit: p.amount, description: `Opening balance offset ${inv.invoice_number}` },
      ],
    });
    await Invoice.updateOne({ _id: inv._id }, { $set: { journal_entry_id: entry._id } });
    return 'created';
  },
};

KINDS.supplier_balances = {
  label: 'What you owe suppliers', roles: ['business_owner', 'accountant'], balances: true,
  hint: 'Unpaid supplier bills from before you started on GEMS. Each becomes a bill you can pay from Accounting.',
  fields: [
    { key: 'supplier', label: 'Supplier', required: true, aliases: ['name', 'supplier name', 'vendor', 'creditor'], example: 'Ghacem Ltd' },
    { key: 'amount', label: 'Amount you owe', required: true, aliases: ['balance', 'amount', 'outstanding', 'amount due', 'owed'], example: '18000.00' },
    { key: 'reference', label: 'Their bill number', aliases: ['bill', 'bill number', 'invoice', 'invoice number', 'ref', 'reference'], example: 'GH-55120' },
    { key: 'bill_date', label: 'Bill date', aliases: ['date', 'invoice date'], example: '01/12/2026' },
    { key: 'due_date', label: 'Due date', aliases: ['due', 'payment due'], example: '31/12/2026' },
  ],
  async prepare(ctx) {
    await KINDS.suppliers.prepare(ctx);
    const already = await VendorBill.find({ tenant_id: ctx.tenantId, notes: /^Opening balance brought forward/ }).select('vendor_name notes total').lean();
    ctx.already = new Set(already.map((b) => `${lower(b.vendor_name)}|${b.notes}|${b.total}`));
  },
  check(r, ctx) {
    const errors = [], notes = [];
    const name = text(r.supplier, 150);
    if (!name) errors.push('A supplier name is needed.');
    const amount = num(r.amount);
    if (!(amount > 0)) errors.push(blank(r.amount) ? 'The amount is missing.' : amount === 0 ? 'The amount is zero; leave the row out.' : 'The amount must be more than zero.');
    const issue = blank(r.bill_date) ? ctx.asOf : date(r.bill_date);
    if (!issue) errors.push(`The bill date "${r.bill_date}" is not a date.`);
    const due = blank(r.due_date) ? (issue || ctx.asOf) : date(r.due_date);
    if (!due) errors.push(`The due date "${r.due_date}" is not a date.`);
    if (issue && issue > ctx.asOf) errors.push('The bill date is after the opening date.');
    if (errors.length) return { errors, label: name || '(no name)' };
    const ref = text(r.reference, 60);
    const existing = ctx.byName.get(lower(name));
    const label = existing?.name || name;
    const key = `${lower(label)}|${balanceNote(ref)}|${round2(amount)}`;
    if (ctx.already.has(key)) return { errors: ['This balance was imported before.'], label };
    if (ctx.seen.has(key)) return { errors: [`The same balance is on row ${ctx.seen.get(key)}.`], label };
    ctx.seen.set(key, ctx.rowNo);
    if (!existing) notes.push('New supplier.');
    ctx.total = round2((ctx.total || 0) + amount);
    return { status: 'new', label, amount: round2(amount), notes, plan: { supplierId: existing?._id, name: label, amount: round2(amount), ref, issue, due } };
  },
  async apply(p, ctx) {
    let supplierId = p.supplierId;
    if (!supplierId) {
      let s = ctx.byName.get(lower(p.name));
      if (!s) { s = await Supplier.create({ tenant_id: ctx.tenantId, name: p.name }); ctx.byName.set(lower(p.name), s); }
      supplierId = s._id;
    }
    let bill = null;
    for (let attempt = 0; attempt < 6 && !bill; attempt++) {
      const count = await lastNumber(VendorBill, ctx.tenantId, 'bill_number', 'BILL-');
      bill = await VendorBill.create({
        tenant_id: ctx.tenantId, branch_id: ctx.branchId, bill_number: `BILL-${String(count + 1 + attempt).padStart(5, '0')}`,
        vendor_name: p.name, supplier_id: supplierId, issue_date: p.issue, due_date: p.due,
        lines: [{ description: p.ref ? `Opening balance, bill ${p.ref}` : 'Opening balance', quantity: 1, unit_price: p.amount, total: p.amount }],
        subtotal: p.amount, tax_amount: 0, total: p.amount, amount_paid: 0, amount_due: p.amount,
        status: 'posted', notes: balanceNote(p.ref), created_by: ctx.userId,
      }).catch((err) => { if (err.code === 11000) return null; throw err; });
    }
    if (!bill) throw new Error('Could not number the bill.');
    const entry = await accounting.postJournalEntry({
      tenantId: ctx.tenantId, description: `Opening balance — ${p.name}`, date: ctx.asOf, source: 'vendor_bill', sourceId: bill._id, createdBy: ctx.userId,
      reference: `OB-${bill.bill_number}`,
      lines: [
        { accountCode: '3001', debit: p.amount, credit: 0, description: `Opening balance offset ${bill.bill_number}` },
        { accountCode: '2001', debit: 0, credit: p.amount, description: `Opening balance ${bill.bill_number}` },
      ],
    });
    await VendorBill.updateOne({ _id: bill._id }, { $set: { journal_entry_id: entry._id } });
    return 'created';
  },
};

// Accounts kept by their own lists, which must not be set by a lump sum here.
const SUBLEDGER = { 1110: 'customers (use "What customers owe you")', 2001: 'suppliers (use "What you owe suppliers")' };

KINDS.account_balances = {
  label: 'Account balances', roles: ['business_owner', 'accountant'], balances: true, together: true,
  hint: 'What each account held on the opening date: cash, bank, mobile money, stock value, equipment, loans. Posted as one entry; any difference goes to Owner\'s Equity.',
  fields: [
    { key: 'account', label: 'Account code or name', required: true, aliases: ['account', 'account code', 'code', 'account name', 'ledger'], example: '1001' },
    { key: 'debit', label: 'Debit', aliases: ['dr', 'debit balance'], example: '25000.00', help: 'Assets: what you have.' },
    { key: 'credit', label: 'Credit', aliases: ['cr', 'credit balance'], example: '', help: 'Loans and other liabilities: what you owe.' },
    { key: 'balance', label: 'Balance (instead of debit/credit)', aliases: ['amount', 'closing balance'], example: '', help: 'A positive number is the account\'s normal side.' },
  ],
  async prepare(ctx) {
    const accounts = await Account.find({ tenant_id: ctx.tenantId, is_active: true }).select('code name type is_group').lean();
    ctx.byCode = new Map(accounts.map((a) => [lower(a.code), a]));
    ctx.byAcctName = new Map(accounts.map((a) => [lower(a.name), a]));
    if (!ctx.byCode.has('3001')) ctx.fatal = "The Owner's Equity account (3001) is missing. Open Accounting → Chart of accounts and set up the standard accounts first.";
    const prior = await JournalEntry.findOne({ tenant_id: ctx.tenantId, reference: /^OPENING-/, status: 'posted' }).select('entry_date reference').lean();
    if (prior) ctx.warnings.push(`Account balances were already imported for ${new Date(prior.entry_date).toISOString().slice(0, 10)}. Importing again adds to them.`);
    ctx.debit = 0; ctx.credit = 0;
  },
  check(r, ctx) {
    const key = text(r.account, 120);
    const acct = ctx.byCode.get(lower(key)) || ctx.byAcctName.get(lower(key));
    if (!acct) return { errors: [key ? `There is no account "${key}".` : 'Which account? A code or name is needed.'], label: key || '(no account)' };
    const label = `${acct.code} ${acct.name}`;
    if (acct.is_group) return { errors: ['This is a heading, not an account you can post to.'], label };
    if (SUBLEDGER[acct.code]) return { errors: [`This account is made up of your ${SUBLEDGER[acct.code]}.`], label };
    if (acct.code === '3001') return { errors: ["Owner's Equity is worked out from the others. Leave it out."], label };
    if (ctx.seen.has(acct.code)) return { errors: [`This account is on row ${ctx.seen.get(acct.code)} too.`], label };
    let debit = blank(r.debit) ? 0 : num(r.debit), credit = blank(r.credit) ? 0 : num(r.credit);
    if (!blank(r.balance)) {
      const b = num(r.balance);
      if (Number.isNaN(b)) return { errors: ['The balance is not a number.'], label };
      const debitSide = acct.type === 'asset' || acct.type === 'expense';
      if ((b >= 0) === debitSide) { debit = Math.abs(b); credit = 0; } else { credit = Math.abs(b); debit = 0; }
    }
    if (Number.isNaN(debit) || Number.isNaN(credit) || debit < 0 || credit < 0) return { errors: ['Debit and credit must be numbers, zero or more.'], label };
    const net = round2(debit - credit);
    if (!net) return { status: 'same', label, notes: ['Nothing to post.'] };
    ctx.seen.set(acct.code, ctx.rowNo);
    ctx.debit = round2(ctx.debit + Math.max(net, 0)); ctx.credit = round2(ctx.credit + Math.max(-net, 0));
    return { status: 'new', label, amount: Math.abs(net), notes: [net > 0 ? `Debit ${net.toFixed(2)}` : `Credit ${(-net).toFixed(2)}`], plan: { code: acct.code, name: acct.name, net } };
  },
  summary(ctx) {
    const diff = round2(ctx.debit - ctx.credit);
    return { debit: ctx.debit, credit: ctx.credit, to_equity: diff, equity_text: diff > 0 ? `Owner's Equity is credited ${diff.toFixed(2)}.` : diff < 0 ? `Owner's Equity is debited ${(-diff).toFixed(2)}.` : 'Debits and credits match.' };
  },
  /** All rows as one journal entry. */
  async applyAll(plans, ctx) {
    const lines = plans.map((p) => ({ accountCode: p.code, debit: p.net > 0 ? p.net : 0, credit: p.net < 0 ? -p.net : 0, description: `Opening balance ${p.name}` }));
    const diff = round2(lines.reduce((s, l) => s + l.debit - l.credit, 0));
    if (diff) lines.push({ accountCode: '3001', debit: diff < 0 ? -diff : 0, credit: diff > 0 ? diff : 0, description: 'Opening balances offset' });
    const entry = await accounting.postJournalEntry({
      tenantId: ctx.tenantId, description: 'Opening balances', date: ctx.asOf, lines, source: 'manual', createdBy: ctx.userId,
      reference: `OPENING-${ctx.asOf.toISOString().slice(0, 10)}-${Date.now().toString(36)}`,
    });
    return { entry_id: String(entry._id) };
  },
};

// ── Running ──────────────────────────────────────────────────────────────────

/** What the page needs to know about the kinds this person may import. */
function kindsFor(role) {
  return Object.entries(KINDS).filter(([, k]) => k.roles.includes(role)).map(([key, k]) => ({
    key, label: k.label, hint: k.hint, balances: !!k.balances, together: !!k.together,
    fields: k.fields.map(({ key: f, label, required, aliases, example, help }) => ({ key: f, label, required: !!required, aliases: aliases || [], example: example || '', help: help || '' })),
  }));
}

/** Check every row. Changes nothing. */
async function check(kindKey, rows, { tenantId, userId, branchId, asOf }) {
  const kind = KINDS[kindKey];
  const today = new Date(); const todayDay = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  const ctx = { tenantId, userId, branchId, asOf: asOf || todayDay, today: todayDay, seen: new Map(), warnings: [] };
  await kind.prepare(ctx);
  const results = [];
  rows.forEach((raw, i) => {
    ctx.rowNo = i + 2;   // as numbered in the spreadsheet, under its heading row
    const row = {};
    for (const [k, v] of Object.entries(raw || {})) row[k] = typeof v === 'string' ? v.trim() : v;
    if (Object.values(row).every(blank)) { results.push({ row: ctx.rowNo, status: 'skip', label: '(empty row)' }); return; }
    const r = kind.check(row, ctx);
    results.push({ row: ctx.rowNo, status: r.errors ? 'error' : r.status, label: r.label, messages: r.errors || [...(r.changes || []), ...(r.notes || [])], amount: r.amount, plan: r.plan });
  });
  const count = (s) => results.filter((r) => r.status === s).length;
  const summary = { new: count('new'), update: count('update'), same: count('same'), error: count('error'), skip: count('skip'), ...(ctx.total !== undefined ? { total: ctx.total } : {}), ...(kind.summary ? kind.summary(ctx) : {}) };
  return { ctx, results, summary, warnings: ctx.warnings, fatal: ctx.fatal };
}

/** Check again, then apply the rows that passed. */
async function run(kindKey, rows, opts) {
  const kind = KINDS[kindKey];
  const { ctx, results, summary, warnings, fatal } = await check(kindKey, rows, opts);
  if (fatal) return { fatal };
  const todo = results.filter((r) => r.status === 'new' || r.status === 'update');
  const out = { created: 0, updated: 0, failed: [], summary, warnings };
  if (kind.together) {
    if (summary.error) return { ...out, blocked: 'Fix the rows with problems first. Account balances go in together or not at all.' };
    if (!todo.length) return out;
    out.posted = await kind.applyAll(todo.map((r) => r.plan), ctx);
    out.created = todo.length;
    return out;
  }
  for (const r of todo) {
    try {
      const done = await kind.apply(r.plan, ctx);
      if (done === 'created') out.created += 1; else out.updated += 1;
    } catch (err) {
      out.failed.push({ row: r.row, label: r.label, message: err.message });
    }
  }
  return out;
}

module.exports = { KINDS, MAX_ROWS, kindsFor, check, run, num, date };

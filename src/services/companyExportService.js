const archiver = require('archiver');
const { Readable } = require('stream');
const mongoose = require('mongoose');
const models = require('../models');
const { openFile } = require('./documentStore');

/** A stream that only opens its source once the zip gets to it, so files download one at a time. */
function lazyStream(open, label) {
  let src = null;
  return new Readable({
    read() {
      if (src) { src.resume(); return; }
      open().then((s) => {
        src = s;
        s.on('data', (chunk) => { if (!this.push(chunk)) s.pause(); });
        s.on('end', () => this.push(null));
        // One unreadable file must not sink the whole export.
        s.on('error', (err) => { console.error(`[export] ${label}:`, err.message); this.push(null); });
      }, (err) => { console.error(`[export] ${label}:`, err.message); this.push(null); });
    },
  });
}

const safePart = (s) => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '_').trim().slice(0, 80) || 'untitled';

/**
 * A full copy of one business's data, as a zip the owner keeps.
 *
 * Every table that belongs to a business (anything with a tenant_id, including
 * tables added later) goes in as JSON, one file per table, read with a cursor
 * so a large business never sits in memory at once. The lists people most often
 * want in a spreadsheet also go in as CSV.
 *
 * Sign-in secrets, payment-card tokens, provider keys and private links are
 * left out: a backup file gets emailed and copied around, and none of those are
 * needed to rebuild the business's records.
 */

// Tables that are not the business's records, or hold nothing but secrets.
const SKIP = new Set(['CardAuthorization', 'Cart', 'OtpVerification', 'PlatformSettings', 'PosCustomerDisplay']);

// Any field whose name says it is a secret, at any depth.
const SECRET = /(password|secret|_hash$|^hash$|token|otp|twofa|api_key|authorization_code|authorization_url|recovery|verification|^reset_|branch_key)/i;

function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (value instanceof mongoose.Types.ObjectId) return String(value);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__v' || SECRET.test(k)) continue;
      out[k] = scrub(v);
    }
    return out;
  }
  return value;
}

/** Tables in this export: every model with a tenant_id, plus the business itself. */
function tables() {
  return Object.entries(models)
    .filter(([name, m]) => m?.schema?.paths && !SKIP.has(name) && (name === 'Tenant' || m.schema.paths.tenant_id))
    .sort(([a], [b]) => a.localeCompare(b));
}

const fileName = (model) => model.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
const filterFor = (name, tenantId) => (name === 'Tenant' ? { _id: tenantId } : { tenant_id: tenantId });

/** A JSON array, written one record at a time. */
function jsonStream(model, filter, counts, name) {
  async function* gen() {
    yield '[\n';
    let n = 0;
    // select('+field') is not needed: hidden fields stay hidden, which is what we want.
    for await (const doc of model.find(filter).lean().cursor({ batchSize: 500 })) {
      yield `${n ? ',\n' : ''}${JSON.stringify(scrub(doc))}`;
      n += 1;
    }
    counts[name] = n;
    yield '\n]\n';
  }
  return Readable.from(gen());
}

// ── spreadsheets ─────────────────────────────────────────────────────────────
const cell = (v) => {
  if (v == null) return '';
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const pick = (obj, path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);

const CSV = {
  customers: { model: 'Customer', cols: ['name', 'company', 'phone', 'email', 'address', 'segment', 'notes', 'createdAt'] },
  products: { model: 'Product', cols: ['name', 'sku', 'barcode', 'unit', 'price', 'cost_price', 'stock_qty', 'low_stock_threshold', 'is_active'] },
  employees: { model: 'Employee', cols: ['employee_code', 'name', 'email', 'phone', 'job_title', 'employment_type', 'start_date', 'status', 'gross_salary'] },
  suppliers: { model: 'Supplier', cols: ['name', 'phone', 'email', 'address', 'payment_terms', 'is_active'] },
  invoices: { model: 'Invoice', cols: ['invoice_number', 'customer_name', 'issue_date', 'due_date', 'total', 'amount_paid', 'amount_due', 'status'] },
  orders: { model: 'Order', cols: ['order_number', 'createdAt', 'customer_name', 'customer_phone', 'source', 'total', 'payment_method', 'payment_status', 'status'] },
  expenses: { model: 'Expense', cols: ['expense_date', 'title', 'category', 'description', 'amount', 'method'] },
};

function csvStream(model, cols, tenantId) {
  async function* gen() {
    yield `${cols.join(',')}\n`;
    for await (const doc of model.find({ tenant_id: tenantId }).select(cols.join(' ')).lean().cursor({ batchSize: 500 })) {
      yield `${cols.map((c) => cell(pick(doc, c))).join(',')}\n`;
    }
  }
  return Readable.from(gen());
}

/**
 * Writes the zip to `out` (a response). Resolves with the per-table counts once
 * the last byte is written.
 */
async function writeCompanyExport(tenant, out) {
  const tenantId = tenant._id;
  const zip = archiver('zip', { zlib: { level: 6 } });
  const counts = {};
  const done = new Promise((resolve, reject) => {
    zip.on('error', reject);
    out.on('close', resolve);
    out.on('finish', resolve);
  });
  zip.pipe(out);

  for (const [name, model] of tables()) {
    zip.append(jsonStream(model, filterFor(name, tenantId), counts, name), { name: `data/${fileName(name)}.json` });
  }
  for (const [file, { model, cols }] of Object.entries(CSV)) {
    if (models[model]) zip.append(csvStream(models[model], cols, tenantId), { name: `spreadsheets/${file}.csv` });
  }
  // The current version of every file in the documents library.
  const documents = await models.CompanyDocument.find({ tenant_id: tenantId }).select('title folder versions').lean();
  const used = new Set();
  for (const d of documents) {
    const f = d.versions[d.versions.length - 1];
    if (!f) continue;
    const ext = (f.name.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0];
    let name = `documents/${safePart(d.folder)}/${safePart(d.title)}${ext}`;
    for (let i = 2; used.has(name); i++) name = `documents/${safePart(d.folder)}/${safePart(d.title)} (${i})${ext}`;
    used.add(name);
    zip.append(lazyStream(() => openFile(f), d.title), { name });
  }

  zip.append([
    `${tenant.business_name} — data export`,
    `Made ${new Date().toISOString()} by GEMS.`,
    '',
    'data/          every record the business holds, one JSON file per table.',
    'spreadsheets/  the main lists as CSV, to open in Excel or Google Sheets.',
    'documents/     the files in the documents library (latest version), by folder.',
    '',
    'Left out on purpose: passwords and sign-in codes, saved-card tokens, the',
    'keys for email and SMS providers, and private tracking links.',
    'Other files and images stay where they were uploaded; records hold their links.',
    '',
  ].join('\n'), { name: 'README.txt' });

  await zip.finalize();
  await done;
  return counts;
}

module.exports = { writeCompanyExport, scrub, tables };

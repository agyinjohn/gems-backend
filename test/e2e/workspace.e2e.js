// End-to-end: the company's own workspace.
//
// Data export, and (as they are added) announcements, staff chat, the shared
// calendar and the documents library — each against the real server and a
// real MongoDB, as the people who would use them.
//
//   docker run -d --name gems-e2e-mongo -p 27018:27017 mongo:7
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:e2e
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_ws_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6600 + Math.floor(Math.random() * 90);
const API = `http://127.0.0.1:${PORT}/api`;
const PASSWORD = require('./throwawayLogin')();
const DAY = 86400000;

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) pass++; else fail++; console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, url, token, body) {
  const res = await fetch(API + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = res.headers.get('content-type') || '';
  if (!type.includes('json')) return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

/** The files in a zip, by name: enough of the format to read what the export writes. */
function unzip(buf) {
  const files = {};
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip');
  let p = buf.readUInt32LE(end + 16);
  const count = buf.readUInt16LE(end + 10);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28); const extraLen = buf.readUInt16LE(p + 30); const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString();
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.slice(start, start + size);
    files[name] = (method === 8 ? zlib.inflateRawSync(raw) : raw).toString();
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

let server; let mongoose;

async function main() {
  const env = {
    ...process.env, NODE_ENV: 'test', PORT: String(PORT), MONGO_URI, JWT_SECRET: 'e2e-secret', RATE_LIMIT_DISABLED: 'true',
    FRONTEND_URL: 'http://localhost:3000', GTHINK_API_KEY: '', MNOTIFY_API_KEY: '', PLATFORM_GMAIL_USER: '', PLATFORM_GMAIL_APP_PASSWORD: '',
  };
  server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 200 && !/Connected to MongoDB/.test(log); i++) await sleep(150);
  if (!/Connected to MongoDB/.test(log)) throw new Error(`server did not start:\n${log}`);

  mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
  await mongoose.connect(MONGO_URI);
  const M = require(path.join(ROOT, 'src/models'));
  const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
  const hash = await bcrypt.hash(PASSWORD, 10);
  const now = Date.now();

  const business = async (name) => {
    const slug = `${name.toLowerCase().replace(/\W/g, '')}-${now}`;
    const t = await M.Tenant.create({ business_name: name, slug, email: `${slug}@e2e-ws.test`, max_users: 99, plan: 'enterprise', subscription_status: 'active', subscription_expires_at: new Date(now + 30 * DAY) });
    const branch = await M.Branch.create({ tenant_id: t._id, name: 'Main', slug: 'main' });
    return { t, branch };
  };
  const person = async (b, name, role, extra = {}) => {
    const email = `${name.toLowerCase()}-${b.t.slug}@e2e-ws.test`;
    const user = await M.User.create({ tenant_id: b.t._id, name, email, password_hash: hash, role, branch_id: role === 'business_owner' ? undefined : b.branch._id, ...extra });
    const token = (await api('POST', '/auth/login', null, { email, password: PASSWORD })).data?.token;
    return { user, token, email };
  };

  const abena = await business('Abena Stores');
  const other = await business('Other Shop');
  const owner = await person(abena, 'Abena', 'business_owner');
  const manager = await person(abena, 'Kwame', 'branch_manager');
  const clerk = await person(abena, 'Yaa', 'sales_staff');
  const otherOwner = await person(other, 'Esi', 'business_owner');
  ok('everyone signs in', owner.token && manager.token && clerk.token && otherOwner.token);

  // ── Data export ────────────────────────────────────────────────────────────
  console.log('\n# Data export');
  await M.User.updateOne({ _id: owner.user._id }, { $set: { twofa_secret: 'SECRET-TOTP-SEED', reset_code_hash: 'RESETHASH' } });
  await M.Tenant.updateOne({ _id: abena.t._id }, { $set: { 'email_settings.smtp.password': 'SMTP-PASS-XYZ', 'email_settings.api_key': 'MAIL-KEY-XYZ' } });
  await M.Customer.create([
    { tenant_id: abena.t._id, name: 'Kofi, "the" Buyer', phone: '0244000001', email: 'kofi@buyer.test' },
    { tenant_id: abena.t._id, name: 'Akua Mensah', phone: '0244000002' },
    { tenant_id: other.t._id, name: 'Not Abena Customer', phone: '0244999999' },
  ]);
  await M.Product.create({ tenant_id: abena.t._id, name: 'Rice 5kg', sku: 'RICE-5', price: 120, cost_price: 90, stock_qty: 40 });

  let r = await api('GET', '/company-data/export', manager.token);
  ok('a branch manager cannot export the business', r.status === 403, r.status);
  r = await api('GET', '/company-data/export', clerk.token);
  ok('sales staff cannot export the business', r.status === 403, r.status);
  r = await api('GET', '/company-data/export', owner.token);
  ok('the owner gets a zip', r.status === 200 && /application\/zip/.test(r.headers?.get('content-type')) && /attachment; filename=".*abenastores.*\.zip"/.test(r.headers?.get('content-disposition')), `${r.status} ${r.headers?.get('content-disposition')}`);
  const files = unzip(r.buffer);
  const names = Object.keys(files);
  ok('every table is in it', ['data/customer.json', 'data/product.json', 'data/user.json', 'data/tenant.json', 'data/branch.json', 'data/journal_entry.json'].every((f) => names.includes(f)), names.join(' '));
  ok('with a readme and spreadsheets', names.includes('README.txt') && names.includes('spreadsheets/customers.csv') && names.includes('spreadsheets/products.csv'));
  const customers = JSON.parse(files['data/customer.json']);
  ok('only this business\'s customers', customers.length === 2 && customers.every((c) => c.tenant_id === String(abena.t._id)), customers.map((c) => c.name).join());
  ok('the business record is its own', JSON.parse(files['data/tenant.json']).map((t) => t.business_name).join() === 'Abena Stores');
  const everything = Object.values(files).join('\n');
  ok('no passwords, sign-in secrets or provider keys anywhere', !/password_hash|SECRET-TOTP-SEED|RESETHASH|SMTP-PASS-XYZ|MAIL-KEY-XYZ|\$2[aby]\$/.test(everything));
  ok('nothing from the other business', !everything.includes('Not Abena Customer') && !everything.includes('Other Shop'));
  ok('people are still listed, by name and email', JSON.parse(files['data/user.json']).some((u) => u.email === owner.email && u.name === 'Abena'));
  const csv = files['spreadsheets/customers.csv'].trim().split('\n');
  ok('CSV has a header and one row per customer, quoted where needed', csv.length === 3 && csv[0].startsWith('name,') && csv.some((l) => l.startsWith('"Kofi, ""the"" Buyer"')), csv.join(' | '));
  ok('table cards hidden from the export are skipped', !names.includes('data/card_authorization.json') && !names.includes('data/cart.json'));
  await sleep(500);
  ok('the export is in the activity log', !!(await M.AuditLog.findOne({ tenant_id: abena.t._id, action: 'EXPORT_COMPANY_DATA', status: 'success' })));
}

main()
  .catch((err) => { fail++; console.error('FAIL crashed:', err); })
  .finally(async () => {
    try { if (mongoose?.connection?.readyState === 1) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } } catch {}
    server?.kill();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });

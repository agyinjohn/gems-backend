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
const PORT = 6700 + Math.floor(Math.random() * 90); // clear of ports fetch refuses (6665-6669, 6697)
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

/** A multipart upload: one file plus the details as a JSON "meta" field. */
async function upload(method, url, token, file, fields = {}) {
  const form = new FormData();
  if (file) form.append('file', new Blob([file.body], { type: file.type }), file.name);
  for (const [k, v] of Object.entries(fields)) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  const res = await fetch(API + url, { method, headers: { Authorization: `Bearer ${token}` }, body: form });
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

// A stand-in for the SMS gateway: every text is kept here to be read back.
const http = require('http');
const texts = [];
const SMS_PORT = PORT + 1000;
const smsGateway = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    try { const j = JSON.parse(body || '{}'); texts.push({ to: j.recipient || j.to, message: j.message }); } catch { texts.push({ raw: body }); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: 'success', message: 'Sent', mode: 'live', data: { id: texts.length } }));
  });
});
process.env.GTHINK_BASE_URL = `http://127.0.0.1:${SMS_PORT}`;
process.env.GTHINK_API_KEY = 'fake-sms-key';
process.env.MNOTIFY_API_KEY = '';
process.env.FRONTEND_URL = 'http://localhost:3000';

async function main() {
  await new Promise((r) => smsGateway.listen(SMS_PORT, '127.0.0.1', r));
  const env = {
    ...process.env, NODE_ENV: 'test', PORT: String(PORT), MONGO_URI, JWT_SECRET: 'e2e-secret', RATE_LIMIT_DISABLED: 'true',
    FRONTEND_URL: 'http://localhost:3000', GTHINK_API_KEY: 'fake-sms-key', GTHINK_BASE_URL: `http://127.0.0.1:${SMS_PORT}`, MNOTIFY_API_KEY: '', PLATFORM_GMAIL_USER: '', PLATFORM_GMAIL_APP_PASSWORD: '',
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

  // ── Notice board ───────────────────────────────────────────────────────────
  console.log('\n# Notice board');
  const kumasi = await M.Branch.create({ tenant_id: abena.t._id, name: 'Kumasi', slug: 'kumasi' });
  const sales = await M.Department.create({ tenant_id: abena.t._id, name: 'Sales' });
  const accts = await M.Department.create({ tenant_id: abena.t._id, name: 'Accounts' });
  const hr = await person(abena, 'Efua', 'hr_manager');
  const kumasiClerk = await person(abena, 'Kojo', 'sales_staff', { branch_id: kumasi._id });
  const accountant = await person(abena, 'Ama', 'accountant');
  await M.Employee.create({ tenant_id: abena.t._id, user_id: accountant.user._id, name: 'Ama', employee_code: 'E-AMA', department_id: accts._id, gross_salary: 1 });
  await M.Employee.create({ tenant_id: abena.t._id, user_id: clerk.user._id, name: 'Yaa', employee_code: 'E-YAA', department_id: sales._id, gross_salary: 1 });

  r = await api('POST', '/announcements', clerk.token, { title: 'Hi', body: 'x' });
  ok('sales staff cannot post notices', r.status === 403, JSON.stringify(r));
  r = await api('POST', '/announcements', owner.token, { title: '', body: 'x' });
  ok('a notice needs a title', r.status === 400);
  r = await api('POST', '/announcements', owner.token, { title: 'Office closed Friday', body: 'Public holiday. Shops open as usual.', pinned: true });
  const everyoneNotice = r.data;
  ok('owner posts to everyone', r.status === 201 && everyoneNotice.recipients === 5 && everyoneNotice.read === true, JSON.stringify(r));
  r = await api('POST', '/announcements', owner.token, { title: 'Month end', body: 'Invoices by the 28th.', audience: 'custom', department_ids: [String(accts._id)] });
  const acctNotice = r.data;
  ok('owner posts to one department', r.status === 201 && acctNotice.recipients === 1, JSON.stringify(r));
  r = await api('POST', '/announcements', manager.token, { title: 'Main branch stock count', body: 'Saturday 7am.', audience: 'everyone' });
  const branchNotice = r.data;
  ok('a branch manager\'s notice goes only to their branch', r.status === 201 && branchNotice.audience === 'custom' && branchNotice.branch_ids.join() === String(abena.branch._id), JSON.stringify(r));
  r = await api('POST', '/announcements', hr.token, { title: 'Payslips out', body: 'Check your portal.', important: true, audience: 'custom', roles: ['sales_staff'] });
  ok('HR posts an important notice to a role', r.status === 201 && r.data.recipients === 2, JSON.stringify(r));
  r = await api('POST', '/announcements', owner.token, { title: 'Nobody', body: 'x', audience: 'custom' });
  ok('a custom audience needs someone in it', r.status === 400);

  const board = async (who) => (await api('GET', '/announcements', who.token)).data.map((a) => a.title).sort().join(' | ');
  ok('the accountant sees everyone + their department + their branch', await board(accountant) === 'Main branch stock count | Month end | Office closed Friday', await board(accountant));
  ok('a Kumasi clerk does not see the main branch notice', await board(kumasiClerk) === 'Office closed Friday | Payslips out', await board(kumasiClerk));
  ok('a main-branch clerk sees the branch notice', (await board(clerk)).includes('Main branch stock count'));
  ok('the owner sees every notice', (await api('GET', '/announcements', owner.token)).data.length === 4);
  r = await api('GET', '/announcements', clerk.token);
  ok('pinned first', r.data[0].title === 'Office closed Friday', r.data.map((a) => a.title).join());
  ok('readers do not see read counts', r.data.every((a) => a.read_count === undefined && a.can_manage === false));
  r = await api('GET', '/announcements/unread-count', clerk.token);
  ok('clerk has 3 unread', r.data.count === 3, JSON.stringify(r));
  await api('POST', `/announcements/${everyoneNotice.id}/read`, clerk.token);
  await api('POST', `/announcements/${everyoneNotice.id}/read`, clerk.token);
  ok('reading one leaves 2', (await api('GET', '/announcements/unread-count', clerk.token)).data.count === 2);
  r = await api('POST', `/announcements/${acctNotice.id}/read`, clerk.token);
  ok('cannot open a notice not addressed to you', r.status === 404);
  r = await api('GET', `/announcements/${everyoneNotice.id}/readers`, owner.token);
  ok('the owner sees who read it, once each', r.data.length === 5 && r.data.filter((p) => p.read_at).map((p) => p.name).join() === 'Yaa', JSON.stringify(r.data));
  r = await api('GET', `/announcements/${everyoneNotice.id}/readers`, clerk.token);
  ok('a reader cannot see the read list', r.status === 403);
  r = await api('PUT', `/announcements/${branchNotice.id}`, hr.token, { title: 'Changed' });
  ok('only the author or owner can edit', r.status === 403);
  r = await api('PUT', `/announcements/${branchNotice.id}`, manager.token, { title: 'Main branch stock count (moved to Sunday)', expires_at: '2000-01-01' });
  ok('the author edits it, and an end date in the past takes it off the board', r.success && !(await board(clerk)).includes('stock count'), JSON.stringify(r));
  ok('still there with ?all=1', (await api('GET', '/announcements?all=1', manager.token)).data.some((a) => a.title.includes('Sunday')));
  await sleep(600);
  ok('everyone it reached got a notification', (await M.Notification.countDocuments({ tenant_id: abena.t._id, event: 'announcement', title: 'Office closed Friday' })) === 5);
  ok('the important one is its own event', (await M.Notification.countDocuments({ event: 'announcement_important', title: /^Important: Payslips out/ })) === 2);
  r = await api('GET', '/announcements', otherOwner.token);
  ok('another business sees none of it', r.data.length === 0);
  r = await api('DELETE', `/announcements/${acctNotice.id}`, owner.token);
  ok('the owner removes a notice', r.success && !(await board(accountant)).includes('Month end'));

  // ── Staff chat ─────────────────────────────────────────────────────────────
  console.log('\n# Staff chat');
  const { io } = require(path.join(ROOT, 'node_modules/socket.io-client'));
  const live = (who) => new Promise((resolve) => {
    const got = [];
    const sock = io(`http://127.0.0.1:${PORT}`, { transports: ['websocket'], auth: { token: who.token }, forceNew: true });
    sock.on('staff_message', (m) => got.push(m));
    sock.on('connect', () => resolve({ sock, got }));
  });
  const yaaLive = await live(clerk);
  const kwameLive = await live(manager);

  r = await api('GET', '/staff-chat/people', clerk.token);
  ok('colleagues listed, not yourself or other businesses', r.data.length === 5 && !r.data.some((p) => p.id === String(clerk.user._id)) && !r.data.some((p) => p.name === 'Esi'), r.data.map((p) => p.name).join());
  r = await api('POST', '/staff-chat/direct', clerk.token, { user_id: String(otherOwner.user._id) });
  ok('cannot message someone in another business', r.status === 400);
  r = await api('POST', '/staff-chat/direct', clerk.token, { user_id: String(manager.user._id) });
  const dm = r.data;
  ok('Yaa opens a chat with Kwame', r.success && dm.kind === 'direct' && dm.name === 'Kwame', JSON.stringify(r));
  r = await api('POST', '/staff-chat/direct', manager.token, { user_id: String(clerk.user._id) });
  ok('Kwame opening it gets the same chat', r.data.id === dm.id && r.data.name === 'Yaa');
  r = await api('POST', `/staff-chat/conversations/${dm.id}/messages`, clerk.token, { body: 'Can I leave at 4 today?' });
  ok('Yaa sends a message', r.status === 201 && r.data.sender_name === 'Yaa');
  await sleep(400);
  ok('Kwame gets it live', kwameLive.got.some((m) => m.body === 'Can I leave at 4 today?'), JSON.stringify(kwameLive.got));
  ok('Yaa\'s other tabs get it too', yaaLive.got.some((m) => m.body === 'Can I leave at 4 today?'));
  r = await api('GET', '/staff-chat/unread', manager.token);
  ok('Kwame has one unread chat', r.data.count === 1, JSON.stringify(r));
  ok('Yaa has none (her own message)', (await api('GET', '/staff-chat/unread', clerk.token)).data.count === 0);
  r = await api('GET', '/staff-chat/conversations', manager.token);
  ok('Kwame\'s list shows it with the preview and 1 unread', r.data[0].id === dm.id && r.data[0].unread === 1 && r.data[0].last_message_preview === 'Can I leave at 4 today?', JSON.stringify(r.data[0]));
  await api('POST', `/staff-chat/conversations/${dm.id}/read`, manager.token);
  ok('reading clears it', (await api('GET', '/staff-chat/unread', manager.token)).data.count === 0);
  r = await api('GET', `/staff-chat/conversations/${dm.id}/messages`, accountant.token);
  ok('someone outside the chat cannot read it', r.status === 404);
  r = await api('POST', `/staff-chat/conversations/${dm.id}/messages`, otherOwner.token, { body: 'hi' });
  ok('nor can another business write to it', r.status === 404);

  // the connection drops and comes back: messages still arrive
  kwameLive.sock.disconnect();
  const kwameAgain = await live(manager);
  await api('POST', `/staff-chat/conversations/${dm.id}/messages`, clerk.token, { body: 'After the reconnect' });
  await sleep(400);
  ok('after reconnecting, messages still arrive live', kwameAgain.got.some((m) => m.body === 'After the reconnect'));

  r = await api('POST', '/staff-chat/groups', owner.token, { name: 'Managers', member_ids: [String(manager.user._id), String(hr.user._id), String(otherOwner.user._id)] });
  const group = r.data;
  ok('owner makes a group (other businesses quietly left out)', r.status === 201 && group.members.length === 3 && group.name === 'Managers', JSON.stringify(r));
  await api('POST', `/staff-chat/conversations/${group.id}/messages`, hr.token, { body: 'Payroll on Thursday' });
  await sleep(300);
  ok('group members get group messages live', kwameAgain.got.some((m) => m.body === 'Payroll on Thursday'));
  ok('non-members do not', !yaaLive.got.some((m) => m.body === 'Payroll on Thursday'));
  r = await api('PATCH', `/staff-chat/groups/${group.id}`, hr.token, { remove: [String(manager.user._id)] });
  ok('a member cannot remove others', r.status === 403);
  r = await api('PATCH', `/staff-chat/groups/${group.id}`, hr.token, { add: [String(accountant.user._id)], name: 'Managers & accounts' });
  ok('a member adds someone and renames it', r.success && r.data.members.length === 4 && r.data.name === 'Managers & accounts', JSON.stringify(r));
  r = await api('PATCH', `/staff-chat/groups/${group.id}`, manager.token, { remove: [String(manager.user._id)] });
  ok('anyone can leave', r.success && r.data === null);
  ok('and then cannot read it', (await api('GET', `/staff-chat/conversations/${group.id}/messages`, manager.token)).status === 404);
  r = await api('GET', `/staff-chat/conversations/${group.id}/messages`, accountant.token);
  ok('a newcomer reads the history', r.data.map((m) => m.body).join() === 'Payroll on Thursday');

  const mine = (await api('GET', `/staff-chat/conversations/${dm.id}/messages`, clerk.token)).data[0];
  r = await api('DELETE', `/staff-chat/messages/${mine.id}`, manager.token);
  ok('you cannot remove someone else\'s message', r.status === 403);
  r = await api('DELETE', `/staff-chat/messages/${mine.id}`, clerk.token);
  const after = (await api('GET', `/staff-chat/conversations/${dm.id}/messages`, manager.token)).data;
  ok('the sender removes their own; it shows as removed', r.success && after[0].deleted && after[0].body === '', JSON.stringify(after[0]));

  for (let i = 0; i < 60; i++) await api('POST', `/staff-chat/conversations/${dm.id}/messages`, clerk.token, { body: `msg ${i}` });
  r = await api('GET', `/staff-chat/conversations/${dm.id}/messages`, manager.token);
  ok('messages come 50 at a time, newest last', r.data.length === 50 && r.more && r.data.at(-1).body === 'msg 59', `${r.data.length} ${r.data.at(-1)?.body}`);
  const older = await api('GET', `/staff-chat/conversations/${dm.id}/messages?before=${encodeURIComponent(r.data[0].created_at)}`, manager.token);
  ok('and older ones page back', older.data.length === 12 && !older.more, `${older.data.length}`);
  [yaaLive, kwameAgain].forEach((l) => l.sock.disconnect());

  // ── Calendar ───────────────────────────────────────────────────────────────
  console.log('\n# Calendar');
  const T = abena.t._id;
  const yaaEmp = await M.Employee.findOne({ user_id: clerk.user._id });
  await M.Employee.updateOne({ _id: yaaEmp._id }, { date_of_birth: new Date('1990-03-15'), branch_id: abena.branch._id });
  await M.PublicHoliday.create({ tenant_id: T, name: 'Independence Day', date: new Date('2020-03-06'), is_recurring: true });
  await M.PublicHoliday.create({ tenant_id: other.t._id, name: 'Their holiday', date: new Date('2027-03-02') });
  await M.LeaveRequest.create({ tenant_id: T, branch_id: abena.branch._id, employee_id: yaaEmp._id, start_date: new Date('2027-03-08'), end_date: new Date('2027-03-10'), status: 'approved' });
  await M.LeaveRequest.create({ tenant_id: T, branch_id: abena.branch._id, employee_id: yaaEmp._id, start_date: new Date('2027-03-17'), end_date: new Date('2027-03-17'), status: 'pending' });
  await M.WorkTask.create({ tenant_id: T, title: 'Shelf labels', assignee_id: yaaEmp._id, assigned_by: manager.user._id, due_date: new Date('2027-03-12') });
  const raw = (name, doc) => mongoose.connection.collection(name).insertOne({ tenant_id: T, createdAt: new Date(), updatedAt: new Date(), ...doc });
  await raw('invoices', { branch_id: abena.branch._id, invoice_number: 'INV-77', customer_name: 'Kofi Ltd', status: 'sent', amount_due: 500, total: 500, due_date: new Date('2027-03-20') });
  await raw('invoices', { branch_id: abena.branch._id, invoice_number: 'INV-78', customer_name: 'Paid Ltd', status: 'paid', amount_due: 0, total: 50, due_date: new Date('2027-03-20') });
  await raw('purchaseorders', { branch_id: abena.branch._id, po_number: 'PO-9', status: 'approved', expected_date: new Date('2027-03-22') });
  await raw('contracts', { branch_id: abena.branch._id, contract_number: 'C-1', title: 'Cleaning', status: 'active', end_date: new Date('2027-03-25') });

  const MARCH = 'from=2027-03-01T00:00:00Z&to=2027-04-01T00:00:00Z';
  const cal = async (who, q = MARCH) => (await api('GET', `/calendar?${q}`, who.token)).data || [];
  const titles = (items, source) => items.filter((i) => !source || i.source === source).map((i) => i.title);

  r = await api('GET', '/calendar', clerk.token);
  ok('a range is needed', r.status === 400);
  r = await api('GET', '/calendar?from=2027-01-01&to=2027-12-31', clerk.token);
  ok('and it cannot be a whole year', r.status === 400);

  let items = await cal(clerk);
  ok('a yearly holiday shows in every year', titles(items, 'holiday').join() === 'Independence Day' && items.find((i) => i.source === 'holiday').start === '2027-03-06', JSON.stringify(items.filter((i) => i.source === 'holiday')));
  ok('another business\'s holiday does not', !titles(items).includes('Their holiday'));
  ok('birthdays show for colleagues', titles(await cal(accountant), 'birthday').join() === 'Yaa’s birthday');
  ok('your own approved leave shows, pending does not', titles(items, 'leave').join() === 'You on annual leave' && items.find((i) => i.source === 'leave').end === '2027-03-10');
  ok('your task due shows', titles(items, 'task').join() === 'Task due: Shelf labels');
  ok('money and stock dates are not shown to sales staff', !items.some((i) => ['invoice', 'purchase_order', 'contract'].includes(i.source)), titles(items).join(' | '));
  items = await cal(manager);
  ok('the branch manager sees leave in their branch', titles(items, 'leave').join() === 'Yaa on annual leave');
  ok('and the task they gave out', titles(items, 'task').join() === 'Yaa · due: Shelf labels');
  ok('the HR manager sees leave', titles(await cal(hr), 'leave').join() === 'Yaa on annual leave');
  ok('the accountant does not see other people\'s leave', titles(await cal(accountant), 'leave').length === 0);
  ok('the accountant sees unpaid invoices falling due', titles(await cal(accountant), 'invoice').join() === 'Invoice INV-77 due · Kofi Ltd');
  items = await cal(owner);
  ok('the owner sees deliveries and contracts ending', titles(items, 'purchase_order').join() === 'PO-9 expected' && titles(items, 'contract').join() === 'Contract ends: Cleaning', titles(items).join(' | '));
  ok('another business sees none of it', (await cal(otherOwner)).filter((i) => i.source !== 'holiday').length === 0 && titles(await cal(otherOwner), 'holiday').join() === 'Their holiday');

  r = await api('POST', '/calendar/events', clerk.token, { title: 'Stock check with Kwame', kind: 'meeting', start_at: '2027-03-11T10:00:00Z', end_at: '2027-03-11T09:00:00Z' });
  ok('an event cannot end before it starts', r.status === 400);
  r = await api('POST', '/calendar/events', clerk.token, { title: 'Everyone party', start_at: '2027-03-11T10:00:00Z', audience: 'everyone' });
  ok('sales staff cannot put events in everyone\'s calendar', r.status === 403);
  r = await api('POST', '/calendar/events', clerk.token, { title: 'Stock check with Kwame', kind: 'meeting', location: 'Store room', start_at: '2027-03-11T10:00:00Z', end_at: '2027-03-11T11:00:00Z', user_ids: [String(manager.user._id), String(otherOwner.user._id)], reminder_minutes: 15 });
  const meeting = r.data;
  ok('anyone can invite colleagues (other businesses dropped)', r.status === 201 && meeting.invited.map((p) => p.name).join() === 'Kwame' && meeting.can_manage, JSON.stringify(r));
  ok('the invitee sees it', titles(await cal(manager), 'event').includes('Stock check with Kwame'));
  ok('others do not', !titles(await cal(accountant), 'event').includes('Stock check with Kwame'));
  ok('a timed event keeps its times', (await cal(manager)).find((i) => i.title === 'Stock check with Kwame').start === '2027-03-11T10:00:00.000Z');
  await sleep(500);
  ok('the invitee is told', (await M.Notification.countDocuments({ user_id: manager.user._id, event: 'calendar_invite', title: /Stock check/ })) === 1);
  ok('the reminder is armed 15 minutes before', (await M.CalendarEvent.findById(meeting.id)).next_remind_at.toISOString() === '2027-03-11T09:45:00.000Z');
  r = await api('GET', `/calendar/events/${meeting.id}`, accountant.token);
  ok('someone not invited cannot open it', r.status === 404);
  r = await api('GET', `/calendar/events/${meeting.id}`, otherOwner.token);
  ok('nor can another business', r.status === 404);
  r = await api('PUT', `/calendar/events/${meeting.id}`, manager.token, { title: 'Mine now' });
  ok('an invitee cannot change it', r.status === 403);
  r = await api('PUT', `/calendar/events/${meeting.id}`, clerk.token, { start_at: '2027-03-12T14:00:00Z', end_at: '2027-03-12T15:00:00Z' });
  ok('the maker moves it', r.success && r.data.start_at === '2027-03-12T14:00:00.000Z');
  await sleep(500);
  ok('and the invitee is told it moved', (await M.Notification.countDocuments({ user_id: manager.user._id, event: 'calendar_invite', title: /^Moved: Stock check/ })) === 1);

  r = await api('POST', '/calendar/events', owner.token, { title: 'Weekly stock count', all_day: true, start_at: '2027-03-05', repeat: 'weekly', repeat_until: '2027-03-31', audience: 'everyone' });
  ok('the owner adds a weekly event for everyone', r.status === 201, JSON.stringify(r));
  items = (await cal(kumasiClerk)).filter((i) => i.title === 'Weekly stock count');
  ok('it repeats every week until its end', items.map((i) => i.start).join() === '2027-03-05,2027-03-12,2027-03-19,2027-03-26' && items.every((i) => i.all_day && i.event_id === r.data.id), JSON.stringify(items));
  r = await api('POST', '/calendar/events', manager.token, { title: 'Main branch meeting', start_at: '2027-03-15T08:00:00Z', audience: 'everyone' });
  ok('a branch manager\'s event goes to their branch only', r.status === 201 && r.data.audience === 'custom' && r.data.branch_ids.join() === String(abena.branch._id), JSON.stringify(r));
  ok('a main-branch clerk sees it', titles(await cal(clerk), 'event').includes('Main branch meeting'));
  ok('a Kumasi clerk does not', !titles(await cal(kumasiClerk), 'event').includes('Main branch meeting'));
  ok('an hour-long default when no end is given', (await cal(clerk)).find((i) => i.title === 'Main branch meeting').end === '2027-03-15T09:00:00.000Z');

  // Reminders: an event soon enough that its reminder is already due.
  const { runCalendarReminders } = require(path.join(ROOT, 'src/controllers/calendarController'));
  const soon = new Date(Date.now() + 10 * 60000);
  r = await api('POST', '/calendar/events', clerk.token, { title: 'Quick huddle', start_at: soon.toISOString(), user_ids: [String(accountant.user._id)], reminder_minutes: 15 });
  ok('a reminder already due is sent straight away', (await M.CalendarEvent.findById(r.data.id)).next_remind_at <= new Date());
  await runCalendarReminders(new Date());
  await sleep(400);
  ok('everyone in it is reminded', (await M.Notification.countDocuments({ event: 'calendar_reminder', title: 'Coming up: Quick huddle' })) === 2);
  ok('and not reminded twice', (await M.CalendarEvent.findById(r.data.id)).next_remind_at === null);
  await runCalendarReminders(new Date());
  await sleep(300);
  ok('a second run sends nothing more', (await M.Notification.countDocuments({ event: 'calendar_reminder', title: 'Coming up: Quick huddle' })) === 2);

  r = await api('DELETE', `/calendar/events/${meeting.id}`, manager.token);
  ok('an invitee cannot remove it', r.status === 403);
  r = await api('DELETE', `/calendar/events/${meeting.id}`, clerk.token);
  await sleep(500);
  ok('the maker removes it and the invitee is told', r.success && (await M.Notification.countDocuments({ user_id: manager.user._id, title: /^Cancelled: Stock check/ })) === 1);
  ok('it is gone from the calendar', !titles(await cal(manager), 'event').includes('Stock check with Kwame'));

  // ── Documents library ──────────────────────────────────────────────────────
  console.log('\n# Documents');
  const pdf = (text) => ({ name: 'Staff handbook.pdf', type: 'application/pdf', body: Buffer.from(`%PDF-1.4\n${text}\n%%EOF`) });

  r = await upload('POST', '/documents', clerk.token, pdf('x'), { meta: { title: 'Mine' } });
  ok('sales staff cannot add documents', r.status === 403, JSON.stringify(r));
  r = await upload('POST', '/documents', owner.token, null, { meta: { title: 'Nothing' } });
  ok('a file is needed', r.status === 400);
  r = await upload('POST', '/documents', owner.token, { name: 'run.html', type: 'text/html', body: Buffer.from('<script>alert(1)</script>') }, { meta: {} });
  ok('web pages and programs are refused', r.status === 400 && /cannot go in the library/.test(r.message), JSON.stringify(r));
  r = await upload('POST', '/documents', owner.token, { name: 'big.pdf', type: 'application/pdf', body: Buffer.alloc(21 * 1024 * 1024) }, { meta: {} });
  ok('files over 20 MB are refused', r.status === 400 && /20 MB/.test(r.message), JSON.stringify(r).slice(0, 200));

  r = await upload('POST', '/documents', owner.token, pdf('handbook v1'), { meta: { folder: 'Policies', tags: 'hr, Rules', requires_ack: true } });
  const handbook = r.data;
  ok('the owner adds a handbook everyone must confirm', r.status === 201 && handbook.title === 'Staff handbook' && handbook.folder === 'Policies' && handbook.tags.join() === 'hr,rules' && handbook.requires_ack && handbook.ack_count === 0, JSON.stringify(r));
  r = await upload('POST', '/documents', hr.token, { name: 'payroll.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: Buffer.from('PK fake sheet') }, { meta: { title: 'Payroll template', folder: 'HR', audience: 'custom', roles: ['accountant'] } });
  const payroll = r.data;
  ok('HR shares a file with accountants only', r.status === 201 && payroll.roles.join() === 'accountant', JSON.stringify(r));
  r = await upload('POST', '/documents', manager.token, pdf('rota'), { meta: { title: 'Main branch rota', folder: 'Branch', audience: 'everyone' } });
  ok('a branch manager\'s document is for their branch', r.status === 201 && r.data.branch_ids.join() === String(abena.branch._id));
  r = await upload('POST', '/documents', owner.token, pdf('licence'), { meta: { title: 'Business operating permit', folder: 'Licences', audience: 'custom', roles: ['business_owner'], expires_at: new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10) } });
  const permit = r.data;
  ok('a permit with an expiry date', r.status === 201 && permit.expires_at);

  const lib = async (who, q = '') => (await api('GET', `/documents${q}`, who.token));
  r = await lib(clerk);
  ok('the clerk sees the handbook and their branch\'s rota', r.data.map((d) => d.title).sort().join() === 'Main branch rota,Staff handbook', r.data.map((d) => d.title).join());
  ok('and is asked to confirm one', r.to_confirm === 1 && r.can_upload === false);
  ok('folders are counted', r.folders.map((f) => `${f.name}:${f.count}`).join() === 'Branch:1,Policies:1', JSON.stringify(r.folders));
  ok('the Kumasi clerk does not see the main branch rota', (await lib(kumasiClerk)).data.map((d) => d.title).join() === 'Staff handbook');
  ok('accountants see the payroll template', (await lib(accountant)).data.some((d) => d.title === 'Payroll template'));
  ok('others do not', !(await lib(clerk)).data.some((d) => d.title === 'Payroll template'));
  ok('the owner sees everything', (await lib(owner)).data.length === 4);
  ok('search finds by tag', (await lib(clerk, '?q=rules')).data.map((d) => d.title).join() === 'Staff handbook');
  ok('and by folder', (await lib(owner, '?folder=Licences')).data.map((d) => d.title).join() === 'Business operating permit');
  ok('another business sees none of it', (await lib(otherOwner)).data.length === 0);

  r = await api('GET', `/documents/${handbook.id}/download`, clerk.token);
  ok('the clerk downloads it, byte for byte', r.status === 200 && r.buffer.toString().includes('handbook v1') && /attachment; filename="Staff handbook.pdf"/.test(r.headers.get('content-disposition')), `${r.status} ${r.headers?.get('content-disposition')}`);
  r = await api('GET', `/documents/${handbook.id}/download?inline=1`, clerk.token);
  ok('a PDF can open in the browser', /^inline/.test(r.headers.get('content-disposition')) && r.headers.get('content-type') === 'application/pdf' && r.headers.get('cache-control').includes('no-store'));
  r = await api('GET', `/documents/${payroll.id}/download?inline=1`, accountant.token);
  ok('a spreadsheet always downloads', /^attachment/.test(r.headers.get('content-disposition')));
  r = await api('GET', `/documents/${payroll.id}/download`, clerk.token);
  ok('a document not shared with you cannot be downloaded', r.status === 404);
  r = await api('GET', `/documents/${handbook.id}/download`, otherOwner.token);
  ok('nor from another business', r.status === 404);
  r = await fetch(`${API}/documents/${handbook.id}/download`);
  ok('nor without signing in', r.status === 401);

  await api('POST', `/documents/${handbook.id}/acknowledge`, clerk.token);
  await api('POST', `/documents/${handbook.id}/acknowledge`, clerk.token);
  r = await lib(clerk);
  ok('confirming clears the ask', r.to_confirm === 0 && r.data.find((d) => d.id === handbook.id).acknowledged_at);
  r = await api('GET', `/documents/${handbook.id}/acknowledgements`, owner.token);
  ok('the owner sees who has confirmed, once each', r.data.filter((p) => p.confirmed_at).map((p) => p.name).join() === 'Yaa' && r.data.length === 5, JSON.stringify(r.data));
  r = await api('GET', `/documents/${handbook.id}/acknowledgements`, clerk.token);
  ok('staff cannot see that list', r.status === 403);
  r = await api('POST', `/documents/${payroll.id}/acknowledge`, accountant.token);
  ok('a document that does not ask cannot be confirmed', r.status === 400);

  r = await upload('POST', `/documents/${handbook.id}/versions`, hr.token, pdf('v2'), { note: 'x' });
  ok('only the person who added it, or the owner, adds versions', r.status === 403);
  r = await upload('POST', `/documents/${handbook.id}/versions`, owner.token, pdf('handbook v2'), { note: 'New leave rules' });
  ok('the owner uploads version 2', r.status === 201 && r.data.file.version === 2 && r.data.version_count === 2, JSON.stringify(r));
  r = await api('GET', `/documents/${handbook.id}/download`, clerk.token);
  ok('downloads now give version 2', r.buffer.toString().includes('handbook v2'));
  r = await api('GET', `/documents/${handbook.id}/download?version=1`, clerk.token);
  ok('version 1 is still there', r.buffer.toString().includes('handbook v1'));
  ok('a new version must be confirmed again', (await lib(clerk)).to_confirm === 1);
  r = await api('GET', `/documents/${handbook.id}`, clerk.token);
  ok('the history lists both, newest first', r.data.versions.map((v) => `${v.version}:${v.note}`).join() === '2:New leave rules,1:', JSON.stringify(r.data.versions));

  r = await api('PUT', `/documents/${payroll.id}`, hr.token, { audience: 'custom', roles: ['accountant', 'sales_staff'] });
  ok('the uploader widens who can open it', r.success && (await lib(clerk)).data.some((d) => d.title === 'Payroll template'));
  r = await api('PUT', `/documents/${payroll.id}`, clerk.token, { title: 'Hacked' });
  ok('staff cannot change it', r.status === 403);
  await sleep(600);
  ok('people are told when a document is shared with them', (await M.Notification.countDocuments({ user_id: clerk.user._id, event: 'document_shared' })) >= 3);
  ok('confirmation documents say so', (await M.Notification.countDocuments({ user_id: clerk.user._id, title: 'Please read: Staff handbook' })) === 1);

  // The permit is 10 days from running out.
  const { runDueAlerts } = require(path.join(ROOT, 'src/utils/dueAlerts'));
  await runDueAlerts(new Date());
  await runDueAlerts(new Date());
  await sleep(400);
  ok('the owner is warned once that the permit runs out', (await M.Notification.countDocuments({ event: 'document_expiring', user_id: owner.user._id, title: /^Business operating permit expires in (9|10) days/ })) === 1);
  items = await cal(owner, `from=${new Date().toISOString()}&to=${new Date(Date.now() + 40 * DAY).toISOString()}`);
  ok('and it is in the owner\'s calendar', items.some((i) => i.source === 'document' && i.title === 'Expires: Business operating permit'));
  ok('but not the clerk\'s', !(await cal(clerk, `from=${new Date().toISOString()}&to=${new Date(Date.now() + 40 * DAY).toISOString()}`)).some((i) => i.source === 'document'));

  r = await api('GET', '/company-data/export', owner.token);
  const zipped = unzip(r.buffer);
  ok('the company export carries the library files', zipped['documents/Policies/Staff handbook.pdf']?.toString().includes('handbook v2') && !!zipped['documents/HR/Payroll template.xlsx'], Object.keys(zipped).filter((n) => n.startsWith('documents/')).join());

  const stored = mongoose.connection.collection('company_documents.files');
  const before = await stored.countDocuments({ 'metadata.tenant_id': String(T) });
  r = await api('DELETE', `/documents/${handbook.id}`, owner.token);
  ok('removing a document removes every stored version', r.success && (await stored.countDocuments({ 'metadata.tenant_id': String(T) })) === before - 2, `${before}`);
  ok('and it is gone', (await api('GET', `/documents/${handbook.id}`, owner.token)).status === 404);

  // ── Quotes ─────────────────────────────────────────────────────────────────
  console.log('\n# Quotes');
  const kofi = await M.Customer.create({ tenant_id: T, name: 'Kofi Mensah', company: 'Mensah Builders', email: 'kofi@e2e-ws.test', phone: '0244000111' });
  const lines = [{ description: 'Cement bags', quantity: 2, unit_price: 100, tax_rate: 15 }, { description: 'Delivery', quantity: 1, unit_price: 50 }];

  r = await api('POST', '/quotes', clerk.token, { customer_id: String(kofi._id), lines: [] });
  ok('a quote needs lines', r.status === 400);
  r = await api('POST', '/quotes', clerk.token, { customer_id: String(kofi._id), lines: [{ description: 'x', quantity: 0, unit_price: 5 }] });
  ok('and quantities above zero', r.status === 400 && /quantity/.test(r.message));
  r = await api('POST', '/quotes', clerk.token, { customer_name: 'Walk-in', lines, issue_date: '2027-02-10', valid_until: '2027-02-01' });
  ok('it cannot run out before it is issued', r.status === 400);
  r = await api('POST', '/quotes', hr.token, { customer_name: 'Walk-in', lines });
  ok('HR cannot write quotes', r.status === 403);
  r = await api('POST', '/quotes', clerk.token, { customer_id: String(kofi._id), lines, notes: 'Prices include delivery to site.' });
  const quote = r.data;
  ok('sales staff write a quote for a customer', r.status === 201 && quote.quote_number === 'QT-00001' && quote.customer_name === 'Mensah Builders' && quote.customer_email === 'kofi@e2e-ws.test' && quote.status === 'draft', JSON.stringify(r));
  ok('totals worked out with tax per line', quote.subtotal === 250 && quote.tax_amount === 30 && quote.total === 280 && quote.lines[0].total === 230, JSON.stringify(quote));
  ok('valid for 30 days by default', Math.round((new Date(quote.valid_until) - new Date(quote.issue_date)) / DAY) === 30);
  ok('no customer link until it is sent', quote.link === null && quote.public_token === undefined);
  r = await api('POST', '/quotes', owner.token, { kind: 'proforma', customer_name: 'Ama Traders', lines });
  const proforma = r.data;
  ok('a proforma has its own numbers', r.status === 201 && proforma.quote_number === 'PF-00001');

  r = await api('GET', '/quotes', owner.token);
  ok('the owner sees both, with a summary', r.data.length === 2 && r.summary.draft.count === 2 && r.summary.draft.total === 560, JSON.stringify(r.summary));
  ok('a clerk at another branch does not see them', (await api('GET', '/quotes', kumasiClerk.token)).data.length === 0);
  ok('another business does not', (await api('GET', `/quotes/${quote.id}`, otherOwner.token)).status === 404);
  ok('search by customer', (await api('GET', '/quotes?q=mensah', owner.token)).data.map((x) => x.quote_number).join() === 'QT-00001');

  r = await api('POST', `/quotes/${proforma.id}/send`, owner.token, { channel: 'email' });
  ok('emailing needs an address', r.status === 400 && /email/.test(r.message));
  r = await api('POST', `/quotes/${quote.id}/send`, clerk.token, { channel: 'link' });
  ok('sending marks it sent and makes the customer link', r.success && r.data.status === 'sent' && /\/q\/[A-Za-z0-9_-]{20,}$/.test(r.data.link), JSON.stringify(r));
  const token = r.data.link.split('/q/')[1];
  r = await api('POST', `/quotes/${quote.id}/send`, clerk.token, { channel: 'link' });
  ok('sending again keeps the same link', r.data.link.endsWith(token));

  r = await api('GET', `/quote-link/${token}`);
  ok('the customer opens it without signing in', r.success && r.data.quote_number === 'QT-00001' && r.data.total === 280 && r.data.business.name === 'Abena Stores', JSON.stringify(r).slice(0, 300));
  ok('and sees nothing internal', !('tenant_id' in r.data) && !('created_by' in r.data) && !('customer_id' in r.data) && !JSON.stringify(r.data).includes(String(T)));
  ok('opening it is noted', !!(await M.Quote.findById(quote.id)).viewed_at);
  r = await api('GET', '/quote-link/not-a-real-token-at-all-xx');
  ok('a made-up link finds nothing', r.status === 404);

  r = await api('POST', `/quote-link/${token}/respond`, null, { decision: 'accepted' });
  ok('accepting needs a name', r.status === 400);
  r = await api('POST', `/quote-link/${token}/respond`, null, { decision: 'accepted', name: 'Kofi Mensah' });
  ok('the customer accepts', r.success && r.data.status === 'accepted' && r.data.decided_by_name === 'Kofi Mensah', JSON.stringify(r));
  r = await api('POST', `/quote-link/${token}/respond`, null, { decision: 'declined', name: 'Someone else' });
  ok('it cannot be answered twice', r.status === 400 && /already been accepted/.test(r.message), JSON.stringify(r));
  await sleep(500);
  ok('the writer and the owner are told', (await M.Notification.countDocuments({ event: 'quote_answered', title: 'QT-00001 accepted by Mensah Builders' })) === 2);
  r = await api('PUT', `/quotes/${quote.id}`, clerk.token, { notes: 'changed' });
  ok('an accepted quote cannot be edited', r.status === 400 && /Duplicate/.test(r.message));

  r = await api('POST', `/quotes/${quote.id}/convert`, hr.token, {});
  ok('HR cannot make invoices', r.status === 403);
  r = await api('POST', `/quotes/${quote.id}/convert`, clerk.token, { due_date: '2027-01-31' });
  const made = r.data?.invoice;
  ok('the accepted quote becomes a draft invoice', r.status === 201 && /^INV-\d{5}$/.test(made.invoice_number) && made.status === 'draft' && made.total === 280 && r.data.quote.status === 'converted', JSON.stringify(r));
  const inv = await M.Invoice.findById(made.id).lean();
  ok('with the same customer, lines and totals, linked back', inv.customer_id.equals(kofi._id) && inv.lines.length === 2 && inv.lines[0].total === 230 && inv.tax_amount === 30 && String(inv.quote_id) === quote.id && inv.notes.startsWith('From quote QT-00001') && inv.branch_id.equals(abena.branch._id), JSON.stringify(inv).slice(0, 400));
  ok('nothing is posted to the books yet', !inv.journal_entry_id);
  r = await api('POST', `/quotes/${quote.id}/convert`, clerk.token, {});
  ok('it cannot become two invoices', r.status === 400);
  r = await api('GET', `/quotes/${quote.id}`, clerk.token);
  ok('the quote links to its invoice', r.data.invoice.invoice_number === made.invoice_number);

  // Two clicks at once on another quote make one invoice.
  r = await api('POST', `/quotes/${quote.id}/duplicate`, clerk.token);
  const copy = r.data;
  ok('duplicating makes a fresh draft', r.status === 201 && copy.quote_number === 'QT-00002' && copy.status === 'draft' && copy.total === 280);
  const before2 = await M.Invoice.countDocuments({ tenant_id: T });
  const both = await Promise.all([1, 2].map(() => api('POST', `/quotes/${copy.id}/convert`, owner.token, {})));
  ok('two clicks at once make one invoice', both.filter((x) => x.status === 201).length === 1 && (await M.Invoice.countDocuments({ tenant_id: T })) === before2 + 1, both.map((x) => x.status).join());

  r = await api('POST', `/quotes/${proforma.id}/decision`, owner.token, { decision: 'declined', reason: 'Went elsewhere' });
  ok('staff record a decline given by phone', r.success && r.data.status === 'declined' && r.data.decline_reason === 'Went elsewhere' && !r.data.decided_online);
  r = await api('DELETE', `/quotes/${proforma.id}`, owner.token);
  ok('only drafts can be deleted', r.status === 400);

  r = await api('POST', '/quotes', clerk.token, { customer_name: 'Late Ltd', lines });
  const late = r.data;
  await api('POST', `/quotes/${late.id}/send`, clerk.token, {});
  const lateToken = (await api('GET', `/quotes/${late.id}`, clerk.token)).data.link.split('/q/')[1];
  await M.Quote.updateOne({ _id: late.id }, { $set: { valid_until: new Date(Date.now() - 2 * DAY) } });
  ok('a quote past its date shows as expired', (await api('GET', `/quotes/${late.id}`, clerk.token)).data.status === 'expired');
  r = await api('POST', `/quote-link/${lateToken}/respond`, null, { decision: 'accepted', name: 'Late' });
  ok('and the customer cannot accept it', r.status === 400 && /run out/.test(r.message));
  r = await api('POST', `/quotes/${late.id}/send`, clerk.token, {});
  ok('nor can it be sent again until its date moves', r.status === 400);
  r = await api('PUT', `/quotes/${late.id}`, clerk.token, { valid_until: new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10) });
  ok('a new date brings it back', r.success && r.data.status === 'sent');
  r = await api('POST', '/quotes', clerk.token, { customer_name: 'Draft only', lines });
  r = await api('DELETE', `/quotes/${r.data.id}`, clerk.token);
  ok('a draft can be deleted', r.success);

  // ── Receivables ────────────────────────────────────────────────────────────
  console.log('\n# Receivables');
  const recv = require(path.join(ROOT, 'src/services/receivablesService'));
  await M.Tenant.updateOne({ _id: T }, { $set: { sms_credits: 100 } });
  await require(path.join(ROOT, 'src/services/accountingService')).seedChartOfAccounts(T);
  const kwame = await M.Customer.create({ tenant_id: T, name: 'Kwame Asare', company: 'Kwame Ltd', email: 'kwame@e2e-ws.test', phone: '0244111222' });
  const ago = (d) => new Date(Date.now() - d * DAY);
  const invoice = async (fields, { issue, due, paid = 0, send = true }) => {
    const made = (await api('POST', '/invoices', owner.token, { due_date: due.toISOString(), lines: [{ description: 'Goods', quantity: 1, unit_price: fields.total }], ...fields })).data;
    if (send) await api('PATCH', `/invoices/${made.id || made._id}/send`, owner.token);
    await M.Invoice.updateOne({ _id: made.id || made._id }, { $set: { issue_date: issue, due_date: due } });
    if (paid) {
      await api('POST', `/invoices/${made.id || made._id}/payments`, owner.token, { amount: paid, method: 'mobile_money', date: ago(20).toISOString() });
    }
    return String(made.id || made._id);
  };
  // Clear the quote invoices out of the way so the sums below are just these.
  await M.Invoice.updateMany({ tenant_id: T }, { $set: { status: 'void' } });
  const invA = await invoice({ customer_id: String(kwame._id), customer_name: 'Kwame Ltd', total: 500 }, { issue: ago(40), due: ago(10), paid: 200 });
  const invB = await invoice({ customer_id: String(kwame._id), customer_name: 'Kwame Ltd', total: 300 }, { issue: ago(5), due: new Date(Date.now() + 2 * DAY) });
  const invC = await invoice({ customer_name: 'Cash Customer', total: 100 }, { issue: ago(70), due: ago(40) });
  await invoice({ customer_id: String(kwame._id), customer_name: 'Kwame Ltd', total: 999 }, { issue: ago(3), due: ago(1), send: false });

  r = await api('GET', '/receivables', clerk.token);
  ok('sales staff cannot see receivables', r.status === 403);
  r = await api('GET', '/receivables', accountant.token);
  const tot = r.data?.totals;
  ok('who owes: totals and ageing', r.success && tot.due === 700 && tot.overdue === 400 && tot.current === 300 && tot.d1_30 === 300 && tot.d31_60 === 100 && tot.invoices === 3, JSON.stringify(tot));
  ok('worst first, with contact details', r.data.customers[0].name === 'Kwame Ltd' && r.data.customers[0].due === 600 && r.data.customers[0].phone === '0244111222' && r.data.customers[0].oldest_days === 10 && r.data.customers[1].name === 'Cash Customer' && r.data.customers[1].customer_id === null, JSON.stringify(r.data.customers));
  ok('drafts are not owed', !r.data.customers.some((c) => c.due >= 999));
  ok('another business sees nothing', (await api('GET', '/receivables', otherOwner.token)).data.customers.length === 0);

  // A refund (credit note) makes part of an invoice owed again.
  r = await api('POST', '/credit-notes', owner.token, { invoice_id: invA, amount: 50, reason: 'Returned one item' });
  ok('credit note given', r.status === 201, JSON.stringify(r));
  r = await api('GET', `/receivables/statement?customer_id=${kwame._id}&from=${ago(30).toISOString().slice(0, 10)}`, accountant.token);
  const st = r.data;
  ok('statement carries the earlier balance forward', r.success && st.opening === 500, JSON.stringify(st && { opening: st.opening, lines: st.lines }));
  ok('then the payment, the refund and the new invoice', st.lines.map((l) => `${l.type}:${l.debit || -l.credit}`).join() === 'payment:-200,invoice:300,refund:50', st.lines.map((l) => `${l.type}:${l.debit || -l.credit}`).join());
  ok('closing balance is what is still unpaid', st.closing === 650 && st.outstanding === 650 && st.lines[st.lines.length - 1].balance === 650 && st.aging.d1_30 === 350 && st.aging.current === 300, JSON.stringify({ c: st.closing, o: st.outstanding, a: st.aging }));
  ok('statement names the customer and business', st.customer.name === 'Kwame Ltd' && st.customer.phone === '0244111222' && st.business.name === 'Abena Stores');
  r = await api('GET', '/receivables/statement?name=Cash%20Customer', accountant.token);
  ok('a customer without a record, by name', r.success && r.data.closing === 100 && r.data.open_invoices[0].days_late === 40, JSON.stringify(r).slice(0, 300));

  r = await api('POST', '/receivables/statement/send', owner.token, { customer_id: String(kwame._id), channel: 'sms' });
  ok('statement texted to the customer', r.success && texts.some((t) => /balance is GHS 650\.00/.test(t.message) && /GHS 350\.00 is overdue/.test(t.message)), JSON.stringify(texts.slice(-1)));
  r = await api('POST', '/receivables/statement/send', owner.token, { customer_id: String(kwame._id), channel: 'email' });
  ok('emailing says why it failed when email is not set up', r.status === 502 && /could not be sent/.test(r.message), JSON.stringify(r));
  r = await api('POST', '/receivables/statement/send', owner.token, { name: 'Cash Customer', channel: 'sms' });
  ok('no phone, no text', r.status === 400 && /no phone/.test(r.message));

  // Reminder settings
  r = await api('PUT', '/receivables/settings', accountant.token, { after_days: '1, x' });
  ok('bad days are refused', r.status === 400);
  r = await api('PUT', '/receivables/settings', clerk.token, { reminders_on: true });
  ok('sales staff cannot change reminders', r.status === 403);
  r = await api('PUT', '/receivables/settings', owner.token, { reminders_on: true, by_email: false, by_sms: false });
  ok('a way to send is needed', r.status === 400 && /email, text or both/.test(r.message));
  r = await api('PUT', '/receivables/settings', owner.token, { reminders_on: true, by_email: false, by_sms: true, before_days: 3, after_days: [14, 1, 7], note: 'Pay by MoMo to 0244 000 000.' });
  ok('reminders switched on', r.success && r.data.reminders_on && r.data.after_days.join() === '1,7,14');

  let sent0 = texts.length;
  let run = await recv.runCustomerReminders(new Date());
  const sentNow = texts.slice(sent0);
  ok('one reminder per invoice, the latest step only', run.sent === 2 && run.skipped === 5 && sentNow.length === 2, JSON.stringify({ run, sentNow }));
  ok('the late one says it is unpaid', sentNow.some((t) => /INV-\d+ has GHS 350\.00 unpaid/.test(t.message) && /10 days ago/.test(t.message)), JSON.stringify(sentNow));
  ok('the coming one is a friendly reminder', sentNow.some((t) => /a reminder that invoice INV-\d+ \(GHS 300\.00\) is due/.test(t.message)));
  const a1 = await M.Invoice.findById(invA).lean();
  ok('earlier steps noted as skipped', a1.reminder_log.map((x) => `${x.step}:${x.sent ? 'sent' : x.reason}`).join() === 'before:skipped,after:1:skipped,after:7:sent', a1.reminder_log.map((x) => `${x.step}:${x.sent ? 'sent' : x.reason}`).join());
  const c1 = await M.Invoice.findById(invC).lean();
  ok('no phone on file is noted', c1.reminder_log.some((x) => x.step === 'after:14' && !x.sent && x.reason === 'no_phone'), JSON.stringify(c1.reminder_log));
  sent0 = texts.length;
  run = await recv.runCustomerReminders(new Date());
  ok('running again sends nothing', run.sent === 0 && texts.length === sent0);

  r = await api('PUT', `/receivables/invoices/${invB}/reminders`, accountant.token, { paused: true });
  ok('reminders paused for one invoice', r.success && r.data.reminders_paused);
  sent0 = texts.length;
  run = await recv.runCustomerReminders(new Date(Date.now() + 5 * DAY));
  ok('later: the late one gets its next step, the paused one nothing', run.sent === 1 && /INV-\d+ has GHS 350\.00 unpaid/.test(texts[texts.length - 1].message), JSON.stringify(texts.slice(sent0)));

  sent0 = texts.length;
  r = await api('POST', `/receivables/invoices/${invB}/remind`, accountant.token, { channel: 'sms' });
  ok('a reminder sent by hand', r.success && texts.length === sent0 + 1);
  ok('and logged with who sent it', (await M.Invoice.findById(invB).lean()).reminder_log.some((x) => x.step === 'manual' && x.by_name === 'Ama'));
  r = await api('POST', `/receivables/invoices/${invC}/remind`, accountant.token, { channel: 'sms' });
  ok('by hand to someone with no phone says so', r.status === 400 && /no phone/.test(r.message));
  r = await api('GET', `/receivables/invoices?customer_id=${kwame._id}`, accountant.token);
  ok('a customer\'s open invoices with their reminders', r.data.length === 2 && r.data[0].days_late === 10 && r.data[0].reminders.length >= 2 && r.data[1].reminders_paused);

  // The customer's invoice link
  const linkText = texts.find((t) => /\/i\/[A-Za-z0-9_-]{20,}/.test(t.message || ''));
  const itoken = linkText.message.match(/\/i\/([A-Za-z0-9_-]{20,})/)[1];
  r = await api('GET', `/invoice-link/${itoken}`);
  ok('the customer opens their invoice', r.success && r.data.amount_due === 350 && r.data.amount_paid === 150 && r.data.payments.length === 1 && r.data.how_to_pay === 'Pay by MoMo to 0244 000 000.' && r.data.status === 'overdue', JSON.stringify(r).slice(0, 400));
  ok('without anything internal', !JSON.stringify(r.data).includes(String(T)) && !('journal_entry_id' in r.data) && !('reminder_log' in r.data));
  r = await api('GET', `/receivables/invoices/${invA}/link`, accountant.token);
  ok('staff can copy the same link', r.data.link.endsWith(itoken));
  ok('a made-up link finds nothing', (await api('GET', '/invoice-link/abcdefghijklmnopqrstuvwxyz')).status === 404);
  ok('the link is not in ordinary invoice reads', !('public_token' in (await api('GET', `/invoices/${invA}`, owner.token)).data));

  // Recurring invoices
  const s0 = { start_date: '2027-01-31', frequency: 'monthly', every: 1 };
  ok('month ends are kept: 31 Jan, 28 Feb, 31 Mar', [0, 1, 2].map((n) => recv.occurrence(s0, n).toISOString().slice(0, 10)).join() === '2027-01-31,2027-02-28,2027-03-31');
  ok('every 2 weeks', recv.occurrence({ start_date: '2027-01-01', frequency: 'weekly', every: 2 }, 1).toISOString().slice(0, 10) === '2027-01-15');
  ok('quarterly', recv.occurrence({ start_date: '2027-01-15', frequency: 'quarterly', every: 1 }, 2).toISOString().slice(0, 10) === '2027-07-15');
  ok('a limit ends it', recv.nextAfter({ ...s0, max_count: 2 }, 2) === null && recv.nextAfter({ ...s0, end_date: '2027-02-28' }, 2) === null && !!recv.nextAfter({ ...s0, end_date: '2027-02-28' }, 1));

  const today = new Date().toISOString().slice(0, 10);
  const rent = { customer_id: String(kwame._id), name: 'Shop rent', lines: [{ description: 'Monthly rent', quantity: 1, unit_price: 1000 }], frequency: 'monthly', due_days: 7, mode: 'send', send_by: 'sms' };
  r = await api('POST', '/recurring-invoices', owner.token, { ...rent, start_date: '2020-01-01' });
  ok('cannot start in the past', r.status === 400 && /past/.test(r.message));
  r = await api('POST', '/recurring-invoices', clerk.token, { ...rent, start_date: today });
  ok('sales staff cannot set one up', r.status === 403);
  sent0 = texts.length;
  const invCount = await M.Invoice.countDocuments({ tenant_id: T });
  r = await api('POST', '/recurring-invoices', owner.token, { ...rent, start_date: today });
  const rentId = r.data?.id;
  ok('a monthly invoice set up, starting today', r.status === 201 && r.data.total === 1000 && r.data.customer_phone === '0244111222', JSON.stringify(r));
  await sleep(1500);
  const firstRent = await M.Invoice.findOne({ tenant_id: T, recurring_id: rentId }).lean();
  ok('today\'s is made, sent and posted', !!firstRent && firstRent.status === 'sent' && !!firstRent.journal_entry_id && firstRent.total === 1000 && Math.round((firstRent.due_date - firstRent.issue_date) / DAY) === 7, JSON.stringify(firstRent).slice(0, 300));
  ok('and the customer told by text', texts.slice(sent0).some((t) => /invoice INV-\d+ for GHS 1,000\.00 is due/.test(t.message)), JSON.stringify(texts.slice(sent0)));
  r = await api('GET', `/recurring-invoices/${rentId}`, accountant.token);
  ok('the schedule shows what it made and what comes next', r.data.count === 1 && r.data.invoices.length === 1 && r.data.upcoming.length === 3 && new Date(r.data.next_run) > new Date(), JSON.stringify(r.data).slice(0, 300));
  await sleep(300);
  ok('its maker is told', (await M.Notification.countDocuments({ event: 'recurring_invoice', user_id: owner.user._id })) >= 1);

  // Two runs at once make one invoice.
  await M.RecurringInvoice.updateOne({ _id: rentId }, { $set: { next_run: ago(0.1) } });
  const n0 = await M.Invoice.countDocuments({ tenant_id: T, recurring_id: rentId });
  await Promise.all([recv.runRecurring(), recv.runRecurring(), recv.runRecurring()]);
  ok('three runs at once make one invoice', (await M.Invoice.countDocuments({ tenant_id: T, recurring_id: rentId })) === n0 + 1);

  r = await api('POST', '/recurring-invoices', accountant.token, { customer_name: 'Gym Members Ltd', lines: [{ description: 'Membership', quantity: 3, unit_price: 50, tax_rate: 10 }], frequency: 'weekly', start_date: new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10), mode: 'draft', max_count: 2 });
  const gym = r.data;
  ok('a weekly one starting next week, as drafts', r.status === 201 && gym.total === 165 && gym.status === 'active');
  r = await api('POST', `/recurring-invoices/${gym.id}/run`, accountant.token);
  ok('make the next one now', r.status === 201 && r.data.invoice.status === 'draft' && r.data.profile.count === 1);
  r = await api('POST', `/recurring-invoices/${gym.id}/status`, accountant.token, { status: 'paused' });
  ok('paused', r.data.status === 'paused');
  const g0 = await M.Invoice.countDocuments({ tenant_id: T, recurring_id: gym.id });
  await recv.runRecurring(new Date(Date.now() + 60 * DAY));
  ok('a paused schedule makes nothing', (await M.Invoice.countDocuments({ tenant_id: T, recurring_id: gym.id })) === g0);
  r = await api('POST', `/recurring-invoices/${gym.id}/status`, accountant.token, { status: 'active' });
  ok('resumed', r.data.status === 'active' && new Date(r.data.next_run) >= new Date(today));
  await recv.runRecurring(new Date(Date.now() + 60 * DAY));
  const gymAfter = await M.RecurringInvoice.findById(gym.id).lean();
  ok('it stops after its limit of 2', gymAfter.count === 2 && gymAfter.status === 'ended' && gymAfter.next_run === null, JSON.stringify(gymAfter));
  r = await api('DELETE', `/recurring-invoices/${rentId}`, owner.token);
  ok('one that made invoices is ended, not deleted', r.status === 400 && /End it/.test(r.message));
  r = await api('POST', `/recurring-invoices/${rentId}/status`, owner.token, { status: 'ended' });
  ok('ended', r.data.status === 'ended');
  ok('the list shows both', (await api('GET', '/recurring-invoices', accountant.token)).data.length === 2);

  // ── Imports ────────────────────────────────────────────────────────────────
  console.log('\n# Imports');
  r = await api('GET', '/imports', owner.token);
  ok('the owner can import everything', r.data.kinds.map((k) => k.key).join() === 'products,customers,suppliers,employees,customer_balances,supplier_balances,account_balances', r.data.kinds.map((k) => k.key).join());
  ok('HR imports employees only', (await api('GET', '/imports', hr.token)).data.kinds.map((k) => k.key).join() === 'employees');
  ok('an accountant imports contacts and balances', (await api('GET', '/imports', accountant.token)).data.kinds.map((k) => k.key).join() === 'customers,suppliers,customer_balances,supplier_balances,account_balances');
  ok('sales staff import nothing', (await api('GET', '/imports', clerk.token)).data.kinds.length === 0);
  ok('and cannot sneak one in', (await api('POST', '/imports/products/check', clerk.token, { rows: [{ name: 'x', price: '1' }] })).status === 403);
  ok('an empty file is refused', (await api('POST', '/imports/products/check', owner.token, { rows: [] })).status === 400);

  // Products
  await M.Product.create({ tenant_id: T, name: 'Paint 4L', sku: 'PNT-4', price: 120, cost_price: 90, slug: 'paint-4l' });
  const productRows = [
    { name: 'Cement 50kg', sku: 'CEM-50', category: 'Building', price: 'GHS 95.00', cost_price: '80', quantity: '1,200', unit: 'bag' },
    { name: 'Iron rod 12mm', sku: 'ROD-12', category: 'building', price: '150', quantity: '40' },
    { name: 'No price here', sku: 'NP-1' },
    { name: 'Copy of cement', sku: 'cem-50', price: '1' },
    { name: 'Paint 4L (white)', sku: 'PNT-4', price: '130', quantity: '5' },
    { name: 'Delivery', item_type: 'Service', price: '50', quantity: '9' },
    {},
  ];
  r = await api('POST', '/imports/products/check', owner.token, { rows: productRows });
  const pr = r.data?.results || [];
  ok('check: new, update, problems and empty rows told apart', r.success && pr.map((x) => x.status).join() === 'new,new,error,error,update,new,skip', JSON.stringify(pr.map((x) => [x.status, x.messages])));
  ok('rows are numbered as in the spreadsheet', pr[0].row === 2 && pr[6].row === 8);
  ok('it says why: no price, same SKU twice', /selling price/.test(pr[2].messages[0]) && /row 2/.test(pr[3].messages[0]));
  ok('a new category is mentioned once, whatever its case', pr[0].messages.some((m) => /New category "Building"/.test(m)) && !pr[1].messages.some((m) => /New category/.test(m)));
  ok('an update shows what changes, and that stock is left alone', pr[4].messages.some((m) => /price 120 → 130/.test(m)) && pr[4].messages.some((m) => /Stock is not changed/.test(m)));
  ok('nothing is saved by a check', (await M.Product.countDocuments({ tenant_id: T, sku: 'CEM-50' })) === 0);
  ok('the summary', r.data.summary.new === 3 && r.data.summary.update === 1 && r.data.summary.error === 2 && r.data.summary.skip === 1, JSON.stringify(r.data.summary));
  r = await api('POST', '/imports/products/run', owner.token, { rows: productRows, file_name: 'stock.xlsx' });
  ok('run: the good rows are saved', r.success && r.data.created === 3 && r.data.updated === 1 && r.data.skipped === 3 && !r.data.failed.length, JSON.stringify(r));
  const cement = await M.Product.findOne({ tenant_id: T, sku: 'CEM-50' }).lean();
  ok('with price, cost, unit and opening stock in the branch', cement.price === 95 && cement.cost_price === 80 && cement.unit === 'bag' && cement.stock_qty === 1200 && cement.branch_stock[0].qty === 1200 && !!cement.slug, JSON.stringify(cement).slice(0, 300));
  ok('the opening stock is a stock movement', !!(await M.StockMovement.findOne({ product_id: cement._id, quantity: 1200, notes: 'Opening stock (import)' })));
  ok('one category made for both', (await M.Category.countDocuments({ tenant_id: T, name: /^building$/i })) === 1);
  ok('the existing paint updated, its stock unchanged', (await M.Product.findOne({ tenant_id: T, sku: 'PNT-4' }).lean()).price === 130 && (await M.Product.findOne({ tenant_id: T, sku: 'PNT-4' }).lean()).stock_qty === 0);
  const delivery = await M.Product.findOne({ tenant_id: T, name: 'Delivery' }).lean();
  ok('a service has no stock and gets a code', delivery.item_type === 'service' && delivery.stock_qty === 0 && !!delivery.sku);
  r = await api('POST', '/imports/products/check', owner.token, { rows: productRows.slice(0, 2) });
  ok('importing the same file again changes nothing', r.data.results.every((x) => x.status === 'same'), JSON.stringify(r.data.results));

  // Customers
  r = await api('POST', '/imports/customers/check', accountant.token, { rows: [
    { name: 'Kwame Asare', phone: '+233 24 411 1222', address: 'Kumasi' },
    { name: 'Efua Doe', phone: '0201112223', email: 'efua@x.test' },
    { name: 'Bad Mail', email: 'not-an-email' },
    { name: 'Efua again', email: 'EFUA@x.test' },
  ] });
  ok('customers: matched by phone however written', r.data.results[0].status === 'update' && /address → Kumasi/.test(r.data.results[0].messages.join()), JSON.stringify(r.data.results[0]));
  ok('a bad email and a repeat are caught', r.data.results[2].status === 'error' && r.data.results[3].status === 'error' && /row 3/.test(r.data.results[3].messages[0]));
  const twice = await Promise.all([1, 2].map(() => api('POST', '/imports/customers/run', accountant.token, { rows: [{ name: 'Twice Ltd', phone: '0559990001' }] })));
  ok('two runs at once do not make two customers', (await M.Customer.countDocuments({ tenant_id: T, phone: '0559990001' })) === 1, twice.map((x) => x.status).join());

  // Suppliers
  r = await api('POST', '/imports/suppliers/run', owner.token, { rows: [{ name: 'Ghacem Ltd', phone: '0302000000', payment_terms: '30 days' }, { name: 'Ghacem Ltd' }] });
  ok('suppliers: saved, repeats refused', r.data.created === 1 && r.data.skipped === 1);

  // Employees
  await M.Employee.create({ tenant_id: T, name: 'Old Hand', employee_code: 'EMP-0007', gross_salary: 2000 });
  const staffRows = [
    { name: 'Kofi Boateng', job_title: 'Storekeeper', department: 'Warehouse', gross_salary: '3,500', start_date: '01/03/2024', employment_type: 'Full time', payment_method: 'MoMo', momo_number: '0244000000' },
    { name: 'Akua Sarpong', department: 'warehouse', gross_salary: '2800', start_date: '2024-02-30' },
    { name: 'Yaw Contract', gross_salary: '1500', employment_type: 'Casual', branch: 'Kumasi' },
    { name: 'Old Hand', employee_code: 'emp-0007', gross_salary: '2500' },
    { name: 'Nope', gross_salary: '1000', employment_type: 'forever' },
  ];
  r = await api('POST', '/imports/employees/check', owner.token, { rows: staffRows });
  ok('the owner may import staff too', r.success);
  r = await api('POST', '/imports/employees/check', hr.token, { rows: staffRows });
  const er = r.data.results;
  ok('employees: new, bad date, casual = contract, update by code, bad type', er.map((x) => x.status).join() === 'new,error,new,update,error', JSON.stringify(er.map((x) => [x.status, x.messages])));
  ok('codes are given after the highest', /EMP-0008/.test(er[0].messages.join()) && /EMP-0009/.test(er[2].messages.join()), JSON.stringify([er[0].messages, er[2].messages]));
  ok('the salary change is shown', /salary 2000 → 2500/.test(er[3].messages.join()));
  r = await api('POST', '/imports/employees/run', hr.token, { rows: staffRows });
  ok('run: 2 new, 1 updated', r.data.created === 2 && r.data.updated === 1, JSON.stringify(r));
  const kofiB = await M.Employee.findOne({ tenant_id: T, name: 'Kofi Boateng' }).populate('department_id').lean();
  ok('with salary, start date read day-first, MoMo and department', kofiB.gross_salary === 3500 && kofiB.start_date.toISOString().slice(0, 10) === '2024-03-01' && kofiB.payment_method === 'momo' && kofiB.department_id.name === 'Warehouse' && kofiB.employee_code === 'EMP-0008', JSON.stringify(kofiB).slice(0, 400));
  ok('the contract worker in the Kumasi branch', (await M.Employee.findOne({ tenant_id: T, name: 'Yaw Contract' }).lean()).branch_id.equals(kumasi._id));
  ok('the old hand got the raise', (await M.Employee.findOne({ tenant_id: T, employee_code: 'EMP-0007' }).lean()).gross_salary === 2500);

  // What customers owe
  const asOf = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
  const owedRows = [
    { customer: 'Kwame Ltd', amount: '2,450.00', reference: 'OLD-0192', invoice_date: '01/10/2026', due_date: '31/10/2026' },
    { customer: 'Brand New Traders', amount: '800', phone: '0277000111' },
    { customer: 'Zero Owed', amount: '0' },
    { customer: 'Future', amount: '10', invoice_date: '01/01/2099' },
  ];
  r = await api('POST', '/imports/customer_balances/check', clerk.token, { rows: owedRows, as_of: asOf });
  ok('sales staff cannot bring in balances', r.status === 403);
  r = await api('POST', '/imports/customer_balances/check', accountant.token, { rows: owedRows, as_of: '2099-01-01' });
  ok('the opening date cannot be in the future', r.status === 400);
  r = await api('POST', '/imports/customer_balances/check', accountant.token, { rows: owedRows, as_of: asOf });
  ok('balances: matched, new, zero and future refused', r.data.results.map((x) => x.status).join() === 'new,new,error,error' && r.data.summary.total === 3250 && /New customer/.test(r.data.results[1].messages.join()) && !/New customer/.test(r.data.results[0].messages.join()), JSON.stringify(r.data));
  r = await api('POST', '/imports/customer_balances/run', accountant.token, { rows: owedRows, as_of: asOf });
  ok('run: two unpaid invoices', r.data.created === 2, JSON.stringify(r));
  const ob = await M.Invoice.findOne({ tenant_id: T, customer_id: kwame._id, notes: /OLD-0192/ }).lean();
  ok('Kwame\'s is overdue, on his record, for the full amount', ob && ob.status === 'overdue' && ob.amount_due === 2450 && ob.due_date.toISOString().slice(0, 10) === '2026-10-31', JSON.stringify(ob).slice(0, 300));
  const je = await M.JournalEntry.findById(ob.journal_entry_id).lean();
  const codesOf = async (entry) => { const accts = await M.Account.find({ _id: { $in: entry.lines.map((l) => l.account_id) } }).lean(); const byId = new Map(accts.map((a) => [String(a._id), a.code])); return entry.lines.map((l) => `${byId.get(String(l.account_id))}:${l.debit || -l.credit}`).join(); };
  ok('posted as receivable against owner\'s equity, not sales', je && (await codesOf(je)) === '1110:2450,3001:-2450', je && (await codesOf(je)));
  ok('the new customer was made', !!(await M.Customer.findOne({ tenant_id: T, name: 'Brand New Traders', phone: '0277000111' })));
  r = await api('POST', '/imports/customer_balances/check', accountant.token, { rows: owedRows.slice(0, 2), as_of: asOf });
  ok('the same balances cannot be brought in twice', r.data.results.every((x) => x.status === 'error' && /imported before/.test(x.messages[0])), JSON.stringify(r.data.results));
  r = await api('GET', '/receivables', accountant.token);
  ok('they show in receivables', r.data.customers.some((c) => c.name === 'Brand New Traders' && c.due === 800));

  // What you owe suppliers
  r = await api('POST', '/imports/supplier_balances/run', accountant.token, { rows: [{ supplier: 'Ghacem Ltd', amount: '18000', reference: 'GH-55120', due_date: '31/12/2026' }, { supplier: 'New Haulage', amount: '600' }], as_of: asOf });
  ok('supplier balances become bills', r.data.created === 2, JSON.stringify(r));
  const bill = await M.VendorBill.findOne({ tenant_id: T, notes: /GH-55120/ }).lean();
  ok('a posted bill owed to the supplier', bill.status === 'posted' && bill.amount_due === 18000 && !!bill.supplier_id && (await codesOf(await M.JournalEntry.findById(bill.journal_entry_id).lean())) === '3001:18000,2001:-18000');

  // Account balances
  const acctRows = [
    { account: '1001', debit: '25,000' },
    { account: 'Long-Term Loans', balance: '10000' },
    { account: '1110', debit: '500' },
    { account: '9999', debit: '1' },
  ];
  r = await api('POST', '/imports/account_balances/check', accountant.token, { rows: acctRows, as_of: asOf });
  ok('accounts: by code or name; receivables and unknown refused', r.data.results.map((x) => x.status).join() === 'new,new,error,error' && /customers/.test(r.data.results[2].messages[0]), JSON.stringify(r.data.results));
  ok('the difference goes to equity', r.data.summary.debit === 25000 && r.data.summary.credit === 10000 && r.data.summary.to_equity === 15000);
  r = await api('POST', '/imports/account_balances/run', accountant.token, { rows: acctRows, as_of: asOf });
  ok('all or nothing while any row has a problem', r.status === 400 && /together/.test(r.message));
  r = await api('POST', '/imports/account_balances/run', accountant.token, { rows: acctRows.slice(0, 2), as_of: asOf });
  const ent = r.data?.posted && await M.JournalEntry.findById(r.data.posted.entry_id).lean();
  ok('posted as one balanced entry on the opening date', ent && (await codesOf(ent)) === '1001:25000,2210:-10000,3001:-15000' && ent.entry_date.toISOString().slice(0, 10) === asOf, ent && (await codesOf(ent)));
  r = await api('POST', '/imports/account_balances/check', accountant.token, { rows: acctRows.slice(0, 1), as_of: asOf });
  ok('a second time warns it adds to them', r.data.warnings.some((w) => /already imported/.test(w)));

  r = await api('GET', '/imports/history', owner.token);
  ok('the history lists each import with who ran it', r.data.length >= 8 && r.data.some((h) => h.kind === 'products' && h.file_name === 'stock.xlsx' && h.created === 3 && h.by_name === 'Abena' && h.status === 'done'), JSON.stringify(r.data.slice(0, 2)));
  ok('HR sees only staff imports', (await api('GET', '/imports/history', hr.token)).data.every((h) => h.kind === 'employees'));

  // ── Suggested purchase orders ──────────────────────────────────────────────
  console.log('\n# Suggested orders');
  const procOfficer = await person(abena, 'Kweku', 'procurement_officer');
  const ghacem = await M.Supplier.findOne({ tenant_id: T, name: 'Ghacem Ltd' });
  const otherSupplier = await M.Supplier.create({ tenant_id: T, name: 'Rod Masters' });
  const daysAgo = (n) => new Date(Date.now() - n * DAY);
  const mk = (name, qty, threshold, extra = {}) => M.Product.create({ tenant_id: T, name, slug: name.toLowerCase().replace(/\W+/g, '-'), sku: name.toUpperCase().replace(/\W+/g, ''), price: 10, cost_price: 6, stock_qty: qty, low_stock_threshold: threshold, branch_stock: [{ branch_id: abena.branch._id, qty }], createdAt: daysAgo(200), ...extra });
  const fast = await mk('Fast Seller', 30, 5);       // sells 3 a day: 10 days left, under the 7+ lead? no — not yet
  const runningOut = await mk('Running Out', 12, 5);  // sells 3 a day: 4 days left
  const under = await mk('Under Level', 4, 10);       // no sales, under its level
  const fine = await mk('Plenty', 500, 10);
  const onOrderP = await mk('Already Ordered', 2, 10);
  const svc = await mk('Repair Job', 0, 0, { item_type: 'service' });
  const sell = async (p, qty, at, extra = {}) => M.Order.create({ tenant_id: T, branch_id: abena.branch._id, order_number: `S-${Math.random().toString(36).slice(2)}`, customer_name: 'Walk-in', source: 'pos', status: 'completed', payment_status: 'paid', items: [{ product_id: p._id, product_name: p.name, quantity: qty, unit_price: 10, total: qty * 10, ...extra }], total: qty * 10, createdAt: at });
  await sell(fast, 270, daysAgo(30));
  await sell(runningOut, 280, daysAgo(20));
  await sell(runningOut, 10, daysAgo(10), { refunded_qty: 10 });
  await M.Order.create({ tenant_id: T, order_number: 'S-CANCEL', customer_name: 'x', status: 'cancelled', items: [{ product_id: fine._id, product_name: 'Plenty', quantity: 10000, unit_price: 1, total: 1 }], createdAt: daysAgo(5) });
  await M.PurchaseOrder.create({ tenant_id: T, branch_id: abena.branch._id, po_number: 'PO-OLD-1', supplier_id: otherSupplier._id, status: 'completed', items: [{ product_id: runningOut._id, product_name: 'Running Out', quantity_ordered: 50, quantity_received: 50, unit_cost: 5.5, total: 275 }], createdAt: daysAgo(60) });
  await M.PurchaseOrder.create({ tenant_id: T, branch_id: abena.branch._id, po_number: 'PO-OPEN-1', supplier_id: ghacem._id, status: 'sent', items: [{ product_id: onOrderP._id, product_name: 'Already Ordered', quantity_ordered: 30, quantity_received: 5, unit_cost: 7, total: 210 }] });

  r = await api('GET', '/reorder/suggestions', clerk.token);
  ok('sales staff do not see suggestions', r.status === 403);
  r = await api('GET', '/reorder/suggestions', procOfficer.token);
  ok('the procurement officer sees suggestions', r.success, JSON.stringify(r).slice(0, 300));
  const sug = new Map((r.data?.items || []).map((i) => [i.name, i]));
  const ro = sug.get('Running Out');
  ok('a fast seller about to run out comes first', r.data.items[0].name === 'Running Out' && ro.urgent && ro.days_left === 3 && /3 days/.test(ro.reason), JSON.stringify(r.data.items[0]));
  ok('refunds are not counted as sold; 280 over 90 days', ro.sold === 280 && Math.abs(ro.per_day - 3.11) < 0.01, JSON.stringify(ro));
  ok('enough to cover lead time and a month', ro.suggested === Math.ceil(280 / 90 * 37) - 12, `${ro.suggested}`);
  ok('last bought from Rod Masters at its last price', ro.supplier?.name === 'Rod Masters' && ro.unit_cost === 5.5);
  ok('a non-seller under its level is brought to twice the level', sug.get('Under Level')?.suggested === 16 && sug.get('Under Level').supplier === null && sug.get('Under Level').unit_cost === 6);
  ok('what is still to arrive counts as stock', !sug.has('Already Ordered'), JSON.stringify(sug.get('Already Ordered')));
  ok('plenty in stock, cancelled orders ignored, services left out', !sug.has('Plenty') && !sug.has('Repair Job') && !sug.has('Fast Seller'), [...sug.keys()].join());
  r = await api('GET', '/reorder/suggestions?lead_days=14&cover_days=30', procOfficer.token);
  ok('a longer delivery time brings in the 10-day seller', r.data.items.some((i) => i.name === 'Fast Seller'), r.data.items.map((i) => i.name).join());

  r = await api('POST', '/reorder/orders', procOfficer.token, { lines: [{ product_id: String(runningOut._id), quantity: 100, unit_cost: 5.5 }] });
  ok('every line needs a supplier', r.status === 400 && /supplier/.test(r.message));
  r = await api('POST', '/reorder/orders', manager.token, { lines: [] });
  ok('a branch manager can look but not order', r.status === 403);
  const poCount0 = await M.PurchaseOrder.countDocuments({ tenant_id: T });
  r = await api('POST', '/reorder/orders', procOfficer.token, { lines: [
    { product_id: String(runningOut._id), supplier_id: String(otherSupplier._id), quantity: 100, unit_cost: 5.5 },
    { product_id: String(under._id), supplier_id: String(ghacem._id), quantity: 16, unit_cost: 6 },
    { product_id: String(fast._id), supplier_id: String(ghacem._id), quantity: 0, unit_cost: 6 },
  ] });
  ok('a bad line stops all of them', r.status === 400 && (await M.PurchaseOrder.countDocuments({ tenant_id: T })) === poCount0, JSON.stringify(r));
  r = await api('POST', '/reorder/orders', procOfficer.token, { lines: [
    { product_id: String(runningOut._id), supplier_id: String(otherSupplier._id), quantity: 100, unit_cost: 5.5 },
    { product_id: String(under._id), supplier_id: String(ghacem._id), quantity: 16, unit_cost: 6 },
    { product_id: String(fast._id), supplier_id: String(ghacem._id), quantity: 50, unit_cost: 6 },
  ] });
  ok('one draft order per supplier', r.status === 201 && r.data.length === 2 && r.data.find((o) => o.supplier === 'Ghacem Ltd').lines === 2 && r.data.find((o) => o.supplier === 'Rod Masters').total_cost === 550, JSON.stringify(r));
  const madePo = await M.PurchaseOrder.findById(r.data[0].id).lean();
  ok('as drafts, in the officer\'s branch, with distinct numbers', madePo.status === 'draft' && r.data[0].po_number !== r.data[1].po_number);
  ok('the product remembers its supplier', String((await M.Product.findById(under._id).lean()).preferred_supplier_id) === String(ghacem._id));
  r = await api('GET', '/reorder/suggestions', procOfficer.token);
  ok('once ordered, they drop off the list', !r.data.items.some((i) => ['Running Out', 'Under Level'].includes(i.name)), r.data.items.map((i) => i.name).join());

  // ── Petty cash ─────────────────────────────────────────────────────────────
  console.log('\n# Petty cash');
  r = await api('POST', '/petty-cash', manager.token, { name: 'x', float: 100 });
  ok('a branch manager cannot set up petty cash', r.status === 403);
  r = await api('POST', '/petty-cash', accountant.token, { name: 'Main shop petty cash', float: '1,000', spend_limit: 200, custodian_id: String(clerk.user._id), branch_id: String(abena.branch._id) });
  const box = r.data;
  ok('the accountant sets one up with a custodian', r.status === 201 && box.float === 1000 && box.custodian_name === clerk.user.name && box.balance === 0, JSON.stringify(r));
  ok('a Petty Cash account is added to the books', !!(await M.Account.findOne({ tenant_id: T, code: '1005', type: 'asset' })));
  r = await api('POST', `/petty-cash/${box.id}/spend`, clerk.token, { title: 'Water', amount: 10 });
  ok('nothing to spend from an empty box', r.status === 400 && /only GHS 0.00/.test(r.message), JSON.stringify(r));
  r = await api('POST', `/petty-cash/${box.id}/top-up`, clerk.token, { amount: 1000 });
  ok('the custodian cannot top up from the bank', r.status === 403);
  r = await api('POST', `/petty-cash/${box.id}/top-up`, accountant.token, { amount: 1000 });
  ok('the accountant tops it up', r.status === 201 && r.data.balance === 1000);
  const balanceOf = async (code) => { const acct = await M.Account.findOne({ tenant_id: T, code }).lean(); const rows = await M.JournalEntry.aggregate([{ $match: { tenant_id: T, status: 'posted' } }, { $unwind: '$lines' }, { $match: { 'lines.account_id': acct._id } }, { $group: { _id: null, d: { $sum: '$lines.debit' }, c: { $sum: '$lines.credit' } } }]); return Math.round(((rows[0]?.d || 0) - (rows[0]?.c || 0)) * 100) / 100; };
  ok('the books show 1,000 in petty cash', (await balanceOf('1005')) === 1000);
  r = await api('POST', `/petty-cash/${box.id}/spend`, clerk.token, { title: 'Generator fuel', amount: 250, category: 'utilities' });
  ok('the custodian is held to the spending limit', r.status === 400 && /limited to GHS 200.00/.test(r.message));
  r = await api('POST', `/petty-cash/${box.id}/spend`, kumasiClerk.token, { title: 'x', amount: 1 });
  ok('someone else cannot use the box', r.status === 404);
  r = await api('POST', `/petty-cash/${box.id}/spend`, clerk.token, { title: 'Generator fuel', amount: 180, category: 'utilities', paid_to: 'Goil Adum', receipt: { file: 'data:image/png;base64,iVBORw0KGgo=', name: 'fuel.png' } });
  const fuel = r.data?.entry;
  ok('the custodian spends with a receipt', r.status === 201 && r.data.balance === 820 && fuel.has_receipt && fuel.receipt === undefined, JSON.stringify(r));
  const fuelExpense = await M.Expense.findById((await M.PettyCashEntry.findById(fuel.id)).expense_id).lean();
  ok('it is an expense like any other, paid in cash', fuelExpense && fuelExpense.amount === 180 && fuelExpense.category === 'utilities' && fuelExpense.method === 'cash' && /petty cash/.test(fuelExpense.description));
  ok('paid out of petty cash, not the bank', (await balanceOf('1005')) === 820);
  const spends = await Promise.all([1, 2, 3, 4, 5].map(() => api('POST', `/petty-cash/${box.id}/spend`, manager.token, { title: 'Cleaning', amount: 200, category: 'office' })));
  ok('the branch manager spends; the box never goes below zero', spends.filter((x) => x.status === 201).length === 4 && (await M.PettyCashBox.findById(box.id).lean()).balance === 20, spends.map((x) => x.status).join());
  await sleep(300);
  ok('the owner and accountant are told it is low', !!(await M.Notification.findOne({ tenant_id: T, user_id: accountant.user._id, title: /Main shop petty cash is down to/ })));
  r = await api('GET', `/petty-cash/${box.id}/entries/${fuel.id}/receipt`, owner.token);
  ok('the receipt can be opened', r.success && r.data.name === 'fuel.png');
  r = await api('POST', `/petty-cash/${box.id}/count`, clerk.token, { counted: 15 });
  ok('a short count needs an explanation', r.status === 400 && /short/.test(r.message));
  r = await api('POST', `/petty-cash/${box.id}/count`, clerk.token, { counted: 15, description: 'Gave 5 change, no receipt' });
  ok('the count sets the box to what was counted', r.status === 201 && r.data.balance === 15 && r.data.entry.change === -5);
  ok('the shortage is booked as a loss', (await balanceOf('1005')) === 15);
  await sleep(300);
  ok('a short count is reported', !!(await M.Notification.findOne({ tenant_id: T, user_id: owner.user._id, title: /counted GHS 5.00 short/ })));
  r = await api('POST', `/petty-cash/${box.id}/entries/${fuel.id}/void`, clerk.token, { reason: 'x' });
  ok('only managers undo entries', r.status === 403);
  r = await api('POST', `/petty-cash/${box.id}/entries/${fuel.id}/void`, accountant.token, { reason: 'Paid by card in the end' });
  ok('undoing a spend puts the money back and removes the expense', r.success && r.data.balance === 195 && !(await M.Expense.findById(fuelExpense._id)) && (await balanceOf('1005')) === 195, JSON.stringify(r));
  r = await api('POST', `/petty-cash/${box.id}/entries/${fuel.id}/void`, accountant.token, { reason: 'again' });
  ok('and only once', r.status === 400);
  r = await api('PUT', `/petty-cash/${box.id}`, accountant.token, { is_active: false });
  ok('a box with money in it cannot be closed', r.status === 400);
  r = await api('POST', `/petty-cash/${box.id}/return`, accountant.token, { amount: 195 });
  ok('the cash goes back to the bank', r.status === 201 && r.data.balance === 0 && (await balanceOf('1005')) === 0);
  r = await api('GET', '/petty-cash', clerk.token);
  ok('the custodian sees their box with the month so far', r.data.boxes.length === 1 && r.data.boxes[0].spends_this_month === 4 && r.data.boxes[0].spent_this_month === 800 && r.data.can_manage === false, JSON.stringify(r.data.boxes[0]));
  ok('others see none', (await api('GET', '/petty-cash', kumasiClerk.token)).data.boxes.length === 0);
  r = await api('GET', `/petty-cash/${box.id}/entries`, accountant.token);
  ok('the history, newest first, with voids marked', r.data.entries.length === 8 && r.data.entries[0].kind === 'return' && r.data.entries.find((e) => e.id === fuel.id).voided === true, r.data.entries.map((e) => e.kind).join());
  r = await api('PUT', `/petty-cash/${box.id}`, accountant.token, { is_active: false });
  ok('an empty box can be closed', r.success && r.data.is_active === false);

  // ── Batches and expiry ─────────────────────────────────────────────────────
  console.log('\n# Batches');
  const inDays = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
  r = await api('POST', '/products', owner.token, { name: 'Fresh Milk', sku: 'MILK1', price: 12, cost_price: 4, stock_qty: 0, track_batches: true });
  const milk = r.data;
  ok('a product can be kept by batch', r.success && milk.track_batches === true, JSON.stringify(r).slice(0, 200));
  r = await api('POST', `/products/${milk.id || milk._id}/adjust-stock`, owner.token, { quantity: 10, notes: 'in' });
  const milkId = milk.id || milk._id;
  ok('stock in without an expiry is refused', r.status === 400 && /expiry/.test(r.message), JSON.stringify(r));
  r = await api('POST', `/products/${milkId}/adjust-stock`, owner.token, { quantity: 10, batch_number: 'A1', expiry_date: inDays(60), cost_price: 4 });
  ok('batch A1 in, 60 days to go', r.success, r.message);
  r = await api('POST', `/products/${milkId}/adjust-stock`, owner.token, { quantity: 5, batch_number: 'B1', expiry_date: inDays(10), cost_price: 4 });
  ok('batch B1 in, 10 days to go', r.success, r.message);
  r = await api('POST', `/products/${milkId}/adjust-stock`, owner.token, { quantity: 2, batch_number: 'B1', expiry_date: inDays(10), cost_price: 4 });
  ok('more of the same batch joins it', r.success && (await M.StockBatch.countDocuments({ tenant_id: T, product_id: milkId, batch_number: 'B1' })) === 1 && (await M.StockBatch.findOne({ tenant_id: T, batch_number: 'B1' }).lean()).remaining_qty === 7);
  const milkPo = await M.PurchaseOrder.create({ tenant_id: T, branch_id: abena.branch._id, po_number: 'PO-MILK-1', supplier_id: ghacem._id, status: 'approved', items: [{ product_id: milkId, product_name: 'Fresh Milk', quantity_ordered: 6, unit_cost: 3.5, total: 21 }], total_cost: 21 });
  r = await api('POST', `/purchase-orders/${milkPo._id}/receive`, owner.token, { items: [{ _id: String(milkPo.items[0]._id), receive_qty: 6 }] });
  ok('receiving a batch-kept product needs its expiry', r.status === 400 && /expiry/.test(r.message), JSON.stringify(r));
  r = await api('POST', `/purchase-orders/${milkPo._id}/receive`, owner.token, { items: [{ _id: String(milkPo.items[0]._id), receive_qty: 6, batch_number: 'C1', expiry_date: inDays(5) }] });
  ok('received batch C1, 5 days to go', r.success, r.message);
  const batchC1 = await M.StockBatch.findOne({ tenant_id: T, batch_number: 'C1' }).lean();
  ok("…with its supplier, cost and order", batchC1.remaining_qty === 6 && batchC1.cost_price === 3.5 && batchC1.supplier_name === "Ghacem Ltd" && batchC1.reference === "PO-MILK-1" && String(batchC1.branch_id) === String(abena.branch._id));

  r = await api('GET', '/inventory/batches?within=30', manager.token);
  ok('expiring within 30 days: C1 then B1, not A1', r.success && r.data.map((b) => b.batch_number).join() === 'C1,B1' && r.data[0].status === 'critical' && r.data[1].status === 'warning', JSON.stringify(r.data?.map((b) => [b.batch_number, b.status])));
  ok('…valued at cost', r.summary.expiring === 2 && r.summary.expiring_value === 6 * 3.5 + 7 * 4, JSON.stringify(r.summary));
  r = await api('GET', '/inventory/batches', clerk.token);
  ok('sales staff do not see batches', r.status === 403);

  r = await api('POST', '/pos/shifts/open', clerk.token, { opening_float: 0 });
  ok('the till is open', r.success, r.message);
  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: milkId, quantity: 8 }], payment_method: 'cash', amount_tendered: 200, customer_name: 'Akua', customer_phone: '0241112222' });
  ok('sold 8 milk', r.success, r.message);
  const milkSale = r.data?.order || r.data;
  const left = async () => Object.fromEntries((await M.StockBatch.find({ tenant_id: T, product_id: milkId }).lean()).map((b) => [b.batch_number, b.remaining_qty]));
  let lb = await left();
  ok('first to expire goes first: all 6 of C1, then 2 of B1', lb.C1 === 0 && lb.B1 === 5 && lb.A1 === 10, JSON.stringify(lb));
  const saleMove = await M.StockMovement.findOne({ tenant_id: T, product_id: milkId, type: 'sale' }).lean();
  ok('the sale records which batches it took', saleMove.batches.length === 2 && saleMove.batches[0].batch_number === 'C1' && saleMove.batches[0].qty === 6 && String(saleMove.branch_id) === String(abena.branch._id), JSON.stringify(saleMove.batches));
  r = await api('POST', '/pos/refund', clerk.token, { order_number: milkSale.order_number, items: [{ product_id: String(milkId), quantity: 3 }] });
  lb = await left();
  ok('a refund of 3 goes back where it came from: 2 to B1, 1 to C1', r.success && lb.B1 === 7 && lb.C1 === 1, `${r.message} ${JSON.stringify(lb)}`);
  r = await api('GET', `/inventory/batches/${batchC1._id}/trace`, owner.token);
  ok('a recall of C1 finds who bought it', r.success && r.data.sold === 6 && r.data.movements.some((m) => m.type === 'sale' && m.customer_name === 'Akua' && m.customer_phone === '0241112222'), JSON.stringify(r.data?.movements));

  r = await api('POST', `/products/${milkId}/adjust-stock`, owner.token, { quantity: 2, batch_number: 'OLD', expiry_date: inDays(-3), cost_price: 4 });
  ok('an already expired batch can be recorded', r.success, r.message);
  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: milkId, quantity: 2 }], payment_method: 'cash', amount_tendered: 200 });
  lb = await left();
  ok('expired stock is never sold first: C1 then B1, OLD untouched', r.success && lb.OLD === 2 && lb.C1 === 0 && lb.B1 === 6, JSON.stringify(lb));
  r = await api('GET', '/inventory/expiry?days=30', manager.token);
  ok('the expiry list counts only what is left', r.success && r.data.find((b) => b.batch_number === 'OLD')?.status === 'expired' && r.data.find((b) => b.batch_number === 'B1')?.quantity === 6 && !r.data.some((b) => b.batch_number === 'C1'), JSON.stringify(r.data?.map((b) => [b.batch_number, b.quantity])));

  const oldBatch = await M.StockBatch.findOne({ tenant_id: T, batch_number: 'OLD' }).lean();
  const stockBefore = (await M.Product.findById(milkId).lean()).stock_qty;
  const lossBefore = await balanceOf('5900');
  r = await api('POST', `/inventory/batches/${oldBatch._id}/write-off`, clerk.token, {});
  ok('sales staff cannot write stock off', r.status === 403);
  r = await api('POST', `/inventory/batches/${oldBatch._id}/write-off`, manager.token, { qty: 5 });
  ok('cannot write off more than is left', r.status === 409);
  r = await api('POST', `/inventory/batches/${oldBatch._id}/write-off`, manager.token, {});
  ok('the expired batch is written off', r.success && r.data.qty === 2 && r.data.value === 8 && r.data.posted, JSON.stringify(r));
  ok('…stock down by 2, the loss in the books at cost', (await M.Product.findById(milkId).lean()).stock_qty === stockBefore - 2 && (await balanceOf('5900')) === lossBefore + 8, `${(await M.Product.findById(milkId).lean()).stock_qty} ${await balanceOf('5900')}`);
  ok('…with the reason on the movement', !!(await M.StockMovement.findOne({ tenant_id: T, product_id: milkId, notes: /Written off from batch OLD: Expired/ })));

  r = await api('POST', '/inventory/transfer', owner.token, { product_id: milkId, from_branch_id: String(abena.branch._id), to_branch_id: String(kumasi._id), quantity: 3 });
  const atKumasi = await M.StockBatch.find({ tenant_id: T, product_id: milkId, branch_id: kumasi._id }).lean();
  lb = await left();
  ok('a transfer carries its batches: 3 of B1 to Kumasi', r.success && atKumasi.length === 1 && atKumasi[0].batch_number === 'B1' && atKumasi[0].remaining_qty === 3, `${r.message} ${JSON.stringify(atKumasi)}`);

  const lotsSvc = require(path.join(ROOT, 'src/services/lotService'));
  const warned = await lotsSvc.warnExpiring();
  ok('the near-expiry check tells the business once', warned >= 1 && (await lotsSvc.warnExpiring()) === 0 && !!(await M.StockBatch.findOne({ tenant_id: T, batch_number: 'B1', warned_at: { $ne: null } })));

  // Backfill: an old dated delivery with no batch becomes one, up to what is on the shelf.
  const legacy = await M.Product.create({ tenant_id: T, name: 'Old Yoghurt', slug: 'old-yoghurt', sku: 'YOG', price: 5, stock_qty: 4, branch_stock: [{ branch_id: abena.branch._id, qty: 4 }] });
  await M.StockMovement.create({ tenant_id: T, branch_id: abena.branch._id, product_id: legacy._id, type: 'purchase', quantity: 10, batch_number: 'Y1', expiry_date: new Date(Date.now() + 20 * DAY), createdAt: new Date(Date.now() - 9 * DAY) });
  await M.StockMovement.create({ tenant_id: T, branch_id: abena.branch._id, product_id: legacy._id, type: 'purchase', quantity: 3, batch_number: 'Y2', expiry_date: new Date(Date.now() + 40 * DAY), createdAt: new Date(Date.now() - 2 * DAY) });
  const backfill = require(path.join(ROOT, 'src/config/backfillBatches'));
  const quiet = () => {};
  const dry = await backfill.run({ apply: false, tenant: String(T), log: quiet });
  ok('backfill dry run changes nothing', dry.made === 2 && dry.units === 4 && !(await M.StockBatch.exists({ product_id: legacy._id })), JSON.stringify(dry));
  await backfill.run({ apply: true, tenant: String(T), log: quiet });
  const yb = Object.fromEntries((await M.StockBatch.find({ product_id: legacy._id }).lean()).map((b) => [b.batch_number, b.remaining_qty]));
  ok('…newest deliveries are what is left: 3 of Y2, 1 of Y1', yb.Y2 === 3 && yb.Y1 === 1, JSON.stringify(yb));
  ok('…and running it again makes nothing', (await backfill.run({ apply: true, tenant: String(T), log: quiet })).made === 0);

  // ── Serial numbers and warranty ────────────────────────────────────────────
  console.log('\n# Serials');
  r = await api('POST', '/products', owner.token, { name: 'Tecno Phone', sku: 'TEC1', price: 900, cost_price: 600, stock_qty: 0, track_serials: true, warranty_months: 12 });
  const phoneId = r.data.id || r.data._id;
  ok('a product can keep serial numbers and a warranty', r.success && r.data.track_serials && r.data.warranty_months === 12);
  r = await api('POST', `/products/${phoneId}/adjust-stock`, owner.token, { quantity: 2 });
  ok('stock in needs a serial per unit', r.status === 400 && /2 serial numbers/.test(r.message), r.message);
  r = await api('POST', `/products/${phoneId}/adjust-stock`, owner.token, { quantity: 2, serials: ['IMEI-1', 'IMEI-1'] });
  ok('a serial listed twice is refused', r.status === 400 && /twice/.test(r.message));
  r = await api('POST', `/products/${phoneId}/adjust-stock`, owner.token, { quantity: 3, serials: 'IMEI-1\nIMEI-2, IMEI-3' });
  ok('three phones in, serials one per line or comma', r.success && (await M.StockSerial.countDocuments({ tenant_id: T, product_id: phoneId, status: 'in_stock' })) === 3, r.message);
  r = await api('POST', `/products/${phoneId}/adjust-stock`, owner.token, { quantity: 1, serials: ['IMEI-2'] });
  ok('a serial already on record is refused', r.status === 400 && /Already recorded/.test(r.message));

  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: phoneId, quantity: 1 }], payment_method: 'cash', amount_tendered: 900 });
  ok('the till asks which phone', r.status === 400 && /serial number/.test(r.message), r.message);
  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: phoneId, quantity: 1, serials: ['NOPE'] }], payment_method: 'cash', amount_tendered: 900 });
  ok('an unknown serial is refused when every unit has one', r.status === 400 && /not in stock/.test(r.message), r.message);
  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: phoneId, quantity: 1, serials: ['IMEI-1'] }], payment_method: 'cash', amount_tendered: 900, customer_name: 'Kofi', customer_phone: '0209998888' });
  const phoneSale = r.data?.order || r.data;
  ok('sold IMEI-1', r.success, r.message);
  const u1 = await M.StockSerial.findOne({ tenant_id: T, serial: 'IMEI-1' }).lean();
  const months = u1.warranty_until ? (u1.warranty_until.getUTCFullYear() - new Date().getUTCFullYear()) * 12 + u1.warranty_until.getUTCMonth() - new Date().getUTCMonth() : 0;
  ok('…marked sold to Kofi with a 12-month warranty', u1.status === 'sold' && u1.customer_name === 'Kofi' && u1.order_number === phoneSale.order_number && months === 12, JSON.stringify(u1));
  ok('…and the order line names it', (await M.Order.findOne({ order_number: phoneSale.order_number }).lean()).items[0].serials[0] === 'IMEI-1');
  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: phoneId, quantity: 1, serials: ['IMEI-1'] }], payment_method: 'cash', amount_tendered: 900 });
  ok('the same phone cannot be sold twice', r.status === 400 && /already been sold/.test(r.message), r.message);

  r = await api('GET', '/serials/lookup?serial=imei-1', clerk.token);
  ok('the counter looks up a warranty by serial', r.success && r.data[0].warranty === 'active' && r.data[0].customer_name === 'Kofi' && r.data[0].product_name === 'Tecno Phone', JSON.stringify(r).slice(0, 300));
  r = await api('POST', `/serials/${u1._id}/events`, clerk.token, { event: 'warranty_claim' });
  ok('a claim needs a note', r.status === 400);
  r = await api('POST', `/serials/${u1._id}/events`, clerk.token, { event: 'warranty_claim', note: 'Screen flickers' });
  ok('a warranty claim is logged on the unit', r.success && r.data.history[0].event === 'warranty_claim' && r.data.history[0].by_name === 'Yaa');
  ok('another business cannot see it', (await api('GET', '/serials/lookup?serial=IMEI-1', otherOwner.token)).status === 404);
  r = await api('POST', '/pos/refund', clerk.token, { order_number: phoneSale.order_number });
  const u1b = await M.StockSerial.findOne({ tenant_id: T, serial: 'IMEI-1' }).lean();
  ok('a refund puts the phone back in stock', r.success && u1b.status === 'in_stock' && !u1b.order_id && u1b.history.at(-1).event === 'returned', `${r.message} ${u1b.status}`);
  r = await api('GET', `/serials?product_id=${phoneId}&status=in_stock`, manager.token);
  ok('units in stock are listed', r.success && r.data.length === 3);

  r = await api('POST', '/orders', clerk.token, { customer_name: 'Esi Online', items: [{ product_id: phoneId, quantity: 2 }], payment_status: 'paid', payment_method: 'cash' });
  const phoneOrder = r.data;
  ok('an order taken without serials', r.success, r.message);
  r = await api('POST', `/orders/${phoneOrder._id || phoneOrder.id}/serials`, clerk.token, { product_id: phoneId, serials: ['IMEI-2', 'IMEI-3', 'IMEI-1'] });
  ok('cannot name more units than the line has', r.status === 400 && /Only 2/.test(r.message), r.message);
  r = await api('POST', `/orders/${phoneOrder._id || phoneOrder.id}/serials`, clerk.token, { product_id: phoneId, serials: ['IMEI-2'] });
  ok('the units are named afterwards, one at a time', r.success && (await M.StockSerial.findOne({ serial: 'IMEI-2' }).lean()).customer_name === 'Esi Online');
  r = await api('POST', `/orders/${phoneOrder._id || phoneOrder.id}/serials`, clerk.token, { product_id: phoneId, serials: ['IMEI-3'] });
  r = await api('POST', `/orders/${phoneOrder._id || phoneOrder.id}/serials`, clerk.token, { product_id: phoneId, serials: ['IMEI-1'] });
  ok('…until every one has its serial', r.status === 400 && /already has its serial/.test(r.message), r.message);

  // Turning serials on for a product already on the shelf.
  const radio = await M.Product.create({ tenant_id: T, name: 'Radio', slug: 'radio', sku: 'RAD', price: 50, stock_qty: 2, branch_stock: [{ branch_id: abena.branch._id, qty: 2 }] });
  r = await api('PUT', `/products/${radio._id}`, owner.token, { track_serials: true, warranty_months: 6 });
  ok('serials can be turned on later', r.success && r.data.track_serials === true && r.data.warranty_months === 6, JSON.stringify(r).slice(0, 200));
  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: String(radio._id), quantity: 1, serials: ['R-OLD-1'] }], payment_method: 'cash', amount_tendered: 50 });
  ok('stock from before can be named as it sells', r.success && (await M.StockSerial.findOne({ serial: 'R-OLD-1' }).lean()).status === 'sold', r.message);
  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: String(radio._id), quantity: 1, serials: ['R-OLD-2'] }], payment_method: 'cash', amount_tendered: 50 });
  ok('…but not more than there was', r.success);
  r = await api('POST', `/products/${radio._id}/adjust-stock`, owner.token, { quantity: 1, serials: ['R-NEW-1'] });
  ok('a new radio comes in with its serial', r.success, r.message);
  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: String(radio._id), quantity: 1, serials: ['R-OLD-3'] }], payment_method: 'cash', amount_tendered: 50 });
  ok('…once every unit on the shelf has a serial, an unknown one is refused', r.status === 400 && /not in stock/.test(r.message), r.message);

  // ── Recruitment ────────────────────────────────────────────────────────────
  console.log('\n# Recruitment');
  const hrm = hr;
  const waitFor = async (fn, ms = 3000) => { for (let i = 0; i < ms / 100; i++) { const v = await fn(); if (v) return v; await sleep(100); } return null; };
  const cvPdf = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 cv').toString('base64');
  r = await api('GET', '/hr/jobs', clerk.token);
  ok('only HR sees recruitment', r.status === 403);
  r = await api('POST', '/hr/jobs', hrm.token, { title: 'Shop Assistant', department: 'Sales', branch_id: String(abena.branch._id), description: 'Serve customers.', salary_text: 'GH₵ 2,000 a month', openings: 1, status: 'open' });
  const job = r.data;
  ok('a job is opened', r.status === 201 && job.status === 'open');
  await api('POST', '/hr/jobs', hrm.token, { title: 'Secret Role', status: 'draft' });
  r = await api('GET', `/careers/${abena.t.slug}`, null);
  ok('the careers page lists open jobs only', r.success && r.data.business_name === 'Abena Stores' && r.data.jobs.length === 1 && r.data.jobs[0].title === 'Shop Assistant' && r.data.jobs[0].location === 'Main', JSON.stringify(r).slice(0, 300));
  ok('an unknown careers page is not found', (await api('GET', '/careers/nobody-here', null)).status === 404);
  const applyUrl = `/careers/${abena.t.slug}/jobs/${job._id || job.id}/apply`;
  r = await api('POST', applyUrl, null, { name: 'Akosua Boateng', email: 'akosua@e2e-ws.test', phone: '0240001111' });
  ok('an application needs a CV', r.status === 400 && /CV/.test(r.message));
  r = await api('POST', applyUrl, null, { name: 'Akosua Boateng', email: 'not-an-email', phone: '0240001111', cv: cvPdf });
  ok('…and a working email', r.status === 400 && /email/.test(r.message));
  r = await api('POST', applyUrl, null, { name: 'Akosua Boateng', email: 'akosua@e2e-ws.test', phone: '0240001111', cv: { data: 'data:application/zip;base64,UEsDBA==', name: 'x.zip' } });
  ok('…in a readable format', r.status === 400 && /PDF, Word/.test(r.message));
  r = await api('POST', applyUrl, null, { name: 'Akosua Boateng', email: 'Akosua@e2e-ws.test', phone: '0240001111', cover_note: 'I love retail.', cv: { data: cvPdf, name: 'Akosua CV.pdf' } });
  ok('an applicant applies from the careers page', r.status === 201 && /Akosua/.test(r.message), JSON.stringify(r));
  r = await api('POST', applyUrl, null, { name: 'Akosua Boateng', email: 'akosua@e2e-ws.test', phone: '0240001111', cv: cvPdf });
  ok('applying twice is caught', r.status === 409);
  r = await api('POST', applyUrl, null, { name: 'Bot', email: 'bot@spam.test', phone: '1', cv: cvPdf, website: 'http://spam' });
  ok('a form-filling robot is quietly ignored', r.status === 201 && !(await M.Applicant.exists({ email: 'bot@spam.test' })));
  ok('HR is told about the applicant', !!(await waitFor(() => M.Notification.findOne({ user_id: hrm.user._id, event: 'applicant_new' }))));
  r = await api('POST', `/hr/jobs/${job._id || job.id}/applicants`, hrm.token, { name: 'Kwabena Referral', phone: '0200000000', source: 'referral' });
  ok('HR adds a referred applicant', r.status === 201 && r.data.source === 'referral');
  r = await api('GET', `/hr/jobs/${job._id || job.id}/applicants`, hrm.token);
  const akosua = r.data.find((a) => a.name === 'Akosua Boateng');
  ok('applicants listed, without the CV itself', r.data.length === 2 && akosua.has_cv && akosua.cv_name === 'Akosua CV.pdf' && akosua.email === 'akosua@e2e-ws.test' && !('cv' in akosua));
  r = await api('GET', `/hr/applicants/${akosua.id}/cv`, hrm.token);
  ok('the CV opens', r.success && r.data.data === cvPdf);
  r = await api('PUT', `/hr/applicants/${akosua.id}`, hrm.token, { stage: 'interview', rating: 4, interview_at: new Date(Date.now() + 2 * DAY).toISOString(), interview_place: 'Main office', note: 'Strong retail background' });
  ok('moved to interview with a note and rating', r.success && r.data.stage === 'interview' && r.data.rating === 4 && r.data.notes[0].text === 'Strong retail background' && r.data.notes[1].text === 'Moved to interview');
  r = await api('PUT', `/hr/applicants/${akosua.id}`, hrm.token, { stage: 'hired' });
  ok('hiring is only through Hire', r.status === 400);
  r = await api('GET', '/hr/jobs', hrm.token);
  ok('the job shows its pipeline', r.data.find((j) => j.title === 'Shop Assistant').stages.interview === 1 && r.data.find((j) => j.title === 'Shop Assistant').applicants === 2 && r.careers_slug === abena.t.slug);
  r = await api('POST', `/hr/applicants/${akosua.id}/hire`, hrm.token, { start_date: new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10) });
  ok('hiring needs a salary', r.status === 400 && /salary/.test(r.message));
  r = await api('POST', `/hr/applicants/${akosua.id}/hire`, hrm.token, { gross_salary: 2000, start_date: new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10) });
  ok('hired', r.status === 201 && r.data.employee_id && r.data.checklist_id, JSON.stringify(r));
  const akEmp = await M.Employee.findById(r.data.employee_id).lean();
  ok('…as an employee, with the job\'s title and branch', akEmp.name === 'Akosua Boateng' && akEmp.job_title === 'Shop Assistant' && String(akEmp.branch_id) === String(abena.branch._id) && akEmp.gross_salary === 2000);
  const onb = await M.EmployeeChecklist.findById(r.data.checklist_id).lean();
  ok('…with the joining checklist started, dated from the start day', onb.kind === 'onboarding' && onb.items.length === 8 && Math.round((onb.items[0].due_date - akEmp.start_date) / DAY) === -3);
  ok('the one opening is filled, so the job closes', (await M.JobOpening.findById(job._id || job.id).lean()).status === 'closed' && (await api('GET', `/careers/${abena.t.slug}`, null)).data.jobs.length === 0);
  ok('hiring twice is refused', (await api('POST', `/hr/applicants/${akosua.id}/hire`, hrm.token, { gross_salary: 1, start_date: '2027-01-01' })).status === 400);

  // ── Joiner and leaver checklists ───────────────────────────────────────────
  console.log('\n# Checklists');
  r = await api('GET', '/hr/checklist-templates', hrm.token);
  ok('two starting checklists', r.data.length === 2 && r.data.some((t) => t.kind === 'offboarding'));
  const tplOn = r.data.find((t) => t.kind === 'onboarding');
  const tplOff = r.data.find((t) => t.kind === 'offboarding');
  r = await api('POST', '/hr/checklist-templates', hrm.token, { kind: 'onboarding', name: 'Empty', items: [{ title: '  ' }] });
  ok('a checklist needs steps', r.status === 400);
  const kwameEmp = await M.Employee.create({ tenant_id: T, branch_id: abena.branch._id, user_id: manager.user._id, employee_code: 'E-KW', name: 'Kwame', gross_salary: 3000 });
  await M.Employee.updateOne({ _id: yaaEmp._id }, { $set: { manager_id: kwameEmp._id, start_date: new Date() } });
  const kojoEmp = await M.Employee.create({ tenant_id: T, branch_id: kumasi._id, user_id: kumasiClerk.user._id, employee_code: 'E-KJ', name: 'Kojo', gross_salary: 1800 });
  r = await api('POST', '/hr/checklists', hrm.token, { employee_id: String(yaaEmp._id), template_id: tplOn.id });
  const yaaList = r.data;
  ok('a joining checklist for Yaa', r.status === 201 && yaaList.total === 8 && yaaList.done === 0);
  ok('the second one is refused while open', (await api('POST', '/hr/checklists', hrm.token, { employee_id: String(yaaEmp._id), template_id: tplOn.id })).status === 409);
  ok('Yaa and her manager are told their steps', !!(await waitFor(() => M.Notification.findOne({ user_id: clerk.user._id, event: 'hr_task_due' }))) && !!(await waitFor(() => M.Notification.findOne({ user_id: manager.user._id, event: 'hr_task_due' }))));
  r = await api('GET', '/ess/people', clerk.token);
  ok('Yaa sees her own step', r.data.tasks.length === 1 && r.data.tasks[0].title.startsWith('Read the staff handbook'), JSON.stringify(r.data?.tasks));
  const yaaStep = r.data.tasks[0];
  r = await api('GET', '/ess/people', manager.token);
  ok('her manager sees his steps for her', r.data.tasks.length === 3 && r.data.tasks.every((t) => t.for_name === 'Yaa'), JSON.stringify(r.data?.tasks?.map((t) => t.title)));
  const mgrStep = r.data.tasks[0];
  ok('Yaa cannot tick her manager\'s step', (await api('PATCH', `/ess/checklists/${mgrStep.checklist_id}/items/${mgrStep.item_id}`, clerk.token, { done: true })).status === 403);
  ok('her manager can', (await api('PATCH', `/ess/checklists/${mgrStep.checklist_id}/items/${mgrStep.item_id}`, manager.token, { done: true })).success);
  ok('Yaa ticks hers', (await api('PATCH', `/ess/checklists/${yaaStep.checklist_id}/items/${yaaStep.item_id}`, clerk.token, { done: true })).success);
  r = await api('GET', `/hr/checklists?employee_id=${yaaEmp._id}`, hrm.token);
  ok('HR sees the progress and who did what', r.data[0].done === 2 && r.data[0].items.find((i) => i.id === yaaStep.item_id).done_by_name === 'Yaa');
  for (const i of r.data[0].items.filter((x) => !x.done)) await api('PATCH', `/hr/checklists/${yaaList.id}/items/${i.id}`, hrm.token, { done: true });
  ok('all steps done closes the checklist', (await M.EmployeeChecklist.findById(yaaList.id).lean()).status === 'done');
  r = await api('POST', '/hr/checklists', hrm.token, { employee_id: String(kojoEmp._id), template_id: tplOff.id });
  ok('a leaving checklist', r.status === 201 && r.data.kind === 'offboarding' && r.data.total === 6);
  ok('…can be cancelled', (await api('POST', `/hr/checklists/${r.data.id}/cancel`, hrm.token)).data.status === 'cancelled');

  // ── Conduct ────────────────────────────────────────────────────────────────
  console.log('\n# Conduct');
  r = await api('POST', '/hr/conduct', manager.token, { employee_id: String(yaaEmp._id), kind: 'verbal_warning', title: 'x', incident_date: '2026-01-01' });
  ok('only HR records conduct', r.status === 403);
  r = await api('POST', '/hr/conduct', hrm.token, { employee_id: String(yaaEmp._id), kind: 'written_warning', title: 'Late three times this month', incident_date: new Date().toISOString().slice(0, 10), details: 'Arrived after 9am on three days.', action: 'Arrive by 8:30.' });
  const warn = r.data;
  const monthsOn = warn.expires_at ? Math.round((new Date(warn.expires_at) - new Date(warn.incident_date)) / (30.4 * DAY)) : 0;
  ok('a written warning, in force for 12 months', r.status === 201 && warn.active && monthsOn === 12 && warn.issued_by_name === 'Efua', JSON.stringify(warn));
  await api('POST', '/hr/conduct', hrm.token, { employee_id: String(yaaEmp._id), kind: 'note', title: 'Private note', incident_date: new Date().toISOString().slice(0, 10) });
  ok('Yaa is told', !!(await waitFor(() => M.Notification.findOne({ user_id: clerk.user._id, event: 'conduct_issued' }))));
  r = await api('GET', '/ess/people', clerk.token);
  ok('Yaa sees the warning, not the private note', r.data.conduct.length === 1 && r.data.conduct[0].title === 'Late three times this month' && !('withdrawn_reason' in r.data.conduct[0]));
  ok('Yaa acknowledges it with her side', (await api('POST', `/ess/conduct/${warn.id}/acknowledge`, clerk.token, { response: 'My bus broke down twice.' })).data.employee_response === 'My bus broke down twice.');
  ok('…once', (await api('POST', `/ess/conduct/${warn.id}/acknowledge`, clerk.token, {})).status === 400);
  ok('nobody else can acknowledge it', (await api('POST', `/ess/conduct/${warn.id}/acknowledge`, manager.token, {})).status === 404);
  ok('withdrawing needs a reason', (await api('POST', `/hr/conduct/${warn.id}/withdraw`, hrm.token, {})).status === 400);
  r = await api('POST', `/hr/conduct/${warn.id}/withdraw`, hrm.token, { reason: 'Bus company confirmed breakdowns' });
  ok('withdrawn, no longer in force', r.success && r.data.active === false && r.data.withdrawn_reason);
  ok('…and gone from Yaa\'s view', (await api('GET', '/ess/people', clerk.token)).data.conduct.length === 0);
  r = await api('GET', `/hr/conduct?employee_id=${yaaEmp._id}`, hrm.token);
  ok('HR keeps the full history', r.data.length === 2 && r.data.some((c) => c.kind === 'note'));

  // ── Training ───────────────────────────────────────────────────────────────
  console.log('\n# Training');
  const isoIn = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
  r = await api('POST', '/hr/training', hrm.token, { employee_id: String(yaaEmp._id), title: 'Food handler certificate', kind: 'certification', provider: 'FDA Ghana', completed_on: isoIn(-355), expires_on: isoIn(10), cost: 350, certificate: { data: cvPdf, name: 'fda.pdf' } });
  const cert = r.data;
  ok('a certificate with its expiry', r.status === 201 && cert.status === 'expiring' && cert.days_left === 10 && cert.has_certificate, JSON.stringify(r));
  r = await api('POST', '/hr/training', hrm.token, { employee_id: String(kwameEmp._id), title: 'First aid', completed_on: isoIn(-10), expires_on: isoIn(-20) });
  ok('it cannot expire before it was done', r.status === 400);
  await api('POST', '/hr/training', hrm.token, { employee_id: String(kwameEmp._id), title: 'Customer service', completed_on: isoIn(-10), cost: 200 });
  r = await api('GET', '/hr/training', hrm.token);
  ok('the list counts what is expiring and the year\'s spend', r.summary.expiring === 1 && r.summary.expired === 0 && r.summary.spent_this_year >= 200, JSON.stringify(r.summary));
  r = await api('GET', '/ess/people', clerk.token);
  ok('Yaa sees her training', r.data.training.length === 1 && r.data.training[0].title === 'Food handler certificate');
  ok('…and can open her certificate', (await api('GET', `/ess/training/${cert.id}/certificate`, clerk.token)).data?.data === cvPdf);
  ok('…but not someone else\'s', (await api('GET', `/ess/training/${cert.id}/certificate`, manager.token)).status === 404);
  const peopleCtl = require(path.join(ROOT, 'src/controllers/peopleController'));
  ok('HR is told once when a certificate nears expiry', (await peopleCtl.warnTrainingExpiry()) >= 1 && (await peopleCtl.warnTrainingExpiry()) === 0 && !!(await waitFor(() => M.Notification.findOne({ user_id: hrm.user._id, event: 'training_expiring' }))));
  r = await api('PUT', `/hr/training/${cert.id}`, hrm.token, { completed_on: isoIn(0), expires_on: isoIn(365) });
  ok('renewed: current again, and will warn again next time', r.data.status === 'current' && (await M.TrainingRecord.findById(cert.id).lean()).warned_at === null);

  // ── Rota ───────────────────────────────────────────────────────────────────
  console.log('\n# Rota');
  const nextMonday = (() => { const d = new Date(); d.setUTCHours(12, 0, 0, 0); const add = ((8 - d.getUTCDay()) % 7) || 7; return new Date(+d + add * DAY).toISOString().slice(0, 10); })();
  const dayOf = (n) => new Date(Date.parse(`${nextMonday}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
  ok('sales staff cannot plan the rota', (await api('GET', '/rota', clerk.token)).status === 403);
  r = await api('GET', `/rota?week=${dayOf(3)}`, manager.token);
  ok('the branch manager sees his branch\'s week from Monday', r.success && r.data.week_start === nextMonday && r.data.days.length === 7 && r.data.employees.some((e) => e.name === 'Yaa') && !r.data.employees.some((e) => e.name === 'Kojo'), JSON.stringify(r.data?.employees?.map((e) => e.name)));
  r = await api('GET', `/rota?week=${nextMonday}&branch_id=${kumasi._id}`, hrm.token);
  ok('HR can look at any branch', r.data.employees.some((e) => e.name === 'Kojo') && !r.data.employees.some((e) => e.name === 'Yaa'), JSON.stringify(r.data.employees));
  r = await api('POST', '/rota/shifts', manager.token, { employee_id: String(yaaEmp._id), date: dayOf(0), start: '08:00', end: '16:00', role: 'Till' });
  const monShift = r.data;
  ok('a shift for Yaa on Monday, 8 hours', r.status === 201 && monShift.hours === 8 && !monShift.published, JSON.stringify(r));
  ok('a clashing shift is refused', (await api('POST', '/rota/shifts', manager.token, { employee_id: String(yaaEmp._id), date: dayOf(0), start: '15:00', end: '20:00' })).status === 409);
  r = await api('POST', '/rota/shifts', manager.token, { employee_id: String(yaaEmp._id), date: dayOf(1), start: '22:00', end: '06:00' });
  ok('a night shift runs past midnight', r.status === 201 && r.data.hours === 8);
  r = await api('POST', '/rota/shifts', manager.token, { employee_id: String(yaaEmp._id), date: dayOf(2), start: '05:00', end: '09:00' });
  ok('…so an early start next morning clashes with it', r.status === 409 && /22:00/.test(r.message), r.message);
  ok('bad times are refused', (await api('POST', '/rota/shifts', manager.token, { employee_id: String(yaaEmp._id), date: dayOf(2), start: '8am', end: '16:00' })).status === 400);
  ok('another branch\'s people are not his to plan', (await api('POST', '/rota/shifts', manager.token, { employee_id: String(kojoEmp._id), date: dayOf(0), start: '08:00', end: '16:00' })).status === 403);
  await M.LeaveRequest.create({ tenant_id: T, employee_id: yaaEmp._id, start_date: new Date(`${dayOf(3)}T00:00:00Z`), end_date: new Date(`${dayOf(4)}T00:00:00Z`), status: 'approved' });
  r = await api('POST', '/rota/shifts', manager.token, { employee_id: String(yaaEmp._id), date: dayOf(3), start: '08:00', end: '16:00' });
  ok('nobody is rostered on approved leave', r.status === 409 && /leave/.test(r.message));
  r = await api('GET', `/rota?week=${nextMonday}`, manager.token);
  ok('the week shows shifts, leave and what is unsent', r.data.shifts.length === 2 && r.data.leave.length === 1 && r.data.unpublished === 2);
  ok('Yaa sees nothing until it is sent', (await api('GET', '/ess/people', clerk.token)).data.shifts.length === 0);
  r = await api('POST', '/rota/publish', manager.token, { week: nextMonday });
  ok('published to the people working', r.success && r.data.published === 2 && r.data.told === 1, JSON.stringify(r));
  ok('Yaa is told her shifts', !!(await waitFor(() => M.Notification.findOne({ user_id: clerk.user._id, event: 'rota_published', title: /week of/ }))));
  ok('…and sees them', (await api('GET', '/ess/people', clerk.token)).data.shifts.length === 2);
  ok('publishing again has nothing to send', (await api('POST', '/rota/publish', manager.token, { week: nextMonday })).status === 400);
  r = await api('PUT', `/rota/shifts/${monShift.id}`, manager.token, { start: '09:00', end: '17:00' });
  ok('a change makes it unsent again', r.success && r.data.published === false && r.was_published === true);
  ok('…and Yaa sees only what was sent', (await api('GET', '/ess/people', clerk.token)).data.shifts.length === 1);
  r = await api('POST', '/rota/copy', manager.token, { from_week: nextMonday, to_week: dayOf(7) });
  ok('a week copies forward', r.success && r.data.copied === 2 && r.data.skipped.length === 0, JSON.stringify(r));
  r = await api('POST', '/rota/copy', manager.token, { from_week: nextMonday, to_week: dayOf(7) });
  ok('…copying again skips the clashes', r.data.copied === 0 && r.data.skipped.length === 2);
  await M.Employee.updateOne({ _id: yaaEmp._id }, { $set: { status: 'terminated' } });
  ok('people who have left are not on the rota', !(await api('GET', `/rota?week=${nextMonday}`, manager.token)).data.employees.some((e) => e.name === 'Yaa'));
  await M.Employee.updateOne({ _id: yaaEmp._id }, { $set: { status: 'active' } });

  // ── Selling with no connection ─────────────────────────────────────────────
  console.log('\n# Offline till');
  r = await api('POST', '/products', owner.token, { name: 'Bread', sku: 'BRD1', price: 10, cost_price: 6, stock_qty: 0 });
  const breadId = r.data.id || r.data._id;
  await api('POST', `/products/${breadId}/adjust-stock`, owner.token, { quantity: 3 });
  const shiftNow = (await api('GET', '/pos/shifts/current', clerk.token)).data;
  ok('the clerk has a shift open', !!shiftNow?._id || !!shiftNow?.id);
  const shiftId = String(shiftNow._id || shiftNow.id);
  const shiftBefore = await M.PosShift.findById(shiftId).lean();

  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: breadId, quantity: 1 }], payment_method: 'cash', amount_tendered: 10, client_sale_id: 'TILLRETRY0001' });
  ok('an online sale with the till\'s own id', r.status === 201 && !r.duplicate);
  const firstNo = r.data.order_number;
  r = await api('POST', '/pos/sale', clerk.token, { items: [{ product_id: breadId, quantity: 1 }], payment_method: 'cash', amount_tendered: 10, client_sale_id: 'TILLRETRY0001' });
  ok('sent again after a dropped connection, it is not sold twice', r.status === 200 && r.duplicate && r.data.order_number === firstNo);
  r = await api('POST', '/pos/offline-sales', clerk.token, { client_sale_id: 'TILLRETRY0001', sold_at: new Date().toISOString(), shift_id: shiftId, items: [{ product_id: breadId, quantity: 1, till_price: 10 }], total: 10 });
  ok('…nor when it is queued offline as well', r.status === 200 && r.duplicate && r.data.order_number === firstNo);
  ok('bread: 3 − 1 = 2 left', (await M.Product.findById(breadId).lean()).stock_qty === 2);

  const soldAt = new Date(Date.now() - 2 * 3600000);
  const offlineSale = { client_sale_id: 'OFFLINE0000AB', sold_at: soldAt.toISOString(), shift_id: shiftId, items: [{ product_id: breadId, quantity: 4, till_price: 10 }], payment_method: 'cash', amount_tendered: 50, total: 40, customer_name: 'Esi' };
  ok('a card sale cannot be made offline', (await api('POST', '/pos/offline-sales', clerk.token, { ...offlineSale, payment_method: 'momo' })).status === 400);
  ok('an offline sale needs its id', (await api('POST', '/pos/offline-sales', clerk.token, { ...offlineSale, client_sale_id: 'x' })).status === 400);
  r = await api('POST', '/pos/offline-sales', clerk.token, offlineSale);
  ok('an offline sale of more than was on the shelf is still recorded', r.status === 201 && r.data.order_number === 'POS-OFF-OFFLINE0000AB' && r.data.total === 40, JSON.stringify(r));
  ok('…and says what could not be checked', r.notes.length === 1 && /sold 4 offline anyway/.test(r.notes[0]), JSON.stringify(r.notes));
  const offOrder = await M.Order.findOne({ tenant_id: T, client_sale_id: 'OFFLINE0000AB' }).lean();
  ok('it keeps the time it was really sold', Math.abs(+offOrder.createdAt - +soldAt) < 1000 && offOrder.sold_offline && /offline anyway/.test(offOrder.offline_note), String(offOrder.createdAt));
  ok('stock goes below zero, to be counted', (await M.Product.findById(breadId).lean()).stock_qty === -2);
  const shiftAfter = await M.PosShift.findById(shiftId).lean();
  ok('it is in the shift\'s cash', Math.round((shiftAfter.expected_cash - shiftBefore.expected_cash) * 100) === 5000 && shiftAfter.sales_count === shiftBefore.sales_count + 2, `${shiftBefore.expected_cash} → ${shiftAfter.expected_cash}`);
  const offJe = await M.JournalEntry.findOne({ tenant_id: T, reference: 'SALE-POS-OFF-OFFLINE0000AB' }).lean();
  ok('posted to the books on the day it was sold', offJe && Math.abs(+new Date(offJe.entry_date) - +soldAt) < 1000);
  ok('managers are told to check it', !!(await waitFor(() => M.Notification.findOne({ user_id: owner.user._id, event: 'offline_sale_check' }))));
  r = await api('POST', '/pos/offline-sales', clerk.token, offlineSale);
  ok('sending it again does nothing', r.status === 200 && r.duplicate && (await M.Order.countDocuments({ tenant_id: T, client_sale_id: 'OFFLINE0000AB' })) === 1 && (await M.PosShift.findById(shiftId).lean()).sales_count === shiftAfter.sales_count);

  await M.Product.updateOne({ _id: breadId }, { $set: { price: 12 } });
  r = await api('POST', '/pos/offline-sales', clerk.token, { client_sale_id: 'OFFLINE0000CD', sold_at: new Date(Date.now() + 86400000 * 3).toISOString(), shift_id: shiftId, items: [{ product_id: breadId, quantity: 1, till_price: 10 }], total: 10 });
  ok('a price changed while offline is reported', r.status === 201 && r.notes.some((n) => /charged 10.00 each; the price is now 12.00/.test(n)) && r.notes.some((n) => /took 10.00; the sale comes to 12.00/.test(n)), JSON.stringify(r.notes));
  ok('…and a clock far in the future is not believed', r.notes.some((n) => /clock said/.test(n)) && Math.abs(+(await M.Order.findOne({ client_sale_id: 'OFFLINE0000CD' }).lean()).createdAt - Date.now()) < 60000);

  // The drawer was counted before the sale arrived: the variance is put right.
  r = await api('POST', '/pos/shifts/close', clerk.token, { actual_cash: (await M.PosShift.findById(shiftId).lean()).expected_cash + 10 });
  ok('shift closed with 10 over (the offline sale not yet in)', r.success && (await M.PosShift.findById(shiftId).lean()).cash_variance === 10, r.message);
  r = await api('POST', '/pos/offline-sales', clerk.token, { client_sale_id: 'OFFLINE0000EF', sold_at: new Date(Date.now() - 600000).toISOString(), shift_id: shiftId, items: [{ product_id: breadId, quantity: 1, till_price: 10 }], total: 10 });
  const closed = await M.PosShift.findById(shiftId).lean();
  ok('a late offline sale lands in the closed shift and balances it', r.status === 201 && closed.status === 'closed' && Math.abs(closed.cash_variance + 2) < 0.001, JSON.stringify({ v: closed.cash_variance }));
  ok('someone else\'s shift cannot be used', (await M.Order.findOne({ client_sale_id: 'OFFLINE0000EF' }).lean()).shift_id + '' === shiftId);
  r = await api('POST', '/pos/offline-sales', manager.token, { client_sale_id: 'OFFLINE0000GH', sold_at: new Date().toISOString(), shift_id: shiftId, items: [{ product_id: breadId, quantity: 1 }], total: 12 });
  const gh = await M.Order.findOne({ client_sale_id: 'OFFLINE0000GH' }).lean();
  ok('…the sale is kept, but not put in another cashier\'s shift', r.status === 201 && !gh.shift_id && r.notes.some((n) => /No shift/.test(n)), JSON.stringify(r));
}

main()
  .catch((err) => { fail++; console.error('FAIL crashed:', err); })
  .finally(async () => {
    smsGateway.close();
    try { if (mongoose?.connection?.readyState === 1) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } } catch {}
    server?.kill();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });

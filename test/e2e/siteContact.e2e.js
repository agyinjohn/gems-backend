// End-to-end: the public website's "get in touch".
//
// The address and number the website shows, and where its messages go, follow
// what the platform admin set in Settings. Emails go to the support email,
// texts to the support phone (by email when the text cannot go), bots filling
// the hidden box are ignored, and one address cannot flood the inbox.
//
//   docker run -d --name gems-e2e-mongo -p 27018:27017 mongo:7
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:e2e
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_site_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6567 + Math.floor(Math.random() * 30); // fetch refuses 6566
const API = `http://127.0.0.1:${PORT}/api`;
const PASSWORD = require('./throwawayLogin')();

// ── fake Gthink (an email arrives as { to, subject, body: html, html: true }) ──────────────────────────────────────────────────────────────
const texts = []; const emails = [];
let smsFails = false;
const gthink = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('/sms/send')) {
      if (smsFails) { res.writeHead(500); return res.end(JSON.stringify({ status: 'error', message: 'Network down' })); }
      texts.push(body);
    } else if (req.url.endsWith('/email/send')) emails.push(body);
    res.writeHead(200);
    res.end(JSON.stringify({ status: 'success', message: 'Sent', mode: 'test', data: { id: texts.length + emails.length } }));
  });
});

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) pass++; else fail++; console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Each part of the run speaks from its own address, so the contact limit of one
// part does not spill into the next.
let from = '203.0.113.1';
async function api(method, url, token, body) {
  const res = await fetch(API + url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': from, ...(token && { Authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

let server; let mongoose;

function start(extraEnv) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env, NODE_ENV: 'test', PORT: String(PORT), MONGO_URI, JWT_SECRET: 'e2e-secret',
      FRONTEND_URL: 'http://localhost:3000', TRUST_PROXY: 'true',
      GTHINK_API_KEY: 'gth_test_e2e', GTHINK_BASE_URL: `http://127.0.0.1:${gthink.address().port}/api/v1`,
      PLATFORM_GMAIL_USER: '', PLATFORM_GMAIL_APP_PASSWORD: '', MNOTIFY_API_KEY: '', RATE_LIMIT_DISABLED: '',
      ...extraEnv,
    };
    const child = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    const until = Date.now() + 30000;
    (async function poll() {
      try { if (/Connected to MongoDB/.test(log) && (await fetch(`${API}/health`)).status < 500) return resolve(child); } catch {}
      if (Date.now() > until) { child.kill(); return reject(new Error(`server did not start:\n${log}`)); }
      setTimeout(poll, 150);
    }());
  });
}
const stop = (child) => new Promise((r) => { child.once('exit', r); child.kill(); });

async function main() {
  await new Promise((r) => gthink.listen(0, '127.0.0.1', r));
  server = await start();

  mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
  await mongoose.connect(MONGO_URI);
  const M = require(path.join(ROOT, 'src/models'));
  const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
  const admin = await M.User.create({ name: 'Platform Admin', email: `admin-${Date.now()}@e2e-site.test`, password_hash: await bcrypt.hash(PASSWORD, 10), role: 'platform_admin', tenant_id: null });
  const token = (await api('POST', '/auth/login', null, { email: admin.email, password: PASSWORD })).data?.token;
  ok('platform admin signs in', !!token);

  // ── the admin sets where messages go ───────────────────────────────────────
  console.log('\n# Settings');
  let r = await api('PUT', '/platform/settings', token, { support_email: 'not-an-email' });
  ok('a bad support email is refused', r.status === 400 && /email/i.test(r.message), JSON.stringify(r));
  r = await api('PUT', '/platform/settings', token, { support_phone: '12345' });
  ok('a short support phone is refused', r.status === 400 && /phone/i.test(r.message), JSON.stringify(r));
  r = await api('PUT', '/platform/settings', token, { support_email: '  Help@Gems-Site.Test ', support_phone: '024 155 0366' });
  ok('support email and phone saved', r.success, JSON.stringify(r));
  r = await api('GET', '/platform/settings', token);
  ok('email trimmed and lower-cased', r.data?.support_email === 'help@gems-site.test', r.data?.support_email);
  ok('phone stored in full international form', r.data?.support_phone === '+233241550366', r.data?.support_phone);

  r = await api('GET', '/site/contact-info');
  ok('website reads the admin\'s email and phone without signing in',
    r.success && r.data?.email === 'help@gems-site.test' && r.data?.phone === '+233241550366' && !!r.data?.platform_name, JSON.stringify(r));
  ok('website is not told anything else', Object.keys(r.data || {}).sort().join() === 'email,phone,platform_name', Object.keys(r.data || {}).join());

  // ── what a visitor must give ───────────────────────────────────────────────
  console.log('\n# Checks on the message');
  from = '203.0.113.2';
  r = await api('POST', '/site/contact', null, { email: 'ama@visitor.test', message: 'Hi', channel: 'email' });
  ok('a name is needed', r.status === 400 && /name/i.test(r.message), JSON.stringify(r));
  r = await api('POST', '/site/contact', null, { name: 'Ama', email: 'ama@visitor.test', message: '  ', channel: 'email' });
  ok('a message is needed', r.status === 400 && /message/i.test(r.message), JSON.stringify(r));
  r = await api('POST', '/site/contact', null, { name: 'Ama', message: 'Hello', channel: 'email' });
  ok('a way to reply is needed', r.status === 400 && /email address or a phone/i.test(r.message), JSON.stringify(r));
  from = '203.0.113.3';
  r = await api('POST', '/site/contact', null, { name: 'Ama', email: 'ama@', message: 'Hello', channel: 'email' });
  ok('a bad visitor email is refused', r.status === 400 && /email/i.test(r.message), JSON.stringify(r));
  r = await api('POST', '/site/contact', null, { name: 'Ama', phone: '0244000001', message: 'x'.repeat(161), channel: 'sms' });
  ok('a text longer than 160 characters is refused', r.status === 400 && /160/.test(r.message), JSON.stringify(r));
  ok('nothing was sent for any of those', emails.length === 0 && texts.length === 0, `${emails.length} emails, ${texts.length} texts`);

  // ── email ──────────────────────────────────────────────────────────────────
  console.log('\n# Email');
  from = '203.0.113.4';
  r = await api('POST', '/site/contact', null, {
    name: 'Ama <b>Owusu</b>', email: 'Ama@Visitor.test', phone: '0244000001', subject: 'Pricing for 3 shops', message: 'Can we talk?\nThanks', channel: 'email',
  });
  ok('email message accepted', r.success && r.data?.channel === 'email', JSON.stringify(r));
  let mail = emails.at(-1);
  ok('it went to the support email', mail?.to === 'help@gems-site.test', mail?.to);
  ok('subject marks it as from the website', mail?.subject === '[Website] Pricing for 3 shops', mail?.subject);
  ok('it says who sent it and how to reply', /ama@visitor\.test/.test(mail?.body) && /0244000001/.test(mail?.body) && /Can we talk\?/.test(mail?.body), mail?.body);
  ok('what the visitor typed is not run as HTML', mail?.html === true && !/<b>Owusu<\/b>/.test(mail?.body) && /&lt;b&gt;Owusu/.test(mail?.body));

  r = await api('POST', '/site/contact', null, { name: 'Bot', email: 'bot@spam.test', message: 'Buy now', channel: 'email', website: 'http://spam.test' });
  ok('a bot filling the hidden box is told it worked', r.success, JSON.stringify(r));
  ok('but nothing is sent for it', emails.length === 1 && texts.length === 0, `${emails.length} emails`);

  // ── text ───────────────────────────────────────────────────────────────────
  console.log('\n# Text');
  from = '203.0.113.5';
  r = await api('POST', '/site/contact', null, { name: 'Kofi', phone: '0244000002', message: 'Please call me back', channel: 'sms' });
  ok('text message accepted', r.success && r.data?.channel === 'sms', JSON.stringify(r));
  const text = texts.at(-1);
  ok('it went to the support phone', String(text?.to).replace(/\D/g, '').endsWith('241550366'), text?.to);
  ok('it says who sent it and their number', /Kofi/.test(text?.message) && /0244000002/.test(text?.message) && /Please call me back/.test(text?.message), text?.message);

  smsFails = true;
  r = await api('POST', '/site/contact', null, { name: 'Esi', phone: '0244000003', message: 'Call me', channel: 'sms' });
  smsFails = false;
  mail = emails.at(-1);
  ok('when the text cannot go, it is emailed instead', r.success && r.data?.channel === 'email' && mail?.to === 'help@gems-site.test' && /Call me/.test(mail?.body), JSON.stringify(r));
  ok('the email says it was meant as a text', /Text message/.test(mail?.body), mail?.body);

  // ── nothing set ────────────────────────────────────────────────────────────
  console.log('\n# Nothing set');
  r = await api('PUT', '/platform/settings', token, { support_phone: '' });
  ok('the support phone can be cleared', r.success && (await api('GET', '/site/contact-info')).data?.phone === null, JSON.stringify(r));
  const textsBefore = texts.length;
  r = await api('POST', '/site/contact', null, { name: 'Yaw', phone: '0244000004', message: 'Hello', channel: 'sms' });
  ok('with no support phone, a text is emailed', r.success && r.data?.channel === 'email' && texts.length === textsBefore, JSON.stringify(r));
  await M.PlatformSettings.updateOne({}, { $set: { support_email: '' } });
  from = '203.0.113.6';
  r = await api('POST', '/site/contact', null, { name: 'Yaw', email: 'yaw@visitor.test', message: 'Hello', channel: 'email' });
  ok('with no support email, the visitor is told to call instead', r.status === 503 && /call or WhatsApp/i.test(r.message), JSON.stringify(r));
  await M.PlatformSettings.updateOne({}, { $set: { support_email: 'help@gems-site.test' } });

  // ── flooding ───────────────────────────────────────────────────────────────
  console.log('\n# Limit');
  from = '203.0.113.7';
  const statuses = [];
  for (let i = 0; i < 7; i++) {
    statuses.push((await api('POST', '/site/contact', null, { name: 'Flood', email: 'flood@visitor.test', message: `Hello ${i}`, channel: 'email' })).status);
  }
  ok('five messages an hour from one address, then refused', statuses.slice(0, 5).every((s) => s === 200) && statuses.slice(5).every((s) => s === 429), statuses.join());
  from = '203.0.113.8';
  r = await api('POST', '/site/contact', null, { name: 'Other', email: 'other@visitor.test', message: 'Hello', channel: 'email' });
  ok('another address is not held back', r.success, JSON.stringify(r));

  // ── a stripped-down deployment still has its contact form ──────────────────
  console.log('\n# Product mode');
  await stop(server);
  server = await start({ PRODUCT_MODE: 'pos', RATE_LIMIT_DISABLED: 'true' });
  r = await api('GET', '/site/contact-info');
  ok('contact info open in a POS-only deployment', r.success && r.data?.email === 'help@gems-site.test', JSON.stringify(r));
  r = await api('POST', '/site/contact', null, { name: 'Abena', email: 'abena@visitor.test', message: 'Hello', channel: 'email' });
  ok('contact form works in a POS-only deployment', r.success, JSON.stringify(r));
}

main()
  .catch((err) => { fail++; console.error('FAIL crashed:', err); })
  .finally(async () => {
    try { if (mongoose?.connection?.readyState === 1) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } } catch {}
    server?.kill();
    gthink.close();
    await sleep(100);
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });

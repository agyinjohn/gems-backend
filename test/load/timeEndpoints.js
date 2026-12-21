// Time the API against a seeded business (see seedBig.js).
//
//   node test/load/timeEndpoints.js http://127.0.0.1:5999/api '{"email":..,"password":..}' [filter]
//
// Each endpoint is called four times; the first warms caches and is dropped,
// the median of the rest is reported with the response size. Slowest first.
const API = process.argv[2];
const creds = JSON.parse(process.argv[3]);
const only = process.argv[4] ? new RegExp(process.argv[4]) : null;

const ENDPOINTS = [
  '/auth/me', '/dashboard', '/insights', '/insights?days=90',
  '/orders', '/products', '/products?is_active=true', '/pos/products', '/customers', '/categories',
  '/stock-movements', '/inventory/valuation', '/inventory/expiry', '/inventory/transfers',
  '/purchase-orders', '/suppliers', '/expenses', '/money/expenses', '/invoices', '/vendor-bills', '/credit-notes',
  '/accounts', '/journal-entries', '/accounting/summary', '/accounting/pl', '/accounting/balance-sheet',
  '/accounting/trial-balance', '/accounting/cashflow', '/accounting/receivables', '/accounting/payables',
  '/accounting/tax', '/accounting/vat-return', '/accounting/ap-ledger', '/budgets/vs-actual',
  '/reports/overview', '/reports/sales', '/reports/inventory', '/reports/finance', '/reports/crm',
  '/reports/hr', '/reports/procurement', '/reports/branches', '/reports/daily',
  '/employees', '/attendance', '/leave-requests', '/payroll', '/hr/summary', '/hr/report',
  '/leads', '/contact-history', '/payment-logs', '/audit-logs', '/notifications', '/notifications/unread-count',
  '/jobs', '/projects', '/contracts', '/service-requests', '/tasks', '/todos/mine', '/reviews', '/users', '/branches',
];

async function main() {
  const login = await (await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(creds) })).json();
  const token = login.data?.token;
  if (!token) throw new Error(`login failed: ${login.message}`);
  const rows = [];
  for (const url of ENDPOINTS) {
    if (only && !only.test(url)) continue;
    const times = []; let status = 0; let bytes = 0; let wire = 0;
    for (let i = 0; i < 4; i++) {
      const t = performance.now();
      const res = await fetch(API + url, { headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'gzip' } });
      const body = await res.arrayBuffer();
      times.push(performance.now() - t);
      status = res.status; bytes = body.byteLength; wire = Number(res.headers.get('content-length')) || 0;
    }
    const kept = times.slice(1).sort((a, b) => a - b);
    rows.push({ url, status, ms: Math.round(kept[1]), kb: Math.round(bytes / 1024) });
  }
  rows.sort((a, b) => b.ms - a.ms);
  for (const r of rows) console.log(`${String(r.ms).padStart(6)} ms ${String(r.kb).padStart(7)} KB  ${r.status}  ${r.url}`);
  console.log(`total ${rows.reduce((s, r) => s + r.ms, 0)} ms over ${rows.length} endpoints`);
}

main().catch((e) => { console.error(e); process.exit(1); });

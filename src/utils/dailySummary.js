/**
 * The morning summary email: yesterday's sales and what is waiting on you.
 *
 * Owners and branch managers get it unless they switch it off; anyone else can
 * switch it on. Each person sees their own branch, or every branch when they
 * are not tied to one. A day with nothing to report sends nothing.
 *
 * Checked every 15 minutes and sent from 7am (Ghana time, which is UTC), so a
 * restart never skips a day; last_summary_on keeps it to one a day.
 */
const { User, Tenant, Order, PurchaseOrder, LeaveRequest, Product, Notification } = require('../models');
const { sendPlatformMail } = require('../services/platformMailService');
const { lowPlaces } = require('./lowStockAlerts');
const { SUMMARY_ROLES } = require('../controllers/notificationSettingsController');

const SEND_HOUR_UTC = 7;
const MS_DAY = 24 * 60 * 60 * 1000;
const dayKey = (d) => d.toISOString().slice(0, 10);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => `GHS ${Number(n || 0).toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The numbers for one business, one branch (or all), for the day that ended at `end`. */
async function figures(tenantId, branchId, end) {
  const start = new Date(end.getTime() - MS_DAY);
  const where = { tenant_id: tenantId, ...(branchId && { branch_id: branchId }) };
  const [sales] = await Order.aggregate([
    { $match: { ...where, payment_status: 'paid', status: { $ne: 'cancelled' }, createdAt: { $gte: start, $lt: end } } },
    { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$total' } } },
  ]);
  const [poWaiting, leaveWaiting, products] = await Promise.all([
    PurchaseOrder.countDocuments({ ...where, status: 'pending_approval' }),
    LeaveRequest.countDocuments({ ...where, status: 'pending' }),
    Product.find({ tenant_id: tenantId, is_active: true, item_type: { $nin: ['service', 'bundle'] } })
      .select('stock_qty low_stock_threshold branch_stock').lean(),
  ]);
  const lowStock = products.filter((p) => {
    const low = lowPlaces(p);
    return branchId ? (low.includes(String(branchId)) || low.includes('all')) : low.length > 0;
  }).length;
  return { orders: sales?.count || 0, revenue: sales?.total || 0, poWaiting, leaveWaiting, lowStock };
}

function summaryEmail({ name, businessName, branchName, date, f, unread }) {
  const url = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
  const where = branchName ? `${businessName} · ${branchName}` : businessName;
  const rows = [
    ['Sales', f.orders ? `${money(f.revenue)} from ${f.orders} order${f.orders === 1 ? '' : 's'}` : 'No paid orders', '/orders'],
    f.poWaiting && ['Purchase orders to approve', String(f.poWaiting), '/procurement'],
    f.leaveWaiting && ['Leave requests to review', String(f.leaveWaiting), '/hr/leave'],
    f.lowStock && ['Products low or out of stock', String(f.lowStock), '/inventory'],
    unread && ['Unread notifications', String(unread), '/notifications'],
  ].filter(Boolean);
  const subject = `Your day at ${businessName}: ${date}`;
  const text = `Good morning ${name || ''},\n\nHere is ${where} for ${date}.\n\n`
    + rows.map(([k, v]) => `${k}: ${v}`).join('\n')
    + `\n\nOpen GEMS: ${url}/dashboard\n\nTo stop these emails, turn off the daily summary in Account > Notifications.`;
  const html = `<div style="font-family:sans-serif;max-width:520px;margin:auto;color:#1f2937">
    <p style="color:#6b7280;font-size:13px;margin:0 0 6px">${esc(where)}</p>
    <h2 style="color:#0D3B6E;margin:0 0 4px;font-size:20px">Good morning${name ? `, ${esc(name.split(' ')[0])}` : ''}</h2>
    <p style="margin:0 0 18px;color:#4b5563">Here is how ${esc(date)} went, and what is waiting on you.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px">
      ${rows.map(([k, v, link]) => `<tr><td style="padding:10px 0;border-bottom:1px solid #f3f4f6;color:#4b5563">${esc(k)}</td>
        <td style="padding:10px 0;border-bottom:1px solid #f3f4f6;text-align:right;font-weight:600"><a href="${esc(url + link)}" style="color:#0D3B6E;text-decoration:none">${esc(v)}</a></td></tr>`).join('')}
    </table>
    <a href="${esc(url)}/dashboard" style="display:inline-block;margin-top:22px;background:#0D3B6E;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Open GEMS</a>
    <p style="color:#9ca3af;font-size:12px;margin-top:28px">To stop these emails, turn off the daily summary in Account &gt; Notifications.</p>
  </div>`;
  return { subject, text, html };
}

/** Send today's summaries that are due. Returns how many were sent. */
async function runDailySummary(now = new Date()) {
  if (now.getUTCHours() < SEND_HOUR_UTC) return 0;
  const today = dayKey(now);
  const end = new Date(`${today}T00:00:00.000Z`);
  const date = new Date(end.getTime() - MS_DAY).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

  const users = await User.find({
    is_active: true,
    tenant_id: { $ne: null },
    role: { $ne: 'platform_admin' },
    last_summary_on: { $ne: today },
    $or: [{ daily_summary: true }, { daily_summary: null, role: { $in: SUMMARY_ROLES } }],
  }).select('name email tenant_id branch_id').populate('branch_id', 'name').lean();

  const tenants = new Map();
  const cache = new Map();
  let sent = 0;
  for (const u of users) {
    const tid = String(u.tenant_id);
    if (!tenants.has(tid)) tenants.set(tid, await Tenant.findById(u.tenant_id).select('business_name is_active subscription_status').lean());
    const tenant = tenants.get(tid);
    // Claim the day first, so two servers or a slow run never send it twice.
    const claimed = await User.updateOne({ _id: u._id, last_summary_on: { $ne: today } }, { $set: { last_summary_on: today } });
    if (!claimed.modifiedCount) continue;
    if (!tenant?.is_active || ['expired', 'suspended'].includes(tenant.subscription_status) || !u.email) continue;

    try {
      const branchId = u.branch_id?._id || null;
      const key = `${tid}|${branchId || ''}`;
      if (!cache.has(key)) cache.set(key, await figures(u.tenant_id, branchId, end));
      const f = cache.get(key);
      const unread = await Notification.countDocuments({ user_id: u._id, read_at: null });
      if (!f.orders && !f.poWaiting && !f.leaveWaiting && !f.lowStock && !unread) continue;   // nothing to say
      const mail = summaryEmail({ name: u.name, businessName: tenant.business_name, branchName: u.branch_id?.name, date, f, unread });
      const r = await sendPlatformMail({ to: u.email, ...mail });
      if (r.sent) sent += 1;
    } catch (err) {
      console.error('[DailySummary]', u._id, err.message);
    }
  }
  return sent;
}

const startDailySummary = () => {
  const run = () => runDailySummary().catch((err) => console.error('[DailySummary]', err.message));
  setTimeout(run, 2 * 60 * 1000);
  setInterval(run, 15 * 60 * 1000);
};

module.exports = { runDailySummary, startDailySummary, figures, summaryEmail };

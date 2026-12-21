/**
 * Each person's notification settings: which events reach them, and how.
 *
 * Someone only sees the events they could actually receive — a cashier is not
 * asked about payroll. The owner also decides whether staff texts may spend
 * the business's SMS credits.
 */
const { User, Employee, Tenant } = require('../models');
const { EVENTS, CHANNELS, channelsFor } = require('../services/staffNotifyService');
const { holdsAny } = require('../config/customRolePolicy');
const { normalisePhone } = require('../services/smsService');

const SUMMARY_ROLES = ['business_owner', 'branch_manager'];
const summaryOn = (u) => (typeof u.daily_summary === 'boolean' ? u.daily_summary : SUMMARY_ROLES.includes(u.role));

/** Could this person ever be sent this event? */
function couldReceive(user, def, { isManager }) {
  if (def.platformAdmin) return user.role === 'platform_admin';
  if (def.direct) return true;
  if (def.managers && isManager) return true;
  if (def.roles?.includes(user.role)) return true;
  if (user.role === 'custom' && user.custom_role_id?.is_active && def.pages?.length) {
    return holdsAny(user.custom_role_id.permissions || [], def.pages, []);
  }
  return false;
}

async function load(req) {
  const user = await User.findById(req.user._id)
    .select('role email tenant_id custom_role_id notify_prefs notify_phone daily_summary')
    .populate('custom_role_id', 'permissions is_active')
    .lean();
  const employee = user?.tenant_id
    ? await Employee.findOne({ tenant_id: user.tenant_id, user_id: user._id }).select('phone').lean()
    : null;
  const isManager = employee ? !!(await Employee.exists({ tenant_id: user.tenant_id, manager_id: employee._id })) : false;
  return { user, employee, isManager };
}

async function view(req) {
  const { user, employee, isManager } = await load(req);
  const tenant = user.tenant_id ? await Tenant.findById(user.tenant_id).select('staff_sms_alerts').lean() : null;
  const events = Object.entries(EVENTS)
    .filter(([, def]) => couldReceive(user, def, { isManager }))
    .map(([key, def]) => ({
      key, label: def.label, hint: def.hint, category: def.category,
      channels: channelsFor(user, key),
      locked: def.locked || [],
      paid_by: def.platform ? 'gems' : 'business',
    }));
  return {
    events,
    email: user.email,
    phone: user.notify_phone || '',
    phone_on_file: employee?.phone || '',
    daily_summary: summaryOn(user),
    is_owner: user.role === 'business_owner',
    staff_sms_alerts: tenant?.staff_sms_alerts !== false,
  };
}

exports.getSettings = async (req, res) => {
  res.json({ success: true, data: await view(req) });
};

exports.updateSettings = async (req, res) => {
  const { prefs, phone, daily_summary, staff_sms_alerts } = req.body || {};
  const { user, isManager } = await load(req);
  const set = {};

  if (prefs !== undefined) {
    if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) {
      return res.status(400).json({ success: false, message: 'prefs must be an object of events.' });
    }
    const next = { ...(user.notify_prefs || {}) };
    for (const [event, choice] of Object.entries(prefs)) {
      const def = EVENTS[event];
      // Quietly skip events this person cannot receive, so nothing odd is stored.
      if (!def || !couldReceive(user, def, { isManager }) || !choice || typeof choice !== 'object') continue;
      const kept = { ...(next[event] || {}) };
      for (const c of CHANNELS) {
        if (typeof choice[c] === 'boolean' && !def.locked?.includes(c)) kept[c] = choice[c];
      }
      next[event] = kept;
    }
    set.notify_prefs = next;
  }

  if (phone !== undefined) {
    const raw = String(phone || '').trim();
    if (raw) {
      const clean = normalisePhone(raw);
      if (!clean || !/^\+\d{9,14}$/.test(clean)) return res.status(400).json({ success: false, message: 'That phone number does not look right.' });
      set.notify_phone = clean;
    } else set.notify_phone = '';
  }

  if (daily_summary !== undefined) {
    if (typeof daily_summary !== 'boolean') return res.status(400).json({ success: false, message: 'daily_summary must be true or false.' });
    set.daily_summary = daily_summary;
  }

  if (staff_sms_alerts !== undefined) {
    if (user.role !== 'business_owner') return res.status(403).json({ success: false, message: 'Only the business owner can change this.' });
    if (typeof staff_sms_alerts !== 'boolean') return res.status(400).json({ success: false, message: 'staff_sms_alerts must be true or false.' });
    await Tenant.findByIdAndUpdate(user.tenant_id, { staff_sms_alerts });
  }

  if (Object.keys(set).length) await User.findByIdAndUpdate(user._id, { $set: set });
  res.json({ success: true, message: 'Notification settings saved', data: await view(req) });
};

exports.couldReceive = couldReceive;
exports.summaryOn = summaryOn;
exports.SUMMARY_ROLES = SUMMARY_ROLES;

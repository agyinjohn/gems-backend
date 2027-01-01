const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { Tenant, Branch, User, OtpVerification } = require('../models');
const { seedChartOfAccounts } = require('../services/accountingService');
const { dispatchToProvider, normalisePhone } = require('../services/smsService');
const { PlatformSettings } = require('../models');
const { sendPlatformMail, codeEmail } = require('../services/platformMailService');
const { passwordProblem } = require('../utils/passwordPolicy');

const MAX_ATTEMPTS  = 5;   // wrong guesses before OTP is invalidated
// Once a code is confirmed, how long the person has to finish signing up.
// Without this the record's TTL (10 minutes from sending) deleted it while
// they were still choosing a plan, and registration then said "not verified".
const VERIFIED_WINDOW = 60 * 60 * 1000;
const PLAN_LIMITS = {
  starter:    { max_branches: 1,   max_users: 5 },
  pro:        { max_branches: 5,   max_users: 20 },
  enterprise: { max_branches: 999, max_users: 999 },
};
/** Taken as a business email or as anyone's login — logins are unique across the platform. */
const emailTaken = async (email) => !!(await Tenant.exists({ email })) || !!(await User.exists({ email }));
const MAX_SENDS     = 3;   // resends allowed per OTP window
const RESEND_WINDOW = 60 * 60 * 1000; // 1 hour

/** SHA-256 hash of the OTP — never store plain text. */
function hashOtp(otp) {
  return crypto.createHash('sha256').update(otp).digest('hex');
}

async function sendEmailOtpMail(to, otp) {
  const mail = codeEmail({ heading: 'Verify your email', intro: 'Your GEMS verification code is:', code: otp, minutes: 10 });
  const result = await sendPlatformMail({ to, subject: 'Your GEMS verification code', ...mail });
  if (!result.sent && result.reason === 'Missing Gmail credentials') console.log(`[EMAIL OTP] Missing Gmail credentials — OTP for ${to}: ${otp}`);
  return result;
}

/**
 * Create or refresh an OTP record.
 * Enforces send_count rate limit — max MAX_SENDS per RESEND_WINDOW.
 * Returns { otp, entry } on success or throws with a user-facing message.
 */
async function issueOtp(filter) {
  const existing = await OtpVerification.findOne(filter);

  if (existing) {
    const windowStart = new Date(Date.now() - RESEND_WINDOW);
    const withinWindow = existing.last_sent_at > windowStart;
    if (withinWindow && existing.send_count >= MAX_SENDS) {
      throw Object.assign(
        new Error(`Too many codes sent. Please wait before requesting another.`),
        { status: 429 },
      );
    }
  }

  const otp      = crypto.randomInt(100000, 1000000).toString();
  const otp_hash = hashOtp(otp);
  const expires_at = new Date(Date.now() + 10 * 60 * 1000);

  const windowStart = new Date(Date.now() - RESEND_WINDOW);
  const resetCount  = !existing || existing.last_sent_at <= windowStart;

  await OtpVerification.findOneAndUpdate(
    filter,
    {
      otp_hash,
      verified:     false,
      attempts:     0,
      expires_at,
      last_sent_at: new Date(),
      send_count:   resetCount ? 1 : (existing.send_count || 0) + 1,
    },
    { upsert: true, new: true },
  );

  return otp;
}

// POST /api/tenants/send-otp
const sendOtp = async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ success: false, message: 'phone is required.' });
  const normalised = normalisePhone(phone);
  if (!normalised) return res.status(400).json({ success: false, message: 'Invalid phone number.' });

  let otp;
  try {
    otp = await issueOtp({ phone: normalised });
  } catch (err) {
    return res.status(err.status || 400).json({ success: false, message: err.message });
  }

  const settings = await PlatformSettings.findOne().select('sms_sender_id').lean();
  const senderId  = settings?.sms_sender_id || 'GEMS';

  const result = await dispatchToProvider({
    to: normalised,
    body: `Your GEMS verification code is ${otp}. It expires in 10 minutes.`,
    senderId,
  });

  if (!result.sent) {
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[OTP DEV] ${normalised} -> ${otp}`);
      return res.json({ success: true, message: 'OTP sent. (DEV: check server console)' });
    }
    return res.status(503).json({ success: false, message: 'SMS service unavailable. Please try again.' });
  }

  res.json({ success: true, message: 'OTP sent.' });
};

// POST /api/tenants/verify-otp
const verifyOtp = async (req, res) => {
  const { phone, otp } = req.body;
  if (!phone || !otp) return res.status(400).json({ success: false, message: 'phone and otp are required.' });
  const normalised = normalisePhone(phone);
  const entry = await OtpVerification.findOne({ phone: normalised });

  if (!entry) return res.status(400).json({ success: false, message: 'No code found for this number. Please request a new one.' });

  if (new Date() > entry.expires_at) {
    await OtpVerification.deleteOne({ phone: normalised });
    return res.status(400).json({ success: false, message: 'Code has expired. Please request a new one.' });
  }

  if (entry.attempts >= MAX_ATTEMPTS) {
    await OtpVerification.deleteOne({ phone: normalised });
    return res.status(400).json({ success: false, message: 'Too many incorrect attempts. Please request a new code.' });
  }

  if (entry.otp_hash !== hashOtp(String(otp).trim())) {
    await OtpVerification.findOneAndUpdate({ phone: normalised }, { $inc: { attempts: 1 } });
    const remaining = MAX_ATTEMPTS - (entry.attempts + 1);
    return res.status(400).json({
      success: false,
      message: remaining > 0
        ? `Incorrect code. ${remaining} attempt${remaining !== 1 ? 's' : ''} remaining.`
        : 'Too many incorrect attempts. Please request a new code.',
    });
  }

  entry.verified = true;
  entry.expires_at = new Date(Date.now() + VERIFIED_WINDOW);
  await entry.save();
  res.json({ success: true, message: 'Phone number verified.' });
};

// POST /api/tenants/send-email-otp
const sendEmailOtp = async (req, res) => {
  const { email } = req.body;
  if (!email || !/\S+@\S+\.\S+/.test(email)) {
    return res.status(400).json({ success: false, message: 'A valid email address is required.' });
  }
  const normalised = email.toLowerCase().trim();

  // Block if this email already has a verified tenant account
  if (await emailTaken(normalised)) {
    return res.status(400).json({ success: false, message: 'An account with this email already exists. Sign in instead, or use another email.' });
  }

  let otp;
  try {
    otp = await issueOtp({ email: normalised });
  } catch (err) {
    return res.status(err.status || 400).json({ success: false, message: err.message });
  }

  const result = await sendEmailOtpMail(normalised, otp);
  if (!result.sent && process.env.NODE_ENV !== 'production') {
    console.log(`[EMAIL OTP DEV] ${normalised} -> ${otp}`);
    return res.json({ success: true, message: 'Verification code sent. (DEV: check server console)' });
  }
  if (!result.sent) {
    console.error('[EMAIL OTP] Failed to send to', normalised, result.reason);
    return res.status(503).json({ success: false, message: 'Could not send verification email. Please try again.' });
  }

  res.json({ success: true, message: 'Verification code sent to your email.' });
};

// POST /api/tenants/verify-email-otp
const verifyEmailOtp = async (req, res) => {
  const { email, otp } = req.body;
  if (!email || !otp) return res.status(400).json({ success: false, message: 'email and otp are required.' });
  const normalised = email.toLowerCase().trim();
  const entry = await OtpVerification.findOne({ email: normalised });

  if (!entry) return res.status(400).json({ success: false, message: 'No code found for this email. Please request a new one.' });

  if (new Date() > entry.expires_at) {
    await OtpVerification.deleteOne({ email: normalised });
    return res.status(400).json({ success: false, message: 'Code has expired. Please request a new one.' });
  }

  if (entry.attempts >= MAX_ATTEMPTS) {
    await OtpVerification.deleteOne({ email: normalised });
    return res.status(400).json({ success: false, message: 'Too many incorrect attempts. Please request a new code.' });
  }

  if (entry.otp_hash !== hashOtp(String(otp).trim())) {
    await OtpVerification.findOneAndUpdate({ email: normalised }, { $inc: { attempts: 1 } });
    const remaining = MAX_ATTEMPTS - (entry.attempts + 1);
    return res.status(400).json({
      success: false,
      message: remaining > 0
        ? `Incorrect code. ${remaining} attempt${remaining !== 1 ? 's' : ''} remaining.`
        : 'Too many incorrect attempts. Please request a new code.',
    });
  }

  entry.verified = true;
  entry.expires_at = new Date(Date.now() + VERIFIED_WINDOW);
  await entry.save();
  res.json({ success: true, message: 'Email verified.' });
};

// POST /api/tenants/register
const registerTenant = async (req, res) => {
  const { business_name, owner_name, email, password, phone, address, plan, removed_features } = req.body;
  if (!business_name?.trim() || !email || !password || !phone || !address?.trim()) {
    return res.status(400).json({ success: false, message: 'business_name, email, password, phone and address are required.' });
  }
  const pwProblem = passwordProblem(password);
  if (pwProblem) return res.status(400).json({ success: false, message: pwProblem });

  const validPlans  = ['starter', 'pro', 'enterprise'];
  const chosenPlan  = validPlans.includes(plan) ? plan : 'pro';
  const normalised  = normalisePhone(phone);
  const normEmail   = email.toLowerCase().trim();

  // Verify phone OTP record
  const phoneEntry = await OtpVerification.findOne({ phone: normalised });
  if (!phoneEntry?.verified) {
    return res.status(400).json({ success: false, message: 'Phone number not verified. Please verify your number before registering.' });
  }
  if (new Date() > phoneEntry.expires_at) {
    await OtpVerification.deleteOne({ phone: normalised });
    return res.status(400).json({ success: false, message: 'Phone verification has expired. Please verify again.' });
  }

  // Verify email OTP record
  const emailEntry = await OtpVerification.findOne({ email: normEmail });
  if (!emailEntry?.verified) {
    return res.status(400).json({ success: false, message: 'Email not verified. Please verify your email before registering.' });
  }
  if (new Date() > emailEntry.expires_at) {
    await OtpVerification.deleteOne({ email: normEmail });
    return res.status(400).json({ success: false, message: 'Email verification has expired. Please verify again.' });
  }

  // Checked against logins too: an email already used by a staff account
  // somewhere would otherwise create the business and then fail on the owner,
  // leaving a business nobody can sign in to.
  if (await emailTaken(normEmail)) {
    return res.status(400).json({ success: false, message: 'An account with this email already exists. Sign in instead, or use another email.' });
  }

  // A store address for the business. Names with no Latin letters or digits
  // would otherwise produce an empty slug.
  const base = business_name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'business';
  let slug = base;
  for (let i = 0; await Tenant.exists({ slug }); i++) {
    slug = `${base}-${i < 3 ? Date.now().toString().slice(-4) : crypto.randomInt(10000, 99999)}`;
  }

  const settings = await PlatformSettings.findOne().select('trial_days').lean();
  const trialEnds = new Date(Date.now() + (settings?.trial_days || 14) * 24 * 60 * 60 * 1000);

  // Create everything, and undo it all if any step fails, so a failed sign-up
  // can simply be retried. The verification codes are only used up on success.
  let tenant, branch, owner;
  try {
    tenant = await Tenant.create({
      business_name: business_name.trim(), slug,
      email: normEmail,
      phone: normalised, address: address.trim(),
      plan: chosenPlan,
      ...PLAN_LIMITS[chosenPlan],
      removed_features: Array.isArray(removed_features) ? removed_features.filter((f) => typeof f === 'string') : [],
      subscription_status: 'trial',
      trial_ends_at: trialEnds,
      subscription_expires_at: trialEnds,
    });

    branch = await Branch.create({
      tenant_id: tenant._id,
      name: 'Main Branch',
      slug: 'main',
      address: address.trim(),
      email: normEmail,
    });

    owner = await User.create({
      tenant_id: tenant._id,
      branch_id: null,
      name: (owner_name || '').trim() || business_name.trim(),
      email: normEmail,
      password_hash: await bcrypt.hash(password, 10),
      role: 'business_owner',
    });

    branch.manager_id = owner._id;
    await branch.save();

    await seedChartOfAccounts(tenant._id);
  } catch (err) {
    console.error('[REGISTER] rolling back:', err.message);
    if (tenant) {
      const { Account } = require('../models');
      await Promise.allSettled([
        owner && User.deleteOne({ _id: owner._id }),
        branch && Branch.deleteOne({ _id: branch._id }),
        Account && Account.deleteMany({ tenant_id: tenant._id }),
        Tenant.deleteOne({ _id: tenant._id }),
      ]);
    }
    const duplicate = err.code === 11000;
    return res.status(duplicate ? 400 : 500).json({
      success: false,
      message: duplicate
        ? 'An account with these details already exists. Sign in instead, or use another email.'
        : 'Registration could not be completed. Please try again.',
    });
  }

  await OtpVerification.deleteOne({ phone: normalised });
  await OtpVerification.deleteOne({ email: normEmail });

  res.status(201).json({
    success: true,
    message: 'Business registered successfully. You can now log in.',
    data: {
      tenant: {
        id: tenant._id,
        business_name: tenant.business_name,
        slug: tenant.slug,
        plan: tenant.plan,
        subscription_status: tenant.subscription_status,
        subscription_expires_at: tenant.subscription_expires_at,
      },
    },
  });
};

// GET /api/platform/tenants
const getAllTenants = async (req, res) => {
  const tenants = await Tenant.find().sort({ createdAt: -1 });
  const data = await Promise.all(tenants.map(async t => {
    const userCount   = await User.countDocuments({ tenant_id: t._id });
    const branchCount = await Branch.countDocuments({ tenant_id: t._id });
    return { ...t.toJSON(), user_count: userCount, branch_count: branchCount };
  }));
  res.json({ success: true, data });
};

// GET /api/platform/tenants/:id
const getTenant = async (req, res) => {
  const tenant = await Tenant.findById(req.params.id);
  if (!tenant) return res.status(404).json({ success: false, message: 'Tenant not found.' });
  const branches = await Branch.find({ tenant_id: tenant._id });
  const users    = await User.find({ tenant_id: tenant._id }, '-password_hash');
  res.json({ success: true, data: { ...tenant.toJSON(), branches, users } });
};

// PATCH /api/platform/tenants/:id
const updateTenant = async (req, res) => {
  const { plan, subscription_status, subscription_expires_at, max_branches, max_users, is_active } = req.body;
  const update = {};
  if (plan !== undefined)                   update.plan = plan;
  if (subscription_status !== undefined)    update.subscription_status = subscription_status;
  if (subscription_expires_at !== undefined) update.subscription_expires_at = subscription_expires_at;
  if (max_branches !== undefined)           update.max_branches = max_branches;
  if (max_users !== undefined)              update.max_users = max_users;
  if (is_active !== undefined)              update.is_active = is_active;
  const tenant = await Tenant.findByIdAndUpdate(req.params.id, update, { new: true });
  if (!tenant) return res.status(404).json({ success: false, message: 'Tenant not found.' });
  res.json({ success: true, data: tenant });
};

// PATCH /api/platform/tenants/:id/suspend
const suspendTenant = async (req, res) => {
  const tenant = await Tenant.findByIdAndUpdate(
    req.params.id,
    { subscription_status: 'suspended', is_active: false },
    { new: true },
  );
  if (!tenant) return res.status(404).json({ success: false, message: 'Tenant not found.' });
  res.json({ success: true, message: 'Tenant suspended.', data: tenant });
};

// PATCH /api/platform/tenants/:id/activate
const activateTenant = async (req, res) => {
  const { expires_at, plan } = req.body;
  const update = {
    subscription_status: 'active',
    is_active: true,
    subscription_expires_at: expires_at || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  };
  if (plan !== undefined) {
    if (!['starter', 'pro', 'enterprise'].includes(plan)) {
      return res.status(400).json({ success: false, message: 'Valid plan required: starter, pro, enterprise.' });
    }
    update.plan         = plan;
    update.max_branches = plan === 'starter' ? 1 : plan === 'pro' ? 5 : 999;
    update.max_users    = plan === 'starter' ? 5 : plan === 'pro' ? 20 : 999;
  }
  const tenant = await Tenant.findByIdAndUpdate(req.params.id, update, { new: true });
  if (!tenant) return res.status(404).json({ success: false, message: 'Tenant not found.' });
  res.json({ success: true, message: 'Tenant activated.', data: tenant });
};

// GET /api/my-tenant
const getMyTenant = async (req, res) => {
  const tenant = await Tenant.findById(req.tenant_id);
  if (!tenant) return res.status(404).json({ success: false, message: 'Tenant not found.' });
  const branches  = await Branch.find({ tenant_id: tenant._id, is_active: true });
  const userCount = await User.countDocuments({ tenant_id: tenant._id, is_active: true });
  res.json({ success: true, data: { ...tenant.toJSON(), branches, user_count: userCount } });
};

/**
 * The owner edits their own company's details. Only these fields: the plan,
 * modules and status stay with the platform admin.
 */
const updateMyTenant = async (req, res) => {
  const tenant = await Tenant.findById(req.tenant_id);
  if (!tenant) return res.status(404).json({ success: false, message: 'Tenant not found.' });
  const b = req.body || {};
  const text = (v, max) => String(v ?? '').trim().slice(0, max);

  if (b.business_name !== undefined) {
    const name = text(b.business_name, 120);
    if (name.length < 2) return res.status(400).json({ success: false, message: 'Business name is required.' });
    tenant.business_name = name;
  }
  if (b.email !== undefined) {
    const email = text(b.email, 160).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ success: false, message: 'Enter a valid email address.' });
    if (email !== tenant.email) {
      const taken = await Tenant.exists({ email, _id: { $ne: tenant._id } });
      if (taken) return res.status(409).json({ success: false, message: 'Another business already uses this email.' });
      tenant.email = email;
    }
  }
  if (b.phone !== undefined) {
    const phone = text(b.phone, 30);
    if (phone && !/^\+?[0-9 ()-]{7,30}$/.test(phone)) return res.status(400).json({ success: false, message: 'Enter a valid phone number.' });
    tenant.phone = phone;
  }
  if (b.address !== undefined) tenant.address = text(b.address, 300);
  if (b.logo !== undefined) {
    const url = text(b.logo, 500);
    if (url && !/^https:\/\//i.test(url)) return res.status(400).json({ success: false, message: 'The logo must be an https link.' });
    tenant.logo = url;
  }
  await tenant.save();
  res.json({ success: true, message: 'Company details saved.', data: tenant.toJSON() });
};

module.exports = {
  sendOtp, verifyOtp,
  sendEmailOtp, verifyEmailOtp,
  registerTenant,
  getAllTenants, getTenant, updateTenant, suspendTenant, activateTenant,
  getMyTenant, updateMyTenant,
};

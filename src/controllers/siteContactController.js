const { PlatformSettings } = require('../models');
const { sendPlatformMail } = require('../services/platformMailService');
const sms = require('../services/smsService');

/**
 * The public website's "get in touch": where it says to reach us, and the
 * messages people send from it. Both follow what the platform admin set in
 * Settings — the support email and the support phone — rather than addresses
 * written into the page.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LIMITS = { name: 100, email: 200, phone: 30, subject: 150, message: 3000, sms: 160 };

const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanBlock = (v, max) => String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function contactSettings() {
  const s = await PlatformSettings.findOne().select('platform_name support_email support_phone').lean();
  return {
    platform_name: s?.platform_name || 'GEMS',
    email: s?.support_email || '',
    phone: s?.support_phone || '',
  };
}

/** GET /api/site/contact-info — public. Only what the website shows. */
const getContactInfo = async (req, res) => {
  const { platform_name, email, phone } = await contactSettings();
  res.json({ success: true, data: { platform_name, email, phone: phone || null } });
};

/**
 * POST /api/site/contact — public, rate-limited.
 * { name, email?, phone?, subject?, message, channel: 'email' | 'sms', website? }
 *
 * channel "email" mails the message to the support email; "sms" texts it to the
 * support phone, and mails it as well if the text cannot go, so a message the
 * visitor was told was sent is never simply lost.
 */
const sendContactMessage = async (req, res) => {
  // A field people never see. Bots fill every box; answer as if it worked.
  if (clean(req.body?.website, 200)) return res.json({ success: true, data: { channel: 'email' } });

  const channel = req.body?.channel === 'sms' ? 'sms' : 'email';
  const name = clean(req.body?.name, LIMITS.name);
  const email = clean(req.body?.email, LIMITS.email).toLowerCase();
  const phone = clean(req.body?.phone, LIMITS.phone);
  const subject = clean(req.body?.subject, LIMITS.subject);
  const message = cleanBlock(req.body?.message, LIMITS.message);

  if (!name) return res.status(400).json({ success: false, message: 'Please tell us your name.' });
  if (!message) return res.status(400).json({ success: false, message: 'Please write a message.' });
  if (email && !EMAIL_RE.test(email)) return res.status(400).json({ success: false, message: 'That email address does not look right.' });
  if (!email && !phone) return res.status(400).json({ success: false, message: 'Please leave an email address or a phone number so we can reply.' });
  if (channel === 'sms' && message.length > LIMITS.sms) {
    return res.status(400).json({ success: false, message: `A text message can be at most ${LIMITS.sms} characters. Please shorten it or send it by email.` });
  }

  const to = await contactSettings();
  const replyTo = [email, phone].filter(Boolean).join(' · ');

  if (channel === 'sms' && to.phone) {
    const body = `${to.platform_name} website: ${name} (${replyTo}) says: ${message}`;
    const sent = await sms.dispatchToProvider({ to: sms.normalisePhone(to.phone), body, senderId: 'GEMS' });
    if (sent.sent) return res.json({ success: true, data: { channel: 'sms' } });
    console.error('[SITE CONTACT] text to the support phone failed, mailing instead:', sent.reason);
  }

  if (!to.email) {
    console.error('[SITE CONTACT] no support email is set in platform settings');
    return res.status(503).json({ success: false, message: 'Messages cannot be delivered right now. Please call or WhatsApp us instead.' });
  }
  const title = subject || `Message from ${name}`;
  const lines = [
    ['From', name], ['Email', email || '—'], ['Phone', phone || '—'],
    ['Sent as', channel === 'sms' ? 'Text message (delivered by email)' : 'Email'],
  ];
  const text = `${lines.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${message}\n\n— Sent from the ${to.platform_name} website contact form.`;
  const html = `<table style="font:14px sans-serif;border-collapse:collapse">${lines.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#6b7280">${k}</td><td>${escapeHtml(v)}</td></tr>`).join('')}</table>`
    + `<p style="font:14px sans-serif;white-space:pre-wrap;margin-top:16px">${escapeHtml(message)}</p>`
    + `<p style="font:12px sans-serif;color:#9ca3af">Sent from the ${escapeHtml(to.platform_name)} website contact form. Reply to ${escapeHtml(replyTo)}.</p>`;
  const sent = await sendPlatformMail({ to: to.email, subject: `[Website] ${title}`, text, html, replyTo: email || undefined });
  if (!sent.sent) {
    console.error('[SITE CONTACT] mail to the support email failed:', sent.reason);
    return res.status(502).json({ success: false, message: 'Your message could not be sent just now. Please try again, or call or WhatsApp us.' });
  }
  res.json({ success: true, data: { channel: 'email' } });
};

module.exports = { getContactInfo, sendContactMessage, contactSettings };

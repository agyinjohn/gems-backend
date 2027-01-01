const rateLimit = require('express-rate-limit');

/**
 * Throttles for the endpoints a stranger can reach, and for the ones that cost
 * money (every text message is a credit) or open a door (login, reset).
 *
 * Where the client address is the key, it is only as trustworthy as the proxy
 * setting in server.js — so the sensitive ones also key on the account or the
 * target (see `byEmail`), and sign-in has a per-account lockout besides.
 * Turn a limit off for local development with RATE_LIMIT_DISABLED=true.
 */
const disabled = () => process.env.RATE_LIMIT_DISABLED === 'true';

const tooMany = (message) => (req, res) => res.status(429).json({ success: false, message });

const make = ({ windowMs, max, message, key, skipSuccessfulRequests = false }) => rateLimit({
  windowMs,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests,
  skip: disabled,
  keyGenerator: key,
  handler: tooMany(message),
  // Proxy handling is configured once, in server.js.
  validate: { trustProxy: false, xForwardedForHeader: false },
});

const ip = (req) => req.ip || 'unknown';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** The caller plus whoever they say they are, so one shared address can't lock out everyone. */
const byEmail = (req) => `${ip(req)}|${String(req.body?.email || req.body?.phone || '').toLowerCase().trim().slice(0, 120)}`;

module.exports = {
  // Everything under /api, generous: stops a runaway script, not a busy till.
  api: make({ windowMs: MIN, max: 600, key: ip, message: 'Too many requests. Please slow down and try again shortly.' }),

  login: make({ windowMs: 15 * MIN, max: 10, key: byEmail, skipSuccessfulRequests: true,
    message: 'Too many sign-in attempts. Please wait 15 minutes and try again.' }),

  // A code sent by SMS or email costs a credit and reaches a stranger's phone.
  sendCode: make({ windowMs: HOUR, max: 10, key: ip,
    message: 'Too many verification codes requested. Please try again in an hour.' }),
  // Two-factor codes by text or email, per account (signed in, or mid sign-in),
  // so a busy office behind one address is not throttled as one person.
  twoFactorCode: make({ windowMs: HOUR, max: 10,
    key: (req) => `${ip(req)}|${req.user?._id || String(req.body?.challenge_token || '').slice(-24)}`,
    message: 'Too many codes requested. Please try again in an hour, or use a recovery code.' }),
  verifyCode: make({ windowMs: 15 * MIN, max: 20, key: byEmail,
    message: 'Too many attempts. Please wait a few minutes and request a new code.' }),

  forgotPassword: make({ windowMs: HOUR, max: 5, key: byEmail,
    message: 'Too many reset requests. Please try again in an hour.' }),
  resetPassword: make({ windowMs: 15 * MIN, max: 10, key: byEmail,
    message: 'Too many attempts. Please wait a few minutes and request a new code.' }),

  register: make({ windowMs: HOUR, max: 10, key: ip,
    message: 'Too many sign-ups from this connection. Please try again later.' }),

  // Shoppers on a storefront.
  storeAuth: make({ windowMs: 15 * MIN, max: 15, key: byEmail, skipSuccessfulRequests: true,
    message: 'Too many attempts. Please wait a few minutes and try again.' }),

  // The public website's contact form: enough for a real person, not a flood.
  // A whole-business export reads every table; a few a day is plenty.
  companyExport: make({ windowMs: HOUR, max: 5, key: (req) => `export|${req.user?._id || ip(req)}`,
    message: 'Several exports were made in the last hour. Please wait a while before the next.' }),

  // Clearing company data: the owner types their password each time.
  dataClear: make({ windowMs: HOUR, max: 10, key: (req) => `clear|${req.user?._id || ip(req)}`,
    message: 'Data was cleared several times in the last hour. Please wait a while before the next.' }),

  // Uploads to the documents library.
  documentUpload: make({ windowMs: HOUR, max: 60, key: (req) => `docs|${req.user?._id || ip(req)}`,
    message: 'Many documents were uploaded in the last hour. Please wait a little before adding more.' }),

  // Checking and running spreadsheet imports, per person.
  importRows: make({ windowMs: HOUR, max: 120, key: (req) => `imports|${req.user?._id || ip(req)}`,
    message: 'Too many imports in an hour. Please wait a little.' }),

  // A customer's quote link: reading and answering it, by address.
  quoteLink: make({ windowMs: HOUR, max: 120, key: ip,
    message: 'Too many requests. Please wait a little and try again.' }),

  siteContact: make({ windowMs: HOUR, max: 5, key: ip,
    message: 'You have sent several messages already. Please wait a while, or call or WhatsApp us.' }),

  // Job applications from the public careers page, by address.
  careersApply: make({ windowMs: HOUR, max: 5, key: ip,
    message: 'Several applications were sent from this connection in the last hour. Please try again later.' }),

  // Anonymous submissions with files.
  publicSubmit: make({ windowMs: HOUR, max: 20, key: ip,
    message: 'Too many submissions from this connection. Please try again later.' }),
};

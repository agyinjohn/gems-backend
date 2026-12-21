/**
 * Bulk imports from a spreadsheet: GET the kinds this person may import,
 * POST rows to check them, POST them again to run them. See importService.
 */
const { ImportLog, Branch } = require('../models');
const svc = require('../services/importService');
const { resolveWriteBranchId } = require('../middleware/branchScope');
const audit = require('../utils/audit');

const fail = (res, status, message) => res.status(status).json({ success: false, message });
const STALE = 30 * 60 * 1000;

async function setup(req, res) {
  const kind = svc.KINDS[req.params.kind];
  if (!kind) { fail(res, 404, 'There is no such import.'); return null; }
  if (!kind.roles.includes(req.user.role)) { fail(res, 403, 'Your role cannot import these.'); return null; }
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || !rows.length) { fail(res, 400, 'The file has no rows.'); return null; }
  if (rows.length > svc.MAX_ROWS) { fail(res, 400, `At most ${svc.MAX_ROWS.toLocaleString()} rows at a time. Split the file.`); return null; }
  if (rows.some((r) => !r || typeof r !== 'object' || Array.isArray(r))) { fail(res, 400, 'The rows are not in the expected form.'); return null; }

  let branchId = await resolveWriteBranchId(req);
  if (req.body.branch_id && !req.user.branch_id) {
    const b = await Branch.findOne({ _id: req.body.branch_id, tenant_id: req.tenant_id }).select('_id').lean().catch(() => null);
    if (!b) { fail(res, 400, 'That branch was not found.'); return null; }
    branchId = b._id;
  }
  let asOf = null;
  if (kind.balances) {
    asOf = req.body.as_of ? svc.date(req.body.as_of) : null;
    const today = new Date();
    if (req.body.as_of && !asOf) { fail(res, 400, 'The opening date is not a date.'); return null; }
    if (asOf && asOf > today) { fail(res, 400, 'The opening date cannot be in the future.'); return null; }
  }
  return { kind, rows, opts: { tenantId: req.tenant_id, userId: req.user._id, branchId, asOf } };
}

// The plan behind each row stays on the server.
const shown = (results) => results.map(({ plan, ...r }) => r);

/** GET /imports */
const kinds = async (req, res) => {
  res.json({ success: true, data: { kinds: svc.kindsFor(req.user.role), max_rows: svc.MAX_ROWS } });
};

/** POST /imports/:kind/check { rows, as_of, branch_id } */
const checkRows = async (req, res) => {
  const s = await setup(req, res); if (!s) return;
  const { results, summary, warnings, fatal } = await svc.check(req.params.kind, s.rows, s.opts);
  if (fatal) return fail(res, 400, fatal);
  res.json({ success: true, data: { results: shown(results), summary, warnings } });
};

/** POST /imports/:kind/run { rows, as_of, branch_id, file_name } */
const runRows = async (req, res) => {
  const s = await setup(req, res); if (!s) return;
  await ImportLog.deleteMany({ tenant_id: req.tenant_id, status: 'running', createdAt: { $lt: new Date(Date.now() - STALE) } });
  let log;
  try {
    log = await ImportLog.create({
      tenant_id: req.tenant_id, kind: req.params.kind, file_name: String(req.body.file_name || '').slice(0, 200),
      rows: s.rows.length, as_of: s.opts.asOf, by: req.user._id, by_name: req.user.name,
    });
  } catch (err) {
    if (err.code === 11000) return fail(res, 409, 'An import is already running for your business. Wait for it to finish.');
    throw err;
  }
  try {
    const out = await svc.run(req.params.kind, s.rows, s.opts);
    if (out.fatal || out.blocked) {
      await ImportLog.updateOne({ _id: log._id }, { $set: { status: 'failed', message: out.fatal || out.blocked, finished_at: new Date() } });
      return fail(res, 400, out.fatal || out.blocked);
    }
    const skipped = out.summary.error + out.summary.same + out.summary.skip;
    await ImportLog.updateOne({ _id: log._id }, { $set: {
      status: 'done', created: out.created, updated: out.updated, skipped, failed: out.failed.length, finished_at: new Date(),
      message: out.failed.length ? `${out.failed.length} could not be saved: ${out.failed[0].message}` : '',
    } });
    audit(req, 'IMPORT', 'data', `${req.user.name} imported ${svc.KINDS[req.params.kind].label.toLowerCase()}: ${out.created} new, ${out.updated} updated`, { kind: req.params.kind, rows: s.rows.length });
    res.json({ success: true, data: { created: out.created, updated: out.updated, skipped, failed: out.failed, posted: out.posted || null } });
  } catch (err) {
    await ImportLog.updateOne({ _id: log._id }, { $set: { status: 'failed', message: err.message, finished_at: new Date() } });
    throw err;
  }
};

/** GET /imports/history */
const history = async (req, res) => {
  const mine = svc.kindsFor(req.user.role).map((k) => k.key);
  const list = await ImportLog.find({ tenant_id: req.tenant_id, kind: { $in: mine } }).sort({ createdAt: -1 }).limit(30).lean();
  res.json({ success: true, data: list.map((l) => ({ ...l, id: String(l._id), _id: undefined, __v: undefined, tenant_id: undefined, label: svc.KINDS[l.kind]?.label || l.kind })) });
};

module.exports = { kinds, checkRows, runRows, history };

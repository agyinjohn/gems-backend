/**
 * The company documents library: policies, handbooks, forms, templates,
 * licences and certificates, in folders.
 *
 * Managers upload (a branch manager for their own branch) and choose who may
 * open each document, as on the notice board. A document can ask people to
 * confirm they have read it, keeps every version uploaded, and can carry an
 * expiry date that the owner is warned about. Files are private and only ever
 * reach the browser through the download endpoint below.
 */
const { CompanyDocument, User, Employee } = require('../models');
const { notifyLater } = require('../services/staffNotifyService');
const { saveFile, openFile, deleteFile } = require('../services/documentStore');
const { placeOf, reaches, audienceFrom } = require('./teamController');
const audit = require('../utils/audit');

const UPLOADERS = ['business_owner', 'hr_manager', 'branch_manager', 'accountant', 'procurement_officer'];
const MAX_VERSIONS = 25;
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const isId = (v) => /^[a-f\d]{24}$/i.test(String(v || ''));
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const isOwner = (req) => req.user.role === 'business_owner';
const current = (d) => d.versions[d.versions.length - 1];

const canManage = (req, d) => isOwner(req) || String(d.created_by) === String(req.user._id);
const canSee = (req, d, place) => canManage(req, d) || reaches(d, place);

/** Multipart forms send everything as text; the details arrive as one JSON field. */
function metaOf(req) {
  if (typeof req.body.meta !== 'string') return req.body;
  try { return JSON.parse(req.body.meta) || {}; } catch { return null; }
}

function parseExpiry(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const d = new Date(`${String(v).slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? 'bad' : d;
}

const tagsOf = (v) => [...new Set((Array.isArray(v) ? v : String(v || '').split(','))
  .map((t) => clean(t, 30).toLowerCase()).filter(Boolean))].slice(0, 10);

function fileView(f) {
  return { version: f.version, name: f.name, mime: f.mime, size: f.size, note: f.note || '', uploaded_by_name: f.uploaded_by_name, uploaded_at: f.uploaded_at };
}

function docView(d, req) {
  const me = String(req.user._id);
  const f = current(d);
  const manage = canManage(req, d);
  const myAck = (d.acks || []).find((a) => String(a.user_id) === me && a.version === f.version);
  return {
    id: String(d._id),
    title: d.title,
    description: d.description || '',
    folder: d.folder,
    tags: d.tags || [],
    file: fileView(f),
    version_count: d.versions.length,
    audience: d.audience,
    branch_ids: (d.branch_ids || []).map(String),
    department_ids: (d.department_ids || []).map(String),
    roles: d.roles || [],
    requires_ack: !!d.requires_ack,
    acknowledged_at: myAck ? myAck.at : null,
    expires_at: d.expires_at,
    created_by_name: d.created_by_name,
    created_at: d.createdAt,
    updated_at: d.updatedAt,
    can_manage: manage,
    ...(manage && d.requires_ack && { ack_count: (d.acks || []).filter((a) => a.version === f.version).length }),
  };
}

/** Everyone a document reaches, its uploader aside. */
async function readersOf(tenantId, d) {
  const users = await User.find({ tenant_id: tenantId, is_active: true, role: { $ne: 'platform_admin' } }).select('_id name role branch_id').lean();
  const emps = await Employee.find({ tenant_id: tenantId, user_id: { $in: users.map((u) => u._id) } }).select('user_id department_id').lean();
  const dept = new Map(emps.map((e) => [String(e.user_id), e.department_id ? String(e.department_id) : null]));
  return users.filter((u) => String(u._id) !== String(d.created_by) && (u.role === 'business_owner' || reaches(d, {
    branch: u.branch_id ? String(u.branch_id) : null, department: dept.get(String(u._id)) || null, role: u.role,
  })));
}

function tell(req, d, people, heading) {
  const users = people.map((u) => u._id).filter((id) => String(id) !== String(req.user._id));
  if (!users.length) return;
  notifyLater('document_shared', {
    tenantId: req.tenant_id,
    title: `${heading}: ${d.title}`,
    message: d.requires_ack ? 'Please read it and confirm you have.' : `In ${d.folder}, from ${req.user.name}.`,
    link: `/documents?open=${d._id}`,
    users,
    actor: req.user,
  });
}

function newVersion(req, file, stored, version, note = '') {
  return {
    version, name: clean(file.originalname, 200) || 'file', mime: file.mimetype, size: stored.size,
    store: stored.store, key: stored.key, note: clean(note, 300),
    uploaded_by: req.user._id, uploaded_by_name: req.user.name, uploaded_at: new Date(),
  };
}

/** GET /documents?folder=&q= — what I may open, with the folders and their counts. */
const listDocuments = async (req, res) => {
  const place = await placeOf(req.tenant_id, req.user);
  const all = await CompanyDocument.find({ tenant_id: req.tenant_id }).sort({ updatedAt: -1 }).lean();
  const mine = all.filter((d) => canSee(req, d, place));

  const folders = new Map();
  for (const d of mine) folders.set(d.folder, (folders.get(d.folder) || 0) + 1);

  let list = mine;
  if (req.query.folder) list = list.filter((d) => d.folder === req.query.folder);
  const q = clean(req.query.q, 100).toLowerCase();
  if (q) {
    list = list.filter((d) => [d.title, d.description, d.folder, ...(d.tags || []), current(d).name]
      .some((s) => String(s || '').toLowerCase().includes(q)));
  }
  const me = String(req.user._id);
  const toConfirm = mine.filter((d) => d.requires_ack && !(d.acks || []).some((a) => String(a.user_id) === me && a.version === current(d).version) && !canManage(req, d)).length;
  res.json({
    success: true,
    data: list.map((d) => docView(d, req)),
    folders: [...folders.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name)),
    to_confirm: toConfirm,
    can_upload: UPLOADERS.includes(req.user.role),
  });
};

async function loadDoc(req, res, { manage = false } = {}) {
  if (!isId(req.params.id)) { fail(res, 404, 'Document not found.'); return null; }
  const d = await CompanyDocument.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!d) { fail(res, 404, 'Document not found.'); return null; }
  if (!canSee(req, d, await placeOf(req.tenant_id, req.user))) { fail(res, 404, 'Document not found.'); return null; }
  if (manage && !canManage(req, d)) { fail(res, 403, 'Only the person who added this, or the owner, can change it.'); return null; }
  return d;
}

/** GET /documents/:id — the details, with every version. */
const getDocument = async (req, res) => {
  const d = await loadDoc(req, res); if (!d) return;
  res.json({ success: true, data: { ...docView(d, req), versions: [...d.versions].reverse().map(fileView) } });
};

/** POST /documents (multipart: file, meta) */
const createDocument = async (req, res) => {
  if (!UPLOADERS.includes(req.user.role)) return fail(res, 403, 'Only managers can add documents to the library.');
  if (!req.file) return fail(res, 400, 'Choose a file to upload.');
  const meta = metaOf(req); if (!meta) return fail(res, 400, 'The document details could not be read.');
  const title = clean(meta.title, 150) || clean(req.file.originalname.replace(/\.[^.]+$/, ''), 150);
  if (!title) return fail(res, 400, 'Give the document a title.');
  const who = await audienceFrom(req, meta); if (who.error) return fail(res, 400, who.error);
  const expires_at = parseExpiry(meta.expires_at);
  if (expires_at === 'bad') return fail(res, 400, 'The expiry date is not a valid date.');

  const stored = await saveFile(req.tenant_id, req.file);
  const d = await CompanyDocument.create({
    tenant_id: req.tenant_id, title,
    description: String(meta.description ?? '').trim().slice(0, 2000),
    folder: clean(meta.folder, 60) || 'General',
    tags: tagsOf(meta.tags),
    versions: [newVersion(req, req.file, stored, 1)],
    ...who,
    requires_ack: !!meta.requires_ack,
    expires_at: expires_at ?? null,
    created_by: req.user._id, created_by_name: req.user.name,
  });
  audit(req, 'UPLOAD_DOCUMENT', 'documents', `Added “${title}” to ${d.folder}`, { document_id: String(d._id) });
  if (meta.notify !== false) tell(req, d, await readersOf(req.tenant_id, d), d.requires_ack ? 'Please read' : 'New document');
  res.status(201).json({ success: true, data: docView(d.toObject(), req) });
};

/** PUT /documents/:id — title, folder, tags, who may open it, expiry, confirmation. */
const updateDocument = async (req, res) => {
  const d = await loadDoc(req, res, { manage: true }); if (!d) return;
  const b = req.body;
  if (b.title !== undefined) { const t = clean(b.title, 150); if (!t) return fail(res, 400, 'Give the document a title.'); d.title = t; }
  if (b.description !== undefined) d.description = String(b.description ?? '').trim().slice(0, 2000);
  if (b.folder !== undefined) d.folder = clean(b.folder, 60) || 'General';
  if (b.tags !== undefined) d.tags = tagsOf(b.tags);
  if (b.requires_ack !== undefined) d.requires_ack = !!b.requires_ack;
  if (b.expires_at !== undefined) {
    const e = parseExpiry(b.expires_at); if (e === 'bad') return fail(res, 400, 'The expiry date is not a valid date.');
    d.expires_at = e;
  }
  const before = new Set((await readersOf(req.tenant_id, d)).map((u) => String(u._id)));
  if (b.audience !== undefined || b.branch_ids || b.department_ids || b.roles) {
    const who = await audienceFrom(req, b); if (who.error) return fail(res, 400, who.error);
    Object.assign(d, who);
  }
  await d.save();
  const newcomers = (await readersOf(req.tenant_id, d)).filter((u) => !before.has(String(u._id)));
  tell(req, d, newcomers, d.requires_ack ? 'Please read' : 'Shared with you');
  res.json({ success: true, data: docView(d.toObject(), req) });
};

/** POST /documents/:id/versions (multipart: file, note) — a new version replaces the current one. */
const addVersion = async (req, res) => {
  const d = await loadDoc(req, res, { manage: true }); if (!d) return;
  if (!req.file) return fail(res, 400, 'Choose a file to upload.');
  const stored = await saveFile(req.tenant_id, req.file);
  d.versions.push(newVersion(req, req.file, stored, current(d).version + 1, req.body.note));
  // The oldest versions go once there are too many.
  while (d.versions.length > MAX_VERSIONS) { const old = d.versions.shift(); await deleteFile(old); }
  await d.save();
  tell(req, d, await readersOf(req.tenant_id, d), d.requires_ack ? 'Updated, please read again' : 'Updated');
  res.status(201).json({ success: true, data: docView(d.toObject(), req) });
};

const safeName = (n) => String(n || 'file').replace(/[\r\n"\\]/g, '_');

/** GET /documents/:id/download?version=&inline=1 — the file itself, streamed. */
const downloadDocument = async (req, res) => {
  const d = await loadDoc(req, res); if (!d) return;
  const v = req.query.version ? Number(req.query.version) : null;
  const f = v ? d.versions.find((x) => x.version === v) : current(d);
  if (!f) return fail(res, 404, 'That version is not kept any more.');
  let stream;
  try { stream = await openFile(f); } catch (err) { return fail(res, err.status || 500, err.message); }
  // Only types a browser shows safely are offered inline; the rest download.
  const inline = req.query.inline === '1' && /^(application\/pdf|image\/(png|jpe?g|gif|webp))$/.test(f.mime || '');
  res.setHeader('Content-Type', f.mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName(f.name)}"; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  if (f.size) res.setHeader('Content-Length', String(f.size));
  stream.on('error', (err) => { console.error('[documents] download failed:', err.message); if (!res.headersSent) fail(res, 500, 'The file could not be read.'); else res.destroy(err); });
  stream.pipe(res);
};

/** DELETE /documents/:id — the document and every stored version. */
const deleteDocument = async (req, res) => {
  const d = await loadDoc(req, res, { manage: true }); if (!d) return;
  await d.deleteOne();
  for (const f of d.versions) await deleteFile(f);
  audit(req, 'DELETE_DOCUMENT', 'documents', `Removed “${d.title}” from ${d.folder}`, { document_id: String(d._id) });
  res.json({ success: true });
};

/** POST /documents/:id/acknowledge — "I have read this" for the current version. */
const acknowledge = async (req, res) => {
  const d = await loadDoc(req, res); if (!d) return;
  if (!d.requires_ack) return fail(res, 400, 'This document does not ask to be confirmed.');
  const version = current(d).version;
  await CompanyDocument.updateOne(
    { _id: d._id, acks: { $not: { $elemMatch: { user_id: req.user._id, version } } } },
    { $push: { acks: { user_id: req.user._id, version, at: new Date() } } },
  );
  res.json({ success: true });
};

/** GET /documents/:id/acknowledgements — who has confirmed the current version. */
const acknowledgements = async (req, res) => {
  const d = await loadDoc(req, res, { manage: true }); if (!d) return;
  const version = current(d).version;
  const at = new Map((d.acks || []).filter((a) => a.version === version).map((a) => [String(a.user_id), a.at]));
  const people = await readersOf(req.tenant_id, d);
  res.json({
    success: true,
    data: people.map((u) => ({ id: String(u._id), name: u.name, role: u.role, confirmed_at: at.get(String(u._id)) || null }))
      .sort((a, b) => Number(!!a.confirmed_at) - Number(!!b.confirmed_at) || a.name.localeCompare(b.name)),
  });
};

module.exports = {
  listDocuments, getDocument, createDocument, updateDocument, addVersion, downloadDocument, deleteDocument,
  acknowledge, acknowledgements, UPLOADERS,
};

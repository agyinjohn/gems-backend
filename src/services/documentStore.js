/**
 * Where company documents are kept.
 *
 * Documents are private: unlike product photos, none has a public link. With
 * Cloudinary configured they are stored as "authenticated" raw files, which
 * Cloudinary serves only through a signed, short-lived link; without it they
 * go into MongoDB (GridFS). Either way the API checks who is asking and then
 * streams the bytes itself, so the browser never holds a link it could share.
 */
const { Readable } = require('stream');
const mongoose = require('mongoose');
const { cloudinary, isCloudinaryConfigured } = require('../config/cloudinary');

const BUCKET = 'company_documents';
const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: BUCKET });

function toCloudinary(tenantId, file) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({
      folder: `gems/${tenantId}/documents`,
      resource_type: 'raw',
      type: 'authenticated',
      use_filename: true,
      unique_filename: true,
      filename_override: file.originalname,
    }, (err, result) => (err ? reject(err) : resolve(result)));
    stream.end(file.buffer);
  });
}

/** Keeps a file; returns where it went. */
async function saveFile(tenantId, file) {
  if (isCloudinaryConfigured()) {
    const r = await toCloudinary(tenantId, file);
    return { store: 'cloudinary', key: r.public_id, size: r.bytes ?? file.size };
  }
  const id = await new Promise((resolve, reject) => {
    const up = bucket().openUploadStream(file.originalname, { metadata: { tenant_id: String(tenantId), mime: file.mimetype } });
    up.on('error', reject);
    up.on('finish', () => resolve(up.id));
    up.end(file.buffer);
  });
  return { store: 'gridfs', key: String(id), size: file.size };
}

/** A readable stream of a kept file. */
async function openFile(stored) {
  if (stored.store === 'cloudinary') {
    const url = cloudinary.utils.private_download_url(stored.key, '', {
      resource_type: 'raw', type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 120,
    });
    const res = await fetch(url);
    if (!res.ok || !res.body) throw Object.assign(new Error('The file could not be fetched from storage.'), { status: 502 });
    return Readable.fromWeb(res.body);
  }
  return bucket().openDownloadStream(new mongoose.Types.ObjectId(stored.key));
}

/** Removes a kept file. Failures are logged, not raised: the record is what matters. */
async function deleteFile(stored) {
  try {
    if (stored.store === 'cloudinary') await cloudinary.uploader.destroy(stored.key, { resource_type: 'raw', type: 'authenticated', invalidate: true });
    else await bucket().delete(new mongoose.Types.ObjectId(stored.key));
  } catch (err) {
    console.error('[documents] could not delete a stored file:', err.message);
  }
}

module.exports = { saveFile, openFile, deleteFile, BUCKET };

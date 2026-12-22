const multer = require('multer');

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_FILES = 8;

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: MAX_FILES },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype?.startsWith('image/')) return cb(null, true);
    cb(new Error('Only image files are allowed.'));
  },
});

const hrDocUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = file.mimetype?.startsWith('image/') || file.mimetype === 'application/pdf';
    if (ok) return cb(null, true);
    cb(new Error('Only images and PDF files are allowed.'));
  },
});

// A report the lead wrote elsewhere: Word, PDF or plain text, to be read for its words.
const reportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'text/plain',
    ].includes(file.mimetype);
    if (ok) return cb(null, true);
    cb(new Error('Upload a Word (.docx), PDF or text file.'));
  },
});

/**
 * Files a client sends in with a service request.
 *
 * This one is reachable without a login, so it is the tightest of the three:
 * a small, explicit list of what a shop actually receives — artwork, documents,
 * photographs of the thing that needs fixing — a hard cap on size and count,
 * and no fallback that lets an unexpected type through.
 */
const ACCEPTED_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'image/jpeg', 'image/png', 'image/tiff', 'image/webp',
];

const serviceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    if (ACCEPTED_TYPES.includes(file.mimetype)) return cb(null, true);
    cb(new Error('Send a PDF, an Office document or an image.'));
  },
});

/**
 * A file for the company documents library: office documents, PDFs, images
 * and plain text or CSV, up to 20 MB. Nothing a browser would run.
 */
const LIBRARY_TYPES = [
  ...ACCEPTED_TYPES,
  'image/gif', 'text/plain', 'text/csv', 'application/rtf',
  'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.spreadsheet', 'application/vnd.oasis.opendocument.presentation',
];
const libraryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (LIBRARY_TYPES.includes(file.mimetype)) return cb(null, true);
    cb(Object.assign(new Error('That kind of file cannot go in the library. Use a PDF, Word, Excel, PowerPoint, image or text file.'), { status: 400 }));
  },
});
/** The library's single-file upload, with its own messages for what goes wrong. */
const libraryFile = (req, res, next) => libraryUpload.single('file')(req, res, (err) => {
  if (!err) return next();
  const message = err.code === 'LIMIT_FILE_SIZE' ? 'A document can be at most 20 MB.' : err.message;
  res.status(400).json({ success: false, message });
});

module.exports = {
  libraryFile, reportUpload, imageUpload, hrDocUpload, serviceUpload, MAX_FILES };

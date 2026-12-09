// Syncro Docs — staff document manager with PDF markup.
require('dotenv').config({ quiet: true });
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const rateLimit = require('express-rate-limit');

const { db, dataDir } = require('./db');
const { createStorage } = require('./storage');
const auth = require('./auth');

const storage = createStorage(dataDir);
const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB || '200', 10);

app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      fontSrc: ["'self'", 'data:', 'blob:'],
      workerSrc: ["'self'", 'blob:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(express.json({ limit: '1mb' }));
app.use(auth.loadUser);
app.use('/api', auth.checkOrigin);

// ---------- helpers ----------
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const cleanName = (s, max = 200) => String(s || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const intOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number.isInteger(+v) ? +v : NaN);

function sniffMime(filePath, fallback) {
  const buf = Buffer.alloc(16);
  const fd = fs.openSync(filePath, 'r');
  fs.readSync(fd, buf, 0, 16, 0);
  fs.closeSync(fd);
  if (buf.slice(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (buf[0] === 0x89 && buf.slice(1, 4).toString() === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 4).toString() === 'GIF8') return 'image/gif';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  // Never trust the browser's claim for types that could run script when served inline.
  const safe = (fallback || '').toLowerCase();
  if (/html|svg|xml|javascript/.test(safe) || !safe) return 'application/octet-stream';
  return safe;
}
const INLINE_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function folderPath(folderId) {
  const crumbs = [];
  let id = folderId;
  const q = db.prepare('SELECT id, name, parent_id FROM folders WHERE id = ?');
  for (let guard = 0; id && guard < 50; guard++) {
    const f = q.get(id);
    if (!f) break;
    crumbs.unshift({ id: f.id, name: f.name });
    id = f.parent_id;
  }
  return crumbs;
}

function setTags(documentId, names) {
  const clean = [...new Set((names || []).map((n) => cleanName(n, 40).toLowerCase()).filter(Boolean))].slice(0, 30);
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM document_tags WHERE document_id = ?').run(documentId);
    for (const n of clean) {
      db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)').run(n);
      const tag = db.prepare('SELECT id FROM tags WHERE name = ?').get(n);
      db.prepare('INSERT OR IGNORE INTO document_tags (document_id, tag_id) VALUES (?, ?)').run(documentId, tag.id);
    }
    db.prepare(`DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM document_tags)`).run();
    db.prepare(`UPDATE documents SET updated_at = datetime('now') WHERE id = ?`).run(documentId);
  });
  tx();
  return clean;
}

const DOC_SELECT = `
  SELECT d.id, d.name, d.folder_id, d.mime, d.size, d.created_at, d.updated_at, d.uploaded_by,
         u.name AS uploaded_by_name, f.name AS folder_name,
         (SELECT group_concat(t.name, '|') FROM document_tags dt JOIN tags t ON t.id = dt.tag_id WHERE dt.document_id = d.id) AS tags,
         (SELECT count(*) FROM annotations a WHERE a.document_id = d.id) AS markup_count,
         (SELECT count(*) FROM comments c WHERE c.document_id = d.id AND c.parent_id IS NULL AND c.resolved = 0) AS open_comments
  FROM documents d
  LEFT JOIN users u ON u.id = d.uploaded_by
  LEFT JOIN folders f ON f.id = d.folder_id`;
const shapeDoc = (d) => d && ({ ...d, tags: d.tags ? d.tags.split('|').sort() : [] });

function getDoc(id) {
  return shapeDoc(db.prepare(`${DOC_SELECT} WHERE d.id = ?`).get(id));
}

// ---------- auth ----------
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });

app.post('/api/auth/login', loginLimiter, (req, res) => {
  const { email, password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE email = ? AND active = 1').get(String(email || '').trim());
  if (!user || !auth.verifyPassword(String(password || ''), user.password_hash)) {
    return bad(res, 'Email or password is incorrect', 401);
  }
  auth.createSession(res, user.id);
  res.json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
});

app.post('/api/auth/logout', (req, res) => {
  auth.destroySession(req, res);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => res.json({ user: req.user }));

app.post('/api/auth/password', auth.requireUser, (req, res) => {
  const { current, next: nextPw } = req.body || {};
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!auth.verifyPassword(String(current || ''), row.password_hash)) return bad(res, 'Current password is incorrect');
  if (String(nextPw || '').length < 10) return bad(res, 'New password must be at least 10 characters');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(nextPw), req.user.id);
  res.json({ ok: true });
});

// ---------- users (admin) ----------
app.get('/api/users', auth.requireAdmin, (_req, res) => {
  res.json({ users: db.prepare('SELECT id, email, name, role, active, created_at FROM users ORDER BY name').all() });
});

app.post('/api/users', auth.requireAdmin, (req, res) => {
  const email = cleanName(req.body?.email, 200).toLowerCase();
  const name = cleanName(req.body?.name, 100);
  const password = String(req.body?.password || '');
  const role = req.body?.role === 'admin' ? 'admin' : 'staff';
  if (!/^[^@\s]+@[^@\s]+$/.test(email) || !name) return bad(res, 'Name and a valid email are required');
  if (password.length < 10) return bad(res, 'Password must be at least 10 characters');
  try {
    const r = db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(email, name, auth.hashPassword(password), role);
    res.json({ id: r.lastInsertRowid });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return bad(res, 'That email already has an account');
    throw e;
  }
});

app.patch('/api/users/:id', auth.requireAdmin, (req, res) => {
  const id = +req.params.id;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) return bad(res, 'User not found', 404);
  const b = req.body || {};
  if (id === req.user.id && (b.active === false || b.role === 'staff')) return bad(res, "You can't demote or disable yourself");
  if (b.name !== undefined) db.prepare('UPDATE users SET name = ? WHERE id = ?').run(cleanName(b.name, 100) || user.name, id);
  if (b.role !== undefined) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(b.role === 'admin' ? 'admin' : 'staff', id);
  if (b.active !== undefined) {
    db.prepare('UPDATE users SET active = ? WHERE id = ?').run(b.active ? 1 : 0, id);
    if (!b.active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  }
  if (b.password) {
    if (String(b.password).length < 10) return bad(res, 'Password must be at least 10 characters');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(String(b.password)), id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  }
  res.json({ ok: true });
});

// ---------- library (folders + documents) ----------
app.get('/api/library', auth.requireUser, (req, res) => {
  const folderId = intOrNull(req.query.folder);
  if (Number.isNaN(folderId)) return bad(res, 'Bad folder');
  const q = cleanName(req.query.q, 100);
  const tag = cleanName(req.query.tag, 40).toLowerCase();
  const sort = { name: 'd.name COLLATE NOCASE ASC', size: 'd.size DESC' }[req.query.sort] || 'd.updated_at DESC';

  if (q || tag) {
    // Search across every folder.
    const where = [];
    const params = [];
    if (q) {
      where.push(`(d.name LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM document_tags dt JOIN tags t ON t.id = dt.tag_id WHERE dt.document_id = d.id AND t.name LIKE ? ESCAPE '\\'))`);
      const like = `%${q.replace(/[%_\\]/g, (m) => '\\' + m)}%`;
      params.push(like, like);
    }
    if (tag) {
      where.push('EXISTS (SELECT 1 FROM document_tags dt JOIN tags t ON t.id = dt.tag_id WHERE dt.document_id = d.id AND t.name = ?)');
      params.push(tag);
    }
    const docs = db.prepare(`${DOC_SELECT} WHERE ${where.join(' AND ')} ORDER BY ${sort} LIMIT 500`).all(...params);
    return res.json({ search: true, folder: null, breadcrumb: [], folders: [], documents: docs.map(shapeDoc) });
  }

  let folder = null;
  if (folderId !== null) {
    folder = db.prepare('SELECT id, name, parent_id FROM folders WHERE id = ?').get(folderId);
    if (!folder) return bad(res, 'Folder not found', 404);
  }
  const folders = db.prepare(`
    SELECT f.id, f.name,
      (SELECT count(*) FROM documents d WHERE d.folder_id = f.id) AS doc_count,
      (SELECT count(*) FROM folders c WHERE c.parent_id = f.id) AS folder_count
    FROM folders f WHERE f.parent_id IS ? ORDER BY f.name COLLATE NOCASE`).all(folderId);
  const docs = db.prepare(`${DOC_SELECT} WHERE d.folder_id IS ? ORDER BY ${sort}`).all(folderId);
  res.json({ search: false, folder, breadcrumb: folderId ? folderPath(folderId) : [], folders, documents: docs.map(shapeDoc) });
});

app.get('/api/folders/all', auth.requireUser, (_req, res) => {
  // Flat list with full paths, used by the "move to" picker.
  const rows = db.prepare('SELECT id, name, parent_id FROM folders').all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const pathOf = (r) => { const p = []; let c = r; let g = 0; while (c && g++ < 50) { p.unshift(c.name); c = byId.get(c.parent_id); } return p.join(' / '); };
  res.json({ folders: rows.map((r) => ({ id: r.id, path: pathOf(r) })).sort((a, b) => a.path.localeCompare(b.path)) });
});

app.post('/api/folders', auth.requireUser, (req, res) => {
  const name = cleanName(req.body?.name, 100);
  const parentId = intOrNull(req.body?.parent_id);
  if (!name) return bad(res, 'Folder name is required');
  if (Number.isNaN(parentId) || (parentId !== null && !db.prepare('SELECT 1 FROM folders WHERE id = ?').get(parentId))) return bad(res, 'Parent folder not found');
  const r = db.prepare('INSERT INTO folders (name, parent_id, created_by) VALUES (?, ?, ?)').run(name, parentId, req.user.id);
  res.json({ id: r.lastInsertRowid });
});

app.patch('/api/folders/:id', auth.requireUser, (req, res) => {
  const id = +req.params.id;
  const f = db.prepare('SELECT * FROM folders WHERE id = ?').get(id);
  if (!f) return bad(res, 'Folder not found', 404);
  if (req.body?.name !== undefined) {
    const name = cleanName(req.body.name, 100);
    if (!name) return bad(res, 'Folder name is required');
    db.prepare('UPDATE folders SET name = ? WHERE id = ?').run(name, id);
  }
  if (req.body?.parent_id !== undefined) {
    const parentId = intOrNull(req.body.parent_id);
    if (Number.isNaN(parentId)) return bad(res, 'Bad folder');
    if (parentId !== null && folderPath(parentId).some((c) => c.id === id)) return bad(res, "Can't move a folder inside itself");
    db.prepare('UPDATE folders SET parent_id = ? WHERE id = ?').run(parentId, id);
  }
  res.json({ ok: true });
});

app.delete('/api/folders/:id', auth.requireUser, (req, res) => {
  const id = +req.params.id;
  const busy = db.prepare('SELECT (SELECT count(*) FROM documents WHERE folder_id = ?) + (SELECT count(*) FROM folders WHERE parent_id = ?) AS n').get(id, id);
  if (busy.n > 0) return bad(res, 'Folder is not empty — move or delete its contents first');
  db.prepare('DELETE FROM folders WHERE id = ?').run(id);
  res.json({ ok: true });
});

// ---------- documents ----------
const tmpDir = path.join(os.tmpdir(), 'syncro-docs-uploads');
fs.mkdirSync(tmpDir, { recursive: true });
const upload = multer({ dest: tmpDir, limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 20 } });

app.post('/api/documents', auth.requireUser, upload.array('files', 20), wrap(async (req, res) => {
  const files = req.files || [];
  try {
    if (!files.length) return bad(res, 'No files received');
    const folderId = intOrNull(req.body.folder_id);
    if (Number.isNaN(folderId) || (folderId !== null && !db.prepare('SELECT 1 FROM folders WHERE id = ?').get(folderId))) return bad(res, 'Folder not found');
    let tags = [];
    try { tags = JSON.parse(req.body.tags || '[]'); } catch { /* ignore */ }

    const created = [];
    for (const f of files) {
      const id = crypto.randomUUID();
      const mime = sniffMime(f.path, f.mimetype);
      const key = `${id.slice(0, 2)}/${id}`;
      await storage.put(key, f.path, mime);
      const name = cleanName(Buffer.from(f.originalname, 'latin1').toString('utf8')) || 'Untitled';
      db.prepare(`INSERT INTO documents (id, name, folder_id, mime, size, storage_key, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(id, name, folderId, mime, f.size, key, req.user.id);
      if (Array.isArray(tags) && tags.length) setTags(id, tags);
      created.push(getDoc(id));
    }
    res.json({ documents: created });
  } finally {
    for (const f of files) fs.promises.rm(f.path, { force: true }).catch(() => {});
  }
}));

app.get('/api/documents/:id', auth.requireUser, (req, res) => {
  const doc = getDoc(req.params.id);
  if (!doc) return bad(res, 'Document not found', 404);
  res.json({ document: { ...doc, breadcrumb: doc.folder_id ? folderPath(doc.folder_id) : [] } });
});

app.get('/api/documents/:id/file', auth.requireUser, wrap(async (req, res) => {
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!doc) return bad(res, 'Document not found', 404);
  const obj = await storage.get(doc.storage_key, req.headers.range);
  if (obj.unsatisfiable) {
    res.setHeader('Content-Range', `bytes */${obj.total ?? doc.size}`);
    return res.status(416).end();
  }
  const inline = INLINE_TYPES.has(doc.mime) && req.query.download !== '1';
  res.setHeader('Content-Type', INLINE_TYPES.has(doc.mime) ? doc.mime : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(doc.name)}`);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (obj.length !== undefined) res.setHeader('Content-Length', obj.length);
  if (obj.contentRange) { res.status(206); res.setHeader('Content-Range', obj.contentRange); }
  obj.stream.on('error', (e) => { console.error('stream error', e); res.destroy(e); });
  obj.stream.pipe(res);
}));

app.patch('/api/documents/:id', auth.requireUser, (req, res) => {
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!doc) return bad(res, 'Document not found', 404);
  const b = req.body || {};
  if (b.name !== undefined) {
    const name = cleanName(b.name);
    if (!name) return bad(res, 'Name is required');
    db.prepare(`UPDATE documents SET name = ?, updated_at = datetime('now') WHERE id = ?`).run(name, doc.id);
  }
  if (b.folder_id !== undefined) {
    const folderId = intOrNull(b.folder_id);
    if (Number.isNaN(folderId) || (folderId !== null && !db.prepare('SELECT 1 FROM folders WHERE id = ?').get(folderId))) return bad(res, 'Folder not found');
    db.prepare(`UPDATE documents SET folder_id = ?, updated_at = datetime('now') WHERE id = ?`).run(folderId, doc.id);
  }
  res.json({ document: getDoc(doc.id) });
});

app.put('/api/documents/:id/tags', auth.requireUser, (req, res) => {
  if (!db.prepare('SELECT 1 FROM documents WHERE id = ?').get(req.params.id)) return bad(res, 'Document not found', 404);
  if (!Array.isArray(req.body?.tags)) return bad(res, 'tags must be a list');
  setTags(req.params.id, req.body.tags);
  res.json({ document: getDoc(req.params.id) });
});

app.delete('/api/documents/:id', auth.requireUser, wrap(async (req, res) => {
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!doc) return bad(res, 'Document not found', 404);
  if (req.user.role !== 'admin' && doc.uploaded_by !== req.user.id) return bad(res, 'Only the uploader or an admin can delete this', 403);
  await storage.remove(doc.storage_key);
  db.prepare('DELETE FROM documents WHERE id = ?').run(doc.id);
  db.prepare(`DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM document_tags)`).run();
  res.json({ ok: true });
}));

app.get('/api/tags', auth.requireUser, (_req, res) => {
  res.json({ tags: db.prepare(`SELECT t.name, count(dt.document_id) AS count FROM tags t JOIN document_tags dt ON dt.tag_id = t.id GROUP BY t.id ORDER BY t.name`).all() });
});

// ---------- annotations ----------
const ANNOT_TYPES = new Set(['pen', 'highlight', 'line', 'arrow', 'rect', 'ellipse', 'cloud', 'text', 'stamp']);
const ANNOT_SELECT = `SELECT a.id, a.page, a.type, a.data, a.author_id, u.name AS author_name, a.created_at, a.updated_at
  FROM annotations a LEFT JOIN users u ON u.id = a.author_id`;
const shapeAnnot = (a) => a && ({ ...a, data: JSON.parse(a.data) });

function validAnnotData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  return JSON.stringify(data).length <= 256 * 1024;
}

app.get('/api/documents/:id/annotations', auth.requireUser, (req, res) => {
  res.json({ annotations: db.prepare(`${ANNOT_SELECT} WHERE a.document_id = ? ORDER BY a.created_at`).all(req.params.id).map(shapeAnnot) });
});

app.post('/api/documents/:id/annotations', auth.requireUser, (req, res) => {
  if (!db.prepare('SELECT 1 FROM documents WHERE id = ?').get(req.params.id)) return bad(res, 'Document not found', 404);
  const { page, type, data } = req.body || {};
  const id = typeof req.body?.id === 'string' && /^[\w-]{8,64}$/.test(req.body.id) ? req.body.id : crypto.randomUUID();
  if (!Number.isInteger(page) || page < 1) return bad(res, 'Bad page');
  if (!ANNOT_TYPES.has(type)) return bad(res, 'Unknown markup type');
  if (!validAnnotData(data)) return bad(res, 'Bad markup data');
  db.prepare('INSERT INTO annotations (id, document_id, page, type, data, author_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, req.params.id, page, type, JSON.stringify(data), req.user.id);
  db.prepare(`UPDATE documents SET updated_at = datetime('now') WHERE id = ?`).run(req.params.id);
  res.json({ annotation: shapeAnnot(db.prepare(`${ANNOT_SELECT} WHERE a.id = ?`).get(id)) });
});

app.patch('/api/annotations/:id', auth.requireUser, (req, res) => {
  const a = db.prepare('SELECT * FROM annotations WHERE id = ?').get(req.params.id);
  if (!a) return bad(res, 'Markup not found', 404);
  if (!validAnnotData(req.body?.data)) return bad(res, 'Bad markup data');
  db.prepare(`UPDATE annotations SET data = ?, updated_at = datetime('now') WHERE id = ?`).run(JSON.stringify(req.body.data), a.id);
  res.json({ annotation: shapeAnnot(db.prepare(`${ANNOT_SELECT} WHERE a.id = ?`).get(a.id)) });
});

app.delete('/api/annotations/:id', auth.requireUser, (req, res) => {
  db.prepare('DELETE FROM annotations WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ---------- comments ----------
const COMMENT_SELECT = `SELECT c.id, c.parent_id, c.page, c.x, c.y, c.body, c.resolved, c.author_id, u.name AS author_name, c.created_at
  FROM comments c LEFT JOIN users u ON u.id = c.author_id`;

app.get('/api/documents/:id/comments', auth.requireUser, (req, res) => {
  res.json({ comments: db.prepare(`${COMMENT_SELECT} WHERE c.document_id = ? ORDER BY c.created_at`).all(req.params.id) });
});

app.post('/api/documents/:id/comments', auth.requireUser, (req, res) => {
  if (!db.prepare('SELECT 1 FROM documents WHERE id = ?').get(req.params.id)) return bad(res, 'Document not found', 404);
  const b = req.body || {};
  const body = String(b.body || '').trim().slice(0, 4000);
  if (!body) return bad(res, 'Comment is empty');
  let r;
  if (b.parent_id) {
    const parent = db.prepare('SELECT * FROM comments WHERE id = ? AND document_id = ? AND parent_id IS NULL').get(b.parent_id, req.params.id);
    if (!parent) return bad(res, 'Comment thread not found', 404);
    r = db.prepare('INSERT INTO comments (document_id, parent_id, body, author_id) VALUES (?, ?, ?, ?)').run(req.params.id, parent.id, body, req.user.id);
  } else {
    const page = b.page, x = +b.x, y = +b.y;
    if (!Number.isInteger(page) || page < 1 || !(x >= 0 && x <= 1) || !(y >= 0 && y <= 1)) return bad(res, 'Bad comment position');
    r = db.prepare('INSERT INTO comments (document_id, page, x, y, body, author_id) VALUES (?, ?, ?, ?, ?, ?)').run(req.params.id, page, x, y, body, req.user.id);
  }
  db.prepare(`UPDATE documents SET updated_at = datetime('now') WHERE id = ?`).run(req.params.id);
  res.json({ comment: db.prepare(`${COMMENT_SELECT} WHERE c.id = ?`).get(r.lastInsertRowid) });
});

app.patch('/api/comments/:id', auth.requireUser, (req, res) => {
  const c = db.prepare('SELECT * FROM comments WHERE id = ?').get(req.params.id);
  if (!c) return bad(res, 'Comment not found', 404);
  if (req.body?.resolved !== undefined) db.prepare('UPDATE comments SET resolved = ? WHERE id = ?').run(req.body.resolved ? 1 : 0, c.id);
  if (req.body?.body !== undefined) {
    if (c.author_id !== req.user.id) return bad(res, 'You can only edit your own comments', 403);
    const body = String(req.body.body).trim().slice(0, 4000);
    if (!body) return bad(res, 'Comment is empty');
    db.prepare('UPDATE comments SET body = ? WHERE id = ?').run(body, c.id);
  }
  res.json({ comment: db.prepare(`${COMMENT_SELECT} WHERE c.id = ?`).get(c.id) });
});

app.delete('/api/comments/:id', auth.requireUser, (req, res) => {
  const c = db.prepare('SELECT * FROM comments WHERE id = ?').get(req.params.id);
  if (!c) return bad(res, 'Comment not found', 404);
  if (c.author_id !== req.user.id && req.user.role !== 'admin') return bad(res, 'You can only delete your own comments', 403);
  db.prepare('DELETE FROM comments WHERE id = ?').run(c.id);
  res.json({ ok: true });
});

// ---------- flattened PDF export (as-builts / commissioning packs) ----------
const { buildFlattenedPdf, fmtDate } = require('./export');
const EXPORTABLE = new Set(['application/pdf', 'image/jpeg', 'image/png']);

async function readAll(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

const exportBaseName = (name) => name.replace(/\.(pdf|jpe?g|png)$/i, '');

async function makeExport(req, doc, opts) {
  const obj = await storage.get(doc.storage_key);
  const bytes = await readAll(obj.stream);
  const annotations = db.prepare('SELECT id, page, type, data, created_at FROM annotations WHERE document_id = ?').all(doc.id)
    .map((a) => ({ ...a, data: JSON.parse(a.data) }));
  const comments = opts.comments ? db.prepare(`${COMMENT_SELECT} WHERE c.document_id = ? ORDER BY c.created_at`).all(doc.id) : [];
  return buildFlattenedPdf({
    bytes, mime: doc.mime, annotations, comments,
    includeComments: !!opts.comments,
    footer: opts.footer ? `${doc.name}  ·  Marked-up copy exported ${fmtDate(new Date())} by ${req.user.name}` : null,
    docName: doc.name,
  });
}

const flag = (v, dflt) => (v === undefined ? dflt : v === true || v === '1' || v === 'true');

// Download: GET so it works as a plain link on phones.
app.get('/api/documents/:id/export', auth.requireUser, wrap(async (req, res) => {
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!doc) return bad(res, 'Document not found', 404);
  if (!EXPORTABLE.has(doc.mime)) return bad(res, 'Only PDFs and JPG/PNG images can be exported with markups');
  try {
    const out = await makeExport(req, doc, { comments: flag(req.query.comments, false), footer: flag(req.query.footer, true) });
    const fname = `${exportBaseName(doc.name)} (marked up).pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.inline === '1' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(fname)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', out.length);
    res.end(Buffer.from(out));
  } catch (e) {
    if (e.userFacing) return bad(res, e.message, 422);
    throw e;
  }
}));

// Save a flattened copy back into the library (same folder, same tags + "marked-up").
app.post('/api/documents/:id/export', auth.requireUser, wrap(async (req, res) => {
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!doc) return bad(res, 'Document not found', 404);
  if (!EXPORTABLE.has(doc.mime)) return bad(res, 'Only PDFs and JPG/PNG images can be exported with markups');
  let out;
  try {
    out = await makeExport(req, doc, { comments: flag(req.body?.comments, false), footer: flag(req.body?.footer, true) });
  } catch (e) {
    if (e.userFacing) return bad(res, e.message, 422);
    throw e;
  }
  let name = cleanName(req.body?.name) || `${exportBaseName(doc.name)} (marked up)`;
  if (!/\.pdf$/i.test(name)) name += '.pdf';
  const id = crypto.randomUUID();
  const key = `${id.slice(0, 2)}/${id}`;
  const tmp = path.join(tmpDir, `export-${id}.pdf`);
  try {
    await fs.promises.writeFile(tmp, out);
    await storage.put(key, tmp, 'application/pdf');
  } finally {
    fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
  db.prepare(`INSERT INTO documents (id, name, folder_id, mime, size, storage_key, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, name, doc.folder_id, 'application/pdf', out.length, key, req.user.id);
  const srcTags = getDoc(doc.id).tags;
  const extra = Array.isArray(req.body?.tags) ? req.body.tags : ['marked-up'];
  setTags(id, [...srcTags, ...extra]);
  res.json({ document: getDoc(id) });
}));

// ---------- static front end ----------
app.use('/vendor/pdfjs', express.static(path.join(__dirname, '..', 'node_modules', 'pdfjs-dist', 'build'), { maxAge: '7d' }));
app.use('/vendor/pdfjs-cmaps', express.static(path.join(__dirname, '..', 'node_modules', 'pdfjs-dist', 'cmaps'), { maxAge: '7d' }));
app.use('/vendor/pdfjs-fonts', express.static(path.join(__dirname, '..', 'node_modules', 'pdfjs-dist', 'standard_fonts'), { maxAge: '7d' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));
app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

app.use('/api', (_req, res) => bad(res, 'Not found', 404));
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    return bad(res, err.code === 'LIMIT_FILE_SIZE' ? `File is larger than ${MAX_UPLOAD_MB} MB` : err.message, 413);
  }
  console.error(err);
  bad(res, 'Something went wrong on the server', 500);
});

app.listen(PORT, process.env.HOST || '127.0.0.1', () => {
  console.log(`Syncro Docs listening on http://${process.env.HOST || '127.0.0.1'}:${PORT} (storage: ${storage.name})`);
});

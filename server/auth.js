// Session-cookie authentication for staff accounts.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db } = require('./db');

const COOKIE = 'sd_session';
const SESSION_DAYS = parseInt(process.env.SESSION_DAYS || '30', 10);
const secureCookie = (process.env.COOKIE_SECURE || 'true') !== 'false';

function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function setSessionCookie(res, token, maxAgeSec) {
  const parts = [
    `${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`,
  ];
  if (secureCookie) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', ?))`)
    .run(token, userId, `+${SESSION_DAYS} days`);
  setSessionCookie(res, token, SESSION_DAYS * 86400);
}

function destroySession(req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  setSessionCookie(res, '', 0);
}

const sessionLookup = db.prepare(`
  SELECT u.id, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.token = ? AND s.expires_at > datetime('now') AND u.active = 1`);

function loadUser(req, _res, next) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  req.user = token ? sessionLookup.get(token) || null : null;
  next();
}

function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  next();
}

// Basic CSRF defence: state-changing API requests must come from our own pages.
// Browsers always send Origin on cross-site POST/PUT/PATCH/DELETE.
function checkOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next(); // same-origin requests from some browsers / CLI tools
  try {
    const host = new URL(origin).host;
    if (host === req.headers.host) return next();
  } catch { /* fall through */ }
  return res.status(403).json({ error: 'Cross-site request blocked' });
}

const hashPassword = (pw) => bcrypt.hashSync(pw, 12);
const verifyPassword = (pw, hash) => bcrypt.compareSync(pw, hash);

module.exports = {
  createSession, destroySession, loadUser, requireUser, requireAdmin, checkOrigin,
  hashPassword, verifyPassword,
};

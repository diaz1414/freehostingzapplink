const crypto = require('node:crypto');
const session = require('express-session');
const rateLimit = require('express-rate-limit');
const db = require('./db');
const config = require('./config');

class SQLiteSessionStore extends session.Store {
  constructor() {
    super();
    this.getStatement = db.prepare('SELECT sess FROM sessions WHERE sid = ? AND expire > ?');
    this.setStatement = db.prepare(`INSERT INTO sessions(sid, sess, expire) VALUES(?,?,?)
      ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess, expire=excluded.expire`);
    this.destroyStatement = db.prepare('DELETE FROM sessions WHERE sid = ?');
    this.cleanup = setInterval(() => db.prepare('DELETE FROM sessions WHERE expire <= ?').run(Date.now()), 60 * 60 * 1000);
    this.cleanup.unref();
  }
  get(sid, callback) {
    try {
      const row = this.getStatement.get(sid, Date.now());
      callback(null, row ? JSON.parse(row.sess) : null);
    } catch (error) { callback(error); }
  }
  set(sid, sess, callback = () => {}) {
    try {
      const expires = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 7 * 86400000;
      this.setStatement.run(sid, JSON.stringify(sess), expires);
      callback(null);
    } catch (error) { callback(error); }
  }
  destroy(sid, callback = () => {}) {
    try { this.destroyStatement.run(sid); callback(null); } catch (error) { callback(error); }
  }
}

function issueCsrf(req) {
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  return req.session.csrfToken;
}

function csrfProtection(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const supplied = req.get('x-csrf-token') || req.body?._csrf;
  const expected = req.session.csrfToken;
  if (!supplied || !expected || !constantTimeString(supplied, expected)) {
    return res.status(403).json({ error: 'Sesi keamanan kedaluwarsa. Muat ulang halaman lalu coba lagi.' });
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Silakan masuk untuk melanjutkan.', code: 'AUTH_REQUIRED' });
  req.user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!req.user) return req.session.destroy(() => res.status(401).json({ error: 'Sesi akun tidak ditemukan.', code: 'AUTH_REQUIRED' }));
  if (req.user.status === 'suspended') return req.session.destroy(() => {
    res.clearCookie('zapplink.sid', { httpOnly: true, sameSite: 'lax', secure: config.env === 'production' });
    res.status(403).json({ error: 'Akun ini ditangguhkan. Hubungi admin melalui kanal dukungan.', code: 'ACCOUNT_SUSPENDED' });
  });
  next();
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, (error) => {
    if (error) return next(error);
    if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Akses khusus admin.' });
    next();
  });
}

function constantTimeString(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function captchaImage(code) {
  const escaped = code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const bars = Array.from({ length: 6 }, (_, i) => `<path d="M${i * 41} ${8 + (i * 19) % 55}l62 ${18 - (i * 7) % 39}" stroke="#c6bdac" stroke-width="1"/>`).join('');
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="250" height="72" viewBox="0 0 250 72"><rect width="250" height="72" rx="8" fill="#f2eddf"/>${bars}<text x="20" y="49" font-family="monospace" font-size="31" font-weight="700" letter-spacing="8" fill="#1e2923">${escaped}</text></svg>`)}`;
}

async function createCaptcha(req) {
  if (config.captcha.mode === 'turnstile') return { mode: 'turnstile', siteKey: config.captcha.siteKey };
  const a = crypto.randomInt(2, 10);
  const b = crypto.randomInt(1, 9);
  const operation = crypto.randomInt(0, 3);
  const question = operation === 0 ? `${a} + ${b}` : operation === 1 ? `${a} - ${b}` : `${a} × ${b}`;
  const answer = operation === 0 ? a + b : operation === 1 ? a - b : a * b;
  const code = crypto.randomBytes(3).toString('hex').slice(0, 5).toUpperCase();
  req.session.captchaChallenge = { question: `Berapa hasil ${question}?`, answer: String(answer), code, expires: Date.now() + 5 * 60 * 1000 };
  await new Promise((resolve) => req.session.save(resolve));
  return { mode: 'custom', question: req.session.captchaChallenge.question, image: captchaImage(code), expiresIn: 300 };
}

async function verifyCaptcha(req, token) {
  if (config.captcha.mode === 'turnstile') {
    if (!config.captcha.secretKey || !token) return false;
    const body = new URLSearchParams({ secret: config.captcha.secretKey, response: token });
    if (req.ip) body.set('remoteip', req.ip);
    try {
      const result = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body, signal: AbortSignal.timeout(8000) });
      return Boolean((await result.json()).success);
    } catch { return false; }
  }
  const challenge = req.session.captchaChallenge;
  delete req.session.captchaChallenge;
  if (!challenge || challenge.expires < Date.now()) return false;
  const supplied = String(token || '').trim().toUpperCase();
  return constantTimeString(supplied, challenge.answer) || constantTimeString(supplied, challenge.code);
}

function captchaRequired(req, res, next) {
  verifyCaptcha(req, req.body?.captchaToken || req.get('x-captcha-token')).then((ok) => {
    if (!ok) return res.status(400).json({ error: 'Captcha belum benar atau sudah kedaluwarsa. Muat captcha baru.' });
    next();
  }).catch(next);
}

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' } });
const actionLimiter = rateLimit({ windowMs: 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false });

module.exports = { SQLiteSessionStore, issueCsrf, csrfProtection, requireAuth, requireAdmin, captchaRequired, createCaptcha, authLimiter, actionLimiter, constantTimeString };

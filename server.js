require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const { Client, GatewayIntentBits, ActivityType } = require('discord.js');
const config = require('./src/config');
const db = require('./src/db');
const security = require('./src/security');
const rewards = require('./src/services/rewards');
const ptero = require('./src/services/ptero');
const antifarm = require('./src/services/antifarm');
const qrisService = require('./src/services/qris');
const wijayapay = require('./src/services/wijayapay');
const avatarService = require('./src/services/avatar');
const control = require('./src/services/control');
const plans = require('./src/services/plans');
const accountRoutes = require('./src/routes/account');
const controlRoutes = require('./src/routes/control');
const helpers = require('./src/routes/helpers');

if (config.env === 'production' && config.sessionSecret.length < 32) {
  throw new Error('SESSION_SECRET harus diisi dengan minimal 32 karakter di production.');
}
const app = express();
if (config.trustProxy > 0) app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');
const externalScriptOrigins = ['https://challenges.cloudflare.com', 'https://telegram.org'];
const adResourceSources = config.ads.scriptUrl ? ['https:'] : [];
if (config.ads.scriptUrl) {
  try { const adOrigin = new URL(config.ads.scriptUrl); if (adOrigin.protocol === 'https:') externalScriptOrigins.push(adOrigin.origin); } catch { /* Invalid ad URL stays blocked by CSP. */ }
}
app.use(helmet({
  crossOriginEmbedderPolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", ...externalScriptOrigins, ...adResourceSources],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', 'https://api.dicebear.com', 'https://cdn.discordapp.com', ...adResourceSources],
      connectSrc: ["'self'", ...externalScriptOrigins, ...adResourceSources],
      frameSrc: ['https://challenges.cloudflare.com', 'https://oauth.telegram.org', ...adResourceSources],
      fontSrc: ["'self'", 'data:'],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: config.env === 'production' ? [] : null
    }
  }
}));
app.use(express.json({ limit: '1mb', verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
app.use(express.urlencoded({ extended: false, limit: '32kb' }));
// Identitas perangkat: cookie httpOnly bertanda tangan server + hash di backend (anti-farm).
app.use(antifarm.deviceMiddleware);
app.use(session({
  name: 'zapplink.sid',
  secret: config.sessionSecret || crypto.randomBytes(32).toString('hex'),
  store: new security.SQLiteSessionStore(),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, secure: config.env === 'production', sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 }
}));

const publicDir = path.join(__dirname, 'public');
app.use('/vendor/fontawesome', express.static(path.join(__dirname, 'node_modules', '@fortawesome', 'fontawesome-free')));
app.use('/vendor/lucide', express.static(path.join(__dirname, 'node_modules', 'lucide-static', 'icons'), { extensions: ['svg'] }));
app.use('/vendor/motion', express.static(path.join(__dirname, 'node_modules', 'motion', 'dist')));

const uploadRoot = path.join(__dirname, 'uploads');
const ticketUploadDir = path.join(uploadRoot, 'tickets');
fs.mkdirSync(uploadRoot, { recursive: true });
fs.mkdirSync(ticketUploadDir, { recursive: true });
const ticketImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 6 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, callback) => {
    const allowed = new Set(['image/jpeg', 'image/png', 'image/webp']);
    callback(allowed.has(file.mimetype) ? null : Object.assign(new Error('Lampiran tiket hanya boleh JPG, PNG, atau WebP.'), { status: 400 }), allowed.has(file.mimetype));
  }
});

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

const EGG_SELECTION_SETTING = 'ptero.allowed_egg_ids';
let panelEggCache = { expiresAt: 0, eggs: [] };
function getEggSelection() {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(EGG_SELECTION_SETTING);
  if (!row) return null;
  try {
    const values = JSON.parse(row.value);
    if (!Array.isArray(values)) return null;
    return [...new Set(values.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  } catch { return null; }
}
async function getPanelEggs() {
  if (panelEggCache.expiresAt > Date.now()) return panelEggCache.eggs;
  const eggs = await ptero.listAllowedEggs();
  panelEggCache = { expiresAt: Date.now() + 30_000, eggs };
  return eggs;
}
async function getDeployableEggs() {
  const available = await getPanelEggs();
  const selected = getEggSelection();
  return selected === null ? available : available.filter((egg) => selected.includes(Number(egg.id)));
}
function apiError(res, error) {
  const status = Number(error.status) || 500;
  const message = status >= 500 && !(error.name === 'PteroError') ? 'Terjadi kendala pada server. Coba kembali beberapa saat lagi.' : error.message;
  return res.status(status).json({ error: message });
}
function sanitizeUser(user) {
  return user ? { id: user.id, username: user.username, email: user.email, role: user.role } : null;
}
/** Data sesi publik: user + profil (avatar) + csrf. Dipakai /api/me dan respons login/register. */
function sessionPayload(req, user) {
  if (!user) return { user: null, csrfToken: req.session.csrfToken || security.issueCsrf(req) };
  const me = helpers.mePayload(user.id);
  return {
    user: { ...sanitizeUser(user), profile: me?.user?.profile || null, avatar: me?.user?.avatar || null, isAdmin: user.role === 'admin' },
    csrfToken: req.session.csrfToken || security.issueCsrf(req)
  };
}
function referralId(code) {
  if (!code) return null;
  return db.prepare('SELECT id FROM users WHERE referral_code=?').get(String(code).trim().toUpperCase())?.id || null;
}
function uniqueUsername(raw) {
  const base = String(raw || 'zapplink').toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 23) || 'zapplink';
  let username = base;
  while (db.prepare('SELECT 1 FROM users WHERE username=? COLLATE NOCASE').get(username)) {
    username = `${base.slice(0, 18)}_${crypto.randomBytes(2).toString('hex')}`;
  }
  return username;
}
function signTelegram(payload) {
  if (!config.telegram.botToken) return false;
  const { hash, ...fields } = payload;
  const checkString = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join('\n');
  const secret = crypto.createHash('sha256').update(config.telegram.botToken).digest();
  const expected = crypto.createHmac('sha256', secret).update(checkString).digest('hex');
  return security.constantTimeString(expected, hash) && Number(payload.auth_date) > Date.now() / 1000 - 300;
}
function startSession(req, user) {
  const captchaVerifiedUntil = Number(req.session?.captchaVerifiedUntil || 0);
  return new Promise((resolve, reject) => req.session.regenerate((error) => {
    if (error) return reject(error);
    req.session.userId = user.id;
    if (captchaVerifiedUntil > Date.now()) req.session.captchaVerifiedUntil = captchaVerifiedUntil;
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    req.session.deviceInfo = { ua: String(req.get('user-agent') || '').slice(0, 160), ipHash: antifarm.resolveIdentity(req).ipHash.slice(0, 16) };
    req.session.save((saveError) => saveError ? reject(saveError) : resolve());
  }));
}
function currentUser(req) {
  const userId = req.session?.userId;
  if (userId === undefined || userId === null) return null;
  return db.prepare('SELECT * FROM users WHERE id=?').get(userId);
}
function makeTicket(userId, subject, message, category, { recordInitialMessage = true } = {}) {
  const result = db.prepare('INSERT INTO tickets(user_id,subject,message,category) VALUES(?,?,?,?)')
    .run(userId, subject, message, category);
  if (recordInitialMessage) {
    db.prepare(`INSERT INTO ticket_messages(ticket_id,sender_id,sender_role,message,source_key)
      VALUES(?,?,'user',?,?)`).run(result.lastInsertRowid, userId, message, `ticket-${result.lastInsertRowid}-initial`);
  }
  return result.lastInsertRowid;
}
function detectTicketImage(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { mime: 'image/jpeg', extension: '.jpg' };
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', extension: '.png' };
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', extension: '.webp' };
  return null;
}
function saveTicketImage(file) {
  if (!file) return null;
  const detected = detectTicketImage(file.buffer);
  if (!detected || detected.mime !== file.mimetype) throw Object.assign(new Error('Isi file tidak cocok dengan gambar JPG, PNG, atau WebP.'), { status: 400 });
  const filename = `${Date.now()}-${crypto.randomBytes(12).toString('hex')}${detected.extension}`;
  fs.writeFileSync(path.join(ticketUploadDir, filename), file.buffer, { flag: 'wx' });
  return { filename, mime: detected.mime };
}
function deleteTicketImages(ticketId) {
  const rows = db.prepare('SELECT attachment_path FROM ticket_messages WHERE ticket_id=? AND attachment_path IS NOT NULL').all(ticketId);
  for (const row of rows) {
    const filename = path.basename(row.attachment_path);
    try { fs.unlinkSync(path.join(ticketUploadDir, filename)); } catch (error) { if (error.code !== 'ENOENT') console.error('ticket image cleanup failed:', error.message); }
  }
}
function insertTicketMessage({ ticketId, senderId, senderRole, message, file }) {
  const image = saveTicketImage(file);
  try {
    const result = db.prepare(`INSERT INTO ticket_messages(ticket_id,sender_id,sender_role,message,attachment_path,attachment_mime)
      VALUES(?,?,?,?,?,?)`).run(ticketId, senderId || null, senderRole, message, image?.filename || null, image?.mime || null);
    return result.lastInsertRowid;
  } catch (error) {
    if (image) { try { fs.unlinkSync(path.join(ticketUploadDir, image.filename)); } catch {} }
    throw error;
  }
}
function findTicketForRequest(req, ticketId) {
  const ticket = db.prepare('SELECT * FROM tickets WHERE id=?').get(Number(ticketId));
  if (!ticket || (ticket.user_id !== req.user.id && req.user.role !== 'admin')) throw Object.assign(new Error('Tiket tidak ditemukan.'), { status: 404 });
  return ticket;
}
function ticketSummaries(whereSql, params = []) {
  return db.prepare(`SELECT t.id,t.user_id,t.subject,t.category,t.status,t.claimed_by,t.claimed_at,t.closed_at,t.created_at,t.updated_at,
      u.username AS username,u.email AS email,cu.username AS claimed_by_username,
      (SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id=t.id) AS message_count,
      (SELECT m.message FROM ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) AS latest_message,
      (SELECT m.attachment_path IS NOT NULL FROM ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) AS latest_has_image,
      (SELECT m.created_at FROM ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_activity
    FROM tickets t JOIN users u ON u.id=t.user_id LEFT JOIN users cu ON cu.id=t.claimed_by
    ${whereSql}`).all(...params);
}
function ticketMessages(ticketId) {
  return db.prepare(`SELECT m.id,m.ticket_id,m.sender_id,m.sender_role,m.message,m.attachment_path,m.attachment_mime,m.created_at,
      COALESCE(u.username, CASE m.sender_role WHEN 'admin' THEN 'Admin' ELSE 'Pengguna' END) AS sender_name
    FROM ticket_messages m LEFT JOIN users u ON u.id=m.sender_id
    WHERE m.ticket_id=? ORDER BY m.id ASC LIMIT 500`).all(ticketId).map((message) => ({
    id: message.id, ticketId: message.ticket_id, senderId: message.sender_id, senderRole: message.sender_role,
    senderName: message.sender_name, message: message.message, createdAt: message.created_at,
    imageUrl: message.attachment_path ? `/api/tickets/${message.ticket_id}/messages/${message.id}/image` : null,
    imageMime: message.attachment_mime || null
  }));
}

if (config.bootstrapAdminEmail && config.bootstrapAdminPassword && !db.prepare('SELECT id FROM users WHERE email=?').get(config.bootstrapAdminEmail)) {
  const username = uniqueUsername(config.bootstrapAdminEmail.split('@')[0]);
  const user = rewards.newUser({ username, email: config.bootstrapAdminEmail, passwordHash: bcrypt.hashSync(config.bootstrapAdminPassword, 12), role: 'admin' });
  console.log(`Bootstrap admin created: ${user.email}`);
}

// External callbacks do not use browser CSRF tokens; each callback has its own signature/state validation.
//
// WEBHOOK WIJAYAPAY (gateway pembayaran UTAMA) — POST /api/webhooks/wijayapay
// Format: { status: 'paid'|'failed'|'expired'|'refunded', data: { ref_id, trx_reference, payment_method, total_dibayar, total_fee, amount_received, updated_at } }
// Verifikasi: header X-Signature = md5(code_merchant + api_key + ref_id). Balas {"status": true}.
app.post('/api/webhooks/wijayapay', asyncRoute(async (req, res) => {
  const body = req.body || {};
  const status = String(body.status || req.query.status || '').toLowerCase();
  const refId = String(body.data?.ref_id || body.ref_id || req.query.ref_id || '');
  if (!refId) return res.status(400).json({ status: false, message: 'ref_id tidak ditemukan.' });
  // Verifikasi signature bila secret tersedia. Signature harus cocok dengan ref_id yang dikirim.
  if (config.payment.wijayapay.apiKey && config.payment.wijayapay.codeMerchant) {
    const supplied = req.get('x-signature') || body.signature || '';
    if (!supplied || !wijayapay.verifySignature(supplied, refId)) return res.status(401).json({ status: false, message: 'Signature tidak valid.' });
  } else if (config.payment.webhookSecret) {
    // Tanpa konfigurasi WijayaPay, izinkan hanya jika secret QRIS Hook valid.
    const headerSecret = req.get('x-webhook-secret');
    if (!headerSecret || !security.constantTimeString(headerSecret, config.payment.webhookSecret)) return res.status(401).json({ status: false, message: 'Secret tidak valid.' });
  } else {
    return res.status(503).json({ status: false, message: 'Webhook belum dikonfigurasi.' });
  }
  const payment = db.prepare('SELECT * FROM payments WHERE id=?').get(refId);
  if (!payment) return res.json({ status: true, message: 'Tagihan tidak ditemukan, diabaikan.' });
  const amount = Number(body.data?.total_dibayar ?? body.data?.amount ?? body.total_dibayar ?? 0);
  if (status === 'paid') {
    if (amount && amount < Number(payment.amount_idr)) return res.json({ status: true, message: 'Nominal kurang.' });
    if (payment.status !== 'paid') await settlePayment(payment.id, `wijayapay:${body.data?.trx_reference || 'webhook'}`);
  } else if (['failed', 'expired', 'refunded'].includes(status)) {
    if (payment.status === 'pending') db.prepare("UPDATE payments SET status=? WHERE id=?").run(status === 'expired' ? 'expired' : status, payment.id);
  }
  res.json({ status: true });
}));

// Webhook pembayaran — cadangan (backup):
// 1) Format generik lama: JSON {invoice_id, status:'paid'} + header x-qris-signature (HMAC-SHA256 raw body).
// 2) Format QRIS Hook (Android):
//    { event_id, type:'qris.payment.success', payment:{amount,sender_name,...}, notification:{...}, raw:{...} }
//    dengan header X-Webhook-Secret (nilai = QRIS_HOOK_SECRET) ATAU header x-qris-signature (HMAC).
//    Event dicocokkan ke tagihan pending berdasarkan nominal unik (amount_idr) yang belum kedaluwarsa.
const QRIS_HOOK_MATCH_WINDOW_MINUTES = Math.max(5, Number(process.env.QRIS_HOOK_MATCH_WINDOW_MINUTES || 90));
function qrisHookAuthorized(req) {
  const secret = config.payment.webhookSecret;
  if (!secret) return false;
  const headerSecret = req.get('x-webhook-secret');
  if (headerSecret && security.constantTimeString(headerSecret, secret)) return true;
  const supplied = req.get('x-qris-signature');
  if (supplied) {
    const expected = crypto.createHmac('sha256', secret).update(req.rawBody || '').digest('hex');
    if (security.constantTimeString(supplied, expected)) return true;
  }
  return false;
}
app.post('/api/webhooks/qris', asyncRoute(async (req, res) => {
  if (!config.payment.webhookSecret) return res.status(503).json({ error: 'Webhook pembayaran belum dikonfigurasi.' });
  const body = req.body || {};
  const isHookEvent = body.type === 'qris.payment.success' || (body.payment && typeof body.payment === 'object');
  if (!qrisHookAuthorized(req)) return res.status(401).json({ error: 'Secret/signature webhook tidak valid.' });

  if (isHookEvent) {
    const eventId = String(body.event_id || crypto.randomUUID()).slice(0, 120);
    const amount = Math.round(Number(body.payment?.amount || 0));
    const senderName = String(body.payment?.sender_name || '').slice(0, 120) || null;
    const sourceApp = String(body.source_app || body.notification?.source_app || '').slice(0, 120) || null;
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Nominal pembayaran tidak valid.' });
    // Idempoten per event_id: event duplikat tidak diproses dua kali.
    const duplicate = db.prepare('SELECT id,matched FROM payment_events WHERE event_id=?').get(eventId);
    if (duplicate?.matched) return res.json({ ok: true, duplicate: true, matched: true });
    let payment = null;
    if (body.referenceId || body.invoice_id) {
      payment = db.prepare("SELECT * FROM payments WHERE id=? AND status IN ('pending','manual_review')").get(String(body.referenceId || body.invoice_id));
    }
    if (!payment) {
      // Cocokkan ke tagihan pending dengan nominal sama dalam jendela waktu (ambil yang tertua).
      const since = new Date(Date.now() - QRIS_HOOK_MATCH_WINDOW_MINUTES * 60 * 1000).toISOString();
      payment = db.prepare(`SELECT id,user_id,amount_idr FROM payments WHERE status='pending' AND amount_idr=? AND created_at >= ? ORDER BY created_at ASC LIMIT 1`).get(amount, since);
    }
    if (!payment) {
      db.prepare(`INSERT OR IGNORE INTO payment_events(event_id,amount_idr,sender_name,source_app,raw_json,matched) VALUES(?,?,?,?,?,0)`)
        .run(eventId, amount, senderName, sourceApp, JSON.stringify(body).slice(0, 4000));
      return res.status(202).json({ ok: true, matched: false, message: `Pembayaran Rp${amount.toLocaleString('id-ID')} diterima tetapi belum ada tagihan pending yang cocok.` });
    }
    db.prepare(`INSERT INTO payment_events(event_id,payment_id,amount_idr,sender_name,source_app,raw_json,matched) VALUES(?,?,?,?,?,?,1)
      ON CONFLICT(event_id) DO UPDATE SET payment_id=excluded.payment_id, matched=1`)
      .run(eventId, payment.id, amount, senderName, sourceApp, JSON.stringify(body).slice(0, 4000));
    await settlePayment(payment.id, 'qris_hook');
    return res.json({ ok: true, matched: true, paymentId: payment.id });
  }

  const { invoice_id: invoiceId, status } = body;
  if (!invoiceId || status !== 'paid') return res.status(400).json({ error: 'Data pembayaran tidak lengkap.' });
  await settlePayment(invoiceId, 'qris_hook');
  res.json({ ok: true });
}));

app.post('/api/webhooks/telegram', asyncRoute(async (req, res) => {
  if (!config.telegram.botToken || !config.telegram.webhookSecret) return res.status(503).json({ error: 'Bot Telegram belum dikonfigurasi.' });
  if (!security.constantTimeString(req.get('x-telegram-bot-api-secret-token'), config.telegram.webhookSecret)) return res.sendStatus(401);
  const message = req.body?.message;
  if (!message?.chat?.id || !message.text) return res.sendStatus(200);
  const command = message.text.trim().split(/\s+/)[0].split('@')[0].toLowerCase();
  if (command === '/status') {
    const text = `Zapplink aktif. Node.js berjalan ${Math.floor(process.uptime() / 60)} menit. Panel: ${ptero.configured() ? 'terkonfigurasi' : 'belum terhubung'}.`;
    await telegramSend('sendMessage', { chat_id: message.chat.id, text });
  } else if (command === '/start' || command === '/help' || command === '/support') {
    await telegramSend('sendMessage', { chat_id: message.chat.id, text: `Bot dukungan Free Hosting by Zapplink.\n/status — status aplikasi dan panel\n/support — buat tiket bantuan: ${config.appUrl}` });
  }
  res.sendStatus(200);
}));

app.use('/api', security.csrfProtection);

app.get('/api/csrf', (req, res) => res.json({ token: security.issueCsrf(req) }));
app.get('/api/captcha', security.actionLimiter, asyncRoute(async (req, res) => res.json(await security.createCaptcha(req))));
app.post('/api/referrals/capture', security.actionLimiter, (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase();
  if (code && referralId(code)) req.session.referralCode = code;
  res.json({ ok: Boolean(req.session.referralCode) });
});
app.get('/api/config', (req, res) => res.json({
  appName: 'Free Hosting by Zapplink', coinName: config.coinName,
  termsVersion: config.termsVersion,
  captcha: { mode: config.captcha.mode, siteKey: config.captcha.siteKey },
  providers: { discord: Boolean(config.discord.clientId && config.discord.clientSecret), telegram: Boolean(config.telegram.botUsername), telegramUsername: config.telegram.botUsername },
  panelUrl: config.ptero.panelUrl, panelConnected: ptero.configured(),
  control: { enabled: ptero.controlConfigured(), maxFileSizeMb: config.ptero.control.maxFileSizeMb, maxEditSizeKb: config.ptero.control.maxEditSizeKb },
  freeResources: { memoryMb: config.ptero.memory, diskMb: config.ptero.disk, cpuPercent: config.ptero.cpu },
  maxServersPerUser: config.maxServersPerUser,
  subscription: { priceIdr: config.payment.subscriptionPrice, days: config.payment.subscriptionDays },
  qris: { available: Boolean(config.payment.staticPayload), dynamic: Boolean(config.payment.staticPayload && config.payment.dynamicEnabled), instructions: config.payment.manualInstructions },
  paymentGateways: { wijayapay: wijayapay.configured(), qrisnamis: Boolean(config.payment.staticPayload && config.payment.dynamicEnabled), qrisHook: Boolean(config.payment.webhookSecret), defaultMethod: wijayapay.configured() ? (wijayapay.normalizePaymentCode(config.payment.wijayapay.codePayment) || 'QRIS') : 'QRIS', channels: wijayapay.configured() ? wijayapay.listChannels() : [] },
  ads: { scriptUrl: config.ads.scriptUrl, zoneId: config.ads.zoneId, format: config.ads.format, width: config.ads.width, height: config.ads.height, detectAntiAdblock: config.ads.detectAntiAdblock },
  antiFarm: { enabled: config.antiFarm.enabled },
  avatar: { characterBaseUrl: config.avatar.characterBaseUrl, characterStyle: config.avatar.characterStyle }
}));
app.get('/api/health', asyncRoute(async (req, res) => {
  let panel = 'not_configured';
  if (ptero.configured()) {
    try { await ptero.request('GET', '/nodes?per_page=1'); panel = 'online'; }
    catch (error) { panel = error.status === 401 || error.status === 403 ? 'configuration_error' : 'offline'; }
  }
  res.json({ app: 'online', panel, checkedAt: new Date().toISOString(), processUptimeSeconds: Math.floor(process.uptime()) });
}));

// Referral dihargai setelah login pertama, tetapi tetap melewati anti-farm:
// akun undangan yang berbagi perangkat/IP dengan pengundang atau melewati batas klaim tidak diberi hadiah.
async function settleReferral(req, user) {
  if (user.referral_rewarded) return;
  const row = db.prepare('SELECT referred_by FROM users WHERE id=?').get(user.id);
  if (!row?.referred_by) return;
  const identity = antifarm.resolveIdentity(req);
  const check = antifarm.checkReferral({ inviterId: row.referred_by, inviteeId: user.id, identity });
  if (!check.allowed) {
    rewards.notify(user.id, 'info', 'Hadiah referral ditahan', check.reason, null);
    return;
  }
  rewards.completeReferral(user.id);
}

app.post('/api/auth/register', security.captchaRequired, security.authLimiter, asyncRoute(async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const code = String(req.body?.referralCode || req.session.referralCode || '').trim().toUpperCase();
  if (!/^[a-zA-Z0-9_.-]{3,24}$/.test(username)) return res.status(400).json({ error: 'Username harus berisi 3–24 karakter: huruf, angka, titik, garis bawah, atau tanda hubung.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Alamat email belum valid.' });
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: 'Kata sandi harus terdiri dari 10–128 karakter.' });
  const passwordConfirm = req.body?.passwordConfirm;
  if (passwordConfirm !== undefined && String(passwordConfirm) !== password) return res.status(400).json({ error: 'Ulangi kata sandi tidak sama dengan kata sandi.' });
  if (db.prepare('SELECT 1 FROM users WHERE username=? COLLATE NOCASE').get(username)) return res.status(409).json({ error: 'Username sudah digunakan.' });
  if (db.prepare('SELECT 1 FROM users WHERE email=? COLLATE NOCASE').get(email)) return res.status(409).json({ error: 'Email sudah terdaftar.' });
  // Anti-farm: batasi pendaftaran massal dari satu IP (longgar untuk IP bersama/CGNAT).
  const identity = antifarm.resolveIdentity(req);
  const gate = antifarm.checkRegistration({ identity });
  if (!gate.allowed) return res.status(429).json({ error: gate.reason, code: gate.code });
  const inviter = referralId(code);
  const role = config.adminEmails.includes(email) ? 'admin' : 'user';
  const user = rewards.newUser({ username, email, passwordHash: await bcrypt.hash(password, 12), referredBy: inviter, role });
  antifarm.recordRegistration({ identity, userId: user.id });
  await startSession(req, user);
  await settleReferral(req, user);
  res.status(201).json(sessionPayload(req, user));
}));

app.post('/api/auth/login', security.captchaRequired, security.authLimiter, asyncRoute(async (req, res) => {
  const identity = String(req.body?.identity || '').trim();
  const password = String(req.body?.password || '');
  const user = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE OR email=? COLLATE NOCASE').get(identity, identity);
  if (user?.status === 'suspended') return res.status(403).json({ error: 'Akun ini ditangguhkan. Hubungi admin melalui kanal dukungan.' });
  if (!user?.password_hash || !(await bcrypt.compare(password, user.password_hash))) return res.status(401).json({ error: 'Username/email atau kata sandi tidak sesuai.' });
  await startSession(req, user);
  await settleReferral(req, user);
  res.json(sessionPayload(req, user));
}));

app.post('/api/auth/logout', (req, res) => req.session.destroy(() => {
  res.clearCookie('zapplink.sid', { httpOnly: true, sameSite: 'lax', secure: config.env === 'production' });
  res.json({ ok: true });
}));

app.post('/api/auth/discord/start', security.captchaRequired, security.authLimiter, (req, res) => {
  if (!config.discord.clientId || !config.discord.clientSecret || !config.discord.redirectUri) return res.status(503).json({ error: 'Discord OAuth belum dikonfigurasi.' });
  const state = crypto.randomBytes(24).toString('hex');
  req.session.discordState = state;
  req.session.discordStateAt = Date.now();
  req.session.save(() => {
    const query = new URLSearchParams({ client_id: config.discord.clientId, redirect_uri: config.discord.redirectUri, response_type: 'code', scope: 'identify email', state });
    res.json({ url: `https://discord.com/oauth2/authorize?${query}` });
  });
});

app.get('/api/auth/discord/callback', asyncRoute(async (req, res) => {
  const state = req.query.state;
  const stateFresh = Date.now() - Number(req.session.discordStateAt || 0) < 10 * 60 * 1000;
  if (!state || !stateFresh || !security.constantTimeString(state, req.session.discordState || '')) return res.redirect('/?authError=discord_state');
  delete req.session.discordState;
  delete req.session.discordStateAt;
  if (req.query.error || !req.query.code) return res.redirect('/?authError=discord_cancelled');
  const tokenResponse = await fetch('https://discord.com/api/oauth2/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.discord.clientId, client_secret: config.discord.clientSecret, grant_type: 'authorization_code', code: req.query.code, redirect_uri: config.discord.redirectUri }),
    signal: AbortSignal.timeout(10000)
  });
  if (!tokenResponse.ok) throw Object.assign(new Error('Discord OAuth gagal memverifikasi akun.'), { status: 502 });
  const tokenData = await tokenResponse.json();
  const profileResponse = await fetch('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${tokenData.access_token}` }, signal: AbortSignal.timeout(10000) });
  const profile = await profileResponse.json();
  if (!profile.id || !profile.email || profile.verified === false) return res.redirect('/?authError=discord_email');
  let user = db.prepare('SELECT * FROM users WHERE discord_id=?').get(profile.id);
  if (!user) {
    user = db.prepare('SELECT * FROM users WHERE email=? COLLATE NOCASE').get(profile.email);
    if (user) db.prepare('UPDATE users SET discord_id=? WHERE id=?').run(profile.id, user.id);
    else user = rewards.newUser({ username: uniqueUsername(profile.username), email: profile.email.toLowerCase(), discordId: profile.id, referredBy: referralId(req.session.referralCode), role: config.adminEmails.includes(profile.email.toLowerCase()) ? 'admin' : 'user' });
  }
  if (user.status === 'suspended') return res.redirect('/?authError=suspended');
  await startSession(req, user);
  await settleReferral(req, user);
  res.redirect('/');
}));

app.post('/api/auth/telegram/prepare', security.captchaRequired, security.authLimiter, (req, res) => {
  if (!config.telegram.botUsername) return res.status(503).json({ error: 'Login Telegram belum dikonfigurasi.' });
  req.session.telegramState = crypto.randomBytes(24).toString('hex');
  req.session.telegramCaptchaAt = Date.now();
  const authUrl = new URL('/api/auth/telegram/callback', config.appUrl);
  authUrl.searchParams.set('state', req.session.telegramState);
  req.session.save((error) => error ? res.status(500).json({ error: 'Sesi tidak dapat disimpan.' }) : res.json({ authUrl: authUrl.toString() }));
});

app.get('/api/auth/telegram/callback', asyncRoute(async (req, res) => {
  const { state: callbackState, ...payload } = req.query;
  const validState = callbackState && security.constantTimeString(callbackState, req.session.telegramState || '');
  const captchaFresh = Date.now() - Number(req.session.telegramCaptchaAt || 0) < 5 * 60 * 1000;
  delete req.session.telegramState;
  delete req.session.telegramCaptchaAt;
  if (!validState || !captchaFresh || !signTelegram(payload)) return res.redirect('/?authError=telegram_invalid');
  let user = db.prepare('SELECT * FROM users WHERE telegram_id=?').get(String(payload.id));
  if (!user) user = rewards.newUser({ username: uniqueUsername(payload.username || `tg_${payload.id}`), telegramId: String(payload.id), referredBy: referralId(req.session.referralCode) });
  if (user.status === 'suspended') return res.redirect('/?authError=suspended');
  await startSession(req, user);
  await settleReferral(req, user);
  res.redirect('/');
}));

app.post('/api/auth/telegram', security.captchaRequired, security.authLimiter, asyncRoute(async (req, res) => {
  const payload = req.body?.auth || {};
  if (!signTelegram(payload)) return res.status(401).json({ error: 'Login Telegram tidak valid atau sudah kedaluwarsa.' });
  let user = db.prepare('SELECT * FROM users WHERE telegram_id=?').get(String(payload.id));
  if (!user) {
    const base = uniqueUsername(payload.username || `tg_${payload.id}`);
    user = rewards.newUser({ username: base, telegramId: String(payload.id), referredBy: referralId(req.body?.referralCode || req.session.referralCode) });
  }
  if (user.status === 'suspended') return res.status(403).json({ error: 'Akun ini ditangguhkan.' });
  await startSession(req, user);
  await settleReferral(req, user);
  res.json(sessionPayload(req, user));
}));

app.get('/api/me', (req, res) => {
  const user = currentUser(req);
  res.json(sessionPayload(req, user));
});

// Profil lengkap, pengaturan, avatar, notifikasi, anti-farm, dan keamanan akun.
app.use('/api', accountRoutes);
// Ruang Kontrol Server (console realtime, files, startup, subuser, backups, network, settings, activity).
app.use('/api/servers', controlRoutes);
// Alias lama agar klien yang memanggil /api/server (singular) tetap berfungsi.
app.use('/api/server', controlRoutes);

app.post('/api/account/credentials', security.requireAuth, security.captchaRequired, asyncRoute(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Alamat email belum valid.' });
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: 'Kata sandi harus terdiri dari 10–128 karakter.' });
  if (req.user.ptero_user_id && req.user.email) return res.status(409).json({ error: 'Email akun panel sudah dibuat dan tidak dapat diubah dari sini.' });
  const other = db.prepare('SELECT id FROM users WHERE email=? COLLATE NOCASE AND id!=?').get(email, req.user.id);
  if (other) return res.status(409).json({ error: 'Email sudah digunakan oleh akun lain.' });
  db.prepare('UPDATE users SET email=?,password_hash=? WHERE id=?').run(email, await bcrypt.hash(password, 12), req.user.id);
  res.json({ ok: true });
}));

app.get('/api/dashboard', security.requireAuth, asyncRoute(async (req, res) => {
  const panelAccess = new Map();
  let panelSyncError = '';
  if (ptero.configured()) {
    let identity = null;
    try { identity = await helpers.ensurePanelIdentity(req.user.id); }
    catch (error) {
      panelSyncError = error.message;
      console.error('Sinkronisasi akun Pterodactyl gagal:', error.message);
    }
    const owned = db.prepare('SELECT * FROM servers WHERE user_id=? AND status != ?').all(req.user.id, 'missing_grace_period');
    if (!identity && owned.length && !panelSyncError) panelSyncError = 'Tambahkan email akun agar akun panel dapat diverifikasi.';
    for (const server of owned) {
      if (!identity) { panelAccess.set(server.id, 'unverified'); continue; }
      try {
        const panelServer = await ptero.getServer(server.ptero_server_id);
        await ptero.assertServerAccess(panelServer, identity, {
          ownerId: config.ptero.serverOwnerId,
          identifier: server.identifier,
          repairSubuser: true
        });
        db.prepare('UPDATE servers SET status=?,identifier=COALESCE(?,identifier) WHERE id=?')
          .run(panelServer.status || panelServer.current_state || 'unknown', panelServer.identifier || null, server.id);
        panelAccess.set(server.id, true);
      } catch (error) {
        if (error.status === 404) {
          db.prepare('UPDATE servers SET status=? WHERE id=?').run('missing', server.id);
          panelAccess.set(server.id, false);
        } else if (error.code === 'PTERO_SERVER_ACCESS_DENIED') panelAccess.set(server.id, false);
        else {
          panelAccess.set(server.id, 'unverified');
          console.error(`Verifikasi akses Pterodactyl server ${server.ptero_server_id} gagal:`, error.message);
        }
      }
    }
  }
  const data = rewards.dashboardData(req.user.id);
  if (panelAccess.size) data.servers = data.servers.map((server) => ({ ...server, panel_access: panelAccess.get(server.id) }));
  data.panel_sync_error = panelSyncError;
  const me = helpers.mePayload(req.user.id);
  const identity = antifarm.resolveIdentity(req);
  const userRow = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  const planSummary = plans.planSummary(userRow);
  // Paket berbayar aktif -> sembunyikan iklan dan beri slot sesuai paket.
  data.plan = planSummary;
  data.user.plan = planSummary;
  data.user.subscriptionActive = planSummary.isPaid;
  data.user.planAdFree = Boolean(planSummary.isPaid && planSummary.adFree);
  data.user.avatar = me.user.avatar;
  data.user.profile = me.user.profile;
  data.user.preferences = me.user.preferences;
  data.tickets = ticketSummaries('WHERE t.user_id=? ORDER BY t.updated_at DESC,t.id DESC LIMIT 100', [req.user.id]);
  data.antifarm = antifarm.userSummary(req.user.id, identity);
  data.planHistory = db.prepare('SELECT id,plan_key,action,amount_idr,started_at,expires_at,note,created_at FROM plan_history WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
  res.json(data);
}));

app.post('/api/preferences/terms', security.requireAuth, (req, res) => {
  db.prepare('UPDATE users SET terms_hidden=?,terms_version=? WHERE id=?')
    .run(req.body?.hidden ? 1 : 0, config.termsVersion, req.user.id);
  res.json({ ok: true });
});

app.post('/api/attendance/claim', security.requireAuth, security.actionLimiter, security.captchaRequired, asyncRoute(async (req, res) => {
  // Anti-farm: batasi klaim absensi per IP & per perangkat (CGNAT tidak diblokir membabi buta).
  const identity = antifarm.resolveIdentity(req);
  const gate = antifarm.checkAndRecord({ userId: req.user.id, identity, kind: 'attendance', scope: 'attendance', record: false });
  if (!gate.allowed) return res.status(gate.code === 'ANTI_FARM_RESTRICTED' ? 429 : 403).json({ error: gate.reason, code: gate.code || 'ANTI_FARM_RESTRICTED', restriction: gate.restriction || null, sharedIp: gate.sharedIp });
  try {
    const result = rewards.claimAttendance(req.user.id);
    antifarm.checkAndRecord({ userId: req.user.id, identity, kind: 'attendance', scope: 'attendance', record: true });
    return res.json(result);
  } catch (error) { return res.status(409).json({ error: error.message }); }
}));

app.get('/api/eggs', security.requireAuth, asyncRoute(async (req, res) => {
  const selectionConfigured = getEggSelection() !== null;
  if (!ptero.configured()) return res.json({ eggs: [], runtimes: [], configured: false, autoDetect: !config.ptero.allowedEggs.length && !selectionConfigured });
  const eggs = await getDeployableEggs();
  // Kelompokkan egg berdasarkan runtime (Node.js, Python, Bun, dll) untuk pemilih deploy.
  const groups = new Map();
  for (const egg of eggs) {
    const rt = egg.runtime || { key: 'other', label: 'Lainnya', icon: 'other' };
    if (!groups.has(rt.key)) groups.set(rt.key, { ...rt, eggs: [] });
    groups.get(rt.key).eggs.push(egg);
  }
  const priority = ['nodejs', 'python', 'bun', 'go', 'java', 'php', 'ruby', 'dotnet', 'rust', 'generic', 'other'];
  const runtimes = [...groups.values()].sort((a, b) => priority.indexOf(a.key) - priority.indexOf(b.key));
  const configuredDefault = eggs.some((egg) => Number(egg.id) === Number(config.ptero.eggId)) ? config.ptero.eggId : null;
  res.json({ eggs, runtimes, configured: true, autoDetect: !config.ptero.allowedEggs.length && !selectionConfigured, defaultEggId: configuredDefault || eggs[0]?.id || null });
}));

app.get('/api/admin/eggs', security.requireAdmin, asyncRoute(async (req, res) => {
  if (!ptero.configured()) return res.json({ eggs: [], selectedEggIds: [], selectionConfigured: getEggSelection() !== null, configured: false });
  const eggs = await getPanelEggs();
  const saved = getEggSelection();
  const selectedEggIds = saved === null ? eggs.map((egg) => Number(egg.id)) : saved.filter((id) => eggs.some((egg) => Number(egg.id) === id));
  res.json({ eggs, selectedEggIds, selectionConfigured: saved !== null, configured: true, environmentAllowlist: config.ptero.allowedEggs });
}));

app.put('/api/admin/eggs', security.requireAdmin, security.captchaRequired, asyncRoute(async (req, res) => {
  if (!ptero.configured()) return res.status(503).json({ error: 'Pterodactyl belum dikonfigurasi.' });
  if (!Array.isArray(req.body?.eggIds)) return res.status(400).json({ error: 'Pilih daftar egg yang valid.' });
  const selectedIds = [...new Set(req.body.eggIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  const available = await getPanelEggs();
  if (selectedIds.some((id) => !available.some((egg) => Number(egg.id) === id))) {
    return res.status(400).json({ error: 'Daftar egg memuat egg yang tidak tersedia atau dibatasi konfigurasi server.' });
  }
  db.prepare(`INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`)
    .run(EGG_SELECTION_SETTING, JSON.stringify(selectedIds));
  res.json({ ok: true, selectedEggIds: selectedIds });
}));

async function pteroIdentity(user) {
  const identity = await helpers.ensurePanelIdentity(user.id);
  if (!identity) throw new ptero.PteroError('Tambahkan email akun terlebih dahulu agar akun Pterodactyl dapat dibuat.', 400);
  return identity;
}

app.post('/api/servers', security.requireAuth, security.actionLimiter, security.captchaRequired, asyncRoute(async (req, res) => {
  if (!ptero.configured()) return res.status(503).json({ error: 'Pterodactyl belum dikonfigurasi.' });
  const eggId = Number(req.body?.eggId || config.ptero.eggId);
  // Egg divalidasi terhadap daftar yang benar-benar ada di panel (auto-detect bila PTERO_ALLOWED_EGGS kosong).
  if (!eggId) return res.status(400).json({ error: 'Pilih runtime yang ingin di-deploy terlebih dahulu.' });
  const availableEggs = await getDeployableEggs();
  if (!availableEggs.some((egg) => Number(egg.id) === eggId)) return res.status(400).json({ error: 'Runtime/egg ini tidak tersedia di panel.' });
  const reservationId = crypto.randomUUID();
  const reserve = db.transaction(() => {
    const user = db.prepare('SELECT extra_slots,subscription_expires_at,plan_key,plan_status,plan_expires_at FROM users WHERE id=?').get(req.user.id);
    const activeCount = db.prepare("SELECT COUNT(*) AS n FROM servers WHERE user_id=? AND status != 'missing_grace_period'").get(req.user.id).n;
    const pendingCount = db.prepare('SELECT COUNT(*) AS n FROM server_reservations WHERE user_id=?').get(req.user.id).n;
    const quota = plans.slotQuota(user);
    if (activeCount + pendingCount >= quota) throw Object.assign(new Error('Kuota deploy sudah penuh.'), { status: 409 });
    db.prepare('INSERT INTO server_reservations(id,user_id) VALUES(?,?)').run(reservationId, req.user.id);
  });
  reserve();
  let credentials = null;
  try {
    const identity = await pteroIdentity(req.user);
    credentials = identity.credentials;
    const name = String(req.body?.name || config.ptero.defaultName).trim().slice(0, 100) || config.ptero.defaultName;
    const ownerId = config.ptero.serverOwnerId || identity.id;
    if (ownerId !== identity.id && !ptero.controlConfigured()) {
      throw new ptero.PteroError('PTERO_SERVER_OWNER_ID aktif, tetapi PTERO_CLIENT_KEY belum dikonfigurasi untuk memberikan akses server ke akun panel user.', 503);
    }
    const panelServer = await ptero.createServer({
      userId: ownerId, name, eggId,
      limits: { memory: config.ptero.memory, disk: config.ptero.disk, cpu: config.ptero.cpu, swap: config.ptero.swap, io: config.ptero.io }
    });
    const a = ptero.attrs(panelServer);
    if (ownerId !== identity.id) {
      try {
        if (!a.identifier) throw new Error('Panel tidak mengembalikan identifier server.');
        await ptero.createSubuser(a.identifier, req.user.email, ptero.SUBUSER_PERMISSIONS.map(([permission]) => permission));
      } catch (error) {
        try { await ptero.deleteServer(a.id); }
        catch (cleanupError) { console.error('Gagal membersihkan server setelah akses subuser gagal:', cleanupError.message); }
        throw new ptero.PteroError(`Server gagal diberikan ke akun panel user: ${error.message}`, error.status || 502);
      }
    }
    try {
      const verifiedServer = await ptero.getServer(a.id);
      await ptero.assertServerAccess(verifiedServer, identity, {
        ownerId,
        identifier: a.identifier,
        repairSubuser: false
      });
    } catch (error) {
      try { await ptero.deleteServer(a.id); }
      catch (cleanupError) { console.error('Gagal membersihkan server yang aksesnya tidak terverifikasi:', cleanupError.message); }
      throw error;
    }
    db.prepare(`INSERT INTO servers(user_id,ptero_server_id,identifier,name,egg_id,memory_mb,disk_mb,cpu_percent,status)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(req.user.id, a.id, a.identifier || null, a.name || name, eggId,
      a.limits?.memory ?? config.ptero.memory, a.limits?.disk ?? config.ptero.disk, a.limits?.cpu ?? config.ptero.cpu,
      a.status || a.current_state || 'installing');
    res.status(201).json({ ok: true, credentials, panelUrl: config.ptero.panelUrl });
  } catch (error) {
    throw error;
  } finally {
    db.prepare('DELETE FROM server_reservations WHERE id=?').run(reservationId);
  }
}));

app.post('/api/servers/:id/delete', security.requireAuth, security.actionLimiter, security.captchaRequired, asyncRoute(async (req, res) => {
  const local = helpers.ownedServer(req.user.id, req.params.id);
  const server = ['missing_grace_period', 'missing'].includes(local.status) ? local : await helpers.ownedPanelServer(req.user.id, req.params.id);
  if (server.status === 'missing_grace_period' || server.status === 'missing') {
    db.prepare('DELETE FROM servers WHERE id=?').run(server.id);
  } else {
    await ptero.deleteServer(server.ptero_server_id);
    db.prepare('DELETE FROM servers WHERE id=? AND user_id=?').run(server.id, req.user.id);
  }
  res.json({ ok: true });
}));

app.post('/api/servers/:id/reinstall', security.requireAuth, security.actionLimiter, security.captchaRequired, asyncRoute(async (req, res) => {
  const server = await helpers.ownedPanelServer(req.user.id, req.params.id);
  if (!server.panelServer) throw new ptero.PteroError('Server tidak tersedia di panel Pterodactyl.', 404);
  await ptero.reinstallServer(server.ptero_server_id);
  db.prepare("UPDATE servers SET status='reinstalling' WHERE id=?").run(server.id);
  res.json({ ok: true });
}));

app.post('/api/servers/:id/egg', security.requireAuth, security.actionLimiter, security.captchaRequired, asyncRoute(async (req, res) => {
  const server = await helpers.ownedPanelServer(req.user.id, req.params.id);
  if (!server.panelServer) throw new ptero.PteroError('Server tidak tersedia di panel Pterodactyl.', 404);
  const eggId = Number(req.body?.eggId);
  const availableEggs = await getDeployableEggs();
  if (!availableEggs.some((egg) => Number(egg.id) === eggId)) return res.status(400).json({ error: 'Runtime/egg ini tidak tersedia di panel.' });
  if (req.body?.confirmDataReset !== true) return res.status(400).json({ error: 'Konfirmasi risiko pemasangan ulang diperlukan.' });
  await ptero.updateStartup(server.ptero_server_id, eggId);
  db.prepare("UPDATE servers SET egg_id=?,status='egg_changed' WHERE id=?").run(eggId, server.id);
  try {
    await ptero.reinstallServer(server.ptero_server_id);
    db.prepare("UPDATE servers SET status='reinstalling' WHERE id=?").run(server.id);
    return res.json({ ok: true });
  } catch (error) {
    db.prepare("UPDATE servers SET status='egg_changed_install_failed' WHERE id=?").run(server.id);
    return res.status(error.status || 502).json({ error: `Konfigurasi egg sudah diperbarui, tetapi reinstall belum berjalan: ${error.message}` });
  }
}));

app.post('/api/panel/reset-password', security.requireAuth, security.actionLimiter, security.captchaRequired, asyncRoute(async (req, res) => {
  const identity = await helpers.ensurePanelIdentity(req.user.id);
  if (!identity) return res.status(404).json({ error: 'Tambahkan email akun terlebih dahulu agar akun Pterodactyl dapat dibuat.' });
  const credentials = await ptero.resetPanelPassword(identity.id, req.user.username);
  db.prepare('UPDATE users SET ptero_username=? WHERE id=?').run(credentials.username, req.user.id);
  res.json({ ...credentials, panelUrl: config.ptero.panelUrl });
}));

const catalog = {
  extra_slot: { label: 'Tambah 1 slot deploy', cost: 50, type: 'slot' },
  cpu_25: { label: 'Tambah CPU 25%', cost: 30, type: 'cpu', value: 25 },
  ram_256: { label: 'Tambah RAM 256 MB', cost: 30, type: 'memory', value: 256 },
  ram_512: { label: 'Tambah RAM 512 MB', cost: 55, type: 'memory', value: 512 },
  disk_1024: { label: 'Tambah Disk 1 GB', cost: 25, type: 'disk', value: 1024 },
  disk_2048: { label: 'Tambah Disk 2 GB', cost: 45, type: 'disk', value: 2048 }
};
app.get('/api/redemptions/catalog', (req, res) => res.json({ items: Object.entries(catalog).map(([key, item]) => ({ key, ...item })) }));
app.get('/api/plans', (req, res) => res.json({ free: plans.freePlan(), plans: plans.listPlans() }));
app.get('/api/payments/catalog', (req, res) => {
  const paidPlans = plans.listPlans();
  res.json({
    items: [
      ...paidPlans.map((plan) => ({
        key: `plan:${plan.key}`, planKey: plan.key, label: `Paket ${plan.name} · ${plan.durationDays} hari`, priceIdr: plan.priceIdr, needsServer: false,
        tier: 'subscription', plan: { name: plan.name, durationDays: plan.durationDays, maxServers: plan.maxServers, cpu: plan.cpu, memoryMb: plan.memoryMb, diskMb: plan.diskMb, adFree: plan.adFree }
      })),
      ...Object.entries(catalog).map(([key, item]) => ({ key, label: item.label, priceIdr: config.payment.prices[key], needsServer: item.type !== 'slot' }))
    ],
    plans: { free: plans.freePlan(), paid: paidPlans }
  });
});
app.post('/api/redemptions', security.requireAuth, security.actionLimiter, security.captchaRequired, asyncRoute(async (req, res) => {
  const item = catalog[String(req.body?.itemKey || '')];
  if (!item) return res.status(400).json({ error: 'Pilihan penukaran tidak tersedia.' });
  const server = item.type === 'slot' ? null : await helpers.ownedPanelServer(req.user.id, req.body?.serverId);
  if (server && !server.panelServer) throw new ptero.PteroError('Server tidak tersedia di panel Pterodactyl.', 404);
  const id = crypto.randomUUID();
  const reserve = db.transaction(() => {
    const wallet = db.prepare('SELECT coins,extra_slots,subscription_expires_at,plan_key,plan_status,plan_expires_at FROM users WHERE id=?').get(req.user.id);
    if (wallet.coins < item.cost) throw Object.assign(new Error(`Saldo ${config.coinName} tidak cukup.`), { status: 409 });
    if (item.type === 'slot' && plans.slotQuota(wallet) >= config.maxServersPerUser) throw Object.assign(new Error('Batas maksimum slot sudah tercapai.'), { status: 409 });
    db.prepare('UPDATE users SET coins=coins-? WHERE id=?').run(item.cost, req.user.id);
    db.prepare('INSERT INTO coin_ledger(user_id,amount,reason,metadata_json) VALUES(?,?,?,?)')
      .run(req.user.id, -item.cost, 'redemption', JSON.stringify({ itemKey: req.body.itemKey, redemptionId: id }));
    db.prepare('INSERT INTO redemptions(id,user_id,server_id,item_key,cost,status,completed_at) VALUES(?,?,?,?,?,?,?)')
      .run(id, req.user.id, server?.id || null, req.body.itemKey, item.cost, item.type === 'slot' ? 'completed' : 'syncing', item.type === 'slot' ? new Date().toISOString() : null);
    if (item.type === 'slot') db.prepare('UPDATE users SET extra_slots=extra_slots+1 WHERE id=?').run(req.user.id);
  });
  reserve();
  if (item.type === 'slot') {
    return res.json({ ok: true, balance: db.prepare('SELECT coins FROM users WHERE id=?').get(req.user.id).coins });
  }
  try {
    const current = server.panelServer;
    const limits = current.limits || {};
    if (item.type === 'memory' && Number(limits.memory ?? server.memory_mb) === 0) throw Object.assign(new Error('Server memakai RAM tanpa batas; perubahan batas harus disetel admin terlebih dahulu.'), { status: 409 });
    if (item.type === 'disk' && Number(limits.disk ?? server.disk_mb) === 0) throw Object.assign(new Error('Server memakai disk tanpa batas; perubahan batas harus disetel admin terlebih dahulu.'), { status: 409 });
    if (item.type === 'cpu' && Number(limits.cpu ?? server.cpu_percent) === 0) throw Object.assign(new Error('Server memakai CPU tanpa batas; perubahan batas harus disetel admin terlebih dahulu.'), { status: 409 });
    const next = {
      allocation: current.allocation || current.allocation_id,
      memory: Math.max(0, Number(limits.memory ?? server.memory_mb) + (item.type === 'memory' ? item.value : 0)),
      swap: Number(limits.swap || config.ptero.swap),
      disk: Math.max(0, Number(limits.disk ?? server.disk_mb) + (item.type === 'disk' ? item.value : 0)),
      io: Number(limits.io || config.ptero.io),
      cpu: Math.max(0, Number(limits.cpu ?? server.cpu_percent) + (item.type === 'cpu' ? item.value : 0)),
      feature_limits: current.feature_limits || config.ptero.featureLimits
    };
    await ptero.updateBuild(server.ptero_server_id, next);
    db.prepare('UPDATE servers SET memory_mb=?,disk_mb=?,cpu_percent=? WHERE id=?').run(next.memory, next.disk, next.cpu, server.id);
    db.prepare("UPDATE redemptions SET status='completed',completed_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
    return res.json({ ok: true, balance: db.prepare('SELECT coins FROM users WHERE id=?').get(req.user.id).coins });
  } catch (error) {
    const refund = db.transaction(() => {
      db.prepare('UPDATE users SET coins=coins+? WHERE id=?').run(item.cost, req.user.id);
      db.prepare('INSERT INTO coin_ledger(user_id,amount,reason,metadata_json) VALUES(?,?,?,?)')
        .run(req.user.id, item.cost, 'redemption_refund', JSON.stringify({ redemptionId: id }));
      db.prepare("UPDATE redemptions SET status='failed',error=? WHERE id=?").run(String(error.message).slice(0, 300), id);
    });
    refund();
    throw error;
  }
}));

app.get('/api/tickets', security.requireAuth, (req, res) => {
  res.json({ tickets: ticketSummaries('WHERE t.user_id=? ORDER BY t.updated_at DESC,t.id DESC LIMIT 100', [req.user.id]) });
});
app.post('/api/tickets', security.requireAuth, security.actionLimiter, ticketImageUpload.single('image'), security.captchaRequired, (req, res, next) => {
  const subject = String(req.body?.subject || '').trim().slice(0, 120);
  const message = String(req.body?.message || '').trim().slice(0, 4000);
  const category = ['support', 'technical', 'payment', 'egg_migration'].includes(req.body?.category) ? req.body.category : 'support';
  if (subject.length < 4 || message.length < 10) return res.status(400).json({ error: 'Subjek minimal 4 karakter dan isi tiket minimal 10 karakter.' });
  let id;
  try {
    id = makeTicket(req.user.id, subject, message, category, { recordInitialMessage: false });
    insertTicketMessage({ ticketId: id, senderId: req.user.id, senderRole: 'user', message, file: req.file });
  } catch (error) {
    if (id) db.prepare('DELETE FROM tickets WHERE id=?').run(id);
    return next(error);
  }
  res.status(201).json({ id });
});

const upload = multer({
  storage: multer.diskStorage({ destination: uploadRoot, filename: (req, file, callback) => callback(null, `${Date.now()}-${crypto.randomBytes(12).toString('hex')}${path.extname(file.originalname).toLowerCase()}`) }),
  limits: { fileSize: 4 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, callback) => {
    const allowed = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
    callback(allowed.has(file.mimetype) ? null : Object.assign(new Error('Bukti pembayaran harus berupa JPG, PNG, WebP, atau PDF.'), { status: 400 }), allowed.has(file.mimetype));
  }
});

app.get('/api/tickets/:ticketId/messages', security.requireAuth, (req, res) => {
  const ticket = findTicketForRequest(req, req.params.ticketId);
  res.json({ ticket: { id: ticket.id, subject: ticket.subject, status: ticket.status, claimedBy: ticket.claimed_by }, messages: ticketMessages(ticket.id) });
});
app.post('/api/tickets/:ticketId/messages', security.requireAuth, security.actionLimiter, ticketImageUpload.single('image'), (req, res, next) => {
  try {
    const ticket = findTicketForRequest(req, req.params.ticketId);
    const message = String(req.body?.message || '').trim().slice(0, 4000);
    if (!message && !req.file) return res.status(400).json({ error: 'Tulis pesan atau lampirkan gambar.' });
    const senderRole = req.user.role === 'admin' ? 'admin' : 'user';
    if (senderRole === 'admin' && ticket.claimed_by && ticket.claimed_by !== req.user.id) {
      return res.status(409).json({ error: 'Tiket ini sedang ditangani admin lain. Minta admin tersebut melepas claim terlebih dahulu.' });
    }
    const messageId = insertTicketMessage({ ticketId: ticket.id, senderId: req.user.id, senderRole, message, file: req.file });
    db.prepare(`UPDATE tickets SET status='open',closed_at=NULL,updated_at=CURRENT_TIMESTAMP,
      claimed_by=CASE WHEN ?='admin' AND claimed_by IS NULL THEN ? ELSE claimed_by END,
      claimed_at=CASE WHEN ?='admin' AND claimed_by IS NULL THEN CURRENT_TIMESTAMP ELSE claimed_at END WHERE id=?`)
      .run(senderRole, req.user.id, senderRole, ticket.id);
    if (senderRole === 'admin') rewards.notify(ticket.user_id, 'ticket', 'Balasan baru dari admin', `Admin ${req.user.username} membalas tiket: ${ticket.subject}`, '/dashboard');
    res.status(201).json({ ok: true, messageId });
  } catch (error) { next(error); }
});
app.get('/api/tickets/:ticketId/messages/:messageId/image', security.requireAuth, (req, res) => {
  const row = db.prepare(`SELECT m.attachment_path,m.attachment_mime,t.user_id FROM ticket_messages m
    JOIN tickets t ON t.id=m.ticket_id WHERE t.id=? AND m.id=?`).get(Number(req.params.ticketId), Number(req.params.messageId));
  if (!row || !row.attachment_path || (row.user_id !== req.user.id && req.user.role !== 'admin')) return res.sendStatus(404);
  const filename = path.basename(row.attachment_path);
  const imagePath = path.join(ticketUploadDir, filename);
  if (!fs.existsSync(imagePath)) return res.sendStatus(404);
  res.setHeader('Content-Type', ['image/jpeg', 'image/png', 'image/webp'].includes(row.attachment_mime) ? row.attachment_mime : 'application/octet-stream');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.sendFile(imagePath);
});

app.post('/api/payments', security.requireAuth, security.actionLimiter, security.captchaRequired, asyncRoute(async (req, res) => {
  const kind = String(req.body?.kind || '');
  const upgrade = catalog[kind];
  const isPlan = kind.startsWith('plan:');
  const planKey = isPlan ? kind.slice(5) : null;
  const plan = planKey ? plans.getPlan(planKey) : null;
  if (isPlan && !plan) return res.status(400).json({ error: 'Paket tidak ditemukan.' });
  if (!isPlan && kind !== 'subscription' && !upgrade) return res.status(400).json({ error: 'Produk pembayaran tidak tersedia.' });
  // Pembelian/upgrade paket berbayar: tidak pernah dibatasi anti-farm, dan tidak membutuhkan server.
  const server = !isPlan && upgrade && upgrade.type !== 'slot' ? await helpers.ownedPanelServer(req.user.id, req.body?.serverId) : null;
  if (server && !server.panelServer) throw new ptero.PteroError('Server tidak tersedia di panel Pterodactyl.', 404);
  if (server && upgrade) {
    const panelServer = server.panelServer;
    const limits = panelServer.limits || {};
    if (upgrade.type === 'memory' && Number(limits.memory ?? server.memory_mb) === 0) return res.status(409).json({ error: 'Upgrade RAM tidak tersedia untuk server dengan batas tanpa limit.' });
    if (upgrade.type === 'disk' && Number(limits.disk ?? server.disk_mb) === 0) return res.status(409).json({ error: 'Upgrade disk tidak tersedia untuk server dengan batas tanpa limit.' });
    if (upgrade.type === 'cpu' && Number(limits.cpu ?? server.cpu_percent) === 0) return res.status(409).json({ error: 'Upgrade CPU tidak tersedia untuk server dengan batas tanpa limit.' });
  }
  if (upgrade?.type === 'slot') {
    const user = db.prepare('SELECT extra_slots,subscription_expires_at,plan_key,plan_status,plan_expires_at FROM users WHERE id=?').get(req.user.id);
    if (plans.slotQuota(user) >= config.maxServersPerUser) return res.status(409).json({ error: 'Batas maksimum slot sudah tercapai.' });
  }
  const id = `ZP-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const amount = isPlan ? plan.priceIdr : kind === 'subscription' ? config.payment.subscriptionPrice : config.payment.prices[kind];
  const payload = isPlan ? { planKey: plan.key, days: plan.durationDays, priceIdr: plan.priceIdr }
    : kind === 'subscription' ? { days: config.payment.subscriptionDays } : { itemKey: kind, serverId: server?.id || null };
  db.prepare('INSERT INTO payments(id,user_id,kind,amount_idr,payload_json) VALUES(?,?,?,?,?)')
    .run(id, req.user.id, kind, amount, JSON.stringify(payload));
  // Gateway pembayaran: WijayaPay (utama) -> qrisnamis dinamis -> QRIS statis.
  // Metode yang dipilih pengguna (QRIS, Virtual Account, E-Wallet — retail dilarang).
  const requestedMethod = String(req.body?.paymentMethod || '').trim();
  if (requestedMethod && !wijayapay.normalizePaymentCode(requestedMethod)) {
    db.prepare('DELETE FROM payments WHERE id=?').run(id);
    return res.status(400).json({ error: 'Metode pembayaran tidak tersedia. Pilih QRIS, Virtual Account, atau E-Wallet (retail tidak didukung).' });
  }
  let qr;
  let gatewayError = null;
  if (wijayapay.configured()) {
    try {
      const trx = await wijayapay.createPayment({ refId: id, nominal: amount, paymentMethod: requestedMethod || undefined });
      // Respons WijayaPay: { payment_name, payment_method, total_bayar, total_fee, total_diterima, ref_id, trx_reference, expired, callback_url, qr_image, qr_string, nomor_va / va_number, ... }
      const qrString = trx.qr_string || trx.qr_code || null;
      const qrImage = trx.qr_image || null;
      let qrDataUrl = null;
      if (qrString) qrDataUrl = await qrisService.renderQrDataUrl(qrString);
      else if (qrImage && /^data:image\//i.test(qrImage)) qrDataUrl = qrImage;
      else if (qrImage && /^https?:\/\//i.test(qrImage)) {
        try {
          const imgRes = await fetch(qrImage, { signal: AbortSignal.timeout(8000) });
          if (imgRes.ok) {
            const buf = Buffer.from(await imgRes.arrayBuffer());
            const mime = imgRes.headers.get('content-type') || 'image/png';
            qrDataUrl = `data:${mime.split(';')[0]};base64,${buf.toString('base64')}`;
          }
        } catch { /* biarkan null; frontend bisa menampilkan link */ }
        if (!qrDataUrl) qrDataUrl = qrImage;
      }
      const vaNumber = trx.nomor_va || trx.va_number || trx.no_va || trx.virtual_account || trx.nomor_virtual_account || null;
      const paymentMethod = trx.payment_method || requestedMethod || 'QRIS';
      qr = {
        mode: 'wijayapay',
        qrDataUrl,
        merchant: trx.merchant_name || trx.name_merchant || null,
        paymentName: trx.payment_name || trx.payment_method || paymentMethod,
        expiredAt: trx.expired || null,
        totalBayar: Number(trx.total_bayar || (Number(amount) + Number(trx.total_fee || 0))) || amount,
        fee: Number(trx.total_fee || 0),
        trxReference: trx.trx_reference || null,
        paymentMethod,
        vaNumber
      };
    } catch (error) {
      if (error.code === 'PAYMENT_METHOD_UNSUPPORTED' || error.status === 400) {
        db.prepare('DELETE FROM payments WHERE id=?').run(id);
        return res.status(400).json({ error: error.message });
      }
      gatewayError = error.message;
      console.error('WijayaPay create failed, fallback QRIS:', error.message);
    }
  }
  if (!qr) qr = await qrisService.buildPaymentQr({ amount, referenceId: id });
  db.prepare('UPDATE payments SET payload_json=? WHERE id=?').run(JSON.stringify({ ...payload, gateway: qr.mode, trxReference: qr.trxReference || null, expiredAt: qr.expiredAt || null, paymentMethod: qr.paymentMethod || null, vaNumber: qr.vaNumber || null }), id);
  const label = isPlan ? `Paket ${plan.name} · ${plan.durationDays} hari` : kind === 'subscription' ? 'Langganan tanpa iklan' : upgrade.label;
  const isVaOrWallet = qr.mode === 'wijayapay' && !String(qr.paymentMethod || '').toUpperCase().includes('QRIS');
  const instructions = qr.mode !== 'wijayapay' ? config.payment.manualInstructions
    : isVaOrWallet
      ? qr.vaNumber
        ? `Bayar lewat ${qr.paymentName || qr.paymentMethod} ke nomor ${qr.vaNumber} tepat ${formatRupiah(qr.totalBayar || amount)}${qr.expiredAt ? ` sebelum ${qr.expiredAt}` : ''}. Status terverifikasi otomatis.`
        : `Lanjutkan pembayaran via ${qr.paymentName || qr.paymentMethod} sebesar ${formatRupiah(qr.totalBayar || amount)}. Status terverifikasi otomatis.`
      : `Scan QRIS lalu bayar tepat ${formatRupiah(qr.totalBayar || amount)}. Status terverifikasi otomatis lewat gateway QRIS.`;
  res.status(201).json({
    id, kind, label, amountIdr: amount,
    qrDataUrl: qr.qrDataUrl, qrMode: qr.mode, merchant: qr.merchant,
    expiredAt: qr.expiredAt || null, totalBayar: qr.totalBayar || amount, fee: qr.fee || 0,
    instructions,
    paymentName: qr.paymentName || null, paymentMethod: qr.paymentMethod || null, vaNumber: qr.vaNumber || null, trxReference: qr.trxReference || null,
    gatewayFallback: gatewayError ? 'Gateway utama sedang sibuk, tagihan memakai QRIS cadangan (QRIS Hook).' : null,
    ...(isPlan ? { plan: { key: plan.key, name: plan.name, durationDays: plan.durationDays, maxServers: plan.maxServers, cpu: plan.cpu, memoryMb: plan.memoryMb, diskMb: plan.diskMb, adFree: plan.adFree } } : {})
  });
}));
function formatRupiah(value) { return `Rp${Number(value || 0).toLocaleString('id-ID')}`; }
app.get('/api/payments/:id/status', security.requireAuth, asyncRoute(async (req, res) => {
  const payment = db.prepare('SELECT id,kind,amount_idr,status,created_at,paid_at,payload_json FROM payments WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!payment) return res.status(404).json({ error: 'Tagihan tidak ditemukan.' });
  let settledNow = false;
  // Sinkronisasi status: bila tagihan masih pending dan gateway WijayaPay aktif, tanyakan langsung ke gateway.
  if (payment.status === 'pending' && wijayapay.configured()) {
    try {
      const remote = await wijayapay.getStatus(payment.id);
      if (String(remote.status).toLowerCase() === 'paid') {
        await settlePayment(payment.id, 'wijayapay_status');
        settledNow = true;
      } else if (['expired', 'failed', 'refunded'].includes(String(remote.status).toLowerCase())) {
        db.prepare('UPDATE payments SET status=? WHERE id=? AND status=?').run(String(remote.status).toLowerCase(), payment.id, 'pending');
      }
    } catch { /* gateway tidak dapat dihubungi; biarkan status lokal */ }
  }
  const latest = db.prepare('SELECT id,kind,amount_idr,status,created_at,paid_at,payload_json FROM payments WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  const meta = rewards.safeJson(latest.payload_json);
  delete latest.payload_json;
  res.json({ payment: latest, settledNow, gatewayExpiredAt: meta.expiredAt || null });
}));

// Konfirmasi manual oleh pengguna (hanya jika admin mengaktifkan; default hanya admin/webhook).
app.get('/api/qris/inspect', security.requireAuth, (req, res) => {
  res.json(qrisService.inspect(config.payment.staticPayload));
});

app.post('/api/payments/:id/proof', security.requireAuth, security.actionLimiter, security.captchaRequired, upload.single('proof'), (req, res) => {
  const payment = db.prepare('SELECT id,status FROM payments WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!payment || payment.status !== 'pending') {
    if (req.file) fs.rmSync(req.file.path, { force: true });
    return res.status(404).json({ error: 'Tagihan tidak ditemukan atau sudah diproses.' });
  }
  if (!req.file) return res.status(400).json({ error: 'Pilih file bukti pembayaran.' });
  db.prepare("UPDATE payments SET status='manual_review',proof_path=? WHERE id=?").run(req.file.filename, payment.id);
  makeTicket(req.user.id, `Verifikasi pembayaran ${payment.id}`, `Bukti pembayaran telah diunggah. Mohon admin memeriksa tagihan ${payment.id}.`, 'payment');
  res.json({ ok: true, status: 'manual_review' });
});

// Admin API is isolated from the client routes and checks role on every request.
app.get('/api/admin/summary', security.requireAdmin, (req, res) => {
  res.json({
    users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
    servers: db.prepare('SELECT COUNT(*) AS n FROM servers').get().n,
    openTickets: db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE status='open'").get().n,
    pendingPayments: db.prepare("SELECT COUNT(*) AS n FROM payments WHERE status IN ('pending','manual_review','processing')").get().n,
    outstandingReferrals: db.prepare('SELECT COUNT(*) AS n FROM users WHERE referred_by IS NOT NULL AND referral_rewarded=0').get().n
  });
});
app.get('/api/admin/users', security.requireAdmin, (req, res) => {
  const query = `%${String(req.query.q || '').slice(0, 60)}%`;
  res.json({ users: db.prepare(`SELECT id,username,email,role,status,coins,extra_slots,subscription_expires_at,referral_code,referral_rewarded,created_at
    FROM users WHERE username LIKE ? OR email LIKE ? ORDER BY id DESC LIMIT 200`).all(query, query) });
});
app.post('/api/admin/users/:id/status', security.requireAdmin, security.captchaRequired, (req, res) => {
  const id = Number(req.params.id);
  const status = req.body?.status;
  if (!['active', 'suspended'].includes(status)) return res.status(400).json({ error: 'Status akun tidak valid.' });
  if (id === req.user.id && status === 'suspended') return res.status(409).json({ error: 'Admin tidak dapat menangguhkan akunnya sendiri.' });
  const target = db.prepare('SELECT role FROM users WHERE id=?').get(id);
  if (!target) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });
  if (target.role === 'admin' && status === 'suspended') return res.status(409).json({ error: 'Akun admin lain tidak dapat ditangguhkan dari panel ini.' });
  db.prepare('UPDATE users SET status=? WHERE id=?').run(status, id);
  res.json({ ok: true });
});
app.post('/api/admin/users/:id/coins', security.requireAdmin, security.captchaRequired, (req, res) => {
  const amount = Math.trunc(Number(req.body?.amount));
  const reason = String(req.body?.reason || 'penyesuaian admin').trim().slice(0, 120);
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 10000) return res.status(400).json({ error: 'Jumlah harus antara -10.000 dan 10.000.' });
  const result = db.transaction(() => {
    const target = db.prepare('SELECT coins FROM users WHERE id=?').get(Number(req.params.id));
    if (!target) throw Object.assign(new Error('Pengguna tidak ditemukan.'), { status: 404 });
    if (target.coins + amount < 0) throw Object.assign(new Error('Saldo tidak dapat menjadi negatif.'), { status: 409 });
    rewards.addCoins(Number(req.params.id), amount, 'admin_adjustment', { adminId: req.user.id, reason });
    return db.prepare('SELECT coins FROM users WHERE id=?').get(Number(req.params.id)).coins;
  })();
  res.json({ balance: result });
});
app.get('/api/admin/tickets', security.requireAdmin, (req, res) => {
  res.json({ tickets: ticketSummaries(`ORDER BY CASE t.status WHEN 'open' THEN 0 ELSE 1 END,
    COALESCE(t.updated_at,t.created_at) DESC,t.id DESC LIMIT 300`) });
});
app.post('/api/admin/tickets/:id/claim', security.requireAdmin, security.actionLimiter, (req, res) => {
  const id = Number(req.params.id);
  const ticket = db.prepare('SELECT id,status,claimed_by FROM tickets WHERE id=?').get(id);
  if (!ticket) return res.status(404).json({ error: 'Tiket tidak ditemukan.' });
  if (req.body?.release === true) {
    if (ticket.claimed_by !== req.user.id) return res.status(409).json({ error: 'Tiket ini tidak diklaim oleh akun admin kamu.' });
    db.prepare('UPDATE tickets SET claimed_by=NULL,claimed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(id);
    return res.json({ ok: true, claimed: false });
  }
  if (ticket.status === 'closed') return res.status(409).json({ error: 'Buka kembali tiket sebelum mengklaimnya.' });
  if (ticket.claimed_by && ticket.claimed_by !== req.user.id) return res.status(409).json({ error: 'Tiket sedang ditangani admin lain.' });
  db.prepare(`UPDATE tickets SET claimed_by=?,claimed_at=COALESCE(claimed_at,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(req.user.id, id);
  res.json({ ok: true, claimed: true });
});
app.post('/api/admin/tickets/:id/status', security.requireAdmin, security.actionLimiter, (req, res) => {
  const status = String(req.body?.status || '');
  if (!['open', 'closed'].includes(status)) return res.status(400).json({ error: 'Status tiket tidak valid.' });
  const result = db.prepare(`UPDATE tickets SET status=?,closed_at=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(status, status === 'closed' ? new Date().toISOString() : null, Number(req.params.id));
  if (!result.changes) return res.status(404).json({ error: 'Tiket tidak ditemukan.' });
  res.json({ ok: true, status });
});
app.delete('/api/admin/tickets/:id', security.requireAdmin, security.actionLimiter, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM tickets WHERE id=?').get(id)) return res.status(404).json({ error: 'Tiket tidak ditemukan.' });
  deleteTicketImages(id);
  db.prepare('DELETE FROM tickets WHERE id=?').run(id);
  res.json({ ok: true });
});
app.get('/api/admin/payments', security.requireAdmin, (req, res) => {
  res.json({ payments: db.prepare(`SELECT p.*,u.username,u.email FROM payments p JOIN users u ON u.id=p.user_id ORDER BY
    CASE p.status WHEN 'manual_review' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, p.created_at DESC LIMIT 300`).all() });
});
app.get('/api/admin/payments/:id/proof', security.requireAdmin, (req, res) => {
  const payment = db.prepare('SELECT proof_path FROM payments WHERE id=?').get(req.params.id);
  if (!payment?.proof_path) return res.sendStatus(404);
  const file = path.join(uploadRoot, path.basename(payment.proof_path));
  if (!fs.existsSync(file)) return res.sendStatus(404);
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
  res.sendFile(file);
});
async function settlePayment(paymentId, source) {
  const reserve = db.transaction(() => {
    const payment = db.prepare('SELECT * FROM payments WHERE id=?').get(paymentId);
    if (!payment) throw Object.assign(new Error('Tagihan tidak ditemukan.'), { status: 404 });
    if (payment.status === 'paid') return null;
    if (payment.status === 'processing') throw Object.assign(new Error('Pembayaran sedang diproses.'), { status: 409 });
    if (!['pending', 'manual_review'].includes(payment.status)) throw Object.assign(new Error('Status tagihan tidak dapat diproses.'), { status: 409 });
    db.prepare("UPDATE payments SET status='processing' WHERE id=?").run(paymentId);
    return payment;
  });
  const payment = reserve();
  if (!payment) return false;
  let server = null;
  let limits = null;
  const payload = rewards.safeJson(payment.payload_json);
  const isPlanPayment = String(payment.kind || '').startsWith('plan:');
  const planKey = isPlanPayment ? payment.kind.slice(5) : (payment.kind === 'subscription' ? 'pro' : null);
  const product = payment.kind === 'subscription' || isPlanPayment ? null : catalog[payment.kind];
  let planApplied = null;
  try {
    if (payment.kind !== 'subscription' && !isPlanPayment && !product) throw Object.assign(new Error('Produk pembayaran tidak dikenal.'), { status: 400 });
    if (isPlanPayment && !plans.getPlan(planKey)) throw Object.assign(new Error('Paket untuk tagihan ini sudah tidak tersedia.'), { status: 400 });
    if (product && product.type !== 'slot') {
      server = await helpers.ownedPanelServer(payment.user_id, payload.serverId);
      if (product && !server) throw Object.assign(new Error('Server untuk upgrade tidak ditemukan.'), { status: 404 });
      if (product && server) {
        if (!server.panelServer) throw new ptero.PteroError('Server tidak tersedia di panel Pterodactyl.', 404);
        const current = server.panelServer;
        const currentLimits = current.limits || {};
        if (product.type === 'memory' && Number(currentLimits.memory ?? server.memory_mb) === 0) throw Object.assign(new Error('Server memakai RAM tanpa batas; perubahan batas perlu disetel admin.'), { status: 409 });
        if (product.type === 'disk' && Number(currentLimits.disk ?? server.disk_mb) === 0) throw Object.assign(new Error('Server memakai disk tanpa batas; perubahan batas perlu disetel admin.'), { status: 409 });
        if (product.type === 'cpu' && Number(currentLimits.cpu ?? server.cpu_percent) === 0) throw Object.assign(new Error('Server memakai CPU tanpa batas; perubahan batas perlu disetel admin.'), { status: 409 });
        limits = {
          allocation: current.allocation || current.allocation_id,
          memory: Math.max(0, Number(currentLimits.memory ?? server.memory_mb) + (product.type === 'memory' ? product.value : 0)),
          swap: Number(currentLimits.swap ?? config.ptero.swap),
          disk: Math.max(0, Number(currentLimits.disk ?? server.disk_mb) + (product.type === 'disk' ? product.value : 0)),
          io: Number(currentLimits.io || config.ptero.io),
          cpu: Math.max(0, Number(currentLimits.cpu ?? server.cpu_percent) + (product.type === 'cpu' ? product.value : 0)),
          feature_limits: current.feature_limits || config.ptero.featureLimits
        };
        await ptero.updateBuild(server.ptero_server_id, limits);
      }
    }
    const finalize = db.transaction(() => {
      const latest = db.prepare('SELECT status FROM payments WHERE id=?').get(payment.id);
      if (!latest || latest.status !== 'processing') throw Object.assign(new Error('Status tagihan berubah saat diproses.'), { status: 409 });
      if (isPlanPayment || payment.kind === 'subscription') {
        // Aktifkan/perpanjang/upgrade paket berbayar (mengisi plan_key/plan_started_at/plan_expires_at + riwayat + notifikasi).
        planApplied = plans.activatePlan({ userId: payment.user_id, planKey, paymentId: payment.id, note: `paid via ${source}` });
        // Kompatibilitas: pertahankan subscription_expires_at lama agar dashboard lama tetap mengenali langganan aktif.
        db.prepare('UPDATE users SET subscription_expires_at=? WHERE id=?').run(planApplied.expiresAt, payment.user_id);
      } else if (product.type === 'slot') {
        const user = db.prepare('SELECT extra_slots,subscription_expires_at,plan_key,plan_status,plan_expires_at FROM users WHERE id=?').get(payment.user_id);
        if (plans.slotQuota(user) >= config.maxServersPerUser) throw Object.assign(new Error('Batas maksimum slot tercapai sebelum pembayaran disetujui.'), { status: 409 });
        db.prepare('UPDATE users SET extra_slots=extra_slots+1 WHERE id=?').run(payment.user_id);
      } else {
        db.prepare('UPDATE servers SET memory_mb=?,disk_mb=?,cpu_percent=? WHERE id=? AND user_id=?')
          .run(limits.memory, limits.disk, limits.cpu, server.id, payment.user_id);
      }
      db.prepare("UPDATE payments SET status='paid',paid_at=CURRENT_TIMESTAMP WHERE id=?").run(payment.id);
      const description = (isPlanPayment || payment.kind === 'subscription')
        ? `Paket ${planApplied.plan.name} ${planApplied.action === 'renew' ? 'diperpanjang' : planApplied.action === 'upgrade' ? 'di-upgrade' : 'diaktifkan'} sampai ${new Date(planApplied.expiresAt).toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' })}.`
        : `${product.label} telah diterapkan.`;
      makeTicket(payment.user_id, `Pembayaran ${payment.id} disetujui`, `Pembayaran diterima (${source}). ${description}`, 'payment');
      rewards.notify(payment.user_id, 'payment', `Pembayaran ${payment.id} disetujui`, description, '#payments');
    });
    finalize();
    // Sinkronkan limit server milik user ke alokasi paket baru (di luar transaksi SQLite).
    if (planApplied) {
      try { await plans.applyPlanToServers(payment.user_id, { memoryMb: planApplied.plan.memoryMb, diskMb: planApplied.plan.diskMb, cpu: planApplied.plan.cpu }); }
      catch (error) { console.error('sync servers after plan payment failed:', error.message); }
    }
    return true;
  } catch (error) {
    const retryStatus = payment.proof_path ? 'manual_review' : 'pending';
    db.prepare("UPDATE payments SET status=? WHERE id=? AND status='processing'").run(retryStatus, payment.id);
    throw error;
  }
}
app.post('/api/admin/payments/:id/approve', security.requireAdmin, security.captchaRequired, asyncRoute(async (req, res) => {
  await settlePayment(req.params.id, `admin ${req.user.username}`);
  res.json({ ok: true });
}));
app.post('/api/admin/payments/:id/reject', security.requireAdmin, security.captchaRequired, (req, res) => {
  const result = db.prepare("UPDATE payments SET status='rejected' WHERE id=? AND status IN ('pending','manual_review')").run(req.params.id);
  if (!result.changes) return res.status(409).json({ error: 'Tagihan tidak ditemukan atau sudah diproses.' });
  res.json({ ok: true });
});

const restoreUpload = multer({
  dest: os.tmpdir(), limits: { fileSize: 100 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, callback) => callback(path.extname(file.originalname).toLowerCase() === '.sqlite' ? null : Object.assign(new Error('File restore harus berekstensi .sqlite.'), { status: 400 }), path.extname(file.originalname).toLowerCase() === '.sqlite')
});
app.post('/api/admin/restore', security.requireAdmin, security.captchaRequired, restoreUpload.single('backup'), asyncRoute(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Pilih file backup .sqlite.' });
  let source;
  try {
    source = require('./src/sqlite').openDatabase(req.file.path, { readonly: true, fileMustExist: true, timeout: 5000 });
    if (source.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('File SQLite tidak lolos pemeriksaan integritas.');
    const tableNames = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
    if (!tableNames.has('users') || !tableNames.has('servers')) throw new Error('Backup harus memiliki tabel users dan servers.');
    const columns = (table) => new Set(source.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
    const userCols = columns('users');
    const serverCols = columns('servers');
    for (const name of ['id', 'username', 'referral_code']) if (!userCols.has(name)) throw new Error(`Kolom users.${name} tidak ditemukan.`);
    for (const name of ['id', 'user_id', 'ptero_server_id', 'name']) if (!serverCols.has(name)) throw new Error(`Kolom servers.${name} tidak ditemukan.`);
    const users = source.prepare('SELECT * FROM users').all();
    const servers = source.prepare('SELECT * FROM servers').all();
    if (users.length > 50000 || servers.length > 100000) throw new Error('Backup melewati batas jumlah data yang didukung.');
    const optionalTables = ['attendance', 'coin_ledger', 'redemptions', 'tickets', 'ticket_messages', 'payments'];
    const restoredData = Object.fromEntries(optionalTables.map((table) => [table, tableNames.has(table) ? source.prepare(`SELECT * FROM ${table}`).all() : []]));
    if (Object.values(restoredData).some((rows) => rows.length > 500000)) throw new Error('Backup berisi riwayat data melebihi batas yang didukung.');
    const checked = [];
    for (const server of servers) {
      try { await ptero.getServer(server.ptero_server_id); checked.push({ server, missing: false }); }
      catch (error) {
        if (error.status === 404) checked.push({ server, missing: true });
        else throw error;
      }
    }
    const restore = db.transaction(() => {
      db.pragma('defer_foreign_keys = ON');
      const restoredUserIds = users.map((user) => Number(user.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
      for (const userId of restoredUserIds) {
        db.prepare('DELETE FROM server_reservations WHERE user_id=?').run(userId);
        db.prepare('DELETE FROM servers WHERE user_id=?').run(userId);
        db.prepare('DELETE FROM attendance WHERE user_id=?').run(userId);
        db.prepare('DELETE FROM coin_ledger WHERE user_id=?').run(userId);
        db.prepare('DELETE FROM redemptions WHERE user_id=?').run(userId);
        const oldTicketIds = db.prepare('SELECT id FROM tickets WHERE user_id=?').all(userId);
        for (const ticket of oldTicketIds) deleteTicketImages(ticket.id);
        db.prepare('DELETE FROM tickets WHERE user_id=?').run(userId);
        db.prepare('DELETE FROM payments WHERE user_id=?').run(userId);
      }
      db.prepare('DELETE FROM sessions WHERE sid != ?').run(req.sessionID);
      for (const user of users) {
        const restoredRole = user.id === req.user.id || config.adminEmails.includes(String(user.email || '').toLowerCase()) ? 'admin' : (user.role || 'user');
        const restoredStatus = user.id === req.user.id ? 'active' : (user.status || 'active');
        db.prepare(`INSERT INTO users(id,username,email,password_hash,role,status,discord_id,telegram_id,ptero_user_id,ptero_username,
          referral_code,referred_by,referral_rewarded,coins,extra_slots,subscription_expires_at,terms_hidden,terms_version,created_at)
          VALUES(@id,@username,@email,@password_hash,@role,@status,@discord_id,@telegram_id,@ptero_user_id,@ptero_username,
          @referral_code,@referred_by,@referral_rewarded,@coins,@extra_slots,@subscription_expires_at,@terms_hidden,@terms_version,@created_at)
          ON CONFLICT(id) DO UPDATE SET username=excluded.username,email=excluded.email,password_hash=excluded.password_hash,
          role=excluded.role,status=excluded.status,discord_id=excluded.discord_id,telegram_id=excluded.telegram_id,ptero_user_id=excluded.ptero_user_id,
          ptero_username=excluded.ptero_username,referral_code=excluded.referral_code,referred_by=excluded.referred_by,
          referral_rewarded=excluded.referral_rewarded,coins=excluded.coins,extra_slots=excluded.extra_slots,
          subscription_expires_at=excluded.subscription_expires_at,terms_hidden=excluded.terms_hidden,
          terms_version=excluded.terms_version,created_at=excluded.created_at`)
          .run({ email: null, password_hash: null, role: restoredRole, status: restoredStatus, discord_id: null, telegram_id: null, ptero_user_id: null, ptero_username: null,
            referred_by: null, referral_rewarded: 0, coins: 0, extra_slots: 0, subscription_expires_at: null, terms_hidden: 0,
            terms_version: null, created_at: new Date().toISOString(), ...user, role: restoredRole, status: restoredStatus });
      }
      for (const { server, missing } of checked) {
        const now = new Date();
        const missingSince = missing ? (server.missing_since || now.toISOString()) : null;
        const deleteAt = missing ? (server.missing_delete_at || new Date(now.getTime() + 3 * 86400000).toISOString()) : null;
        db.prepare(`INSERT INTO servers(id,user_id,ptero_server_id,identifier,name,egg_id,memory_mb,disk_mb,cpu_percent,status,missing_since,missing_delete_at,created_at)
          VALUES(@id,@user_id,@ptero_server_id,@identifier,@name,@egg_id,@memory_mb,@disk_mb,@cpu_percent,@status,@missing_since,@missing_delete_at,@created_at)
          ON CONFLICT(ptero_server_id) DO UPDATE SET user_id=excluded.user_id,identifier=excluded.identifier,name=excluded.name,
          egg_id=excluded.egg_id,memory_mb=excluded.memory_mb,disk_mb=excluded.disk_mb,cpu_percent=excluded.cpu_percent,
          status=excluded.status,missing_since=excluded.missing_since,missing_delete_at=excluded.missing_delete_at`)
          .run({ identifier: null, egg_id: null, memory_mb: 0, disk_mb: 0, cpu_percent: 0, status: 'unknown',
            missing_since: missingSince, missing_delete_at: deleteAt, created_at: new Date().toISOString(), ...server,
            status: missing ? 'missing_grace_period' : 'restored', missing_since: missingSince, missing_delete_at: deleteAt });
      }
      for (const row of restoredData.attendance) {
        db.prepare(`INSERT INTO attendance(user_id,last_claim_date,streak_day) VALUES(@user_id,@last_claim_date,@streak_day)
          ON CONFLICT(user_id) DO UPDATE SET last_claim_date=excluded.last_claim_date,streak_day=excluded.streak_day`)
          .run({ last_claim_date: null, streak_day: 0, ...row });
      }
      for (const row of restoredData.coin_ledger) {
        db.prepare('INSERT INTO coin_ledger(user_id,amount,reason,metadata_json,created_at) VALUES(@user_id,@amount,@reason,@metadata_json,@created_at)')
          .run({ metadata_json: null, created_at: new Date().toISOString(), ...row });
      }
      for (const row of restoredData.redemptions) {
        db.prepare(`INSERT INTO redemptions(id,user_id,server_id,item_key,cost,status,error,created_at,completed_at)
          VALUES(@id,@user_id,@server_id,@item_key,@cost,@status,@error,@created_at,@completed_at)
          ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id,server_id=excluded.server_id,item_key=excluded.item_key,
          cost=excluded.cost,status=excluded.status,error=excluded.error,created_at=excluded.created_at,completed_at=excluded.completed_at`)
          .run({ server_id: null, error: null, status: 'pending', created_at: new Date().toISOString(), completed_at: null, ...row });
      }
      const restoredTicketIds = new Map();
      for (const row of restoredData.tickets) {
        const result = db.prepare(`INSERT INTO tickets(user_id,subject,message,category,status,admin_reply,claimed_by,claimed_at,closed_at,created_at,updated_at)
          VALUES(@user_id,@subject,@message,@category,@status,@admin_reply,@claimed_by,@claimed_at,@closed_at,@created_at,@updated_at)`)
          .run({ category: 'support', status: 'open', admin_reply: null, claimed_by: null, claimed_at: null, closed_at: null,
            created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...row });
        restoredTicketIds.set(Number(row.id), Number(result.lastInsertRowid));
      }
      for (const row of restoredData.ticket_messages) {
        const ticketId = restoredTicketIds.get(Number(row.ticket_id));
        if (!ticketId) continue;
        const filename = row.attachment_path ? path.basename(row.attachment_path) : null;
        const attachmentExists = filename && fs.existsSync(path.join(ticketUploadDir, filename));
        db.prepare(`INSERT INTO ticket_messages(ticket_id,sender_id,sender_role,message,attachment_path,attachment_mime,created_at)
          VALUES(@ticket_id,@sender_id,@sender_role,@message,@attachment_path,@attachment_mime,@created_at)`)
          .run({ ...row, ticket_id: ticketId, attachment_path: attachmentExists ? filename : null,
            attachment_mime: attachmentExists ? row.attachment_mime : null, created_at: row.created_at || new Date().toISOString() });
      }
      const ensureRestoredLegacyMessages = db.prepare(`INSERT INTO ticket_messages(ticket_id,sender_id,sender_role,message,source_key,created_at)
        VALUES(?,?,?,?,?,?)`);
      for (const row of restoredData.tickets) {
        const ticketId = restoredTicketIds.get(Number(row.id));
        if (!ticketId || db.prepare('SELECT 1 FROM ticket_messages WHERE ticket_id=? LIMIT 1').get(ticketId)) continue;
        ensureRestoredLegacyMessages.run(ticketId, row.user_id, 'user', row.message || '', `restore-${ticketId}-user`, row.created_at || new Date().toISOString());
        if (row.admin_reply) ensureRestoredLegacyMessages.run(ticketId, null, 'admin', row.admin_reply, `restore-${ticketId}-admin`, row.updated_at || row.created_at || new Date().toISOString());
      }
      for (const row of restoredData.payments) {
        const proofExists = row.proof_path && fs.existsSync(path.join(uploadRoot, path.basename(row.proof_path)));
        const status = row.status === 'processing' ? (proofExists ? 'manual_review' : 'pending') : (!proofExists && row.status === 'manual_review' ? 'pending' : row.status);
        db.prepare(`INSERT INTO payments(id,user_id,kind,amount_idr,status,payload_json,proof_path,created_at,paid_at)
          VALUES(@id,@user_id,@kind,@amount_idr,@status,@payload_json,@proof_path,@created_at,@paid_at)
          ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id,kind=excluded.kind,amount_idr=excluded.amount_idr,status=excluded.status,
          payload_json=excluded.payload_json,proof_path=excluded.proof_path,created_at=excluded.created_at,paid_at=excluded.paid_at`)
          .run({ payload_json: null, proof_path: null, created_at: new Date().toISOString(), paid_at: null, ...row, status, proof_path: proofExists ? row.proof_path : null });
      }
      return { users: users.length, servers: servers.length, missing: checked.filter((entry) => entry.missing).length,
        ledger: restoredData.coin_ledger.length, tickets: restoredData.tickets.length, payments: restoredData.payments.length };
    });
    res.json({ ok: true, ...restore(), gracePeriodDays: 3 });
  } finally {
    if (source) source.close();
    fs.rmSync(req.file.path, { force: true });
  }
}));

app.get('/api/admin/backup', security.requireAdmin, asyncRoute(async (req, res) => {
  const file = path.join(os.tmpdir(), `zapplink-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.sqlite`);
  try {
    await db.backup(file);
    res.download(file, 'zapplink-backup.sqlite', () => fs.rmSync(file, { force: true }));
  } catch (error) { fs.rmSync(file, { force: true }); throw error; }
}));

async function telegramSend(method, fields, fileInfo = null) {
  if (!config.telegram.botToken) throw new Error('Bot Telegram belum dikonfigurasi.');
  const endpoint = `https://api.telegram.org/bot${config.telegram.botToken}/${method}`;
  let response;
  if (!fileInfo) {
    response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields), signal: AbortSignal.timeout(20000) });
  } else {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, String(value));
    const bytes = fs.readFileSync(fileInfo.path);
    form.set(fileInfo.field, new Blob([bytes], { type: 'application/vnd.sqlite3' }), fileInfo.filename);
    response = await fetch(endpoint, { method: 'POST', body: form, signal: AbortSignal.timeout(60000) });
  }
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.description || 'Telegram Bot API gagal.');
  return data;
}
async function sendBackupToTelegram() {
  if (!config.telegram.adminChatId || !config.telegram.botToken) return;
  const file = path.join(os.tmpdir(), `zapplink-backup-${Date.now()}.sqlite`);
  try {
    await db.backup(file);
    await telegramSend('sendDocument', { chat_id: config.telegram.adminChatId, caption: `Backup Zapplink • ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })}` }, { path: file, field: 'document', filename: 'zapplink-backup.sqlite' });
  } finally { fs.rmSync(file, { force: true }); }
}
app.post('/api/admin/backup/send', security.requireAdmin, asyncRoute(async (req, res) => {
  await sendBackupToTelegram();
  res.json({ ok: true });
}));

// ── Anti-farm: panel admin untuk inspeksi event, pembatasan, dan banding ──
app.get('/api/admin/antifarm', security.requireAdmin, (req, res) => {
  const events = db.prepare(`SELECT e.id,e.user_id,u.username,e.kind,e.action,e.reason,e.created_at FROM anti_farm_events e
    LEFT JOIN users u ON u.id=e.user_id ORDER BY e.id DESC LIMIT 200`).all();
  const restrictions = db.prepare(`SELECT r.id,r.user_id,u.username,u.email,r.scope,r.reason,r.expires_at,r.status,r.ticket_id,r.created_at,r.lifted_at
    FROM anti_farm_restrictions r JOIN users u ON u.id=r.user_id ORDER BY r.id DESC LIMIT 200`).all();
  const devices = db.prepare(`SELECT fingerprint_hash, COUNT(DISTINCT user_id) AS accounts, GROUP_CONCAT(DISTINCT user_id) AS user_ids, MAX(last_seen_at) AS last_seen
    FROM device_fingerprints GROUP BY fingerprint_hash HAVING accounts > 1 ORDER BY accounts DESC LIMIT 100`).all();
  const sharedIps = db.prepare(`SELECT ip_prefix, COUNT(DISTINCT user_id) AS accounts, MAX(date) AS last_seen
    FROM ip_registry GROUP BY ip_prefix, date HAVING accounts > 1 ORDER BY accounts DESC LIMIT 100`).all();
  res.json({ events, restrictions, devices, sharedIps, config: { enabled: config.antiFarm.enabled, maxClaimsPerIpPerDay: config.antiFarm.maxClaimsPerIpPerDay, maxAccountsPerIpPerDay: config.antiFarm.maxAccountsPerIpPerDay, maxAccountsPerDevicePerDay: config.antiFarm.maxAccountsPerDevicePerDay, sharedIpThreshold: config.antiFarm.sharedIpThreshold, restrictionMinutes: config.antiFarm.restrictionMinutes } });
});
app.post('/api/admin/antifarm/restrictions/:id/lift', security.requireAdmin, security.captchaRequired, (req, res) => {
  const updated = antifarm.liftRestriction(Number(req.params.id), req.user.id);
  if (!updated) return res.status(404).json({ error: 'Pembatasan tidak ditemukan.' });
  res.json({ ok: true, restriction: updated });
});
app.post('/api/admin/antifarm/restrictions/:id/approve', security.requireAdmin, security.captchaRequired, (req, res) => {
  const updated = antifarm.approveAppeal(Number(req.params.id), req.user.id);
  if (!updated) return res.status(404).json({ error: 'Pembatasan tidak ditemukan.' });
  res.json({ ok: true, restriction: updated });
});
app.post('/api/admin/antifarm/restrict', security.requireAdmin, security.captchaRequired, (req, res) => {
  const userId = Number(req.body?.userId);
  const scope = ['attendance', 'referral', 'register', 'all'].includes(req.body?.scope) ? req.body.scope : 'all';
  const reason = String(req.body?.reason || 'Peninjauan admin').slice(0, 200);
  const user = db.prepare('SELECT id FROM users WHERE id=?').get(userId);
  if (!user) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });
  const identity = antifarm.resolveIdentity(req);
  const restriction = antifarm.createRestrictionForUser({ userId: user.id, scope, reason, identity });
  res.status(201).json({ ok: true, restriction });
});

// ── Admin: konfirmasi manual event QRIS Hook yang belum cocok ──
app.get('/api/admin/payment-events', security.requireAdmin, (req, res) => {
  res.json({ events: db.prepare('SELECT id,event_id,payment_id,amount_idr,sender_name,source_app,matched,created_at FROM payment_events ORDER BY id DESC LIMIT 100').all() });
});
app.post('/api/admin/payment-events/:id/match', security.requireAdmin, security.captchaRequired, security.requireAuth, asyncRoute(async (req, res) => {
  const event = db.prepare('SELECT * FROM payment_events WHERE id=?').get(Number(req.params.id));
  if (!event) return res.status(404).json({ error: 'Event tidak ditemukan.' });
  const invoiceId = String(req.body?.invoiceId || '').trim();
  const payment = invoiceId ? db.prepare('SELECT * FROM payments WHERE id=?').get(invoiceId) : db.prepare("SELECT * FROM payments WHERE status='pending' AND amount_idr=? ORDER BY created_at ASC LIMIT 1").get(event.amount_idr);
  if (!payment) return res.status(404).json({ error: 'Tagihan pending tidak ditemukan untuk nominal ini.' });
  db.prepare('UPDATE payment_events SET payment_id=?,matched=1 WHERE id=?').run(payment.id, event.id);
  await settlePayment(payment.id, 'admin_qris_event');
  res.json({ ok: true, paymentId: payment.id });
}));

// ── Admin: kelola paket berbayar (nama, harga, durasi, slot, CPU/RAM/Disk, bebas iklan) ──
app.get('/api/admin/plans', security.requireAdmin, (req, res) => {
  res.json({ free: plans.freePlan(), plans: plans.listPlans({ includeInactive: true }), expiry: { downgrade: config.planExpiry.downgrade, warnDays: config.planExpiry.warnDays } });
});
app.put('/api/admin/plans/:key', security.requireAdmin, security.captchaRequired, (req, res) => {
  const key = String(req.params.key || '').toLowerCase();
  if (!/^[a-z0-9_-]{2,24}$/.test(key)) return res.status(400).json({ error: 'Key paket tidak valid.' });
  const current = plans.getPlan(key);
  if (!current) return res.status(404).json({ error: 'Paket tidak ditemukan.' });
  const body = req.body || {};
  const clean = {
    name: String(body.name ?? current.name).trim().slice(0, 40) || current.name,
    price_idr: Math.max(0, Math.trunc(Number(body.priceIdr ?? current.priceIdr))),
    duration_days: Math.max(1, Math.trunc(Number(body.durationDays ?? current.durationDays))),
    max_servers: Math.max(1, Math.trunc(Number(body.maxServers ?? current.maxServers))),
    cpu: Math.max(0, Math.trunc(Number(body.cpu ?? current.cpu))),
    memory_mb: Math.max(0, Math.trunc(Number(body.memoryMb ?? current.memoryMb))),
    disk_mb: Math.max(0, Math.trunc(Number(body.diskMb ?? current.diskMb))),
    ad_free: (body.adFree ?? current.adFree) ? 1 : 0,
    active: (body.active ?? current.active) ? 1 : 0
  };
  if ([clean.price_idr, clean.duration_days, clean.max_servers, clean.cpu, clean.memory_mb, clean.disk_mb].some((n) => !Number.isFinite(n))) return res.status(400).json({ error: 'Nilai paket tidak valid.' });
  db.prepare(`UPDATE plans SET name=?,price_idr=?,duration_days=?,max_servers=?,cpu=?,memory_mb=?,disk_mb=?,ad_free=?,active=?,updated_at=CURRENT_TIMESTAMP WHERE key=?`)
    .run(clean.name, clean.price_idr, clean.duration_days, clean.max_servers, clean.cpu, clean.memory_mb, clean.disk_mb, clean.ad_free, clean.active, key);
  res.json({ ok: true, plan: plans.getPlan(key) });
});
app.post('/api/admin/plans/:key/activate', security.requireAdmin, security.captchaRequired, asyncRoute(async (req, res) => {
  const user = db.prepare('SELECT id FROM users WHERE id=?').get(Number(req.body?.userId));
  if (!user) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });
  const plan = plans.getPlan(req.params.key);
  if (!plan) return res.status(404).json({ error: 'Paket tidak ditemukan.' });
  const result = plans.activatePlan({ userId: user.id, planKey: plan.key, note: `admin ${req.user.username}` });
  db.prepare('UPDATE users SET subscription_expires_at=? WHERE id=?').run(result.expiresAt, user.id);
  await plans.applyPlanToServers(user.id, { memoryMb: plan.memoryMb, diskMb: plan.diskMb, cpu: plan.cpu }).catch(() => null);
  res.json({ ok: true, ...result });
}));
app.post('/api/admin/plans/run-expiry', security.requireAdmin, security.captchaRequired, asyncRoute(async (req, res) => {
  const expired = plans.expireDuePlans();
  for (const user of expired) {
    db.prepare('UPDATE users SET subscription_expires_at=NULL WHERE id=?').run(user.id);
    if (config.planExpiry.downgrade) await plans.downgradeToFree(user.id).catch(() => null);
  }
  res.json({ ok: true, expired: expired.length, downgraded: config.planExpiry.downgrade ? expired.length : 0 });
}));
app.get('/api/admin/plan-history', security.requireAdmin, (req, res) => {
  res.json({ history: db.prepare(`SELECT h.*,u.username,u.email FROM plan_history h JOIN users u ON u.id=h.user_id ORDER BY h.id DESC LIMIT 200`).all() });
});

const expiryTimer = setInterval(() => {
  db.prepare("DELETE FROM servers WHERE status='missing_grace_period' AND missing_delete_at IS NOT NULL AND missing_delete_at <= ?").run(new Date().toISOString());
}, 60 * 60 * 1000);
expiryTimer.unref();

// Proses berkala: peringatan H-3 dan penurunan paket berbayar yang sudah expired.
const planTimer = setInterval(async () => {
  try { plans.warnExpiringPlans(); } catch (error) { console.error('plan warn failed:', error.message); }
  try {
    const expired = plans.expireDuePlans();
    for (const user of expired) {
      db.prepare('UPDATE users SET subscription_expires_at=NULL WHERE id=?').run(user.id);
      if (config.planExpiry.downgrade) await plans.downgradeToFree(user.id).catch((error) => console.error('downgrade failed:', error.message));
    }
  } catch (error) { console.error('plan expiry failed:', error.message); }
}, 15 * 60 * 1000);
planTimer.unref();
// Jalankan sekali saat startup agar user yang expired saat offline segera ditandai.
setTimeout(async () => {
  try {
    const expired = plans.expireDuePlans();
    for (const user of expired) {
      db.prepare('UPDATE users SET subscription_expires_at=NULL WHERE id=?').run(user.id);
      if (config.planExpiry.downgrade) await plans.downgradeToFree(user.id).catch(() => null);
    }
  } catch { /* ignore startup errors */ }
}, 1500).unref();

const antifarmCleanupTimer = setInterval(() => { try { antifarm.cleanupOld(); } catch (error) { console.error('antifarm cleanup failed:', error.message); } }, 6 * 60 * 60 * 1000);
antifarmCleanupTimer.unref();

if (config.telegram.botToken && config.telegram.adminChatId) {
  const backupTimer = setInterval(() => sendBackupToTelegram().catch((error) => console.error('Telegram backup failed:', error.message)), config.telegram.backupIntervalHours * 60 * 60 * 1000);
  backupTimer.unref();
}
if (config.discord.botToken) {
  const bot = new Client({ intents: [GatewayIntentBits.Guilds] });
  bot.once('ready', () => {
    bot.user.setPresence({ activities: [{ name: config.discord.statusText, type: ActivityType.Watching }], status: 'online' });
    console.log(`Discord status bot online as ${bot.user.tag}`);
  });
  bot.login(config.discord.botToken).catch((error) => console.error('Discord bot login failed:', error.message));
}

app.use(express.static(publicDir, { extensions: ['html'] }));
app.get('/admin', (req, res) => res.sendFile(path.join(publicDir, 'admin.html')));
const dashboardShell = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
  .replace('<body>', '<body class="dashboard-route dashboard-pending">')
  .replace('<main id="public-view">', '<main id="public-view" hidden>')
  .replace('<main id="dashboard-view" hidden></main>', '<main id="dashboard-view"><div class="dashboard-route-loading" role="status"><i class="fa-solid fa-circle-notch fa-spin"></i><span>Memuat dashboard…</span></div></main>');
app.get('/dashboard', (req, res) => res.type('html').send(dashboardShell));
app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint tidak ditemukan.' }));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof multer.MulterError) return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? `Ukuran file maksimal ${config.ptero.control.maxFileSizeMb} MB untuk Ruang Kontrol, 6 MB untuk gambar tiket, 4 MB untuk bukti pembayaran, dan 100 MB untuk backup.` : 'Unggahan file tidak valid.' });
  if (error.status) return apiError(res, error);
  console.error(error);
  return apiError(res, error);
});

const httpServer = http.createServer(app);
control.attachToServer(httpServer);
httpServer.listen(config.port, '0.0.0.0', () => console.log(`Free Hosting by Zapplink berjalan di port ${config.port}`));

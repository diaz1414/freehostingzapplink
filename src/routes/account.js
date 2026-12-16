const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const config = require('../config');
const security = require('../security');
const rewards = require('../services/rewards');
const avatarService = require('../services/avatar');
const antifarm = require('../services/antifarm');
const { asyncRoute, mePayload, cleanText } = require('./helpers');

const router = express.Router();

/* ───────────── Profil & Pengaturan lengkap ───────────── */

const THEMES = ['light', 'dark', 'system'];
const ACCENTS = ['green', 'orange', 'yellow', 'blue', 'rose'];
const DENSITIES = ['comfortable', 'compact'];
const LANGUAGES = ['id', 'en'];
const AVATAR_STYLES = ['character', 'discord', 'custom'];
const TIMEZONES = ['Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura', 'Asia/Singapore', 'UTC'];

router.get('/account/me', security.requireAuth, (req, res) => {
  res.json(mePayload(req.user.id));
});

router.patch('/account/profile', security.requireAuth, (req, res) => {
  rewards.profileRow(req.user.id);
  const body = req.body || {};
  const updates = {};
  const errors = [];
  if (body.display_name !== undefined) updates.display_name = cleanText(body.display_name, 48) || null;
  if (body.bio !== undefined) updates.bio = cleanText(body.bio, 280) || null;
  if (body.pronouns !== undefined) updates.pronouns = cleanText(body.pronouns, 32) || null;
  if (body.location !== undefined) updates.location = cleanText(body.location, 64) || null;
  if (body.company !== undefined) updates.company = cleanText(body.company, 64) || null;
  if (body.website !== undefined) {
    const raw = cleanText(body.website, 200);
    if (raw && !/^https?:\/\/[^\s]+$/i.test(raw)) errors.push('Situs web harus diawali http:// atau https://');
    updates.website = raw || null;
  }
  if (body.timezone !== undefined) updates.timezone = TIMEZONES.includes(body.timezone) ? body.timezone : 'Asia/Jakarta';
  if (body.language !== undefined) updates.language = LANGUAGES.includes(body.language) ? body.language : 'id';
  if (body.theme !== undefined) updates.theme = THEMES.includes(body.theme) ? body.theme : 'light';
  if (body.accent !== undefined) updates.accent = ACCENTS.includes(body.accent) ? body.accent : 'green';
  if (body.density !== undefined) updates.density = DENSITIES.includes(body.density) ? body.density : 'comfortable';
  if (body.reduce_motion !== undefined) updates.reduce_motion = body.reduce_motion ? 1 : 0;
  if (body.banner_color !== undefined) updates.banner_color = /^#[0-9a-f]{6}$/i.test(body.banner_color || '') ? body.banner_color : null;
  if (errors.length) return res.status(400).json({ error: errors[0] });
  updates.updated_at = new Date().toISOString();
  const keys = Object.keys(updates);
  if (keys.length) {
    db.prepare(`UPDATE user_profiles SET ${keys.map((key) => `${key}=@${key}`).join(',')} WHERE user_id=@user_id`)
      .run({ ...updates, user_id: req.user.id });
  }
  res.json({ ok: true, ...mePayload(req.user.id) });
});

/* ───────────── Avatar ───────────── */

router.post('/account/avatar/character', security.requireAuth, (req, res) => {
  rewards.profileRow(req.user.id);
  const seed = bodySeed(req.body?.seed) || avatarService.newSeed();
  db.prepare("UPDATE user_profiles SET avatar_style='character', avatar_seed=?, updated_at=? WHERE user_id=?")
    .run(seed, new Date().toISOString(), req.user.id);
  res.json({ ok: true, ...mePayload(req.user.id) });
});

router.post('/account/avatar/custom', security.requireAuth, (req, res) => {
  rewards.profileRow(req.user.id);
  const url = avatarService.sanitizeAvatarUrl(req.body?.url);
  if (url === null) return res.status(400).json({ error: 'URL foto profil harus diawali http:// atau https://.' });
  if (!url) return res.status(400).json({ error: 'Tempel URL foto profil.' });
  db.prepare("UPDATE user_profiles SET avatar_style='custom', avatar_url=?, updated_at=? WHERE user_id=?")
    .run(url, new Date().toISOString(), req.user.id);
  res.json({ ok: true, ...mePayload(req.user.id) });
});

function bodySeed(raw) {
  const seed = cleanText(raw, 48);
  return /^[a-zA-Z0-9_.-]+$/.test(seed) ? seed : '';
}

/** Sinkronisasi foto profil Discord langsung dari PP Discord berdasarkan ID Discord. */
router.post('/account/avatar/discord', security.requireAuth, security.actionLimiter, asyncRoute(async (req, res) => {
  rewards.profileRow(req.user.id);
  const discordId = cleanText(req.body?.discordId || req.user.discord_id, 24);
  if (!discordId) return res.status(400).json({ error: 'Masukkan ID Discord kamu (17–20 digit angka).' });
  const profile = await avatarService.lookupDiscordProfile(discordId);
  const avatarHash = profile.avatar || null;
  db.prepare(`UPDATE user_profiles SET avatar_style='discord', discord_user_id=?, discord_username=?, discord_avatar_hash=?,
    discord_synced_at=?, updated_at=? WHERE user_id=?`)
    .run(discordId, profile.username || null, avatarHash, new Date().toISOString(), new Date().toISOString(), req.user.id);
  if (profile.username) db.prepare('UPDATE users SET discord_id=COALESCE(discord_id, ?) WHERE id=?').run(discordId, req.user.id);
  const payload = mePayload(req.user.id);
  res.json({
    ok: true, ...payload,
    discord: { id: discordId, username: profile.username || null, avatarHash, avatarUrl: payload.user.avatar.url }
  });
}));

/** Endpoint proxy gambar avatar Discord (opsional: agar tidak kena hotlink/noscript). */
router.get('/avatar/discord/:id', asyncRoute(async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^\d{17,20}$/.test(id)) return res.status(400).send('ID tidak valid');
  const profile = await avatarService.lookupDiscordProfile(id).catch(() => null);
  if (!profile?.avatar) return res.redirect(`https://cdn.discordapp.com/embed/avatars/0.png`);
  res.redirect(avatarService.discordAvatarUrl(id, profile.avatar));
}));

/* ───────────── Preferensi notifikasi & privasi ───────────── */

const PREF_KEYS = [
  'email_attendance', 'email_payment', 'email_ticket', 'email_server_status', 'email_security', 'email_product',
  'inapp_tickets', 'inapp_payments', 'inapp_rewards',
  'public_profile', 'show_servers', 'show_coins', 'show_online'
];

router.patch('/account/preferences', security.requireAuth, (req, res) => {
  rewards.preferencesRow(req.user.id);
  const body = req.body || {};
  const updates = {};
  for (const key of PREF_KEYS) if (body[key] !== undefined) updates[key] = body[key] ? 1 : 0;
  updates.updated_at = new Date().toISOString();
  const keys = Object.keys(updates);
  if (keys.length) {
    db.prepare(`UPDATE user_preferences SET ${keys.map((key) => `${key}=@${key}`).join(',')} WHERE user_id=@user_id`)
      .run({ ...updates, user_id: req.user.id });
  }
  res.json({ ok: true, preferences: rewards.preferencesRow(req.user.id) });
});

router.get('/account/preferences', security.requireAuth, (req, res) => {
  res.json({ preferences: rewards.preferencesRow(req.user.id) });
});

/* ───────────── Profil publik ───────────── */

router.get('/profile/:username', asyncRoute(async (req, res) => {
  const username = cleanText(req.params.username, 24);
  const user = db.prepare('SELECT id,username,role,coins,extra_slots,subscription_expires_at,created_at FROM users WHERE username=? COLLATE NOCASE').get(username);
  if (!user) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });
  const profile = rewards.profileRow(user.id);
  const prefs = rewards.preferencesRow(user.id);
  if (!prefs.public_profile) return res.status(404).json({ error: 'Profil ini bersifat privat.' });
  const serverCount = db.prepare("SELECT COUNT(*) AS n FROM servers WHERE user_id=? AND status!='missing_grace_period'").get(user.id).n;
  res.json({
    user: {
      username: user.username, role: user.role,
      created_at: user.created_at,
      subscriptionActive: Boolean(user.subscription_expires_at && new Date(user.subscription_expires_at).getTime() > Date.now()),
      coins: prefs.show_coins ? user.coins : null,
      servers: prefs.show_servers ? serverCount : null,
      online: true
    },
    profile: {
      display_name: profile.display_name, bio: profile.bio, pronouns: profile.pronouns, location: profile.location,
      website: profile.website, company: profile.company, banner_color: profile.banner_color,
      discord_username: profile.discord_username
    },
    avatar: avatarService.resolveAvatar(profile, user)
  });
}));

/* ───────────── Keamanan akun ───────────── */

router.post('/account/password', security.requireAuth, security.actionLimiter, asyncRoute(async (req, res) => {
  const current = String(req.body?.currentPassword || '');
  const next = String(req.body?.newPassword || '');
  if (next.length < 10 || next.length > 128) return res.status(400).json({ error: 'Kata sandi baru harus 10–128 karakter.' });
  const row = db.prepare('SELECT password_hash FROM users WHERE id=?').get(req.user.id);
  if (row?.password_hash && !(await bcrypt.compare(current, row.password_hash))) return res.status(401).json({ error: 'Kata sandi saat ini tidak sesuai.' });
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(await bcrypt.hash(next, 12), req.user.id);
  // Cabut sesi lain, pertahankan sesi saat ini.
  db.prepare('DELETE FROM sessions WHERE sid != ?').run(req.sessionID);
  rewards.notify(req.user.id, 'security', 'Kata sandi diubah', 'Kata sandi akunmu baru saja diubah. Jika ini bukan kamu, segera hubungi admin.', null);
  res.json({ ok: true });
}));

router.post('/account/email', security.requireAuth, security.actionLimiter, security.captchaRequired, (req, res) => {
  const email = cleanText(req.body?.email, 190).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Alamat email belum valid.' });
  if (req.user.ptero_user_id && req.user.email) return res.status(409).json({ error: 'Email akun panel sudah dibuat dan tidak dapat diubah dari sini.' });
  const other = db.prepare('SELECT id FROM users WHERE email=? COLLATE NOCASE AND id!=?').get(email, req.user.id);
  if (other) return res.status(409).json({ error: 'Email sudah digunakan oleh akun lain.' });
  db.prepare('UPDATE users SET email=? WHERE id=?').run(email, req.user.id);
  res.json({ ok: true });
});

/** Daftar sesi/perangkat aktif milik user + cabut sesi lain. */
router.get('/account/sessions', security.requireAuth, (req, res) => {
  const rows = db.prepare('SELECT sid, sess, expire FROM sessions WHERE expire > ? ORDER BY expire DESC').all(Date.now());
  const sessions = [];
  for (const row of rows) {
    let sess;
    try { sess = JSON.parse(row.sess); } catch { continue; }
    if (sess?.userId !== req.user.id) continue;
    sessions.push({
      id: crypto.createHash('sha256').update(row.sid).digest('hex').slice(0, 12),
      current: row.sid === req.sessionID,
      expires: new Date(Number(row.expire)).toISOString(),
      device: sess.deviceInfo || null
    });
  }
  res.json({ sessions });
});

router.post('/account/sessions/revoke', security.requireAuth, (req, res) => {
  const rows = db.prepare('SELECT sid, sess FROM sessions WHERE expire > ?').all(Date.now());
  let revoked = 0;
  for (const row of rows) {
    if (row.sid === req.sessionID) continue;
    let sess;
    try { sess = JSON.parse(row.sess); } catch { continue; }
    if (sess?.userId === req.user.id) {
      db.prepare('DELETE FROM sessions WHERE sid=?').run(row.sid);
      revoked += 1;
    }
  }
  res.json({ ok: true, revoked });
});

/* ───────────── Notifikasi ───────────── */

router.get('/notifications', security.requireAuth, (req, res) => {
  const items = db.prepare('SELECT id,kind,title,body,link,read_at,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 40').all(req.user.id);
  const unread = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL').get(req.user.id).n;
  res.json({ notifications: items, unread });
});

router.post('/notifications/read', security.requireAuth, (req, res) => {
  const id = Number(req.body?.id);
  if (id) db.prepare("UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?").run(id, req.user.id);
  else db.prepare("UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE user_id=? AND read_at IS NULL").run(req.user.id);
  res.json({ ok: true });
});

router.delete('/notifications/:id', security.requireAuth, (req, res) => {
  db.prepare('DELETE FROM notifications WHERE id=? AND user_id=?').run(Number(req.params.id), req.user.id);
  res.json({ ok: true });
});

/* ───────────── Anti-farm (info pembatasan & banding) ───────────── */

router.get('/antifarm/status', security.requireAuth, (req, res) => {
  const identity = antifarm.resolveIdentity(req);
  res.json(antifarm.userSummary(req.user.id, identity));
});

router.post('/antifarm/appeal', security.requireAuth, security.actionLimiter, (req, res) => {
  const message = cleanText(req.body?.message, 1500);
  const restrictionId = Number(req.body?.restrictionId) || null;
  const ticketId = antifarm.createAppealTicket({ userId: req.user.id, restrictionId, message });
  res.status(201).json({ ok: true, ticketId });
});

/* ───────────── Akun panel ───────────── */

router.post('/account/credentials', security.requireAuth, security.captchaRequired, asyncRoute(async (req, res) => {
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

/* ───────────── Ekspor data akun ───────────── */

router.get('/account/export', security.requireAuth, (req, res) => {
  const data = rewards.dashboardData(req.user.id);
  res.setHeader('Content-Disposition', `attachment; filename="zapplink-${req.user.username}.json"`);
  res.json({
    exportedAt: new Date().toISOString(),
    user: { id: data.user.id, username: data.user.username, email: data.user.email, created_at: data.user.created_at, coins: data.user.coins, referral_code: data.user.referral_code },
    profile: data.user.profile,
    preferences: data.preferences,
    attendance: data.attendance,
    servers: data.servers,
    ledger: data.ledger,
    tickets: data.tickets,
    payments: data.payments
  });
});

module.exports = router;

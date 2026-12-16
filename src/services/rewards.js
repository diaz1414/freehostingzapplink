const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');

function localDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addCoins(userId, amount, reason, metadata = {}) {
  db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(amount, userId);
  db.prepare('INSERT INTO coin_ledger(user_id, amount, reason, metadata_json) VALUES(?,?,?,?)')
    .run(userId, amount, reason, JSON.stringify(metadata));
}

const completeReferral = db.transaction((newUserId) => {
  const invitee = db.prepare('SELECT id, referred_by, referral_rewarded FROM users WHERE id=?').get(newUserId);
  if (!invitee || !invitee.referred_by || invitee.referred_by === invitee.id || invitee.referral_rewarded) return false;
  const inviter = db.prepare('SELECT id FROM users WHERE id=?').get(invitee.referred_by);
  if (!inviter) return false;
  addCoins(inviter.id, 5, 'referral_inviter', { inviteeId: invitee.id });
  addCoins(invitee.id, 5, 'referral_invitee', { inviterId: inviter.id });
  db.prepare('UPDATE users SET referral_rewarded=1 WHERE id=?').run(invitee.id);
  return true;
});

function newReferralCode() { return crypto.randomBytes(5).toString('hex').toUpperCase(); }

function newUser({ username, email, passwordHash = null, discordId = null, telegramId = null, role = 'user' }) {
  let referralCode;
  do { referralCode = newReferralCode(); }
  while (db.prepare('SELECT 1 FROM users WHERE referral_code=?').get(referralCode));
  const result = db.prepare(`INSERT INTO users(username,email,password_hash,discord_id,telegram_id,role,referral_code)
    VALUES(?,?,?,?,?,?,?)`).run(username, email ?? null, passwordHash, discordId, telegramId, role, referralCode);
  const userId = result.lastInsertRowid;
  db.prepare('INSERT OR IGNORE INTO user_profiles(user_id, avatar_seed) VALUES(?,?)').run(userId, crypto.randomBytes(6).toString('hex'));
  db.prepare('INSERT OR IGNORE INTO user_preferences(user_id) VALUES(?)').run(userId);
  return db.prepare('SELECT * FROM users WHERE id=?').get(userId);
}

function createTicket(userId, subject, message, category = 'support') {
  const result = db.prepare('INSERT INTO tickets(user_id,subject,message,category) VALUES(?,?,?,?)')
    .run(userId, subject, message, category);
  return result.lastInsertRowid;
}

function claimAttendance(userId) {
  const today = localDate();
  const claim = db.transaction(() => {
    const user = db.prepare('SELECT coins FROM users WHERE id=?').get(userId);
    if (!user) throw new Error('Akun tidak ditemukan.');
    const attendance = db.prepare('SELECT * FROM attendance WHERE user_id=?').get(userId);
    if (attendance?.last_claim_date === today) throw new Error('Absensi hari ini sudah diklaim. Kembali besok.');
    const yesterday = new Date(`${today}T00:00:00+07:00`);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayLabel = localDate(yesterday);
    const streakDay = attendance?.last_claim_date === yesterdayLabel ? (attendance.streak_day % 7) + 1 : 1;
    const amount = Math.round(5 * (1 + 0.05 * (streakDay - 1)));
    db.prepare(`INSERT INTO attendance(user_id,last_claim_date,streak_day) VALUES(?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET last_claim_date=excluded.last_claim_date, streak_day=excluded.streak_day`)
      .run(userId, today, streakDay);
    addCoins(userId, amount, 'daily_attendance', { streakDay, base: 5, bonusPercent: (streakDay - 1) * 5, date: today });
    return { amount, streakDay, balance: db.prepare('SELECT coins FROM users WHERE id=?').get(userId).coins };
  });
  return claim();
}

function profileRow(userId) {
  db.prepare('INSERT OR IGNORE INTO user_profiles(user_id, avatar_seed) VALUES(?,?)').run(userId, crypto.randomBytes(6).toString('hex'));
  db.prepare('INSERT OR IGNORE INTO user_preferences(user_id) VALUES(?)').run(userId);
  return db.prepare('SELECT * FROM user_profiles WHERE user_id=?').get(userId);
}

function preferencesRow(userId) {
  db.prepare('INSERT OR IGNORE INTO user_preferences(user_id) VALUES(?)').run(userId);
  return db.prepare('SELECT * FROM user_preferences WHERE user_id=?').get(userId);
}

function dashboardData(userId) {
  const user = db.prepare(`SELECT id,username,email,role,status,coins,extra_slots,subscription_expires_at,referral_code,
    referral_rewarded,terms_hidden,terms_version,ptero_user_id,ptero_username,password_hash IS NOT NULL AS has_password,created_at,
    discord_id,telegram_id,plan_key,plan_started_at,plan_expires_at,plan_status FROM users WHERE id=?`).get(userId);
  const profile = profileRow(userId);
  const preferences = preferencesRow(userId);
  const attendance = db.prepare('SELECT last_claim_date,streak_day FROM attendance WHERE user_id=?').get(userId) || { last_claim_date: null, streak_day: 0 };
  const servers = db.prepare('SELECT * FROM servers WHERE user_id=? ORDER BY id DESC').all(userId);
  const ledger = db.prepare('SELECT amount,reason,metadata_json,created_at FROM coin_ledger WHERE user_id=? ORDER BY id DESC LIMIT 8').all(userId);
  const tickets = db.prepare('SELECT id,subject,message,category,status,admin_reply,created_at,updated_at FROM tickets WHERE user_id=? ORDER BY id DESC LIMIT 6').all(userId);
  const payments = db.prepare('SELECT id,kind,amount_idr,status,created_at,paid_at FROM payments WHERE user_id=? ORDER BY created_at DESC LIMIT 6').all(userId);
  const notifications = db.prepare('SELECT id,kind,title,body,link,read_at,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 15').all(userId);
  const unreadCount = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL').get(userId).n;
  const referralStats = db.prepare(`SELECT COUNT(*) AS total,COALESCE(SUM(referral_rewarded),0) AS rewarded
    FROM users WHERE referred_by=?`).get(userId);
  const subscriptionActive = Boolean(user.subscription_expires_at && new Date(user.subscription_expires_at).getTime() > Date.now());
  // Kuota mengikuti paket berbayar (slot paket + slot tambahan) atau Free (1 slot), lewat helper plans lazily.
  let quotaTotal = Math.min(config.maxServersPerUser, 1 + user.extra_slots + Number(subscriptionActive));
  try { quotaTotal = require('./plans').slotQuota(user); } catch { /* fallback */ }
  return {
    user: { ...user, subscriptionActive, profile },
    preferences,
    notifications,
    unreadCount,
    attendance,
    servers,
    ledger: ledger.map((row) => ({ ...row, metadata: safeJson(row.metadata_json) })),
    tickets,
    payments,
    referralStats,
    quota: { used: servers.filter((server) => server.status !== 'missing_grace_period').length, total: quotaTotal },
    referralLink: `${config.appUrl}/?ref=${encodeURIComponent(user.referral_code)}`
  };
}

function safeJson(raw) { try { return raw ? JSON.parse(raw) : {}; } catch { return {}; } }

function notify(userId, kind, title, body, link = null) {
  try {
    const preferences = preferencesRow(userId);
    if (kind === 'payment' && !preferences.inapp_payments) return;
    if (kind === 'ticket' && !preferences.inapp_tickets) return;
    if (kind === 'reward' && !preferences.inapp_rewards) return;
    db.prepare('INSERT INTO notifications(user_id,kind,title,body,link) VALUES(?,?,?,?,?)').run(userId, kind, title, body, link);
  } catch (error) { console.error('notify failed:', error.message); }
}

module.exports = { localDate, addCoins, completeReferral, newUser, createTicket, claimAttendance, dashboardData, safeJson, profileRow, preferencesRow, notify };

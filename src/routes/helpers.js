const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db');
const config = require('../config');
const security = require('../security');
const rewards = require('../services/rewards');
const avatarService = require('../services/avatar');

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function apiError(res, error) {
  const status = Number(error.status) || 500;
  const message = status >= 500 && !(error.name === 'PteroError')
    ? 'Terjadi kendala pada server. Coba kembali beberapa saat lagi.'
    : error.message;
  return res.status(status).json({ error: message });
}

function sanitizeUser(user) {
  return user ? { id: user.id, username: user.username, email: user.email, role: user.role } : null;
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

function localDate(value = new Date()) { return rewards.localDate(value); }

/** Bentuk user lengkap untuk API (profil, avatar, preferensi, limitasi anti-farm). */
function mePayload(userId) {
  const row = db.prepare(`SELECT id,username,email,role,status,coins,extra_slots,subscription_expires_at,referral_code,
    referral_rewarded,terms_hidden,terms_version,ptero_user_id,ptero_username,password_hash IS NOT NULL AS has_password,created_at,
    discord_id,telegram_id FROM users WHERE id=?`).get(userId);
  if (!row) return null;
  const profile = rewards.profileRow(userId);
  const preferences = rewards.preferencesRow(userId);
  const subscriptionActive = Boolean(row.subscription_expires_at && new Date(row.subscription_expires_at).getTime() > Date.now());
  const avatar = avatarService.resolveAvatar(profile, row);
  return {
    user: { ...row, subscriptionActive, profile, preferences, avatar }
  };
}

/** Ambil server milik user dengan validasi ketat user_id <-> server_id di SQLite. */
function ownedServer(userId, localServerId) {
  const server = db.prepare('SELECT * FROM servers WHERE id=? AND user_id=?').get(Number(localServerId), userId);
  if (!server) throw Object.assign(new Error('Server tidak ditemukan pada akun ini.'), { status: 404 });
  return server;
}

function cleanText(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

function isAdmin(user) { return user?.role === 'admin'; }

/** Pastikan folder upload ada dan kembalikan path absolut. */
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = {
  asyncRoute, apiError, sanitizeUser, referralId, uniqueUsername, localDate, mePayload,
  ownedServer, cleanText, isAdmin, ensureDir
};

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db');
const config = require('../config');
const security = require('../security');
const rewards = require('../services/rewards');
const avatarService = require('../services/avatar');
const plans = require('../services/plans');
const ptero = require('../services/ptero');
const { ensurePanelIdentity } = require('../services/panelIdentity');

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
    discord_id,telegram_id,plan_key,plan_started_at,plan_expires_at,plan_status FROM users WHERE id=?`).get(userId);
  if (!row) return null;
  const profile = rewards.profileRow(userId);
  const preferences = rewards.preferencesRow(userId);
  const quotaUsed = db.prepare("SELECT COUNT(*) AS n FROM servers WHERE user_id=? AND status != 'missing_grace_period'").get(userId).n;
  const quota = { used: Number(quotaUsed), total: plans.slotQuota(row) };
  const subscriptionActive = Boolean(row.subscription_expires_at && new Date(row.subscription_expires_at).getTime() > Date.now());
  const avatar = avatarService.resolveAvatar(profile, row);
  return {
    user: { ...row, subscriptionActive, profile, preferences, avatar }, preferences, quota
  };
}

/** Ambil server milik user dengan validasi ketat user_id <-> server_id di SQLite. */
function ownedServer(userId, localServerId) {
  const server = db.prepare('SELECT * FROM servers WHERE id=? AND user_id=?').get(Number(localServerId), userId);
  if (!server) throw Object.assign(new Error('Server tidak ditemukan pada akun ini.'), { status: 404 });
  return server;
}

/** Keep the local account-to-server link, then independently verify the owner/subuser on Pterodactyl. */
async function ownedPanelServer(userId, localServerId) {
  const server = ownedServer(userId, localServerId);
  if (['missing', 'missing_grace_period'].includes(server.status)) return server;

  const identity = await ensurePanelIdentity(userId);
  if (!identity) throw new ptero.PteroError('Tambahkan email akun terlebih dahulu agar bisa diverifikasi di panel Pterodactyl.', 400);
  const panelServer = await ptero.getServer(server.ptero_server_id);
  await ptero.assertServerAccess(panelServer, identity, {
    ownerId: config.ptero.serverOwnerId,
    identifier: server.identifier,
    repairSubuser: true
  });
  server.identifier = panelServer.identifier || server.identifier;
  server.panelServer = panelServer;
  if (server.identifier && server.identifier !== db.prepare('SELECT identifier FROM servers WHERE id=?').get(server.id)?.identifier) {
    db.prepare('UPDATE servers SET identifier=? WHERE id=? AND user_id=?').run(server.identifier, server.id, userId);
  }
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
  ownedServer, ownedPanelServer, ensurePanelIdentity, cleanText, isAdmin, ensureDir
};

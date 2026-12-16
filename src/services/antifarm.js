const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');
const rewards = require('./rewards');

const COOKIE_NAME = 'zapplink.device';

function hmac(value) {
  return crypto.createHmac('sha256', config.antiFarm.hashSecret).update(String(value || '')).digest('hex');
}

function normalizeIp(raw) {
  let ip = String(raw || '').trim();
  if (!ip) return '0.0.0.0';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  // Cloudflare / proxy list kadang berisi koma; ambil yang pertama.
  if (ip.includes(',')) ip = ip.split(',')[0].trim();
  return ip;
}

function isPrivateIp(ip) {
  if (!ip) return true;
  if (ip === '::1' || ip === '127.0.0.1' || ip === '0.0.0.0') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^(fc|fd|fe80)/i.test(ip)) return true;
  return false;
}

function ipPrefix(ip) {
  if (ip.includes(':')) return ip.split(':').slice(0, 3).join(':');
  return ip.split('.').slice(0, 3).join('.');
}

function hashIp(ip) { return hmac(`ip:${ip}`); }
function hashPrefix(prefix) { return hmac(`prefix:${prefix}`); }
function hashFingerprint(fingerprint) { return hmac(`device:${fingerprint}`); }

function todayJakarta() { return rewards.localDate(); }

function parseCookieHeader(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function verifyDeviceCookie(value) {
  if (!value || !value.includes('.')) return null;
  const [id, signature] = value.split('.');
  if (!/^[a-f0-9]{24,64}$/i.test(id)) return null;
  const expected = crypto.createHmac('sha256', config.antiFarm.hashSecret).update(id).digest('hex');
  if (signature.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  return id;
}

/**
 * Middleware: pastikan setiap pengunjung punya device cookie yang ditandatangani server.
 * Cookie ini httpOnly sehingga tidak bisa dibaca/dipalsukan dari JS, sementara frontend
 * juga menyimpan token di localStorage sebagai lapisan tambahan.
 */
function deviceMiddleware(req, res, next) {
  const cookies = parseCookieHeader(req.headers.cookie);
  let deviceId = verifyDeviceCookie(cookies[COOKIE_NAME]);
  if (!deviceId) {
    deviceId = crypto.randomBytes(24).toString('hex');
    const signature = crypto.createHmac('sha256', config.antiFarm.hashSecret).update(deviceId).digest('hex');
    const maxAge = 400 * 24 * 60 * 60 * 1000;
    const cookie = `${COOKIE_NAME}=${deviceId}.${signature}; Path=/; Max-Age=${Math.floor(maxAge / 1000)}; HttpOnly; SameSite=Lax${config.env === 'production' ? '; Secure' : ''}`;
    res.append('Set-Cookie', cookie);
  }
  req.deviceId = deviceId;
  next();
}

/**
 * Hitung identitas gabungan (device cookie + token localStorage + UA ringkas).
 * Semua di-hash di backend; nilai mentah tidak disimpan.
 */
function resolveIdentity(req) {
  const ip = normalizeIp(req.ip || req.socket?.remoteAddress);
  const clientToken = String(req.get('x-device-token') || req.body?.deviceToken || '').trim().slice(0, 128);
  const ua = String(req.get('user-agent') || '').slice(0, 300);
  const uaFamily = ua.replace(/[\d.]+/g, '').slice(0, 120);
  const deviceCookie = req.deviceId || '';
  // Fingerprint stabil: cookie (httpOnly) + token lokal (jika ada) + keluarga UA.
  // Jika localStorage dihapus, cookie tetap mengikat; jika cookie dihapus, token lokal mengikat.
  const fingerprintParts = [deviceCookie ? `c:${deviceCookie}` : '', clientToken ? `l:${clientToken}` : '', `u:${uaFamily}`].filter(Boolean).join('|');
  const fingerprintHash = hashFingerprint(fingerprintParts || `ip:${ip}`);
  const prefix = ipPrefix(ip);
  return {
    ip,
    isPrivate: isPrivateIp(ip),
    ipHash: hashIp(ip),
    ipPrefix: prefix,
    ipPrefixHash: hashPrefix(prefix),
    fingerprintHash,
    userAgent: ua.slice(0, 200)
  };
}

function trackDevice(userId, identity) {
  if (!userId) return;
  db.prepare(`INSERT INTO device_fingerprints(user_id, fingerprint_hash, ip_hash, ip_prefix, user_agent)
    VALUES(?,?,?,?,?)
    ON CONFLICT(user_id, fingerprint_hash) DO UPDATE SET
      ip_hash=excluded.ip_hash, ip_prefix=excluded.ip_prefix, user_agent=excluded.user_agent, last_seen_at=CURRENT_TIMESTAMP`)
    .run(userId, identity.fingerprintHash, identity.ipHash, identity.ipPrefix, identity.userAgent);
}

function logEvent({ userId = null, identity, kind, action, reason = null, metadata = {} }) {
  db.prepare(`INSERT INTO anti_farm_events(user_id, ip_hash, ip_prefix, fingerprint_hash, kind, action, reason, metadata_json)
    VALUES(?,?,?,?,?,?,?,?)`)
    .run(userId, identity?.ipHash || null, identity?.ipPrefix || null, identity?.fingerprintHash || null, kind, action, reason, JSON.stringify(metadata));
}

function activeRestriction(userId, scope) {
  return db.prepare(`SELECT * FROM anti_farm_restrictions
    WHERE user_id=? AND status='active' AND (scope=? OR scope='all')
      AND (expires_at IS NULL OR expires_at > ?)
    ORDER BY id DESC LIMIT 1`).get(userId, scope, new Date().toISOString()) || null;
}

function createRestriction({ userId, scope, reason, identity, ticketId = null }) {
  const expiresAt = new Date(Date.now() + config.antiFarm.restrictionMinutes * 60 * 1000).toISOString();
  const result = db.prepare(`INSERT INTO anti_farm_restrictions(user_id, scope, reason, ip_hash, fingerprint_hash, expires_at, ticket_id)
    VALUES(?,?,?,?,?,?,?)`)
    .run(userId, scope, reason, identity?.ipHash || null, identity?.fingerprintHash || null, expiresAt, ticketId);
  return db.prepare('SELECT * FROM anti_farm_restrictions WHERE id=?').get(result.lastInsertRowid);
}

function liftRestriction(id, adminId = null) {
  const restriction = db.prepare('SELECT * FROM anti_farm_restrictions WHERE id=?').get(id);
  if (!restriction) return null;
  db.prepare("UPDATE anti_farm_restrictions SET status='lifted', lifted_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
  if (adminId) logEvent({ userId: restriction.user_id, identity: null, kind: restriction.scope, action: 'lifted_by_admin', reason: `admin ${adminId}`, metadata: { restrictionId: id } });
  return db.prepare('SELECT * FROM anti_farm_restrictions WHERE id=?').get(id);
}

/**
 * Apakah IP ini terdeteksi sebagai IP bersama (CGNAT / Wi-Fi publik / warnet / kost)?
 * Jika ya, pembatasan berbasis IP dilonggarkan dan fokus ke device fingerprint,
 * sehingga pengguna asli di IP yang sama tidak ikut terblokir.
 */
function isSharedIp(identity) {
  if (identity.isPrivate) return false;
  const today = todayJakarta();
  const distinct = db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM ip_registry
    WHERE ip_prefix=? AND date=?`).get(identity.ipPrefixHash, today).n;
  if (distinct >= config.antiFarm.sharedIpThreshold) return true;
  const prefixEvents = db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM anti_farm_events
    WHERE ip_prefix=? AND created_at >= datetime('now','-1 day')`).get(identity.ipPrefix).n;
  return prefixEvents >= config.antiFarm.sharedIpThreshold;
}

function countIpToday(identity, kind) {
  return db.prepare(`SELECT COALESCE(SUM(count),0) AS total, COUNT(DISTINCT user_id) AS accounts
    FROM ip_registry WHERE ip_hash=? AND date=? AND kind=?`).get(identity.ipHash, todayJakarta(), kind);
}

function countPrefixToday(identity, kind) {
  return db.prepare(`SELECT COUNT(DISTINCT user_id) AS accounts FROM ip_registry
    WHERE ip_prefix=? AND date=? AND kind=?`).get(identity.ipPrefixHash, todayJakarta(), kind).accounts;
}

function countDeviceToday(identity, kind) {
  return db.prepare(`SELECT COUNT(DISTINCT user_id) AS accounts FROM ip_registry
    WHERE date=? AND kind=? AND user_id IN (
      SELECT user_id FROM device_fingerprints WHERE fingerprint_hash=?
    )`).get(todayJakarta(), kind, identity.fingerprintHash).accounts;
}

function registerIpUse({ userId, identity, kind }) {
  db.prepare(`INSERT INTO ip_registry(ip_hash, date, user_id, kind, count, ip_prefix)
    VALUES(?,?,?,?,1,?)
    ON CONFLICT(ip_hash, date, user_id, kind) DO UPDATE SET
      count=count+1, last_seen_at=CURRENT_TIMESTAMP, ip_prefix=excluded.ip_prefix`)
    .run(identity.ipHash, todayJakarta(), userId, kind, identity.ipPrefixHash);
}

/**
 * Cek & catat klaim (absensi / referral / registrasi).
 * Mengembalikan { allowed, code, reason, sharedIp, restriction }.
 * Catatan: fungsi ini TIDAK dipakai untuk pembelian/langganan berbayar.
 */
function checkAndRecord({ userId, identity, kind, scope = kind, record = true, metadata = {} }) {
  const cfg = config.antiFarm;
  if (!cfg.enabled) return { allowed: true, sharedIp: false };

  if (userId) trackDevice(userId, identity);

  const existing = userId ? activeRestriction(userId, scope) : null;
  if (existing) {
    logEvent({ userId, identity, kind, action: 'blocked', reason: `active_restriction:${existing.reason}`, metadata });
    return { allowed: false, code: 'ANTI_FARM_RESTRICTED', reason: `Klaim dibatasi sementara: ${existing.reason}`, sharedIp: false, restriction: existing };
  }

  const sharedIp = isSharedIp(identity);

  // Device yang sama dipakai banyak akun untuk klaim -> selalu diblokir.
  const deviceAccounts = countDeviceToday(identity, kind);
  if (deviceAccounts >= cfg.maxAccountsPerDevicePerDay && userId) {
    const otherOnDevice = db.prepare(`SELECT 1 FROM ip_registry WHERE date=? AND kind=? AND user_id!=? AND user_id IN (
      SELECT user_id FROM device_fingerprints WHERE fingerprint_hash=?) LIMIT 1`).get(todayJakarta(), kind, userId, identity.fingerprintHash);
    if (otherOnDevice) {
      const restriction = createRestriction({ userId, scope, reason: 'Perangkat ini sudah dipakai akun lain untuk klaim yang sama hari ini.', identity });
      logEvent({ userId, identity, kind, action: 'restricted', reason: 'device_reuse', metadata: { ...metadata, deviceAccounts } });
      return { allowed: false, code: 'ANTI_FARM_RESTRICTED', reason: 'Perangkat ini sudah dipakai akun lain untuk klaim hari ini. Gunakan tiket verifikasi bila ini keliru.', sharedIp, restriction };
    }
  }

  // Pembatasan berbasis IP hanya berlaku untuk IP non-bersama (bukan CGNAT/warnet/kost).
  if (!sharedIp) {
    const ipStats = countIpToday(identity, kind);
    const distinctAccountsOnIp = db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM ip_registry WHERE ip_hash=? AND date=? AND kind=? AND user_id!=?`)
      .get(identity.ipHash, todayJakarta(), kind, userId || 0).n;
    const overClaims = ipStats.total >= cfg.maxClaimsPerIpPerDay && !db.prepare(`SELECT 1 FROM ip_registry WHERE ip_hash=? AND date=? AND kind=? AND user_id=?`).get(identity.ipHash, todayJakarta(), kind, userId || 0);
    const overAccounts = distinctAccountsOnIp >= cfg.maxAccountsPerIpPerDay;
    if (overClaims || overAccounts) {
      const reason = overAccounts
        ? 'Terlalu banyak akun berbeda mengklaim dari IP yang sama hari ini.'
        : 'Batas klaim harian dari IP ini sudah tercapai.';
      if (userId) {
        const restriction = createRestriction({ userId, scope, reason, identity });
        logEvent({ userId, identity, kind, action: 'restricted', reason: overAccounts ? 'ip_multi_account' : 'ip_claim_limit', metadata: { ...metadata, ipStats, distinctAccountsOnIp } });
        return { allowed: false, code: 'ANTI_FARM_RESTRICTED', reason: `${reason} Buka tiket verifikasi bila kamu berada di jaringan bersama (warnet/kost/kantor).`, sharedIp, restriction };
      }
      logEvent({ userId: null, identity, kind, action: 'blocked', reason: 'ip_claim_limit_anonymous', metadata });
      return { allowed: false, code: 'ANTI_FARM_RESTRICTED', reason, sharedIp };
    }
  }

  if (record && userId) {
    registerIpUse({ userId, identity, kind });
    logEvent({ userId, identity, kind, action: 'allowed', reason: sharedIp ? 'shared_ip_device_scoped' : 'ok', metadata: { ...metadata, sharedIp } });
  }
  return { allowed: true, sharedIp };
}

/** Registrasi: batasi akun baru per IP per jam, tetapi longgarkan untuk IP bersama (CGNAT). */
function checkRegistration({ identity, userId = null }) {
  const cfg = config.antiFarm;
  if (!cfg.enabled) return { allowed: true, sharedIp: false };
  const sharedIp = isSharedIp(identity);
  if (sharedIp) return { allowed: true, sharedIp };
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const count = db.prepare(`SELECT COUNT(*) AS n FROM anti_farm_events WHERE ip_hash=? AND kind='register' AND action='allowed' AND created_at >= ?`)
    .get(identity.ipHash, since).n;
  if (count >= cfg.maxRegistrationsPerIpPerHour) {
    logEvent({ userId, identity, kind: 'register', action: 'blocked', reason: 'registration_rate' });
    return { allowed: false, code: 'ANTI_FARM_REGISTER_LIMIT', reason: 'Terlalu banyak pendaftaran dari IP ini dalam satu jam terakhir. Tunggu sebentar atau buka tiket bila berada di jaringan bersama.', sharedIp };
  }
  return { allowed: true, sharedIp };
}

function recordRegistration({ identity, userId }) {
  logEvent({ userId, identity, kind: 'register', action: 'allowed', reason: 'ok' });
}

/**
 * Referral: hadiah hanya diberikan bila akun baru tidak berbagi perangkat dengan pengundang
 * dan tidak melewati batas IP (kecuali IP bersama -> dinilai dari perangkat).
 */
function checkReferral({ inviterId, inviteeId, identity }) {
  const cfg = config.antiFarm;
  if (!cfg.enabled) return { allowed: true };
  trackDevice(inviteeId, identity);
  trackDevice(inviterId, identity);
  const sameDevice = db.prepare(`SELECT 1 FROM device_fingerprints a JOIN device_fingerprints b
    ON a.fingerprint_hash=b.fingerprint_hash WHERE a.user_id=? AND b.user_id=? LIMIT 1`).get(inviterId, inviteeId);
  if (sameDevice) {
    logEvent({ userId: inviteeId, identity, kind: 'referral', action: 'blocked', reason: 'same_device_as_inviter', metadata: { inviterId } });
    return { allowed: false, reason: 'Referral tidak dapat dihadiahkan karena perangkat yang sama dengan pengundang.' };
  }
  const check = checkAndRecord({ userId: inviteeId, identity, kind: 'referral', scope: 'referral', record: true, metadata: { inviterId } });
  if (!check.allowed) return { allowed: false, reason: check.reason };
  return { allowed: true };
}

/** Ringkasan untuk dashboard/tiket. */
function userSummary(userId, identity) {
  const restrictions = db.prepare(`SELECT id,scope,reason,expires_at,status,ticket_id,created_at FROM anti_farm_restrictions
    WHERE user_id=? ORDER BY id DESC LIMIT 5`).all(userId);
  const recent = db.prepare(`SELECT kind,action,reason,created_at FROM anti_farm_events WHERE user_id=? ORDER BY id DESC LIMIT 10`).all(userId);
  const active = restrictions.find((item) => item.status === 'active' && (!item.expires_at || item.expires_at > new Date().toISOString())) || null;
  return {
    enabled: config.antiFarm.enabled,
    sharedIp: identity ? isSharedIp(identity) : false,
    activeRestriction: active,
    restrictions,
    recent
  };
}

function createAppealTicket({ userId, restrictionId = null, message = '' }) {
  const restriction = restrictionId
    ? db.prepare('SELECT * FROM anti_farm_restrictions WHERE id=? AND user_id=?').get(restrictionId, userId)
    : activeRestriction(userId, 'attendance');
  const subject = 'Verifikasi pembatasan anti-farm';
  const body = [
    'Pengguna meminta verifikasi manual atas pembatasan klaim otomatis.',
    restriction ? `Pembatasan: ${restriction.scope} — ${restriction.reason}` : 'Tidak ada pembatasan aktif yang tercatat.',
    message ? `Pesan pengguna: ${String(message).slice(0, 1500)}` : ''
  ].filter(Boolean).join('\n');
  const ticketId = rewards.createTicket(userId, subject, body, 'verification');
  if (restriction) db.prepare("UPDATE anti_farm_restrictions SET status='appeal_pending', ticket_id=? WHERE id=?").run(ticketId, restriction.id);
  return ticketId;
}

/** Admin: setujui banding -> cabut pembatasan. */
function approveAppeal(restrictionId, adminId) {
  return liftRestriction(restrictionId, adminId);
}

function cleanupOld() {
  const cutoff = new Date(Date.now() - config.antiFarm.retentionDays * 86400000).toISOString();
  db.prepare('DELETE FROM ip_registry WHERE date < ?').run(rewards.localDate(new Date(Date.now() - config.antiFarm.retentionDays * 86400000)));
  db.prepare('DELETE FROM anti_farm_events WHERE created_at < ?').run(cutoff);
  db.prepare("UPDATE anti_farm_restrictions SET status='expired' WHERE status='active' AND expires_at IS NOT NULL AND expires_at <= ?").run(new Date().toISOString());
}

function createRestrictionForUser({ userId, scope, reason, identity }) {
  return createRestriction({ userId, scope, reason, identity });
}

module.exports = {
  COOKIE_NAME, deviceMiddleware, resolveIdentity, normalizeIp, isPrivateIp,
  checkAndRecord, checkRegistration, recordRegistration, checkReferral,
  userSummary, createAppealTicket, approveAppeal, liftRestriction, activeRestriction,
  createRestrictionForUser, logEvent, trackDevice, cleanupOld, isSharedIp
};

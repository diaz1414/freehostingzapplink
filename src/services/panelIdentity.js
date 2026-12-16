const db = require('../db');
const config = require('../config');
const ptero = require('./ptero');

const identityCache = new Map();
const IDENTITY_CACHE_MS = 60_000;

/** Resolve the account on the currently configured panel by email, repairing old IDs after a panel migration. */
async function ensurePanelIdentity(userId) {
  const user = db.prepare('SELECT id,username,email,ptero_user_id,ptero_username FROM users WHERE id=?').get(userId);
  if (!user) throw Object.assign(new Error('Akun aplikasi tidak ditemukan.'), { status: 404 });

  const email = String(user.email || '').trim().toLowerCase();
  if (!email) {
    if (user.ptero_user_id) return { id: Number(user.ptero_user_id), username: user.ptero_username, email: null, credentials: null };
    return null;
  }

  const cacheKey = `${config.ptero.url.toLowerCase()}|${email}`;
  const cached = identityCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    if (Number(user.ptero_user_id) !== cached.id || user.ptero_username !== cached.username) {
      db.prepare('UPDATE users SET ptero_user_id=?,ptero_username=? WHERE id=?').run(cached.id, cached.username, user.id);
    }
    return { ...cached, credentials: null };
  }

  const { user: panelUser, credentials } = await ptero.createPanelUser({ email, username: user.username });
  const id = Number(panelUser?.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ptero.PteroError('Panel tidak mengembalikan ID akun Pterodactyl yang valid.', 502);
  const username = String(panelUser.username || user.ptero_username || user.username);
  db.prepare('UPDATE users SET ptero_user_id=?,ptero_username=? WHERE id=?').run(id, username, user.id);

  const identity = { id, username, email, expiresAt: Date.now() + IDENTITY_CACHE_MS };
  identityCache.set(cacheKey, identity);
  return { ...identity, credentials };
}

module.exports = { ensurePanelIdentity };

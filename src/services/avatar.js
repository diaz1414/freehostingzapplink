const crypto = require('node:crypto');
const config = require('../config');

/**
 * Avatar default memakai karakter (bukan inisial). Discord langsung memakai PP Discord.
 * DiceBear menghasilkan SVG publik yang aman dimuat lewat <img> dan tidak butuh API key.
 */
function characterAvatarUrl(seed, style = config.avatar.characterStyle) {
  const safeSeed = encodeURIComponent(String(seed || 'zapplink').slice(0, 64));
  const safeStyle = String(style || 'adventurer-neutral').replace(/[^a-z0-9-]/gi, '');
  return `${config.avatar.characterBaseUrl}/${safeStyle}/svg?seed=${safeSeed}&radius=0&backgroundColor=b6e3f4,c0aede,d1d4f9,ffd5dc,ffdfbf`;
}

function discordAvatarUrl(userId, avatarHash) {
  if (!userId || !avatarHash) return null;
  const ext = String(avatarHash).startsWith('a_') ? 'gif' : 'png';
  return `https://cdn.discordapp.com/avatars/${encodeURIComponent(userId)}/${encodeURIComponent(avatarHash)}.${ext}?size=256`;
}

/**
 * Ambil profil publik Discord (username + hash avatar) berdasarkan snowflake ID.
 * 1) Coba API publik Lanyard (tanpa token). 2) Fallback ke endpoint deprecated Discord
 * (sering rate-limited) bila Lanyard tidak punya data. 3) Terakhir, pakai hash yang sudah tersimpan.
 */
async function lookupDiscordProfile(discordId) {
  const id = String(discordId || '').trim();
  if (!/^\d{17,20}$/.test(id)) throw Object.assign(new Error('ID Discord harus berupa 17–20 digit angka.'), { status: 400 });
  let user = null;
  try {
    const response = await fetch(`https://api.lanyard.rest/v1/users/${id}`, { signal: AbortSignal.timeout(6000), headers: { Accept: 'application/json' } });
    if (response.ok) {
      const data = await response.json();
      if (data?.success && data?.data?.discord_user) {
        const d = data.data.discord_user;
        user = { id: d.id, username: d.username, globalName: d.global_name || d.display_name || null, avatar: d.avatar || null };
      }
    }
  } catch { /* fallback di bawah */ }
  if (!user) {
    try {
      const response = await fetch(`https://discord.com/api/v10/users/${id}`, { signal: AbortSignal.timeout(6000), headers: { Accept: 'application/json' } });
      if (response.ok) {
        const d = await response.json();
        if (d?.id) user = { id: d.id, username: d.username, globalName: d.global_name || null, avatar: d.avatar || null };
      }
    } catch { /* biarkan gagal */ }
  }
  if (!user) throw Object.assign(new Error('Profil Discord tidak dapat diambil. Pastikan ID benar dan akun berbagi data via Lanyard, atau tempel URL foto profil langsung.'), { status: 404 });
  return user;
}

function newSeed() { return crypto.randomBytes(6).toString('hex'); }

/**
 * Bentuk data avatar yang siap dipakai frontend.
 * - avatar_style = 'discord' dan ada foto Discord -> pakai URL Discord.
 * - avatar_style = 'custom' dan avatar_url -> pakai URL kustom (divalidasi http/https).
 * - selain itu -> karakter otomatis (deterministik dari seed).
 */
function resolveAvatar(profile, user) {
  const discordId = profile?.discord_user_id || user?.discord_id || null;
  const discordHash = profile?.discord_avatar_hash || null;
  const style = profile?.avatar_style || 'character';
  if (style === 'discord') {
    if (discordHash && discordId) {
      return { url: discordAvatarUrl(discordId, discordHash), kind: 'discord', source: 'discord' };
    }
    if (discordId) {
      // ID Discord tersedia tetapi hash belum tersinkron: pakai endpoint redirect publik Discord.
      return { url: `https://cdn.discordapp.com/embed/avatars/0.png?discord=${encodeURIComponent(discordId)}`, kind: 'discord-pending', source: 'discord' };
    }
  }
  if (style === 'custom' && /^https?:\/\//i.test(profile?.avatar_url || '')) {
    return { url: profile.avatar_url, kind: 'custom', source: 'custom' };
  }
  const seed = profile?.avatar_seed || `user-${user?.id || 'guest'}`;
  return { url: characterAvatarUrl(seed), kind: 'character', source: 'character' };
}

function sanitizeAvatarUrl(value) {
  const url = String(value || '').trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url) || url.length > 500) return null;
  return url;
}

module.exports = { characterAvatarUrl, discordAvatarUrl, lookupDiscordProfile, newSeed, resolveAvatar, sanitizeAvatarUrl };

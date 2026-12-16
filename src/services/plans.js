const db = require('../db');
const config = require('../config');
const rewards = require('./rewards');
const ptero = require('./ptero');
const { ensurePanelIdentity } = require('./panelIdentity');

/**
 * Sistem paket & langganan berbayar.
 * - Paket default berasal dari config.plans (PAID_PLANS), di-seed ke tabel `plans` sekali.
 * - Admin dapat mengubah harga/nama/durasi/limit di tabel `plans` (endpoint /api/admin/plans).
 * - Status paket user disimpan di kolom users: plan_key, plan_started_at, plan_expires_at, plan_status.
 *   plan_key = 'free' | key paket berbayar; plan_status = 'none' | 'active' | 'expired'.
 */

function seedPlans() {
  const insert = db.prepare(`INSERT OR IGNORE INTO plans(key,name,price_idr,duration_days,max_servers,cpu,memory_mb,disk_mb,ad_free,sort_order,active)
    VALUES(?,?,?,?,?,?,?,?,?,?,1)`);
  const order = ['basic', 'pro', 'max'];
  config.plans.forEach((plan, index) => {
    if (!plan?.key) return;
    insert.run(
      String(plan.key).toLowerCase(), String(plan.name || plan.key),
      Math.max(0, Number(plan.priceIdr ?? plan.price_idr ?? 0)),
      Math.max(1, Number(plan.durationDays ?? plan.duration_days ?? 30)),
      Math.max(1, Number(plan.maxServers ?? plan.max_servers ?? 1)),
      Math.max(0, Number(plan.cpu ?? 100)),
      Math.max(0, Number(plan.memoryMb ?? plan.memory_mb ?? 1024)),
      Math.max(0, Number(plan.diskMb ?? plan.disk_mb ?? 2048)),
      plan.adFree === false ? 0 : 1,
      Number(plan.sortOrder ?? order.indexOf(String(plan.key).toLowerCase()) + 1)
    );
  });
}
seedPlans();

function rowToPlan(row) {
  if (!row) return null;
  return {
    key: row.key, name: row.name, priceIdr: row.price_idr, durationDays: row.duration_days,
    maxServers: row.max_servers, cpu: row.cpu, memoryMb: row.memory_mb, diskMb: row.disk_mb,
    adFree: Boolean(row.ad_free), sortOrder: row.sort_order, active: Boolean(row.active)
  };
}

function listPlans({ includeInactive = false } = {}) {
  const rows = db.prepare(`SELECT * FROM plans ${includeInactive ? '' : 'WHERE active=1'} ORDER BY sort_order ASC, price_idr ASC`).all();
  return rows.map(rowToPlan);
}

function getPlan(key) {
  if (!key) return null;
  return rowToPlan(db.prepare('SELECT * FROM plans WHERE key=?').get(String(key).toLowerCase()));
}

function freePlan() {
  return {
    key: 'free', name: 'Free', priceIdr: 0, durationDays: 0, maxServers: 1,
    cpu: config.ptero.cpu, memoryMb: config.ptero.memory, diskMb: config.ptero.disk, adFree: false, sortOrder: 0, active: true
  };
}

/** Paket efektif user: paket berbayar jika status active dan belum kedaluwarsa, selain itu Free. */
function effectivePlan(user) {
  const free = freePlan();
  if (!user || !user.plan_key || user.plan_key === 'free') return { ...free, isPaid: false, status: 'none', startedAt: null, expiresAt: null };
  const plan = getPlan(user.plan_key);
  const expiresMs = user.plan_expires_at ? new Date(user.plan_expires_at).getTime() : 0;
  const active = user.plan_status === 'active' && expiresMs > Date.now();
  if (!plan || !active) {
    const expired = Boolean(user.plan_key && user.plan_key !== 'free' && (user.plan_status === 'expired' || expiresMs <= Date.now()));
    return { ...free, key: 'free', isPaid: false, status: expired ? 'expired' : 'none', startedAt: user.plan_started_at || null, expiresAt: user.plan_expires_at || null, lastPlanKey: user.plan_key };
  }
  return { ...plan, isPaid: true, status: 'active', startedAt: user.plan_started_at, expiresAt: user.plan_expires_at };
}

/** Ringkasan paket untuk ditampilkan di dashboard (sisa hari, status, opsi renew/upgrade). */
function planSummary(user) {
  const effective = effectivePlan(user);
  const plans = listPlans();
  let daysLeft = null;
  if (effective.isPaid && effective.expiresAt) daysLeft = Math.max(0, Math.ceil((new Date(effective.expiresAt).getTime() - Date.now()) / 86400000));
  const expired = effective.status === 'expired';
  const nextTier = effective.isPaid ? plans.find((plan) => plan.priceIdr > effective.priceIdr) || null : null;
  return {
    key: effective.key, name: effective.name, isPaid: effective.isPaid, status: effective.status,
    startedAt: effective.startedAt || null, expiresAt: effective.expiresAt || null, daysLeft,
    expired, lastPlanKey: effective.lastPlanKey || null,
    adFree: effective.adFree, maxServers: effective.maxServers, cpu: effective.cpu, memoryMb: effective.memoryMb, diskMb: effective.diskMb,
    nextTier, plans
  };
}

function recordHistory({ userId, planKey, action, amountIdr = null, startedAt = null, expiresAt = null, note = null }) {
  db.prepare(`INSERT INTO plan_history(user_id,plan_key,action,amount_idr,started_at,expires_at,note) VALUES(?,?,?,?,?,?,?)`)
    .run(userId, planKey, action, amountIdr, startedAt, expiresAt, note);
}

/** Kuota slot berdasarkan paket (dipakai dashboard, deploy, dan pembelian). */
function slotQuota(user) {
  const effective = effectivePlan(user);
  const base = effective.isPaid ? effective.maxServers : 1;
  return Math.min(config.maxServersPerUser, base + Number(user.extra_slots || 0));
}

/**
 * Aktifkan / perpanjang / upgrade paket untuk user.
 * - Renew paket yang sama: masa aktif diperpanjang dari tanggal expired (atau sekarang bila masih aktif).
 * - Upgrade ke tier lebih tinggi: mulai sekarang, durasi tier baru, dan limit server disinkronkan.
 */
function activatePlan({ userId, planKey, paymentId = null, note = null }) {
  const plan = getPlan(planKey);
  if (!plan) throw Object.assign(new Error('Paket tidak ditemukan.'), { status: 404 });
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
  if (!user) throw Object.assign(new Error('Pengguna tidak ditemukan.'), { status: 404 });
  const now = Date.now();
  const current = effectivePlan(user);
  const isUpgrade = current.isPaid && plan.priceIdr > current.priceIdr;
  const isRenewSame = current.isPaid && current.key === plan.key;
  let startMs = now;
  if (isRenewSame && user.plan_expires_at) startMs = Math.max(now, new Date(user.plan_expires_at).getTime());
  // Upgrade dari tier lebih rendah yang masih aktif: sisa hari tidak diuangkan, mulai baru dari sekarang.
  const startedAt = new Date(startMs).toISOString();
  const expiresAt = new Date(startMs + plan.durationDays * 86400000).toISOString();
  const action = isRenewSame ? 'renew' : current.isPaid ? (isUpgrade ? 'upgrade' : 'change') : 'activate';
  db.prepare(`UPDATE users SET plan_key=?, plan_started_at=?, plan_expires_at=?, plan_status='active' WHERE id=?`)
    .run(plan.key, startedAt, expiresAt, userId);
  recordHistory({ userId, planKey: plan.key, action, amountIdr: plan.priceIdr, startedAt, expiresAt, note: note || (paymentId ? `payment:${paymentId}` : null) });
  rewards.notify(userId, 'payment', `Paket ${plan.name} ${action === 'renew' ? 'diperpanjang' : action === 'upgrade' ? 'di-upgrade' : 'aktif'}`,
    `Paket ${plan.name} berlaku sampai ${new Date(expiresAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })}. ${plan.maxServers} slot deploy · ${plan.memoryMb} MB RAM · ${plan.cpu}% CPU · ${Math.round(plan.diskMb / 1024)} GB disk.`, '#payments');
  return { plan, startedAt, expiresAt, action };
}

/** Proses user yang paketnya sudah lewat masa aktif: tandai expired + catat riwayat + notifikasi. */
function expireDuePlans() {
  const now = new Date().toISOString();
  const due = db.prepare(`SELECT * FROM users WHERE plan_key!='free' AND plan_status='active' AND plan_expires_at IS NOT NULL AND plan_expires_at <= ?`).all(now);
  const expired = [];
  for (const user of due) {
    db.prepare("UPDATE users SET plan_status='expired' WHERE id=?").run(user.id);
    recordHistory({ userId: user.id, planKey: user.plan_key, action: 'expired', startedAt: user.plan_started_at, expiresAt: user.plan_expires_at, note: 'Masa aktif berakhir' });
    rewards.notify(user.id, 'payment', 'Paket berbayar berakhir', `Masa aktif paket ${user.plan_key} telah berakhir. Akun kembali ke paket Free. Perpanjang paket kapan saja dari dashboard untuk mengaktifkan kembali.`, '#payments');
    expired.push(user);
  }
  return expired;
}

/** Kirim notifikasi peringatan sebelum expired (sekali per sisa hari). */
function warnExpiringPlans() {
  const days = config.planExpiry.warnDays;
  const now = Date.now();
  const soon = db.prepare(`SELECT * FROM users WHERE plan_key!='free' AND plan_status='active' AND plan_expires_at IS NOT NULL AND plan_expires_at > ? AND plan_expires_at <= ?`)
    .all(new Date(now).toISOString(), new Date(now + days * 86400000).toISOString());
  for (const user of soon) {
    const daysLeft = Math.max(1, Math.ceil((new Date(user.plan_expires_at).getTime() - now) / 86400000));
    const marker = `plan_warn:${user.plan_key}:${String(user.plan_expires_at).slice(0, 10)}`;
    const already = db.prepare("SELECT 1 FROM plan_history WHERE user_id=? AND action='warn' AND note=?").get(user.id, marker);
    if (already) continue;
    recordHistory({ userId: user.id, planKey: user.plan_key, action: 'warn', expiresAt: user.plan_expires_at, note: marker });
    rewards.notify(user.id, 'payment', 'Paket hampir berakhir', `Paket ${user.plan_key} akan berakhir dalam ${daysLeft} hari (${new Date(user.plan_expires_at).toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' })}). Perpanjang agar tidak kembali ke Free.`, '#payments');
  }
}

/** Sinkronkan limit seluruh server milik user ke alokasi paket berbayar (naik saat upgrade/aktif, turun saat expired). */
async function applyPlanToServers(userId, allocation) {
  if (!ptero.configured()) return { updated: 0, skipped: 'panel_not_configured' };
  const identity = await ensurePanelIdentity(userId);
  if (!identity) return { updated: 0, skipped: 'panel_identity_missing' };
  const servers = db.prepare("SELECT * FROM servers WHERE user_id=? AND status NOT IN ('missing','missing_grace_period')").all(userId);
  const results = [];
  for (const server of servers) {
    try {
      const panelServer = await ptero.getServer(server.ptero_server_id);
      await ptero.assertServerAccess(panelServer, identity, {
        ownerId: config.ptero.serverOwnerId,
        identifier: server.identifier,
        repairSubuser: true
      });
      const applied = await ptero.syncServerLimitsToPlan(server, allocation, panelServer);
      if (!applied) continue;
      db.prepare('UPDATE servers SET memory_mb=?, disk_mb=?, cpu_percent=? WHERE id=?').run(applied.memory, applied.disk, applied.cpu, server.id);
      results.push({ serverId: server.id, ...applied });
    } catch (error) {
      console.error(`sync plan server ${server.id} failed:`, error.message);
      results.push({ serverId: server.id, error: error.message });
    }
  }
  return { updated: results.length, results };
}

/** Turunkan batas seluruh server user ke batas paket Free (dipanggil saat paket expired). */
async function downgradeToFree(userId) {
  return applyPlanToServers(userId, { memoryMb: config.ptero.memory, diskMb: config.ptero.disk, cpu: config.ptero.cpu });
}

module.exports = {
  seedPlans, listPlans, getPlan, freePlan, effectivePlan, planSummary, recordHistory, slotQuota,
  activatePlan, expireDuePlans, warnExpiringPlans, applyPlanToServers, downgradeToFree
};

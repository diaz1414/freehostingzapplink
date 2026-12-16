const crypto = require('node:crypto');
const config = require('../config');

/**
 * Integrasi WijayaPay (gateway pembayaran utama) — https://docs.wijayapay.com/
 *
 * - Create Payment : POST https://gateway.wijayapay.com/api/transaction/create
 * - Check Status   : POST https://gateway.wijayapay.com/api/get-status
 * - Webhook        : POST ke callback_url dengan JSON { status, data: { ref_id, ... } }
 * - Signature      : MD5(code_merchant + api_key + ref_id) dikirim di header X-Signature
 *                    (dipakai saat create, dan dikirim WijayaPay pada setiap webhook untuk diverifikasi).
 *
 * Semua kredensial (api_key) hanya diproses di backend.
 */

function cfg() { return config.payment.wijayapay; }

/**
 * Daftar channel WijayaPay yang DIIZINKAN (semua channel dari dokumen, KECUALI Retail).
 * Retail (ALFAMART, INDOMARET) sengaja TIDAK dipakai sesuai permintaan.
 * Referensi: https://docs.wijayapay.com/ → Payment Methods
 */
const PAYMENT_CHANNELS = [
  // E-Wallet
  { code: 'gopay', label: 'GoPay', category: 'E-Wallet', icon: 'fa-wallet' },
  { code: 'ovo', label: 'OVO', category: 'E-Wallet', icon: 'fa-wallet' },
  { code: 'dana', label: 'DANA', category: 'E-Wallet', icon: 'fa-wallet' },
  { code: 'shopeepay', label: 'ShopeePay', category: 'E-Wallet', icon: 'fa-wallet' },
  { code: 'linkaja', label: 'LinkAja', category: 'E-Wallet', icon: 'fa-wallet' },
  // QRIS
  { code: 'QRIS', label: 'QRIS', category: 'QRIS', icon: 'fa-qrcode' },
  // Virtual Account
  { code: 'BRIVA', label: 'BRI Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'BCAVA', label: 'BCA Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'BNIVA', label: 'BNI Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'BSIVA', label: 'BSI Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'MANDIRIVA', label: 'Mandiri Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'PERMATAVA', label: 'Permata Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'MAYBANKVA', label: 'Maybank Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'MUAMALATVA', label: 'Muamalat Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'CIMBVA', label: 'CIMB Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'DANAMONVA', label: 'Danamon Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'BANKNEOVA', label: 'BNC Virtual Account (NEO)', category: 'Virtual Account', icon: 'fa-building-columns' },
  { code: 'OCBCVA', label: 'OCBC Virtual Account', category: 'Virtual Account', icon: 'fa-building-columns' }
];
// Retail yang dilarang (tidak pernah dipakai).
const BLOCKED_PAYMENT_CODES = ['ALFAMART', 'INDOMARET', 'RETAIL'];
const ALLOWED_PAYMENT_CODES = PAYMENT_CHANNELS.map((channel) => channel.code);

/** Normalisasi kode channel ke bentuk resmi di daftar; fallback ke QRIS bila tidak dikenal/dilarang. */
function normalizePaymentCode(code) {
  const raw = String(code || '').trim();
  if (!raw) return 'QRIS';
  const upper = raw.toUpperCase();
  if (BLOCKED_PAYMENT_CODES.includes(upper)) return null;
  const match = ALLOWED_PAYMENT_CODES.find((allowed) => allowed.toLowerCase() === raw.toLowerCase());
  return match || null;
}

/** Channel default (dari env WIJAYAPAY_CODE_PAYMENT). */
function paymentCode() {
  return normalizePaymentCode(cfg().codePayment) || 'QRIS';
}

/** Daftar channel publik untuk UI (tanpa data sensitif). */
function listChannels() {
  return PAYMENT_CHANNELS.map((channel) => ({ code: channel.code, label: channel.label, category: channel.category, icon: channel.icon }));
}

function configured() {
  const c = cfg();
  return Boolean(c.enabled && c.codeMerchant && c.apiKey);
}

function signature(refId) {
  const c = cfg();
  return crypto.createHash('md5').update(`${c.codeMerchant}${c.apiKey}${refId}`).digest('hex');
}

function verifySignature(supplied, refId) {
  const expected = signature(refId);
  const left = Buffer.from(String(supplied || '').toLowerCase());
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** Format expired_at sesuai dokumentasi: YYYY-MM-DD HH:mm:ss (waktu Asia/Jakarta). */
function formatExpiredAt(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(date);
  const v = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${v.year}-${v.month}-${v.day} ${v.hour === '24' ? '00' : v.hour}:${v.minute}:${v.second}`;
}

async function requestJson(url, init) {
  const c = cfg();
  let response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(c.timeout) });
  } catch (error) {
    const wrapped = new Error(error.name === 'TimeoutError' ? 'Gateway pembayaran tidak merespons tepat waktu.' : 'Tidak dapat terhubung ke gateway pembayaran.');
    wrapped.status = 502;
    wrapped.code = 'GATEWAY_UNREACHABLE';
    throw wrapped;
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { ok: response.ok, status: response.status, data };
}

/**
 * Buat transaksi pembayaran (QRIS dinamis resmi dari WijayaPay).
 * Mengembalikan data transaksi: { ref_id, trx_reference, qr_string, qr_image, expired, total_bayar, total_fee, tutorial_pembayaran, ... }
 */
async function createPayment({ refId, nominal, callbackUrl, expiryMinutes, paymentMethod }) {
  if (!configured()) throw Object.assign(new Error('WijayaPay belum dikonfigurasi.'), { status: 503 });
  const c = cfg();
  const channelCode = paymentMethod !== undefined && paymentMethod !== null && String(paymentMethod).trim() !== ''
    ? normalizePaymentCode(paymentMethod)
    : paymentCode();
  if (!channelCode) {
    throw Object.assign(new Error('Metode pembayaran tidak tersedia (channel retail tidak didukung).'), { status: 400, code: 'PAYMENT_METHOD_UNSUPPORTED' });
  }
  const now = Date.now();
  const minutes = Number(expiryMinutes ?? c.expiryMinutes) || 0;
  const expiredAt = minutes > 0 ? formatExpiredAt(new Date(now + minutes * 60 * 1000)) : undefined;
  const payload = {
    code_merchant: c.codeMerchant,
    api_key: c.apiKey,
    ref_id: refId,
    code_payment: channelCode,
    nominal: Math.round(Number(nominal)),
    callback_url: callbackUrl || c.callbackUrl || `${config.appUrl}/api/webhooks/wijayapay`,
    ...(expiredAt ? { expired_at: expiredAt } : {}),
    ...(c.merchantId && c.storeId ? { merchant_id: c.merchantId, store_id: c.storeId } : {})
  };
  const headers = { Accept: 'application/json', 'X-Signature': signature(refId) };

  // Dokumentasi menampilkan contoh JSON sekaligus cURL form-urlencoded; coba JSON dulu, fallback form.
  let result = await requestJson(`${c.baseUrl}/api/transaction/create`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  if (!result.ok && [400, 415, 422].includes(result.status)) {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(payload)) if (value !== undefined && value !== null) form.set(key, String(value));
    result = await requestJson(`${c.baseUrl}/api/transaction/create`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString()
    });
  }
  if (!result.ok || result.data?.success === false || !result.data?.data) {
    const message = result.data?.message || result.data?.error || `Gateway pembayaran menolak permintaan (${result.status}).`;
    throw Object.assign(new Error(message), { status: 502, code: 'GATEWAY_REJECTED', body: result.data });
  }
  const data = result.data.data;
  // Pastikan transaksi yang dibuat bukan channel retail (ALFAMART/INDOMARET) yang dilarang.
  const methodText = String(data.payment_method || data.payment_name || data.code_payment || '').toUpperCase();
  if (methodText && BLOCKED_PAYMENT_CODES.some((blocked) => methodText.includes(blocked))) {
    throw Object.assign(new Error('Gateway mengembalikan channel retail yang tidak didukung; transaksi dibatalkan.'), { status: 502, code: 'GATEWAY_BLOCKED_CHANNEL' });
  }
  return data;
}

/** Cek status pembayaran berdasarkan ref_id. Mengembalikan { status, data }. */
async function getStatus(refId) {
  if (!configured()) throw Object.assign(new Error('WijayaPay belum dikonfigurasi.'), { status: 503 });
  const c = cfg();
  const result = await requestJson(`${c.baseUrl}/api/get-status`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ code_merchant: c.codeMerchant, api_key: c.apiKey, ref_id: refId })
  });
  if (!result.ok) {
    throw Object.assign(new Error(result.data?.message || `Gagal memeriksa status pembayaran (${result.status}).`), { status: 502, code: 'GATEWAY_STATUS_FAILED' });
  }
  return { status: result.data?.status_pembayaran || result.data?.status || 'pending', data: result.data?.data || null };
}

module.exports = { configured, signature, verifySignature, formatExpiredAt, createPayment, getStatus, listChannels, normalizePaymentCode, PAYMENT_CHANNELS };

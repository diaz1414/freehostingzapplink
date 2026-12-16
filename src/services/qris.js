const QRCode = require('qrcode');
const { toDynamicQRIS, parseQRIS, validateQRIS, QRISError } = require('qrisnamis');
const config = require('../config');

function staticPayload() {
  return config.payment.staticPayload || '';
}

function parseFee(raw) {
  const text = String(raw || '').trim();
  if (!text) return undefined;
  const [type, value] = text.split(':');
  if (type === 'prompt') return { type: 'prompt' };
  if (type === 'fixed' || type === 'percent') {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount <= 0) return undefined;
    return { type, value: amount };
  }
  return undefined;
}

/**
 * Buat payload QRIS dinamis dari payload statis + nominal.
 * Memakai library qrisnamis (statis → dinamis, CRC dihitung ulang).
 */
function buildDynamicPayload({ amount, referenceId, staticQris }) {
  const base = staticQris || staticPayload();
  if (!base) {
    const error = new Error('QRIS_STATIC_PAYLOAD belum dikonfigurasi.');
    error.status = 503;
    throw error;
  }
  const fee = parseFee(config.qrisnamis.fee);
  try {
    return toDynamicQRIS(base, {
      amount,
      referenceId: referenceId ? String(referenceId).slice(0, 25) : undefined,
      ...(fee ? { fee } : {})
    });
  } catch (error) {
    if (error instanceof QRISError) {
      const mapped = new Error(`QRIS dinamis gagal dibuat (${error.code}): ${error.message}`);
      mapped.status = 400;
      throw mapped;
    }
    throw error;
  }
}

async function renderQrDataUrl(payload) {
  return QRCode.toDataURL(payload, {
    margin: 2,
    width: 320,
    errorCorrectionLevel: 'M',
    color: { dark: '#1e2923', light: '#ffffff' }
  });
}

function inspect(payload) {
  if (!payload) return { valid: false, errors: ['QRIS_STATIC_PAYLOAD kosong'], merchant: null };
  const check = validateQRIS(payload);
  let info = null;
  try { info = parseQRIS(payload); } catch { info = null; }
  return {
    valid: check.valid,
    errors: check.errors,
    merchant: info ? {
      name: info.merchant?.name || null,
      city: info.merchant?.city || null,
      nmid: info.merchant?.nmid || null,
      isDynamic: info.isDynamic
    } : null
  };
}

/**
 * Buat gambar QR untuk tagihan.
 * - Jika QRIS_STATIC_PAYLOAD tersedia & dynamicEnabled: pakai QR dinamis (nominal + referensi).
 * - Fallback: QR statis.
 */
async function buildPaymentQr({ amount, referenceId }) {
  if (config.payment.dynamicEnabled && staticPayload()) {
    try {
      const payload = buildDynamicPayload({ amount, referenceId });
      let merchant = null;
      let parsedAmount = Number(amount);
      try { const info = parseQRIS(payload); merchant = info.merchant || null; parsedAmount = Number(info.amount) || parsedAmount; } catch { /* payload dinamis tetap dipakai walau parser menolak kolom opsional */ }
      return {
        mode: 'dynamic',
        payload,
        qrDataUrl: await renderQrDataUrl(payload),
        merchant,
        amount: parsedAmount
      };
    } catch (error) {
      // Fallback ke QR statis bila payload QRIS rusak, jangan blokir pembayaran.
      console.error('QRIS dinamis gagal, memakai QR statis:', error.message);
    }
  }
  if (staticPayload()) {
    return { mode: 'static', payload: staticPayload(), qrDataUrl: await renderQrDataUrl(staticPayload()), merchant: inspect(staticPayload()).merchant };
  }
  return { mode: 'none', payload: null, qrDataUrl: null, merchant: null };
}

module.exports = { staticPayload, buildDynamicPayload, buildPaymentQr, renderQrDataUrl, inspect };

// Mock gateway WijayaPay untuk QA (create payment, get-status, webhook + signature).
const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.MOCK_WP_PORT || 4200);
const MERCHANT = process.env.WP_MERCHANT || 'test-merchant';
const API_KEY = process.env.WP_API_KEY || 'test-api-key';
const APP = process.env.APP_URL || 'http://127.0.0.1:3999';
const transactions = new Map();

function md5(s) { return crypto.createHash('md5').update(s).digest('hex'); }
function json(res, status, body) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); }
function readBody(req) { return new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c).toString('utf8'))); }); }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && url.pathname === '/api/transaction/create') {
    const raw = await readBody(req);
    let body = {};
    if ((req.headers['content-type'] || '').includes('json')) { try { body = JSON.parse(raw); } catch { body = {}; } }
    else { for (const [k, v] of new URLSearchParams(raw)) body[k] = v; }
    const { code_merchant: code, api_key: apiKey, ref_id: refId, nominal, code_payment: codePayment } = body;
    if (code !== MERCHANT || apiKey !== API_KEY) return json(res, 401, { success: false, message: 'Invalid merchant/API key.' });
    const expected = md5(`${MERCHANT}${API_KEY}${refId}`);
    if ((req.headers['x-signature'] || '') !== expected) return json(res, 401, { success: false, message: 'Invalid signature.' });
    const channel = String(codePayment || '').trim();
    const upper = channel.toUpperCase();
    if (upper === 'ALFAMART' || upper === 'INDOMARET' || upper === 'RETAIL') return json(res, 400, { success: false, message: 'Retail channel not supported.' });
    const supported = ['GOPAY', 'OVO', 'DANA', 'SHOPEEPAY', 'LINKAJA', 'QRIS', 'BRIVA', 'BCAVA', 'BNIVA', 'BSIVA', 'MANDIRIVA', 'PERMATAVA', 'MAYBANKVA', 'MUAMALATVA', 'CIMBVA', 'DANAMONVA', 'BANKNEOVA', 'OCBCVA'];
    if (!supported.includes(upper)) return json(res, 400, { success: false, message: 'Unsupported code_payment: ' + channel });
    const isQris = upper === 'QRIS';
    const trx = {
      ref_id: refId, trx_reference: 'WP' + Date.now(), payment_method: channel, payment_name: channel,
      nominal: Number(nominal), total_bayar: Number(nominal) + 1000, total_fee: 1000,
      expired: body.expired_at || '2026-12-31 23:59:59', merchant_name: 'Zapplink Demo',
      ...(isQris ? { qr_string: '00020101021226' + 'MOCKQRIS' + refId, qr_image: null } : { nomor_va: '8800' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0') })
    };
    transactions.set(refId, { ...trx, status_pembayaran: 'pending' });
    return json(res, 200, { success: true, message: 'Transaction created', data: trx });
  }
  if (req.method === 'POST' && url.pathname === '/api/get-status') {
    const raw = await readBody(req);
    const body = JSON.parse(raw || '{}');
    if (body.code_merchant !== MERCHANT || body.api_key !== API_KEY) return json(res, 401, { success: false, message: 'Invalid credentials.' });
    const trx = transactions.get(body.ref_id);
    if (!trx) return json(res, 200, { success: true, status_pembayaran: 'not_found', data: null });
    return json(res, 200, { success: true, status_pembayaran: trx.status_pembayaran, data: trx });
  }
  // QA helper: paksa status transaksi + kirim webhook ke aplikasi dengan X-Signature.
  if (req.method === 'POST' && url.pathname === '/__qa/pay') {
    const raw = await readBody(req);
    const body = JSON.parse(raw || '{}');
    const target = body.ref_id; const status = body.status || 'paid';
    const trx = transactions.get(target);
    if (!trx) return json(res, 404, { error: 'trx not found' });
    if (body.badSignature) {
      // Uji signature salah: jangan ubah status transaksi di gateway.
      const r = await fetch(`${APP}/api/webhooks/wijayapay`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature': 'deadbeef' }, body: JSON.stringify({ status, data: { ref_id: target } }) });
      return json(res, 200, { ok: true, webhookStatus: r.status });
    }
    trx.status_pembayaran = status;
    if (body.sendWebhook === false) return json(res, 200, { ok: true });
    const payload = { status, data: { ref_id: target, trx_reference: trx.trx_reference, payment_method: 'QRIS', total_dibayar: trx.total_bayar, total_fee: trx.total_fee, amount_received: trx.nominal, updated_at: new Date().toISOString() } };
    const sig = md5(`${MERCHANT}${API_KEY}${target}`);
    let hookStatus = 0;
    try {
      const r = await fetch(`${APP}/api/webhooks/wijayapay`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature': body.badSignature ? 'deadbeef' : sig }, body: JSON.stringify(payload) });
      hookStatus = r.status;
    } catch (e) { hookStatus = -1; }
    return json(res, 200, { ok: true, webhookStatus: hookStatus });
  }
  return json(res, 404, { error: 'mock: not found ' + url.pathname });
});
server.listen(PORT, '127.0.0.1', () => console.log('Mock WijayaPay on', PORT));

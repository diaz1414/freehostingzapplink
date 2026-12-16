// Uji multi-channel WijayaPay (semua channel kecuali retail).
const base = process.env.BASE_URL || 'http://127.0.0.1:3999';
const WP = process.env.MOCK_WP_URL || 'http://127.0.0.1:4200';
let cookie = ''; const jar = {};
function store(res) { for (const line of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) { const [pair] = line.split(';'); const i = pair.indexOf('='); jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim(); } cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '); }
async function call(url, { method = 'GET', body, headers = {} } = {}) {
  const h = { Accept: 'application/json', ...headers }; if (cookie) h.Cookie = cookie;
  let payload = body; if (body && typeof body !== 'string') { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' }); store(res);
  const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
async function withCaptcha(extra = {}) { const c = await call('/api/captcha'); const m = String(c.json.question).match(/(\d+)\s*([+\-×])\s*(\d+)/); const a = Number(m[1]), b = Number(m[3]); const ans = m[2] === '+' ? a + b : m[2] === '-' ? a - b : a * b; return { ...extra, captchaToken: String(ans) }; }
const log = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); if (!ok) process.exitCode = 1; };

(async () => {
  // 1) Katalog channel dari /api/config
  let r = await call('/api/config');
  const channels = r.json.paymentGateways?.channels || [];
  const codes = channels.map((c) => c.code.toLowerCase());
  log('channels tersedia banyak (>=18)', channels.length >= 18, `count=${channels.length}`);
  log('ada E-Wallet (gopay, ovo, dana, shopeepay, linkaja)', ['gopay', 'ovo', 'dana', 'shopeepay', 'linkaja'].every((c) => codes.includes(c)));
  log('ada QRIS', codes.includes('qris'));
  log('ada Virtual Account (BRIVA, BCAVA, BNIVA, MANDIRIVA, dll)', ['briva', 'bcava', 'bniva', 'bsiva', 'mandiriva', 'permatava', 'cimbva'].every((c) => codes.includes(c)));
  log('TIDAK ada retail (alfamart/indomaret)', !codes.includes('alfamart') && !codes.includes('indomaret'), codes.filter((c) => /alfamart|indomaret/.test(c)).join(','));
  log('kategori tersedia: E-Wallet, QRIS, Virtual Account', ['E-Wallet', 'QRIS', 'Virtual Account'].every((cat) => channels.some((c) => c.category === cat)));

  // 2) Login
  const csrf0 = await call('/api/csrf');
  r = await call('/api/auth/login', { method: 'POST', headers: { 'X-CSRF-Token': csrf0.json.token }, body: await withCaptcha({ identity: 'admin@test.local', password: 'AdminPass12345!' }) });
  let csrf = r.json.csrfToken; log('login', r.status === 200);
  const post = (url, body) => call(url, { method: 'POST', body, headers: { 'X-CSRF-Token': csrf } });

  // 3) Virtual Account BCA -> vaNumber, bukan QR
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:basic', paymentMethod: 'BCAVA' }));
  log('VA BCAVA: mode wijayapay, ada nomor VA, tanpa QR', r.status === 201 && r.json.qrMode === 'wijayapay' && Boolean(r.json.vaNumber) && !r.json.qrDataUrl, `va=${r.json.vaNumber} method=${r.json.paymentMethod} name=${r.json.paymentName}`);
  log('instruksi VA menyebut nomor VA', /nomor/i.test(r.json.instructions || '') && String(r.json.instructions || '').includes(r.json.vaNumber || 'x'), r.json.instructions);
  // Webhook valid untuk tagihan VA -> paket aktif
  const vaPay = r.json;
  const hook = await (await fetch(`${WP}/__qa/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref_id: vaPay.id }) })).json();
  log('webhook VA valid diterima 200', hook.webhookStatus === 200, JSON.stringify(hook));
  let dash = await call('/api/dashboard');
  log('paket aktif setelah bayar VA', dash.json.plan?.key === 'basic' && dash.json.plan?.isPaid === true);

  // 4) E-Wallet GoPay
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:pro', paymentMethod: 'gopay' }));
  log('E-Wallet gopay: paymentMethod gopay, tanpa QR, ada instruksi', r.status === 201 && String(r.json.paymentMethod).toLowerCase() === 'gopay' && !r.json.qrDataUrl, `method=${r.json.paymentMethod} name=${r.json.paymentName}`);

  // 5) QRIS
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:pro', paymentMethod: 'QRIS' }));
  log('QRIS: ada QR data URL', r.status === 201 && String(r.json.qrDataUrl || '').startsWith('data:image/png') && /qris/i.test(r.json.paymentMethod || 'QRIS'), `method=${r.json.paymentMethod}`);

  // 6) Retail ditolak
  for (const retail of ['ALFAMART', 'INDOMARET', 'alfamart']) {
    r = await post('/api/payments', await withCaptcha({ kind: 'plan:basic', paymentMethod: retail }));
    log(`retail ${retail} ditolak 400`, r.status === 400, r.json?.error);
  }

  // 7) Channel tidak dikenal ditolak
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:basic', paymentMethod: 'BITCOIN' }));
  log('channel tak dikenal ditolak 400', r.status === 400, r.json?.error);

  // 8) Default (tanpa paymentMethod) -> memakai WIJAYAPAY_CODE_PAYMENT=QRIS
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:basic' }));
  log('tanpa paymentMethod -> default QRIS', r.status === 201 && /qris/i.test(r.json.paymentMethod || 'QRIS') && String(r.json.qrDataUrl || '').startsWith('data:image/png'), `method=${r.json.paymentMethod}`);
  console.log('DONE');
})().catch((e) => { console.error('CRASH', e); process.exit(1); });

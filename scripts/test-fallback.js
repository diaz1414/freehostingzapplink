// Uji fallback: saat gateway WijayaPay tidak dapat dihubungi, tagihan otomatis memakai QRIS dinamis (qrisnamis) + QRIS Hook (backup).
const base = process.env.BASE_URL || 'http://127.0.0.1:3999';
const SECRET = process.env.QRIS_HOOK_SECRET_TEST || 'qris-hook-test-secret';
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
  const csrf0 = await call('/api/csrf');
  let r = await call('/api/auth/login', { method: 'POST', headers: { 'X-CSRF-Token': csrf0.json.token }, body: await withCaptcha({ identity: 'admin@test.local', password: 'AdminPass12345!' }) });
  let csrf = r.json.csrfToken; log('login', r.status === 200);
  const post = (url, body) => call(url, { method: 'POST', body, headers: { 'X-CSRF-Token': csrf } });

  // WijayaPay mati -> tagihan harus tetap dibuat via QRIS dinamis (qrisnamis)
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:basic' }));
  log('fallback ke QRIS dinamis saat gateway mati', r.status === 201 && r.json.qrMode === 'dynamic', `mode=${r.json.qrMode} fallback=${r.json.gatewayFallback}`);
  log('ada pesan gatewayFallback', Boolean(r.json.gatewayFallback), r.json.gatewayFallback);
  const pay = r.json;
  // QRIS Hook (backup webhook) tetap mengaktifkan paket
  const hook = await (await fetch(base + '/api/webhooks/qris', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': SECRET }, body: JSON.stringify({ event_id: 'evt-fb-' + Date.now(), type: 'qris.payment.success', payment: { amount: pay.amountIdr, sender_name: 'Fallback Tester' } }) })).json();
  log('QRIS Hook backup cocok', hook.matched === true && hook.paymentId === pay.id, JSON.stringify(hook));
  const dash = await call('/api/dashboard');
  log('paket aktif via QRIS Hook', dash.json.plan?.key === 'basic' && dash.json.plan?.isPaid === true, JSON.stringify({ key: dash.json.plan?.key }));
  console.log('DONE');
})().catch((e) => { console.error('CRASH', e); process.exit(1); });

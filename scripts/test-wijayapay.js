// Uji integrasi WijayaPay (gateway utama) + QRIS Hook (backup).
const base = process.env.BASE_URL || 'http://127.0.0.1:3999';
const WP = process.env.MOCK_WP_URL || 'http://127.0.0.1:4200';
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
  const post = (url, body, headers = {}) => call(url, { method: 'POST', body, headers: { 'X-CSRF-Token': csrf, ...headers } });

  // Config publik menandai gateway
  r = await call('/api/config');
  log('config paymentGateways.wijayapay true', r.json.paymentGateways?.wijayapay === true, JSON.stringify(r.json.paymentGateways));

  // 1) Buat tagihan paket -> WijayaPay
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:basic' }));
  log('tagihan dibuat via WijayaPay', r.status === 201 && r.json.qrMode === 'wijayapay', `mode=${r.json.qrMode} id=${r.json.id}`);
  const pay = r.json;
  log('totalBayar = nominal + fee gateway', Number(pay.totalBayar) === Number(pay.amountIdr) + 1000 && Number(pay.fee) === 1000, `nominal=${pay.amountIdr} total=${pay.totalBayar} fee=${pay.fee}`);
  log('expiredAt terisi', Boolean(pay.expiredAt), String(pay.expiredAt));
  log('ada QR data URL', String(pay.qrDataUrl || '').startsWith('data:image/png'), String(pay.qrDataUrl || '').slice(0, 30));
  log('label paket', pay.plan?.key === 'basic' && pay.label.includes('Starter'));

  // 2) Webhook dengan signature SALAH ditolak, tagihan tetap pending
  let hook = await fetch(`${WP}/__qa/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref_id: pay.id, badSignature: true }) });
  const hookRes1 = await hook.json();
  log('webhook signature salah ditolak 401', hookRes1.webhookStatus === 401, JSON.stringify(hookRes1));
  r = await call(`/api/payments/${pay.id}/status`);
  log('tagihan masih pending setelah signature salah', r.json.payment?.status === 'pending', r.json.payment?.status);

  // 3) Webhook valid (X-Signature md5 benar) -> paid -> paket aktif
  hook = await fetch(`${WP}/__qa/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref_id: pay.id }) });
  const hookRes2 = await hook.json();
  log('webhook valid diterima 200', hookRes2.webhookStatus === 200, JSON.stringify(hookRes2));
  let dash = await call('/api/dashboard');
  log('paket Basic aktif setelah webhook WijayaPay', dash.json.plan?.key === 'basic' && dash.json.plan?.isPaid === true, JSON.stringify({ key: dash.json.plan?.key, days: dash.json.plan?.daysLeft }));
  log('riwayat paket activate', dash.json.planHistory?.some((h) => h.action === 'activate' && h.plan_key === 'basic'));
  r = await call(`/api/payments/${pay.id}/status`);
  log('status tagihan paid', r.json.payment?.status === 'paid', r.json.payment?.status);

  // 4) Sinkron via get-status: buat tagihan upgrade Pro, "bayar" di mock TANPA webhook, lalu cek /status -> settle
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:pro' }));
  const pay2 = r.json;
  await fetch(`${WP}/__qa/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref_id: pay2.id, sendWebhook: false }) });
  r = await call(`/api/payments/${pay2.id}/status`);
  log('get-status sync: tagihan Pro lunas tanpa webhook', r.json.payment?.status === 'paid' && r.json.settledNow === true, JSON.stringify({ status: r.json.payment?.status, settledNow: r.json.settledNow }));
  dash = await call('/api/dashboard');
  log('upgrade Pro aktif via status sync', dash.json.plan?.key === 'pro' && dash.json.plan?.isPaid === true, JSON.stringify({ key: dash.json.plan?.key }));
  log('slot Pro 3', dash.json.quota?.total === 3, JSON.stringify(dash.json.quota));

  // 5) Duplikat webhook idempoten
  const dup = await (await fetch(`${WP}/__qa/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref_id: pay.id }) })).json();
  log('webhook duplikat tetap 200 tanpa error', dup.webhookStatus === 200, JSON.stringify(dup));

  // 6) Webhook expired menandai tagihan expired
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:max' }));
  const pay3 = r.json;
  await (await fetch(`${WP}/__qa/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref_id: pay3.id, status: 'expired' }) })).json();
  r = await call(`/api/payments/${pay3.id}/status`);
  log('webhook expired -> tagihan expired', r.json.payment?.status === 'expired', r.json.payment?.status);

  console.log('DONE');
})().catch((e) => { console.error('CRASH', e); process.exit(1); });

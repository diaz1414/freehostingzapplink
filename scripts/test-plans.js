// Uji sistem paket berbayar: katalog, beli, webhook QRIS Hook, aktivasi, sinkron limit server, upgrade, expired.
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
  // 1) Katalog publik
  let r = await call('/api/plans');
  log('GET /api/plans', r.status === 200 && r.json.plans?.length === 3 && r.json.free?.key === 'free', (r.json.plans || []).map((p) => `${p.key}:${p.priceIdr}`).join(', '));
  const starter = r.json.plans.find((p) => p.key === 'basic');
  const pro = r.json.plans.find((p) => p.key === 'pro');

  // 2) Login admin, buat server di mock, lalu beli paket
  const csrf0 = await call('/api/csrf');
  r = await call('/api/auth/login', { method: 'POST', headers: { 'X-CSRF-Token': csrf0.json.token }, body: await withCaptcha({ identity: 'admin@test.local', password: 'AdminPass12345!' }) });
  let csrf = r.json.csrfToken; log('login', r.status === 200);
  const post = (url, body, headers = {}) => call(url, { method: 'POST', body, headers: { 'X-CSRF-Token': csrf, ...headers } });

  // Deploy server dengan runtime Node (egg 1) via API (mock)
  r = await post('/api/servers', await withCaptcha({ name: 'Plan Test Server', eggId: 1 }));
  log('deploy server', r.status === 201, JSON.stringify(r.json).slice(0, 100));
  let dash = await call('/api/dashboard');
  const server = dash.json.servers.find((s) => s.name === 'Plan Test Server');
  log('server awal limit Free (1024 MB RAM)', Number(server.memory_mb) === 1024, `mem=${server.memory_mb}`);
  log('plan awal free', dash.json.plan?.key === 'free' && dash.json.plan?.isPaid === false);

  // 3) Beli paket Starter -> tagihan QRIS dinamis
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:basic' }));
  log('buat tagihan paket basic', r.status === 201 && r.json.kind === 'plan:basic' && r.json.qrMode === 'dynamic' && r.json.plan?.key === 'basic', `id=${r.json.id} amount=${r.json.amountIdr} mode=${r.json.qrMode}`);
  const pay1 = r.json;

  // 4) Webhook QRIS Hook (format Android) -> cocokkan nominal -> aktifkan paket
  const hookRes = await fetch(base + '/api/webhooks/qris', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': SECRET }, body: JSON.stringify({ event_id: 'evt-plan-' + Date.now(), type: 'qris.payment.success', source_app: 'GoPay', payment: { amount: pay1.amountIdr, sender_name: 'QA Tester' } }) });
  const hookJson = await hookRes.json();
  log('webhook QRIS Hook cocok', hookRes.status === 200 && hookJson.matched === true && hookJson.paymentId === pay1.id, JSON.stringify(hookJson));

  dash = await call('/api/dashboard');
  log('paket aktif = basic', dash.json.plan?.key === 'basic' && dash.json.plan?.isPaid === true && dash.json.plan?.status === 'active', JSON.stringify({ key: dash.json.plan?.key, daysLeft: dash.json.plan?.daysLeft, exp: dash.json.plan?.expiresAt }));
  log('slot deploy naik ke 2 (Starter)', dash.json.quota?.total === 2, `quota=${JSON.stringify(dash.json.quota)}`);
  log('adFree true', dash.json.plan?.adFree === true && dash.json.user?.subscriptionActive === true);
  const srvAfter = dash.json.servers.find((s) => s.id === server.id);
  log('limit server disinkronkan ke Starter (1536 MB, 150% CPU, 3072 disk)', Number(srvAfter.memory_mb) === starter.memoryMb && Number(srvAfter.cpu_percent) === starter.cpu && Number(srvAfter.disk_mb) === starter.diskMb, `mem=${srvAfter.memory_mb} cpu=${srvAfter.cpu_percent} disk=${srvAfter.disk_mb}`);
  log('riwayat paket tercatat (activate)', dash.json.planHistory?.some((h) => h.action === 'activate' && h.plan_key === 'basic'), JSON.stringify((dash.json.planHistory || []).map((h) => h.action)));

  // 5) Upgrade ke Pro
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:pro' }));
  log('buat tagihan upgrade pro', r.status === 201 && r.json.amountIdr === pro.priceIdr, `id=${r.json.id} amount=${r.json.amountIdr}`);
  const pay2 = r.json;
  const hook2 = await (await fetch(base + '/api/webhooks/qris', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': SECRET }, body: JSON.stringify({ event_id: 'evt-plan-up-' + Date.now(), type: 'qris.payment.success', payment: { amount: pay2.amountIdr } }) })).json();
  log('webhook upgrade cocok', hook2.matched === true, JSON.stringify(hook2));
  dash = await call('/api/dashboard');
  log('paket upgrade ke pro', dash.json.plan?.key === 'pro' && dash.json.plan?.isPaid, `key=${dash.json.plan?.key}`);
  log('slot deploy Pro = 3', dash.json.quota?.total === 3, JSON.stringify(dash.json.quota));
  const srvPro = dash.json.servers.find((s) => s.id === server.id);
  log('limit server Pro (2560 MB, 250% CPU, 6144 disk)', Number(srvPro.memory_mb) === pro.memoryMb && Number(srvPro.cpu_percent) === pro.cpu && Number(srvPro.disk_mb) === pro.diskMb, `mem=${srvPro.memory_mb} cpu=${srvPro.cpu_percent} disk=${srvPro.disk_mb}`);
  log('riwayat ada upgrade', dash.json.planHistory?.some((h) => h.action === 'upgrade' && h.plan_key === 'pro'));

  // 6) Renew paket Pro -> expiry bertambah
  const beforeExp = new Date(dash.json.plan.expiresAt).getTime();
  r = await post('/api/payments', await withCaptcha({ kind: 'plan:pro' }));
  const pay3 = r.json;
  await fetch(base + '/api/webhooks/qris', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': SECRET }, body: JSON.stringify({ event_id: 'evt-plan-renew-' + Date.now(), type: 'qris.payment.success', payment: { amount: pay3.amountIdr } }) });
  dash = await call('/api/dashboard');
  const afterExp = new Date(dash.json.plan.expiresAt).getTime();
  log('renew memperpanjang masa aktif (+30 hari)', afterExp - beforeExp >= 29 * 86400000, `delta=${Math.round((afterExp - beforeExp) / 86400000)} hari`);
  log('riwayat ada renew', dash.json.planHistory?.some((h) => h.action === 'renew'));

  // 7) Expired: paksa plan_expires_at lewat lalu jalankan run-expiry admin
  const Database = require('better-sqlite3');
  const db = new Database('./data/qa.sqlite');
  const uid = db.prepare('SELECT id FROM users WHERE email=?').get('admin@test.local').id;
  db.prepare("UPDATE users SET plan_expires_at=? WHERE id=?").run(new Date(Date.now() - 60000).toISOString(), uid);
  db.close();
  r = await post('/api/admin/plans/run-expiry', await withCaptcha({}));
  log('admin run-expiry', r.status === 200 && r.json.expired === 1, JSON.stringify(r.json));
  dash = await call('/api/dashboard');
  log('status paket expired', dash.json.plan?.status === 'expired' && dash.json.plan?.isPaid === false, JSON.stringify({ status: dash.json.plan?.status, last: dash.json.plan?.lastPlanKey }));
  log('kuota kembali ke Free (1)', dash.json.quota?.total === 1, JSON.stringify(dash.json.quota));
  const srvExp = dash.json.servers.find((s) => s.id === server.id);
  log('limit server diturunkan ke Free (1024 MB)', Number(srvExp.memory_mb) === 1024 && Number(srvExp.cpu_percent) === 100, `mem=${srvExp.memory_mb} cpu=${srvExp.cpu_percent}`);
  log('riwayat expired tercatat', dash.json.planHistory?.some((h) => h.action === 'expired'));
  log('notifikasi perpanjangan muncul', dash.json.notifications?.some((n) => /berakhir/i.test(n.title)), (dash.json.notifications || []).map((n) => n.title).join(' | '));
  log('server tetap aman (tidak terhapus)', dash.json.servers.some((s) => s.id === server.id));

  // 8) Admin edit paket
  r = await call('/api/admin/plans/pro', { method: 'PUT', headers: { 'X-CSRF-Token': csrf }, body: await withCaptcha({ priceIdr: 33000, name: 'Pro Plus', maxServers: 4 }) });
  log('admin edit paket', r.status === 200 && r.json.plan?.priceIdr === 33000 && r.json.plan?.name === 'Pro Plus' && r.json.plan?.maxServers === 4, JSON.stringify(r.json.plan || r.json));

  console.log('DONE');
})().catch((e) => { console.error('CRASH', e); process.exit(1); });

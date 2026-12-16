// Tes end-to-end cepat terhadap server lokal (tanpa Pterodactyl).
const base = process.env.BASE_URL || 'http://127.0.0.1:3999';
let cookie = '';
const jar = {};

function storeCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const line of raw) {
    const [pair] = line.split(';');
    const idx = pair.indexOf('=');
    jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}
async function call(url, { method = 'GET', body, headers = {} } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (cookie) h.Cookie = cookie;
  let payload = body;
  if (body && !(body instanceof FormData) && typeof body !== 'string') { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' });
  storeCookies(res);
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
function solveCaptcha(question) {
  const m = String(question).match(/(\d+)\s*([+\-×])\s*(\d+)/);
  if (!m) throw new Error('captcha format unknown: ' + question);
  const a = Number(m[1]), b = Number(m[3]);
  return m[2] === '+' ? a + b : m[2] === '-' ? a - b : a * b;
}
async function withCaptcha(extra = {}) {
  const c = await call('/api/captcha');
  return { ...extra, captchaToken: String(solveCaptcha(c.json.question)) };
}
function log(name, ok, detail = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); if (!ok) process.exitCode = 1; }

const deviceToken = 'devtok-' + Math.random().toString(36).slice(2) + Date.now();
const devHeaders = { 'X-Device-Token': deviceToken };

(async () => {
  let r = await call('/api/csrf'); log('csrf', r.status === 200 && r.json.token);
  let csrf = r.json.token;
  const post = (url, body, headers = {}) => call(url, { method: 'POST', body, headers: { 'X-CSRF-Token': csrf, ...devHeaders, ...headers } });

  // Register user A (admin bootstrap) via login
  const login = await post('/api/auth/login', await withCaptcha({ identity: 'admin@test.local', password: 'AdminPass12345!' }));
  log('admin login', login.status === 200, JSON.stringify(login.json).slice(0, 80));
  if (login.json.csrfToken) csrf = login.json.csrfToken;
  log('admin profile has role admin', login.json.user?.role === 'admin', `role=${login.json.user?.role}`);

  r = await call('/api/account/me'); log('account/me', r.status === 200 && r.json.user.avatar, JSON.stringify(r.json.user?.avatar));
  r = await call('/api/account/sessions'); log('sessions list', r.status === 200 && r.json.sessions.length >= 1, `count=${r.json.sessions?.length}`);

  // Profile update
  r = await call('/api/account/profile', { method: 'PATCH', body: { display_name: 'Bang Admin', bio: 'Suka kopi', location: 'Jakarta', pronouns: 'he/him', website: 'https://example.com', theme: 'dark', accent: 'orange', density: 'compact', reduce_motion: true, banner_color: '#ff8800' }, headers: { 'X-CSRF-Token': csrf } });
  log('profile patch', r.status === 200 && r.json.user.profile.display_name === 'Bang Admin' && r.json.user.profile.theme === 'dark');
  r = await call('/api/account/profile', { method: 'PATCH', body: { website: 'not-a-url' }, headers: { 'X-CSRF-Token': csrf } });
  log('profile validation', r.status === 400);
  r = await post('/api/account/avatar/character', { seed: 'tester-123' });
  log('avatar character', r.status === 200 && r.json.user.avatar.kind === 'character' && r.json.user.avatar.url.includes('dicebear'), r.json.user?.avatar?.url);
  r = await post('/api/account/avatar/custom', { url: 'https://example.com/a.png' });
  log('avatar custom', r.status === 200 && r.json.user.avatar.kind === 'custom');
  r = await post('/api/account/avatar/discord', { discordId: '94490510688792576' });
  log('avatar discord lookup', r.status === 200 && r.json.discord?.id === '94490510688792576', JSON.stringify(r.json.discord || r.json).slice(0, 120));

  r = await call('/api/account/preferences', { method: 'PATCH', body: { email_ticket: false, public_profile: false, show_coins: false }, headers: { 'X-CSRF-Token': csrf } });
  log('preferences patch', r.status === 200 && r.json.preferences.email_ticket === 0 && r.json.preferences.public_profile === 0);
  r = await call('/api/profile/admin'); log('private profile hidden', r.status === 404);
  await call('/api/account/preferences', { method: 'PATCH', body: { public_profile: true, show_coins: true }, headers: { 'X-CSRF-Token': csrf } });
  r = await call('/api/profile/admin'); log('public profile', r.status === 200 && r.json.profile.display_name === 'Bang Admin' && r.json.avatar?.url, JSON.stringify(r.json.profile));

  r = await call('/api/notifications'); log('notifications list', r.status === 200 && Array.isArray(r.json.notifications));
  r = await call('/api/antifarm/status'); log('antifarm status', r.status === 200 && typeof r.json.sharedIp === 'boolean', JSON.stringify(r.json).slice(0, 100));

  // Controller endpoints without panel configured should respond 503 with clear message
  r = await call('/api/servers/1/control'); log('control route auth/ownership guard', r.status === 404 || r.status === 503, `status=${r.status} ${r.json?.error || ''}`);

  // Register second user (via fresh cookie jar)
  const savedJar = { ...jar };
  for (const k of Object.keys(jar)) delete jar[k]; cookie = '';
  const freshCsrf = await call('/api/csrf'); csrf = freshCsrf.json.token;
  const reg = await post('/api/auth/register', await withCaptcha({ username: 'tester2', email: 'tester2@test.local', password: 'TesterPass123!' }));
  log('register user2', reg.status === 201, JSON.stringify(reg.json).slice(0, 100));
  if (reg.json.csrfToken) csrf = reg.json.csrfToken;
  r = await call('/api/dashboard'); log('dashboard payload', r.status === 200 && r.json.user.avatar && r.json.antifarm !== undefined, `keys=${Object.keys(r.json).join(',')}`);

  // Attendance claim (anti-farm) - night-time safe: may 409 if already claimed
  r = await post('/api/attendance/claim', await withCaptcha({}));
  log('attendance claim flow', [200, 409].includes(r.status), `status=${r.status} ${r.json?.error || r.json?.amount || ''}`);
  const c2 = await post('/api/attendance/claim', await withCaptcha({}));
  log('attendance duplicate/antifarm guard', [409, 429].includes(c2.status), `status=${c2.status} ${c2.json?.error || ''}`);

  // Admin: antifarm overview
  for (const k of Object.keys(jar)) delete jar[k]; cookie = '';
  for (const [k, v] of Object.entries(savedJar)) jar[k] = v; cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  r = await call('/api/me'); csrf = r.json.csrfToken || csrf;
  r = await call('/api/admin/antifarm'); log('admin antifarm overview', r.status === 200 && Array.isArray(r.json.events) && Array.isArray(r.json.devices), `events=${r.json.events?.length} restrictions=${r.json.restrictions?.length}`);
  r = await call('/api/admin/payment-events'); log('admin payment events', r.status === 200 && Array.isArray(r.json.events));

  // Admin feedback: create restriction via admin then lift
  r = await post('/api/admin/antifarm/restrict', await withCaptcha({ userId: 2, scope: 'attendance', reason: 'Tes pembatasan admin' }));
  log('admin restrict user', r.status === 201 && r.json.restriction?.id, JSON.stringify(r.json).slice(0, 80));
  const rid = r.json?.restriction?.id;
  if (rid) { r = await post(`/api/admin/antifarm/restrictions/${rid}/lift`, await withCaptcha({})); log('admin lift restriction', r.status === 200 && r.json.restriction?.status === 'lifted'); }

  // Payment + QRIS Hook webhook (needs QRIS_STATIC_PAYLOAD in env)
  r = await post('/api/payments', await withCaptcha({ kind: 'subscription' }));
  if (r.status === 503) {
    log('payment create (QRIS)', true, 'QRIS_STATIC_PAYLOAD belum diisi di server tes — dilewati');
  } else {
    log('payment create (QRIS)', r.status === 201 && r.json.qrMode === 'dynamic' && r.json.merchant, `mode=${r.json?.qrMode} id=${r.json?.id} merchant=${JSON.stringify(r.json?.merchant)}`);
  }
  if (process.env.TEST_QRIS_HOOK === '1' && r.json?.id) {
    const secret = process.env.QRIS_HOOK_SECRET_TEST;
    const hook = await fetch(base + '/api/webhooks/qris', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': secret }, body: JSON.stringify({ event_id: 'evt-' + Date.now(), type: 'qris.payment.success', source_app: 'TestApp', payment: { amount: r.json.amountIdr, sender_name: 'Tes Pembayar' } }) });
    const hookJson = await hook.json();
    log('QRIS Hook webhook matched', hook.status === 200 && hookJson.matched === true, JSON.stringify(hookJson));
    const st = await call(`/api/payments/${r.json.id}/status`);
    log('payment settled paid', st.json.payment?.status === 'paid', st.json.payment?.status);
  }
  console.log('DONE');
})().catch((error) => { console.error('TEST CRASH', error); process.exit(1); });

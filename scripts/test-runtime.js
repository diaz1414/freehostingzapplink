// Uji auto-detect runtime + deploy pilihan runtime + ganti runtime.
const base = process.env.BASE_URL || 'http://127.0.0.1:3999';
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

  r = await call('/api/eggs');
  log('eggs configured', r.status === 200 && r.json.configured === true);
  log('auto-detect aktif', r.json.autoDetect === true, `eggs=${r.json.eggs?.length}`);
  log('runtime terdeteksi: nodejs, python, bun, go', ['nodejs', 'python', 'bun', 'go'].every((k) => (r.json.runtimes || []).some((x) => x.key === k)), (r.json.runtimes || []).map((x) => `${x.key}:${x.eggs.length}`).join(', '));
  const bunEgg = (r.json.eggs || []).find((e) => e.runtime?.key === 'bun');
  log('bun egg punya image', Boolean(bunEgg?.image), bunEgg?.image);
  const pyEgg = (r.json.eggs || []).find((e) => e.runtime?.key === 'python');
  log('python egg ada', Boolean(pyEgg));

  // Deploy server dengan runtime Bun yang dipilih user
  r = await post('/api/servers', await withCaptcha({ name: 'QA Bun Server', eggId: bunEgg.id }));
  log('deploy dengan runtime Bun', r.status === 201 && r.json.ok, JSON.stringify(r.json).slice(0, 120));
  let dash = await call('/api/dashboard');
  const created = dash.json.servers.find((s) => s.name === 'QA Bun Server');
  log('server tersimpan dengan egg_id bun', Boolean(created) && Number(created.egg_id) === Number(bunEgg.id), `egg_id=${created?.egg_id}`);
  log('kuota deploy terpakai', dash.json.quota?.used === 1, JSON.stringify(dash.json.quota));

  // Ganti runtime server -> Python
  r = await post(`/api/servers/${created.id}/egg`, await withCaptcha({ eggId: pyEgg.id, confirmDataReset: true }));
  log('ganti runtime ke Python', r.status === 200 && r.json.ok, JSON.stringify(r.json).slice(0, 120));
  dash = await call('/api/dashboard');
  const changed = dash.json.servers.find((s) => s.id === created.id);
  log('egg_id berubah ke python', Number(changed.egg_id) === Number(pyEgg.id), `egg_id=${changed.egg_id} status=${changed.status}`);

  // Tolak egg yang tidak ada di panel
  r = await post(`/api/servers/${created.id}/egg`, await withCaptcha({ eggId: 99999, confirmDataReset: true }));
  log('tolak egg tak dikenal', r.status === 400, r.json?.error);
  r = await post('/api/servers', await withCaptcha({ name: 'Bad', eggId: 99999 }));
  log('tolak deploy egg tak dikenal', r.status === 400, r.json?.error);
  console.log('DONE');
})().catch((e) => { console.error('CRASH', e); process.exit(1); });

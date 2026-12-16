// Mock Pterodactyl dipakai QA Ruang Kontrol (Application API + Client API + WebSocket console).
const http = require('node:http');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.MOCK_PTERO_PORT || 4100);
const APP = 'app-key-test';
const CLIENT = 'client-key-test';
const server = { id: 77, identifier: 'abc123xy', name: 'Mock Server', status: 'running', current_state: 'running', uuid: 'uuid-77', node: 1, egg: 1, sftp_details: { ip: 'mock.local', port: 2022 }, docker_image: 'ghcr.io/pterodactyl/yolks:nodejs_20', invocation: 'node index.js', limits: { memory: 1024, swap: 0, disk: 2048, io: 500, cpu: 100 }, feature_limits: { databases: 0, allocations: 1, backups: 3 } };
let allocations = [{ id: 1, ip: 'mock.local', port: 25565, alias: null, notes: null, is_default: true, assigned: true }];
let allocationsNext = 2;
let files = new Map([['/index.js', 'console.log("hello")'], ['/config.yml', 'name: mock'], ['/server.properties', 'motd=Mock']]);
let folders = new Set(['/plugins', '/world']);
let subusers = [{ uuid: 'sub-1', email: 'teman@test.local', created_at: new Date().toISOString(), permissions: ['control.console', 'control.start'] }];
let backups = [{ uuid: 'bk-1', name: 'Initial', bytes: 2048, is_successful: true, is_locked: false, checksum: 'abc123def456ghi789', created_at: new Date().toISOString() }];
let startupVars = [
  { name: 'Main File', description: 'Entry file', env_variable: 'MAIN_FILE', default_value: 'index.js', server_value: 'index.js', rules: 'required|string' },
  { name: 'Node Version', description: 'Runtime', env_variable: 'NODE_VERSION', default_value: '20', server_value: '20', rules: '' }
];
const activity = [{ event: 'server:start', actor: { email: 'panel@test.local', username: 'panel' }, properties: { a: 1 }, timestamp: new Date().toISOString() }];
const events = [];

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}
function pathOf(file) { return '/' + String(file || '').split('/').filter(Boolean).join('/'); }
function listDir(dir) {
  const prefix = dir === '/' ? '/' : dir.replace(/\/$/, '') + '/';
  const out = [];
  for (const name of folders) {
    if (name === dir) continue;
    if (name.startsWith(prefix) && !name.slice(prefix.length).includes('/')) {
      out.push({ name: name.slice(prefix.length), is_file: false, size: 0, modified_at: new Date().toISOString() });
    }
  }
  for (const [file] of files) {
    if (file.startsWith(prefix) && !file.slice(prefix.length).includes('/')) {
      out.push({ name: file.slice(prefix.length), is_file: true, size: Buffer.byteLength(files.get(file)), modified_at: new Date().toISOString() });
    }
  }
  return out;
}

const eggsByNest = {
  1: [
    { id: 1, name: 'Node.js Generic', author: 'pterodactyl', description: 'Node.js runtime', startup: 'node index.js', docker_images: { 'ghcr.io/pterodactyl/yolks:nodejs_20': 'Node.js 20', 'ghcr.io/pterodactyl/yolks:nodejs_18': 'Node.js 18' } },
    { id: 2, name: 'Python Generic', author: 'pterodactyl', description: 'Python runtime', startup: 'python main.py', docker_images: { 'ghcr.io/pterodactyl/yolks:python_3.12': 'Python 3.12' } },
    { id: 3, name: 'Bun', author: 'community', description: 'Bun runtime JavaScript', startup: 'bun run index.ts', docker_images: { 'ghcr.io/community/bun:latest': 'Bun' } },
    { id: 4, name: 'Go Generic', author: 'pterodactyl', description: 'Go runtime', startup: './main', docker_images: { 'ghcr.io/pterodactyl/yolks:go_1.22': 'Go 1.22' } }
  ]
};
const nestNames = { 1: 'Runtime' };
const mockServers = new Map([[77, server]]);
let nextServerId = 100;
const mockUsers = [];
let nextUserId = 50;

function eggById(id) { for (const list of Object.values(eggsByNest)) { const found = list.find((egg) => egg.id === id); if (found) return found; } return null; }

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const auth = req.headers.authorization || '';
  const bodyText = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readBody(req) : '';
  let body = {};
  if (bodyText && (req.headers['content-type'] || '').includes('json')) { try { body = JSON.parse(bodyText); } catch { body = {}; } }

  // ── Application API ──
  if (path.startsWith('/api/application')) {
    if (auth !== `Bearer ${APP}`) return json(res, 401, { errors: [{ detail: 'Invalid app key' }] });
    if (req.method === 'GET' && path === '/api/application/nodes') return json(res, 200, { data: [{ attributes: { id: 1 } }] });
    if (req.method === 'GET' && path === '/api/application/nests') return json(res, 200, { data: Object.entries(nestNames).map(([id, name]) => ({ attributes: { id: Number(id), name } })) });
    const nestEggs = path.match(/^\/api\/application\/nests\/(\d+)\/eggs$/);
    if (req.method === 'GET' && nestEggs) return json(res, 200, { data: (eggsByNest[Number(nestEggs[1])] || []).map((egg) => ({ attributes: egg })) });
    const eggDetail = path.match(/^\/api\/application\/nests\/(\d+)\/eggs\/(\d+)$/);
    if (req.method === 'GET' && eggDetail) {
      const egg = eggById(Number(eggDetail[2]));
      if (!egg) return json(res, 404, { errors: [{ detail: 'Egg not found' }] });
      return json(res, 200, { attributes: { ...egg, relationships: { variables: { data: [{ attributes: { name: 'Main File', description: 'Entry file', env_variable: 'MAIN_FILE', default_value: egg.startup.split(' ').pop(), rules: 'required|string' } }] } } } });
    }
    const serverMatch = path.match(/^\/api\/application\/servers\/(\d+)$/);
    if (req.method === 'GET' && serverMatch) { const s = mockServers.get(Number(serverMatch[1])); if (!s) return json(res, 404, { errors: [{ detail: 'Server not found' }] }); return json(res, 200, { attributes: s }); }
    if (req.method === 'POST' && path === '/api/application/servers') {
      const egg = eggById(Number(body.egg));
      const id = nextServerId++;
      const created = { id, identifier: 'mock' + id, uuid: 'uuid-' + id, name: body.name, status: 'installing', current_state: 'installing', node: 1, egg: Number(body.egg), limits: body.limits, feature_limits: body.feature_limits, docker_image: body.docker_image, startup: body.startup, sftp_details: { ip: 'mock.local', port: 2022 }, invocation: egg?.startup || '' };
      mockServers.set(id, created);
      return json(res, 201, { attributes: created });
    }
    const startupMatch = path.match(/^\/api\/application\/servers\/(\d+)\/startup$/);
    if (req.method === 'PATCH' && startupMatch) {
      const s = mockServers.get(Number(startupMatch[1]));
      if (!s) return json(res, 404, { errors: [{ detail: 'Server not found' }] });
      s.egg = Number(body.egg); s.startup = body.startup; s.docker_image = body.docker_image;
      return json(res, 200, { attributes: s });
    }
    const buildMatch = path.match(/^\/api\/application\/servers\/(\d+)\/build$/);
    if (req.method === 'PATCH' && buildMatch) {
      const s = mockServers.get(Number(buildMatch[1]));
      if (!s) return json(res, 404, { errors: [{ detail: 'Server not found' }] });
      s.limits = { ...(s.limits || {}), memory: body.memory, disk: body.disk, cpu: body.cpu, swap: body.swap, io: body.io };
      return json(res, 200, { attributes: s });
    }
    const reinstallMatch = path.match(/^\/api\/application\/servers\/(\d+)\/reinstall$/);
    if (req.method === 'POST' && reinstallMatch) return res.writeHead(204), res.end();
    if (req.method === 'GET' && path === '/api/application/nodes/1/allocations') return json(res, 200, { data: [{ attributes: { id: 9, assigned: false } }] });
    if (req.method === 'GET' && path === '/api/application/users') {
      const email = url.searchParams.get('filter[email]');
      const found = mockUsers.find((u) => !email || u.email === email);
      return json(res, 200, { data: found ? [{ attributes: found }] : [] });
    }
    if (req.method === 'POST' && path === '/api/application/users') {
      const u = { id: nextUserId++, username: body.username, email: body.email, first_name: body.first_name, last_name: body.last_name, language: body.language || 'en', root_admin: false };
      mockUsers.push(u);
      return json(res, 201, { attributes: u });
    }
    return json(res, 404, { errors: [{ detail: 'Not found app ' + path }] });
  }

  // ── Client API ──
  if (path.startsWith('/api/client/servers/')) {
    if (auth !== `Bearer ${CLIENT}`) return json(res, 401, { errors: [{ detail: 'Invalid client key' }] });
    const rest = path.slice('/api/client/servers/'.length);
    const slash = rest.indexOf('/');
    const id = slash === -1 ? rest : rest.slice(0, slash);
    const sub = slash === -1 ? '/' : rest.slice(slash);
    if (id !== server.identifier) return json(res, 404, { errors: [{ detail: 'Server not found' }] });

    if (req.method === 'GET' && sub === '/') return json(res, 200, { attributes: { ...server, allocations: { data: allocations.map((a) => ({ attributes: a })) } } });
    if (req.method === 'GET' && sub === '/websocket') return json(res, 200, { data: { token: 'ws-token-' + Date.now(), socket: `ws://127.0.0.1:${PORT}/wings` } });
    if (req.method === 'GET' && sub === '/resources') return json(res, 200, { attributes: { current_state: server.status, is_suspended: false, resources: { memory_bytes: 268435456, cpu_absolute: 12.5, disk_bytes: 10485760, network_rx_bytes: 2048, network_tx_bytes: 4096, uptime: 3600000 } } });
    if (req.method === 'POST' && sub === '/power') { const sig = body.signal; server.status = { start: 'running', restart: 'running', stop: 'offline', kill: 'offline' }[sig] || 'running'; server.current_state = server.status; events.push(`power:${sig}`); return res.writeHead(204), res.end(); }
    if (req.method === 'POST' && sub === '/command') { events.push(`cmd:${body.command}`); return res.writeHead(204), res.end(); }

    if (req.method === 'GET' && sub === '/files/list') return json(res, 200, { data: listDir(url.searchParams.get('directory') || '/') });
    if (req.method === 'GET' && sub === '/files/contents') {
      const file = pathOf(url.searchParams.get('file'));
      if (!files.has(file)) return json(res, 404, { errors: [{ detail: 'File not found' }] });
      res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(files.get(file));
    }
    if (req.method === 'POST' && sub === '/files/write') { files.set(pathOf(body.file), String(body.content ?? '')); return res.writeHead(204), res.end(); }
    if (req.method === 'POST' && sub === '/files/create-folder') { folders.add(pathOf((body.root === '/' ? '' : body.root) + '/' + body.name)); return res.writeHead(204), res.end(); }
    if (req.method === 'POST' && sub === '/files/rename') {
      const root = body.root === '/' ? '' : body.root;
      for (const [from, to] of Object.entries(body.files || {})) {
        const src = pathOf(root + '/' + from), dst = pathOf(root + '/' + to);
        if (files.has(src)) { files.set(dst, files.get(src)); files.delete(src); }
        if (folders.has(src)) { folders.delete(src); folders.add(dst); }
      }
      return res.writeHead(204), res.end();
    }
    if (req.method === 'POST' && sub === '/files/delete') {
      const root = body.root === '/' ? '' : body.root;
      for (const name of body.files || []) { const p = pathOf(root + '/' + name); files.delete(p); folders.delete(p); for (const f of [...files.keys()]) if (f.startsWith(p + '/')) files.delete(f); }
      return res.writeHead(204), res.end();
    }
    if (req.method === 'POST' && sub === '/files/copy') return res.writeHead(204), res.end();
    if (req.method === 'POST' && sub === '/files/compress') { const name = (body.files?.[0] || 'archive') + '.tar.gz'; files.set(pathOf((body.root === '/' ? '' : body.root) + '/' + name), 'archived'); return json(res, 200, { attributes: { name, size: 8 } }); }
    if (req.method === 'POST' && sub === '/files/decompress') { folders.add(pathOf((body.root === '/' ? '' : body.root) + '/' + String(body.file).replace(/\.(zip|tar\.gz|tgz|tar|rar|7z|gz)$/i, ''))); return res.writeHead(204), res.end(); }
    if (req.method === 'POST' && sub === '/files/chmod') return res.writeHead(204), res.end();
    if (req.method === 'POST' && sub === '/files/pull') return res.writeHead(204), res.end();
    if (req.method === 'GET' && sub === '/files/download') {
      const file = pathOf(url.searchParams.get('file'));
      return json(res, 200, { attributes: { url: `http://127.0.0.1:${PORT}/wings-download?file=${encodeURIComponent(file)}` } });
    }
    if (req.method === 'GET' && sub === '/files/upload') return json(res, 200, { attributes: { url: `http://127.0.0.1:${PORT}/wings-upload` } });

    if (req.method === 'GET' && sub === '/startup') return json(res, 200, { data: startupVars.map((v) => ({ attributes: v })), meta: { startup_command: 'node index.js', raw_startup_command: '{{MAIN_FILE}}', docker_images: { 'ghcr.io/pterodactyl/yolks:nodejs_20': 'Node.js 20' } } });
    if (req.method === 'PUT' && sub === '/startup/variable') { const v = startupVars.find((x) => x.env_variable === body.key); if (v) v.server_value = body.value; return json(res, 200, { attributes: v }); }

    if (req.method === 'GET' && sub === '/users') return json(res, 200, { data: subusers.map((s) => ({ attributes: s })) });
    if (req.method === 'POST' && sub === '/users') { const s = { uuid: 'sub-' + Date.now(), email: body.email, created_at: new Date().toISOString(), permissions: body.permissions || [] }; subusers.push(s); return json(res, 201, { attributes: s }); }
    if (req.method === 'POST' && sub.startsWith('/users/')) { const uuid = sub.split('/')[2]; const s = subusers.find((u) => u.uuid === uuid); if (s) s.permissions = body.permissions || []; return json(res, 200, { attributes: s || {} }); }
    if (req.method === 'DELETE' && sub.startsWith('/users/')) { const uuid = sub.split('/')[2]; subusers = subusers.filter((u) => u.uuid !== uuid); return res.writeHead(204), res.end(); }

    if (req.method === 'GET' && sub.startsWith('/backups')) return json(res, 200, { data: backups.map((b) => ({ attributes: b })), meta: { pagination: { total: backups.length }, backup_count: backups.length } });
    if (req.method === 'POST' && sub === '/backups') { const b = { uuid: 'bk-' + Date.now(), name: body.name || 'Backup', bytes: 1024, is_successful: true, is_locked: false, created_at: new Date().toISOString() }; backups.push(b); return json(res, 201, { attributes: b }); }
    if (req.method === 'DELETE' && sub.startsWith('/backups/')) { const uuid = sub.split('/')[2]; backups = backups.filter((b) => b.uuid !== uuid); return res.writeHead(204), res.end(); }
    if (req.method === 'POST' && sub.endsWith('/lock')) { const uuid = sub.split('/')[2]; const b = backups.find((x) => x.uuid === uuid); if (b) b.is_locked = !b.is_locked; return json(res, 200, { attributes: b || {} }); }
    if (req.method === 'POST' && sub.endsWith('/restore')) return res.writeHead(204), res.end();
    if (req.method === 'GET' && sub.endsWith('/download')) return json(res, 200, { attributes: { url: 'http://127.0.0.1:4100/wings-download?file=backup' } });

    if (req.method === 'GET' && sub === '/network/allocations') return json(res, 200, { data: allocations.map((a) => ({ attributes: a })) });
    if (req.method === 'POST' && sub === '/network/allocations') { const a = { id: allocationsNext++, ip: 'mock.local', port: 25565 + allocationsNext, alias: null, notes: null, is_default: false }; allocations.push(a); return json(res, 201, { attributes: a }); }
    if (req.method === 'POST' && sub.match(/\/network\/allocations\/\d+\/primary$/)) { const aid = Number(sub.split('/')[3]); allocations.forEach((a) => { a.is_default = a.id === aid; }); return json(res, 200, { attributes: allocations.find((a) => a.id === aid) || {} }); }
    if (req.method === 'POST' && sub.match(/\/network\/allocations\/\d+$/)) { const aid = Number(sub.split('/')[3]); const a = allocations.find((x) => x.id === aid); if (a) a.notes = body.notes; return json(res, 200, { attributes: a || {} }); }
    if (req.method === 'DELETE' && sub.match(/\/network\/allocations\/\d+$/)) { const aid = Number(sub.split('/')[3]); allocations = allocations.filter((a) => a.id !== aid); return res.writeHead(204), res.end(); }

    if (req.method === 'POST' && sub === '/settings/rename') { server.name = body.name; return res.writeHead(204), res.end(); }
    if (req.method === 'PUT' && sub === '/settings/docker-image') { server.docker_image = body.docker_image; return res.writeHead(204), res.end(); }
    if (req.method === 'GET' && sub.startsWith('/activity')) return json(res, 200, { data: activity.map((a) => ({ attributes: a })) });

    return json(res, 404, { errors: [{ detail: 'Unhandled client endpoint ' + sub }] });
  }

  // Wings mock endpoints
  if (path === '/wings-download') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('mock file content for ' + url.searchParams.get('file')); }
  if (path === '/wings-upload' && req.method === 'POST') { return res.writeHead(204), res.end(); }
  return json(res, 404, { error: 'Mock: not found ' + path });
});

// ── Wings WebSocket mock ──
const wss = new WebSocketServer({ server: httpServer, path: '/wings' });
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.event === 'auth') {
      ws.send(JSON.stringify({ event: 'auth success', args: [null] }));
      ws.send(JSON.stringify({ event: 'status', args: [server.status] }));
      ws.send(JSON.stringify({ event: 'stats', args: [JSON.stringify({ memory_bytes: 268435456, memory_limit_bytes: 1073741824, cpu_absolute: 12.5, disk_bytes: 10485760, network: { rx_bytes: 2048, tx_bytes: 4096 }, uptime: 3600000, state: server.status })] }));
      ws.send(JSON.stringify({ event: 'console output', args: ['[Mock] Server ready. Ketik "say halo" untuk mencoba.'] }));
    }
    if (msg.event === 'send command') {
      ws.send(JSON.stringify({ event: 'console output', args: [`[Mock] perintah diterima: ${msg.args?.[0]}`] }));
      events.push(`ws-cmd:${msg.args?.[0]}`);
    }
    if (msg.event === 'send stats') {
      ws.send(JSON.stringify({ event: 'stats', args: [JSON.stringify({ memory_bytes: 290000000, memory_limit_bytes: 1073741824, cpu_absolute: 21.4, disk_bytes: 10485760, network: { rx_bytes: 4096, tx_bytes: 8192 }, uptime: 3660000, state: server.status })] }));
    }
  });
});

httpServer.listen(PORT, '127.0.0.1', () => console.log('Mock Pterodactyl on', PORT));

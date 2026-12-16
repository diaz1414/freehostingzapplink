const http = require('node:http');
const https = require('node:https');
const { WebSocket, WebSocketServer } = require('ws');
const cookieSignature = require('cookie-signature');
const db = require('../db');
const config = require('../config');
const ptero = require('./ptero');
const { ensurePanelIdentity } = require('./panelIdentity');

/**
 * Ruang Kontrol Server realtime.
 * Browser <-> WebSocket kita <-> WebSocket Wings (Pterodactyl).
 * Token Wings dan Client API key TIDAK PERNAH dikirim ke browser.
 */

const CONSOLE_BUFFER_LIMIT = config.ptero.control.consoleBufferLines;
const METRICS_POLL_MS = config.ptero.control.metricsPollMs;
const SESSION_COOKIE = 'zapplink.sid';
const MAX_WS_PER_USER = 12;

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const sessions = new Map(); // WebSocket.browser -> Conn
const serverHub = new Map(); // `${serverId}` -> { conns: Set<Conn> } (upstream sharing opsional dimatikan; 1 conn per socket)
const consoleBuffers = new Map(); // serverId -> array of lines
const jobs = new Map(); // jobId -> { userId, serverId, status, title, total, done, startedAt, finishedAt, error, files:[], result }

function sessionSecret() { return config.sessionSecret || 'zapplink-session-fallback'; }

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function authenticateUpgrade(req) {
  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies[SESSION_COOKIE];
  if (!raw) return null;
  // express-session menandatangani cookie dengan format "s:<sid>.<signature>".
  const unsigned = cookieSignature.unsign(raw.startsWith('s:') ? raw.slice(2) : raw, sessionSecret());
  if (!unsigned) return null;
  const row = db.prepare('SELECT sess, expire FROM sessions WHERE sid=? AND expire>?').get(unsigned, Date.now());
  if (!row) return null;
  try {
    const sess = JSON.parse(row.sess);
    if (!sess?.userId) return null;
    const user = db.prepare('SELECT id,username,status FROM users WHERE id=?').get(sess.userId);
    if (!user || user.status === 'suspended') return null;
    return user;
  } catch { return null; }
}

function recordActivity(serverId, userId, action, detail) {
  try {
    db.prepare('INSERT INTO server_activity(server_id,user_id,action,detail) VALUES(?,?,?,?)').run(serverId, userId, action, String(detail || '').slice(0, 500));
  } catch (error) { console.error('activity log failed:', error.message); }
}

function pushConsole(serverId, line) {
  let buffer = consoleBuffers.get(serverId);
  if (!buffer) { buffer = []; consoleBuffers.set(serverId, buffer); }
  buffer.push(line);
  if (buffer.length > CONSOLE_BUFFER_LIMIT) buffer.splice(0, buffer.length - CONSOLE_BUFFER_LIMIT);
}

function getConsoleBuffer(serverId) {
  return consoleBuffers.get(serverId) || [];
}

function safeSend(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(payload)); } catch { /* ignore */ }
  }
}

function broadcastToServer(serverId, payload) {
  for (const conn of sessions.values()) {
    if (conn.serverId === serverId) safeSend(conn.ws, payload);
  }
}

/**
 * Buka koneksi upstream ke Wings untuk satu koneksi browser.
 */
function connectUpstream(conn) {
  const { identity, server } = conn;
  let closedByUs = false;
  let upstream = null;
  let reconnectTimer = null;
  let stopped = false;
  let connectionErrorReported = false;

  async function open() {
    if (stopped) return;
    safeSend(conn.ws, { type: 'status', connection: 'connecting' });
    try {
      const creds = await ptero.getWebsocketCredentials(identity);
      if (stopped) return;
      const wsOptions = { handshakeTimeout: 12000, perMessageDeflate: false };
      let wsOrigin = '';
      try { wsOrigin = new URL(config.ptero.control.wsOrigin || config.ptero.panelUrl || config.ptero.url).origin; }
      catch { /* ws origin is optional when panel URL is unavailable */ }
      if (wsOrigin) wsOptions.origin = wsOrigin;
      upstream = new WebSocket(creds.socket, wsOptions);
      let rejectedHandshake = false;

      upstream.on('open', () => {
        if (stopped) { try { upstream.close(); } catch { /* ignore */ } return; }
        safeSend(conn.ws, { type: 'status', connection: 'connected' });
        try {
          upstream.send(JSON.stringify({ event: 'auth', args: [creds.token] }));
          upstream.send(JSON.stringify({ event: 'send logs', args: [null] }));
          upstream.send(JSON.stringify({ event: 'send stats', args: [null] }));
        } catch { /* ignore */ }
      });

      upstream.on('message', (raw) => {
        let payload;
        try { payload = JSON.parse(raw.toString()); } catch { return; }
        handleUpstreamEvent(conn, payload, upstream, creds).catch((error) => console.error('control upstream handler error:', error.message));
      });

      upstream.on('close', () => {
        if (closedByUs || stopped) return;
        safeSend(conn.ws, { type: 'status', connection: 'reconnecting' });
        reconnectTimer = setTimeout(() => { open().catch(() => scheduleReconnect()); }, 3000);
      });

      upstream.on('unexpected-response', (request, response) => {
        rejectedHandshake = true;
        const status = Number(response.statusCode) || 0;
        response.resume();
        if (status === 401 || status === 403) {
          stopped = true;
          clearTimeout(reconnectTimer);
          const message = status === 403
            ? 'Wings menolak koneksi console (403). Periksa Origin panel di konfigurasi node atau atur PTERO_WS_ORIGIN.'
            : 'Wings menolak token koneksi console (401). Periksa sinkronisasi panel dan node.';
          console.error(`Console WebSocket ditolak Wings dengan HTTP ${status} untuk server ${server.ptero_server_id}.`);
          safeSend(conn.ws, { type: 'error', code: 'UPSTREAM_REJECTED', message });
          safeSend(conn.ws, { type: 'status', connection: 'disconnected' });
          upstream.terminate();
          return;
        }
        safeSend(conn.ws, { type: 'error', code: 'UPSTREAM', message: `Wings menolak handshake console (HTTP ${status || 'unknown'}).` });
        upstream.terminate();
        scheduleReconnect();
      });

      upstream.on('error', (error) => {
        if (rejectedHandshake || stopped) return;
        if (!connectionErrorReported) {
          connectionErrorReported = true;
          safeSend(conn.ws, { type: 'error', code: 'UPSTREAM', message: `Koneksi console terputus: ${error.message}` });
        }
      });
    } catch (error) {
      safeSend(conn.ws, { type: 'error', code: 'UPSTREAM_AUTH', message: error.message || 'Gagal membuka console server.' });
      safeSend(conn.ws, { type: 'status', connection: 'disconnected' });
      // Auth/key errors cannot recover by reconnecting; stop retrying to avoid repeated error toasts.
      if ([401, 403].includes(Number(error.status))) { stopped = true; return; }
      scheduleReconnect();
    }
  }

  function scheduleReconnect() {
    if (stopped) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => { open().catch(() => scheduleReconnect()); }, 5000);
  }

  function sendUpstream(event, args = [null]) {
    if (upstream && upstream.readyState === WebSocket.OPEN) {
      try { upstream.send(JSON.stringify({ event, args })); return true; } catch { return false; }
    }
    return false;
  }

  function close() {
    stopped = true;
    closedByUs = true;
    clearTimeout(reconnectTimer);
    if (upstream) { try { upstream.close(); } catch { /* ignore */ } }
  }

  function isAuthed() { return upstream && upstream.readyState === WebSocket.OPEN; }

  return { open, close, sendUpstream, isAuthed };
}

function normalizePath(pathname) {
  const clean = String(pathname || '/').replace(/\\/g, '/').replace(/\/+/g, '/');
  return clean.startsWith('/') ? clean : `/${clean}`;
}

function parentPath(pathname) {
  const clean = normalizePath(pathname);
  if (clean === '/' || clean === '') return '/';
  const parts = clean.split('/').filter(Boolean);
  parts.pop();
  return `/${parts.join('/')}`;
}

function joinPath(base, name) {
  const clean = normalizePath(base);
  return clean === '/' ? `/${name}` : `${clean}/${name}`.replace(/\/+/g, '/');
}

async function handleUpstreamEvent(conn, payload, upstream, creds) {
  const { event } = payload || {};
  const args = Array.isArray(payload?.args) ? payload.args : [];
  const serverId = conn.serverId;

  if (event === 'auth success') {
    safeSend(conn.ws, { type: 'status', connection: 'authenticated' });
    // Kirim buffer console terakhir agar tab baru langsung punya konteks.
    const buffer = getConsoleBuffer(serverId);
    if (buffer.length) safeSend(conn.ws, { type: 'console', lines: buffer });
    // Minta status & metrik terbaru.
    conn.upstream.sendUpstream('send stats');
    return;
  }
  if (event === 'token expiring' || event === 'token expired') {
    try {
      const fresh = await ptero.getWebsocketCredentials(conn.identity);
      if (upstream.readyState === WebSocket.OPEN) upstream.send(JSON.stringify({ event: 'auth', args: [fresh.token] }));
    } catch { /* reconnect flow menangani */ }
    return;
  }
  if (event === 'console output') {
    const line = String(args[0] ?? '');
    pushConsole(serverId, line);
    broadcastToServer(serverId, { type: 'console', lines: [line] });
    return;
  }
  if (event === 'status') {
    const state = String(args[0] || 'unknown');
    db.prepare('UPDATE servers SET status=? WHERE id=?').run(state, serverId);
    broadcastToServer(serverId, { type: 'state', state });
    return;
  }
  if (event === 'stats') {
    try {
      const parsed = JSON.parse(args[0] || '{}');
      const metrics = {
        memoryBytes: Number(parsed.memory_bytes || 0),
        memoryLimitBytes: Number(parsed.memory_limit_bytes || 0),
        cpuAbsolute: Number(parsed.cpu_absolute || 0),
        diskBytes: Number(parsed.disk_bytes || 0),
        networkRx: Number(parsed.network?.rx_bytes || 0),
        networkTx: Number(parsed.network?.tx_bytes || 0),
        state: parsed.state || null
      };
      broadcastToServer(serverId, { type: 'stats', metrics });
    } catch { /* ignore bad stats */ }
    return;
  }
  if (event === 'install output') {
    const line = String(args[0] ?? '');
    broadcastToServer(serverId, { type: 'console', lines: [line], install: true });
    return;
  }
  if (event === 'install completed' || event === 'transfer logs' || event === 'transfer status') {
    safeSend(conn.ws, { type: 'install', event, args });
    return;
  }
  if (event === 'daemon message' || event === 'daemon error') {
    broadcastToServer(serverId, { type: 'console', lines: [`[daemon] ${args[0] ?? ''}`] });
    return;
  }
  if (event === 'jwt error') {
    safeSend(conn.ws, { type: 'error', code: 'JWT', message: 'Token console kedaluwarsa, menyambung ulang…' });
    return;
  }
}

function startMetricsFallback(conn) {
  const timer = setInterval(async () => {
    if (conn.ws.readyState !== WebSocket.OPEN) return clearInterval(timer);
    // Hanya polling REST bila upstream belum mengirim stats (mis. belum auth).
    if (conn.upstream?.isAuthed()) return;
    try {
      const metrics = await ptero.getResources(conn.identity);
      safeSend(conn.ws, { type: 'stats', metrics, state: metrics.state });
    } catch { /* diamkan, reconnect flow menangani */ }
  }, METRICS_POLL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

function attachConnection(ws, user) {
  let conn = null;
  const send = (payload) => safeSend(ws, payload);

  ws.on('message', async (raw) => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return send({ type: 'error', code: 'BAD_JSON', message: 'Pesan tidak valid.' }); }
    try {
      if (message.type === 'ping') return send({ type: 'pong', t: Date.now() });
      if (message.type === 'attach') {
        if (conn?.upstream) conn.upstream.close();
        const server = db.prepare('SELECT * FROM servers WHERE id=? AND user_id=?').get(Number(message.serverId), user.id);
        if (!server) return send({ type: 'error', code: 'NOT_OWNED', message: 'Server tidak ditemukan pada akun ini.' });
        if (!ptero.controlConfigured()) return send({ type: 'error', code: 'NOT_CONFIGURED', message: 'Ruang Kontrol belum dikonfigurasi admin (PTERO_CLIENT_KEY).' });
        try {
          const identity = await ensurePanelIdentity(user.id);
          if (!identity) return send({ type: 'error', code: 'PANEL_IDENTITY_REQUIRED', message: 'Tambahkan email akun sebelum membuka kontrol Pterodactyl.' });
          const panelServer = await ptero.getServer(server.ptero_server_id);
          await ptero.assertServerAccess(panelServer, identity, {
            ownerId: config.ptero.serverOwnerId,
            identifier: server.identifier,
            repairSubuser: true
          });
          const identifier = server.identifier || panelServer.identifier || await ptero.ensureIdentifier(server);
          if (!identifier) return send({ type: 'error', code: 'NO_IDENTIFIER', message: 'Identifier server belum tersedia.' });
          db.prepare('UPDATE servers SET identifier=? WHERE id=?').run(identifier, server.id);
          const next = {
            ws, user, server, serverId: server.id,
            identity: identifier,
            upstream: null,
            metricsTimer: null
          };
          const upstream = connectUpstream(next);
          next.upstream = upstream;
          conn = next;
          sessions.set(ws, conn);
          next.metricsTimer = startMetricsFallback(next);
          send({ type: 'attached', serverId: server.id, identifier });
          upstream.open();
        } catch (error) {
          send({ type: 'error', code: 'ATTACH_FAILED', message: error.message });
        }
        return;
      }
      if (!conn) return send({ type: 'error', code: 'NOT_ATTACHED', message: 'Pilih server terlebih dahulu.' });

      if (message.type === 'command') {
        const command = String(message.command || '').trim();
        if (!command) return;
        const sent = conn.upstream.sendUpstream('send command', [command]);
        if (!sent) {
          // Fallback via REST Client API bila websocket belum siap.
          try { await ptero.sendCommand(conn.identity, command); }
          catch (error) { return send({ type: 'error', code: 'COMMAND_FAILED', message: error.message }); }
        }
        recordActivity(conn.serverId, conn.user.id, 'console.command', command.slice(0, 200));
        const line = `> ${command}`;
        pushConsole(conn.serverId, line);
        broadcastToServer(conn.serverId, { type: 'console', lines: [line] });
        return;
      }
      if (message.type === 'power') {
        const signal = String(message.signal || '');
        if (!['start', 'stop', 'restart', 'kill'].includes(signal)) return send({ type: 'error', code: 'BAD_SIGNAL', message: 'Aksi power tidak dikenal.' });
        try { await ptero.sendPower(conn.identity, signal); }
        catch (error) { return send({ type: 'error', code: 'POWER_FAILED', message: error.message }); }
        recordActivity(conn.serverId, conn.user.id, `power.${signal}`, '');
        broadcastToServer(conn.serverId, { type: 'power', signal });
        return;
      }
      if (message.type === 'refresh-stats') {
        conn.upstream.sendUpstream('send stats');
        return;
      }
      if (message.type === 'detach') {
        if (conn.upstream) conn.upstream.close();
        if (conn.metricsTimer) conn.metricsTimer();
        sessions.delete(ws);
        conn = null;
        send({ type: 'detached' });
        return;
      }
    } catch (error) {
      send({ type: 'error', code: 'SERVER_ERROR', message: error.message || 'Terjadi kendala pada console.' });
    }
  });

  ws.on('close', () => {
    if (conn?.upstream) conn.upstream.close();
    if (conn?.metricsTimer) conn.metricsTimer();
    sessions.delete(ws);
  });
  ws.on('error', () => { /* ditangani close */ });

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  send({ type: 'hello', user: { id: user.id, username: user.username } });
}

function upgradeHandler(req, socket, head) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return socket.destroy(); }
  if (url.pathname !== '/ws/control') return socket.destroy();
  const user = authenticateUpgrade(req);
  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  const userConnections = [...sessions.values()].filter((c) => c.user.id === user.id).length;
  if (userConnections >= MAX_WS_PER_USER) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => attachConnection(ws, user));
}

function attachToServer(httpServer) {
  httpServer.on('upgrade', (req, socket, head) => upgradeHandler(req, socket, head));
}

/* ───────────── Background jobs untuk kompres/ekstrak & unggah arsip ───────────── */

function createJob({ userId, serverId, title, type, files = [] }) {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const job = { id, userId, serverId, title, type, status: 'running', files, progress: 0, result: null, error: null, createdAt: Date.now(), finishedAt: null };
  jobs.set(id, job);
  return job;
}

function updateJob(id, patch) {
  const job = jobs.get(id);
  if (!job) return null;
  Object.assign(job, patch);
  if (job.status !== 'running' && !job.finishedAt) job.finishedAt = Date.now();
  broadcastToServer(job.serverId, { type: 'job', job: publicJob(job, jobs.get(job.id)?.userId) });
  return job;
}

function publicJob(job, userId) {
  if (!job || job.userId !== userId) return null;
  return { id: job.id, serverId: job.serverId, title: job.title, type: job.type, status: job.status, files: job.files, result: job.result, error: job.error, createdAt: job.createdAt, finishedAt: job.finishedAt };
}

function getJob(id, userId) {
  return publicJob(jobs.get(id), userId);
}

function listJobs(userId, serverId) {
  return [...jobs.values()].filter((job) => job.userId === userId && job.serverId === serverId).slice(-10).reverse().map((job) => publicJob(job, userId));
}

// Bersihkan job lama setiap 10 menit.
const cleanupTimer = setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, job] of jobs) if (job.createdAt < cutoff) jobs.delete(id);
}, 10 * 60 * 1000);
cleanupTimer.unref?.();

// Heartbeat WS.
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  });
}, 30000);
heartbeat.unref?.();

module.exports = {
  attachToServer, recordActivity, createJob, updateJob, getJob, listJobs,
  getConsoleBuffer, pushConsole, normalizePath, parentPath, joinPath, broadcastToServer
};

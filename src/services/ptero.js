const crypto = require('node:crypto');
const config = require('../config');

class PteroError extends Error {
  constructor(message, status = 502, body = null) {
    super(message);
    this.name = 'PteroError';
    this.status = status;
    this.body = body;
  }
}

function configured() {
  return Boolean(config.ptero.url && config.ptero.key);
}

async function request(method, endpoint, body) {
  if (!configured()) throw new PteroError('Integrasi Pterodactyl belum dikonfigurasi.', 503);
  let response;
  try {
    response = await fetch(`${config.ptero.url}/api/application${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.ptero.key}`,
        Accept: 'Application/vnd.pterodactyl.v1+json',
        'Content-Type': 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(config.ptero.timeout)
    });
  } catch (error) {
    throw new PteroError(error.name === 'TimeoutError' ? 'Panel Pterodactyl tidak merespons tepat waktu.' : 'Tidak dapat terhubung ke panel Pterodactyl.', 502);
  }
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = { raw }; }
  if (!response.ok) {
    const detail = data?.errors?.map((item) => item.detail || item.code).filter(Boolean).join('; ');
    const rawMessage = detail || data?.error || '';
    const endpointPath = String(endpoint).split('?')[0];
    const message = response.status === 401 || /unauthenticated/i.test(rawMessage)
      ? `Pterodactyl menolak PTERO_APP_KEY untuk ${method} ${endpointPath}. Pastikan nilainya adalah Application API key ptla_ dari panel yang sama dengan PTERO_URL, lalu restart aplikasi.`
      : response.status === 403
        ? `PTERO_APP_KEY tidak diizinkan untuk ${method} ${endpointPath}.${rawMessage ? ` Detail panel: ${rawMessage.slice(0, 240)}` : ''} Pastikan key terbaru sudah dipasang di environment hosting dan aplikasi sudah direstart.`
        : rawMessage || `Pterodactyl menolak permintaan (${response.status}).`;
    throw new PteroError(message, response.status, data);
  }
  return data;
}

function attrs(result) { return result?.attributes || result; }
function randomPassword() { return crypto.randomBytes(15).toString('base64url'); }

function panelUsername(username) {
  const clean = String(username || 'member').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 18) || 'member';
  return `${clean}_${crypto.randomBytes(3).toString('hex')}`;
}

async function getUserByEmail(email) {
  const query = new URLSearchParams({ 'filter[email]': email, per_page: '100' });
  const result = await request('GET', `/users?${query}`);
  return (result?.data || []).map(attrs).find((user) => user.email?.toLowerCase() === email.toLowerCase()) || null;
}

async function createPanelUser({ email, username }) {
  if (!email) throw new PteroError('Tambahkan alamat email pada akun sebelum membuat server.', 400);
  const existing = await getUserByEmail(email);
  if (existing) return { user: existing, credentials: null };
  const password = randomPassword();
  const generatedUsername = panelUsername(username);
  const nameParts = String(username || 'Zapplink User').split(/[._-]+/).filter(Boolean);
  const firstName = (nameParts.shift() || 'Zapplink').slice(0, 191);
  const lastName = (nameParts.join(' ') || 'User').slice(0, 191);
  let response;
  try {
    response = await request('POST', '/users', {
      email, username: generatedUsername, first_name: firstName, last_name: lastName,
      password, language: 'en', root_admin: false
    });
  } catch (error) {
    // A dashboard request and a deploy can provision the same account at the same time.
    const createdByAnotherRequest = await getUserByEmail(email).catch(() => null);
    if (createdByAnotherRequest) return { user: createdByAnotherRequest, credentials: null };
    throw error;
  }
  return { user: attrs(response), credentials: { username: generatedUsername, password } };
}

async function resetPanelPassword(pteroUserId, username) {
  const password = randomPassword();
  const existing = attrs(await request('GET', `/users/${encodeURIComponent(pteroUserId)}`));
  const nextUsername = panelUsername(username || existing.username || 'zapplink');
  await request('PATCH', `/users/${encodeURIComponent(pteroUserId)}`, {
    email: existing.email, username: nextUsername,
    first_name: existing.first_name || 'Zapplink', last_name: existing.last_name || 'User',
    language: existing.language || 'en', password
  });
  return { username: nextUsername, password };
}

async function listServers() {
  const collected = [];
  let next = '/servers?per_page=100';
  while (next) {
    const result = await request('GET', next.replace(/^.*\/api\/application/, ''));
    collected.push(...(result?.data || []).map(attrs));
    const link = result?.meta?.pagination?.links?.next;
    next = link ? link.replace(config.ptero.url, '').replace('/api/application', '') : null;
    if (collected.length > 10000) break;
  }
  return collected;
}

async function getServer(serverId) {
  const result = await request('GET', `/servers/${encodeURIComponent(serverId)}`);
  return attrs(result);
}

async function createServer({ userId, name, eggId, limits }) {
  const egg = await getEggConfig(eggId);
  const payload = {
    name: String(name).slice(0, 100), user: userId, egg: eggId,
    docker_image: egg.image,
    startup: egg.startup,
    environment: egg.environment,
    limits: { memory: limits.memory, swap: limits.swap, disk: limits.disk, io: limits.io, cpu: limits.cpu },
    feature_limits: config.ptero.featureLimits,
    allocation: { default: await firstAllocation() }
  };
  // Jangan ikutkan PTERO_CLIENT_KEY di payload server milik user.
  return attrs(await request('POST', '/servers', payload));
}

function nextPageEndpoint(result) {
  const link = result?.meta?.pagination?.links?.next;
  return link ? link.replace(config.ptero.url, '').replace('/api/application', '') : null;
}

async function listApplicationCollection(firstEndpoint) {
  const collected = [];
  let endpoint = firstEndpoint;
  while (endpoint) {
    const result = await request('GET', endpoint);
    collected.push(...(result?.data || []).map(attrs));
    endpoint = nextPageEndpoint(result);
    if (collected.length > 10000) break;
  }
  return collected;
}

function isFreeAllocation(allocation) {
  if (allocation.assigned === true) return false;
  return allocation.assigned === false || allocation.server_id === null;
}

async function firstFreeAllocationOnNode(nodeId) {
  const allocations = await listApplicationCollection(`/nodes/${encodeURIComponent(nodeId)}/allocations?per_page=100`);
  return allocations.find(isFreeAllocation) || null;
}

async function firstAllocation() {
  let nodeIds;
  if (config.ptero.nodeId) {
    // Tetap hormati node eksplisit bila admin memang mengaturnya.
    nodeIds = [config.ptero.nodeId];
  } else {
    // Mode auto: cari node yang bisa dibaca key lalu pilih allocation kosong pertama.
    let nodes;
    try {
      nodes = await listApplicationCollection('/nodes?per_page=100');
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        throw new PteroError('Auto-detect node memerlukan izin Application API untuk membaca Nodes dan Allocations. Berikan izin tersebut atau isi PTERO_NODE_ID manual.', error.status, error.body);
      }
      throw error;
    }
    nodeIds = nodes.map((node) => Number(node.id)).filter((id) => Number.isInteger(id) && id > 0);
    if (!nodeIds.length) {
      throw new PteroError('Panel tidak menampilkan node untuk auto-detect. Pastikan Application API key dapat membaca Nodes, atau isi PTERO_NODE_ID manual.', 503);
    }
  }

  let allocationPermissionError = null;
  for (const nodeId of nodeIds) {
    try {
      const allocation = await firstFreeAllocationOnNode(nodeId);
      if (allocation) return allocation.id;
    } catch (error) {
      if (config.ptero.nodeId || ![403, 404].includes(error.status)) throw error;
      if (error.status === 403) allocationPermissionError ||= error;
    }
  }

  if (allocationPermissionError) {
    throw new PteroError('Auto-detect menemukan node, tetapi Application API key tidak dapat membaca allocation. Berikan izin baca Allocations atau isi PTERO_NODE_ID manual.', 403, allocationPermissionError.body);
  }
  throw new PteroError('Tidak ada allocation kosong di node yang tersedia. Tambahkan IP:port kosong di panel Pterodactyl atau isi PTERO_NODE_ID ke node yang memiliki allocation.', 409);
}

async function updateBuild(serverId, limits) {
  return attrs(await request('PATCH', `/servers/${encodeURIComponent(serverId)}/build`, limits));
}

/**
 * Set limit spesifikasi server agar tepat mengikuti alokasi paket (memory/disk/cpu) tanpa melebihi kuota paket.
 * Dipakai saat aktivasi/upgrade paket maupun saat paket expired (penurunan ke batas Free).
 * Mengembalikan limit yang diterapkan atau null bila server tidak ditemukan.
 */
async function syncServerLimitsToPlan(server, allocation, verifiedServer = null) {
  let current = verifiedServer;
  try { if (!current) current = await getServer(server.ptero_server_id); }
  catch (error) { if (error.status === 404) return null; throw error; }
  const limits = current.limits || {};
  const next = {
    allocation: current.allocation || current.allocation_id || allocation || 1,
    memory: Math.max(0, Number(allocation?.memoryMb ?? limits.memory ?? server.memory_mb ?? 0)),
    swap: Number(limits.swap ?? config.ptero.swap),
    disk: Math.max(0, Number(allocation?.diskMb ?? limits.disk ?? server.disk_mb ?? 0)),
    io: Number(limits.io ?? config.ptero.io),
    cpu: Math.max(0, Number(allocation?.cpu ?? limits.cpu ?? server.cpu_percent ?? 0)),
    feature_limits: current.feature_limits || config.ptero.featureLimits
  };
  const unchanged = Number(limits.memory) === next.memory && Number(limits.disk) === next.disk && Number(limits.cpu) === next.cpu;
  if (!unchanged) await updateBuild(server.ptero_server_id, next);
  return next;
}

async function deleteServer(serverId) { await request('DELETE', `/servers/${encodeURIComponent(serverId)}`); }
async function reinstallServer(serverId) { await request('POST', `/servers/${encodeURIComponent(serverId)}/reinstall`, {}); }

async function listAllowedEggs() {
  const nests = await request('GET', '/nests?per_page=100');
  const explicit = config.ptero.allowedEggs.length > 0;
  const allowed = new Set(config.ptero.allowedEggs);
  const output = [];
  const nestList = (nests?.data || []).map(attrs);
  const nestEggs = new Array(nestList.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(6, nestList.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= nestList.length) return;
      const nestData = nestList[index];
      const result = await request('GET', `/nests/${nestData.id}/eggs?per_page=100`);
      nestEggs[index] = { nestData, eggs: result?.data || [] };
    }
  });
  await Promise.all(workers);
  for (const { nestData, eggs } of nestEggs) {
    for (const item of eggs) {
      const egg = attrs(item);
      // Auto-detect: bila PTERO_ALLOWED_EGGS dikosongkan, SEMUA egg di panel tersedia.
      // Jika diisi, hanya egg yang terdaftar yang ditampilkan.
      if (explicit && !allowed.has(Number(egg.id))) continue;
      const images = egg.docker_images || {};
      const imageList = typeof images === 'string' ? [images] : Object.values(images);
      output.push({
        id: egg.id, name: egg.name, nest: nestData.name, nestId: nestData.id,
        author: egg.author || null, description: egg.description || '',
        startup: egg.startup || '',
        image: imageList[0] || null,
        images: imageList,
        runtime: detectRuntime(egg.name, `${egg.description || ''} ${imageList.join(' ')}`)
      });
    }
  }
  return output;
}

/**
 * Tebak runtime dari nama egg / docker image / deskripsi.
 * Dipakai untuk mengelompokkan pilihan deploy (Node.js, Python, Bun, dll).
 */
function detectRuntime(name = '', extra = '') {
  const haystack = `${name} ${extra}`.toLowerCase();
  if (/\bbun\b/.test(haystack)) return { key: 'bun', label: 'Bun', icon: 'bun' };
  if (/node(\.?js)?|nvm|npm|yarn|pnpm/.test(haystack)) return { key: 'nodejs', label: 'Node.js', icon: 'node' };
  if (/python|py3|pip|flask|django|fastapi|uvicorn|gunicorn/.test(haystack)) return { key: 'python', label: 'Python', icon: 'python' };
  if (/go(lang)?\b/.test(haystack)) return { key: 'go', label: 'Go', icon: 'go' };
  if (/java|jdk|jre|spring|paper|spigot|purpur|forge|fabric|velocity|bungeecord|minecraft/.test(haystack)) return { key: 'java', label: 'Java / Game', icon: 'java' };
  if (/php|laravel|wordpress|composer/.test(haystack)) return { key: 'php', label: 'PHP', icon: 'php' };
  if (/ruby|rails|gem/.test(haystack)) return { key: 'ruby', label: 'Ruby', icon: 'ruby' };
  if (/\.net|dotnet|c#|csharp/.test(haystack)) return { key: 'dotnet', label: '.NET', icon: 'dotnet' };
  if (/rust|cargo/.test(haystack)) return { key: 'rust', label: 'Rust', icon: 'rust' };
  if (/git|source/.test(haystack)) return { key: 'generic', label: 'Generic', icon: 'generic' };
  return { key: 'other', label: 'Lainnya', icon: 'other' };
}

async function getEggConfig(eggId) {
  // Izinkan egg apa pun yang benar-benar ada di panel bila PTERO_ALLOWED_EGGS kosong (auto-detect).
  const allowed = config.ptero.allowedEggs;
  if (allowed.length && !allowed.includes(Number(eggId))) throw new PteroError('Egg ini tidak diizinkan.', 400);
  const eggs = await listAllowedEggs();
  const selected = eggs.find((egg) => Number(egg.id) === Number(eggId));
  if (!selected) throw new PteroError('Egg tidak ditemukan pada panel.', 404);
  const result = await request('GET', `/nests/${selected.nestId}/eggs/${selected.id}?include=variables`);
  const egg = attrs(result);
  const variables = egg.relationships?.variables?.data || [];
  const supplied = config.ptero.startupVariables;
  const environment = {};
  for (const entry of variables) {
    const variable = attrs(entry);
    const name = variable.env_variable;
    if (!name) continue;
    const value = Object.hasOwn(supplied, name) ? supplied[name] : variable.default_value;
    const required = variable.rules && /required/.test(variable.rules);
    if ((value === null || value === undefined || value === '') && required) {
      throw new PteroError(`Isi variabel egg ${name} pada PTERO_STARTUP_VARIABLES.`, 503);
    }
    if (value !== null && value !== undefined) environment[name] = value;
  }
  const images = egg.docker_images || {};
  const image = config.ptero.image || (typeof images === 'string' ? images : Object.values(images)[0]);
  if (!image) throw new PteroError('Egg tidak menyediakan Docker image.', 422);
  return { startup: config.ptero.startup || egg.startup || 'bash', image, environment };
}

async function updateStartup(serverId, eggId) {
  const egg = await getEggConfig(eggId);
  return attrs(await request('PATCH', `/servers/${encodeURIComponent(serverId)}/startup`, {
    egg: Number(eggId), startup: egg.startup, image: egg.image, environment: egg.environment, skip_scripts: false
  }));
}

/* ──────────────────────────────────────────────────────────────────────────
 * CLIENT API — Ruang Kontrol Server (berjalan di backend, key tak pernah ke frontend)
 * Menggunakan root-admin Client API key (ptlc_...) agar bisa mengelola semua
 * server milik user aplikasi ini. Kepemilikan user_id <-> server_id tetap
 * divalidasi di SQLite dan dikonfirmasi melalui Pterodactyl API pada setiap request.
 * ────────────────────────────────────────────────────────────────────────── */

function controlConfigured() {
  return Boolean(config.ptero.url && config.ptero.clientKey);
}

class ClientApiError extends PteroError {
  constructor(message, status = 502, body = null) {
    super(message, status, body);
    this.name = 'ClientApiError';
  }
}

function clientUrl(identifier, path) {
  return `${config.ptero.url}/api/client/servers/${encodeURIComponent(identifier)}${path}`;
}

async function clientFetch(url, { method = 'GET', headers = {}, body, timeout = 15000, raw = false } = {}) {
  if (!controlConfigured()) throw new ClientApiError('PTERO_CLIENT_KEY belum dikonfigurasi untuk Ruang Kontrol Server.', 503);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${config.ptero.clientKey}`, Accept: 'application/json', ...headers },
      body,
      signal: AbortSignal.timeout(timeout)
    });
  } catch (error) {
    throw new ClientApiError(error.name === 'TimeoutError' ? 'Panel tidak merespons tepat waktu.' : 'Tidak dapat terhubung ke panel.', 502);
  }
  if (raw) return response;
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!response.ok) {
    const detail = data?.errors?.map((item) => item.detail || item.code).filter(Boolean).join('; ');
    const rawMessage = detail || data?.error || '';
    const message = response.status === 401 || /unauthenticated/i.test(rawMessage)
      ? 'Pterodactyl menolak PTERO_CLIENT_KEY. Buat Client API key baru (biasanya diawali ptlc_) dan perbarui nilainya di environment hosting.'
      : response.status === 403
        ? 'PTERO_CLIENT_KEY tidak memiliki izin yang dibutuhkan. Gunakan Client API key milik admin panel dengan izin akses server.'
        : rawMessage || `Panel menolak permintaan (${response.status}).`;
    throw new ClientApiError(message, response.status >= 500 ? 502 : response.status, data);
  }
  return data;
}

/** Panggil endpoint Client API server (identifier = short id 8 karakter). */
async function clientRequest(server, method, path, body, options = {}) {
  const identifier = server.identifier;
  if (!identifier) throw new ClientApiError('Identifier server belum tersedia. Muat ulang dashboard agar data panel tersinkron.', 409);
  const headers = {};
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  return clientFetch(clientUrl(identifier, path), { method, headers, body: payload, ...options });
}

/** Konversi server lokal (id panel) menjadi identifier short bila belum ada. */
async function ensureIdentifier(server) {
  if (server.identifier) return server.identifier;
  const panelServer = await getServer(server.ptero_server_id);
  return panelServer.identifier || null;
}

// ── Console & Power ──
async function getWebsocketCredentials(identifier) {
  const data = await clientFetch(clientUrl(identifier, '/websocket'));
  // Respons 1.x: { data: { token, socket } } ; sebagian fork: { data: { token, socket } } dalam envelope.
  const creds = data?.data || data;
  if (!creds?.token || !creds?.socket) throw new ClientApiError('Kredensial WebSocket console tidak lengkap.', 502);
  return { token: creds.token, socket: creds.socket };
}

async function sendPower(identifier, signal) {
  if (!['start', 'stop', 'restart', 'kill'].includes(signal)) throw new ClientApiError('Aksi power tidak dikenal.', 400);
  await clientRequest({ identifier }, 'POST', '/power', { signal });
  return { ok: true, signal };
}

async function sendCommand(identifier, command) {
  const text = String(command || '').trim();
  if (!text) throw new ClientApiError('Perintah tidak boleh kosong.', 400);
  if (text.length > 2000) throw new ClientApiError('Perintah terlalu panjang (maks 2000 karakter).', 400);
  await clientRequest({ identifier }, 'POST', '/command', { command: text });
  return { ok: true };
}

async function getResources(identifier) {
  const data = await clientRequest({ identifier }, 'GET', '/resources');
  const a = data?.attributes || data || {};
  const r = a.resources || {};
  return {
    state: a.current_state || 'unknown',
    suspended: Boolean(a.is_suspended),
    memoryBytes: Number(r.memory_bytes || 0),
    cpuAbsolute: Number(r.cpu_absolute || 0),
    diskBytes: Number(r.disk_bytes || 0),
    networkRx: Number(r.network_rx_bytes || 0),
    networkTx: Number(r.network_tx_bytes || 0),
    uptimeMs: Number(r.uptime || 0)
  };
}

async function getServerDetails(identifier) {
  const data = await clientRequest({ identifier }, 'GET', '/');
  return attrs(data);
}

// ── Files ──
async function listFiles(identifier, directory = '/') {
  const query = new URLSearchParams({ directory });
  const data = await clientRequest({ identifier }, 'GET', `/files/list?${query}`);
  return (data?.data || []).map((item) => ({ ...attrs(item) }));
}

async function readFile(identifier, file) {
  const query = new URLSearchParams({ file });
  const response = await clientFetch(clientUrl(identifier, `/files/contents?${query}`), { raw: true, timeout: 20000 });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = `Gagal membaca file (${response.status}).`;
    try { message = JSON.parse(text)?.errors?.[0]?.detail || message; } catch { /* ignore */ }
    throw new ClientApiError(message, response.status >= 500 ? 502 : response.status);
  }
  return await response.text();
}

async function writeFile(identifier, file, content) {
  const body = JSON.stringify({ file, content }); // Pterodactyl /files/write membaca raw body sebagai konten file
  const response = await clientFetch(clientUrl(identifier, '/files/write'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body, raw: true, timeout: 30000
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = `Gagal menulis file (${response.status}).`;
    try { message = JSON.parse(text)?.errors?.[0]?.detail || message; } catch { /* ignore */ }
    throw new ClientApiError(message, response.status >= 500 ? 502 : response.status);
  }
  return { ok: true };
}

async function createFolder(identifier, root, name) {
  await clientRequest({ identifier }, 'POST', '/files/create-folder', { root, name });
  return { ok: true };
}

async function renameFile(identifier, root, from, to) {
  await clientRequest({ identifier }, 'POST', '/files/rename', { root, files: { [from]: to } });
  return { ok: true };
}

async function deleteFiles(identifier, root, files) {
  await clientRequest({ identifier }, 'POST', '/files/delete', { root, files });
  return { ok: true };
}

async function copyFile(identifier, location) {
  await clientRequest({ identifier }, 'POST', '/files/copy', { location });
  return { ok: true };
}

async function compressFiles(identifier, root, files) {
  const data = await clientRequest({ identifier }, 'POST', '/files/compress', { root, files });
  return attrs(data);
}

async function decompressFile(identifier, root, file) {
  await clientRequest({ identifier }, 'POST', '/files/decompress', { root, file }, { timeout: 120000 });
  return { ok: true };
}

async function chmodFiles(identifier, root, files, mode) {
  await clientRequest({ identifier }, 'POST', '/files/chmod', { root, files, mode });
  return { ok: true };
}

async function pullFile(identifier, url, directory, filename) {
  await clientRequest({ identifier }, 'POST', '/files/pull', { url, directory, filename }, { timeout: 30000 });
  return { ok: true };
}

/** Buat signed URL download (dipakai backend untuk streaming ke user, atau dikembalikan). */
async function getDownloadUrl(identifier, file) {
  const query = new URLSearchParams({ file });
  const data = await clientRequest({ identifier }, 'GET', `/files/download?${query}`);
  const url = data?.attributes?.url;
  if (!url) throw new ClientApiError('URL unduhan tidak tersedia.', 502);
  return url;
}

/** Buat signed URL upload ke Wings, lalu unggah buffer via multipart (field: files). */
async function uploadFile(identifier, directory, filename, buffer, contentType = 'application/octet-stream') {
  const data = await clientRequest({ identifier }, 'GET', '/files/upload');
  const url = data?.attributes?.url;
  if (!url) throw new ClientApiError('URL unggah tidak tersedia.', 502);
  const form = new FormData();
  form.set('directory', directory);
  form.append('files', new Blob([buffer], { type: contentType }), filename);
  let response;
  try {
    response = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(120000) });
  } catch (error) {
    throw new ClientApiError(error.name === 'TimeoutError' ? 'Unggah file melebihi batas waktu.' : 'Gagal mengunggah file ke node server.', 502);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new ClientApiError(text?.slice(0, 200) || `Node menolak unggahan (${response.status}).`, response.status >= 500 ? 502 : response.status);
  }
  return { ok: true, filename };
}

// ── Startup ──
async function getStartup(identifier) {
  const data = await clientRequest({ identifier }, 'GET', '/startup');
  return {
    variables: (data?.data || []).map((item) => attrs(item)),
    startupCommand: data?.meta?.startup_command || '',
    rawStartupCommand: data?.meta?.raw_startup_command || '',
    dockerImages: data?.meta?.docker_images || {}
  };
}

async function updateStartupVariable(identifier, key, value) {
  const data = await clientRequest({ identifier }, 'PUT', '/startup/variable', { key, value });
  return attrs(data);
}

// ── Subusers ──
const SUBUSER_PERMISSIONS = [
  ['websocket.connect', 'Connect to console'],
  ['control.console', 'Send console command'],
  ['control.start', 'Start server'],
  ['control.stop', 'Stop & restart server'],
  ['control.restart', 'Restart server'],
  ['file.read', 'View files'],
  ['file.read-content', 'Read file contents'],
  ['file.create', 'Create files/folders'],
  ['file.update', 'Edit files'],
  ['file.delete', 'Delete files'],
  ['file.archive', 'Compress/extract files'],
  ['file.sftp', 'Use SFTP'],
  ['startup.read', 'View startup'],
  ['startup.update', 'Edit variables'],
  ['startup.docker-image', 'Change Docker image'],
  ['allocation.read', 'View allocations'],
  ['allocation.create', 'Add allocation'],
  ['allocation.update', 'Edit allocation'],
  ['allocation.delete', 'Delete allocation'],
  ['backup.read', 'View backups'],
  ['backup.create', 'Create backup'],
  ['backup.delete', 'Delete backup'],
  ['backup.download', 'Download backup'],
  ['backup.restore', 'Restore backup'],
  ['database.read', 'View databases'],
  ['database.create', 'Create database'],
  ['database.update', 'Edit database'],
  ['database.delete', 'Delete database'],
  ['database.view_password', 'View DB password'],
  ['schedule.read', 'View schedules'],
  ['schedule.create', 'Create schedule'],
  ['schedule.update', 'Edit schedule'],
  ['schedule.delete', 'Delete schedule'],
  ['user.read', 'View subusers'],
  ['user.create', 'Add subusers'],
  ['user.update', 'Edit subusers'],
  ['user.delete', 'Remove subusers'],
  ['activity.read', 'View activity'],
  ['settings.rename', 'Rename server'],
  ['settings.reinstall', 'Reinstall server']
];

async function listSubusers(identifier) {
  const data = await clientRequest({ identifier }, 'GET', '/users');
  return (data?.data || []).map((item) => attrs(item));
}

/** Verify owner/subuser access against the configured panel, repairing missing subuser access only for linked app servers. */
async function assertServerAccess(serverResult, identity, { ownerId = 0, identifier = null, repairSubuser = false } = {}) {
  const server = attrs(serverResult);
  const expectedIdentifier = String(identifier || '').trim().toLowerCase();
  const actualIdentifier = String(server.identifier || '').trim().toLowerCase();
  if (expectedIdentifier && expectedIdentifier !== actualIdentifier) {
    const error = new PteroError('ID server Pterodactyl tidak cocok dengan server yang tercatat di akun ini.', 403);
    error.code = 'PTERO_SERVER_ACCESS_DENIED';
    throw error;
  }
  const rawOwner = server.user ?? server.owner_id ?? server.user_id;
  const serverOwnerId = Number(typeof rawOwner === 'object' ? rawOwner?.id : rawOwner);
  const panelUserId = Number(identity?.id);

  if (Number.isSafeInteger(panelUserId) && panelUserId > 0 && serverOwnerId === panelUserId) return server;

  if (Number(ownerId) > 0 && serverOwnerId === Number(ownerId)) {
    const email = String(identity?.email || '').trim().toLowerCase();
    const serverIdentifier = server.identifier || identifier;
    if (!email || !serverIdentifier) {
      throw new PteroError('Email akun panel atau identifier server belum tersedia untuk memeriksa akses subuser.', 409);
    }
    if (!controlConfigured()) {
      throw new PteroError('PTERO_CLIENT_KEY diperlukan untuk memeriksa akses user pada server Owner Lock.', 503);
    }

    let subusers = await listSubusers(serverIdentifier);
    const hasAccess = () => subusers.some((subuser) => String(subuser.email || '').trim().toLowerCase() === email);
    if (hasAccess()) return server;

    if (repairSubuser && expectedIdentifier && actualIdentifier === expectedIdentifier) {
      try {
        await createSubuser(serverIdentifier, email, SUBUSER_PERMISSIONS.map(([permission]) => permission));
        return server;
      } catch (error) {
        // A duplicate subuser can race with another request. Recheck before reporting a failure.
        subusers = await listSubusers(serverIdentifier);
        if (hasAccess()) return server;
        throw error;
      }
    }
  }

  const error = new PteroError('Server ini tidak dimiliki atau tidak dibagikan ke akun Pterodactyl kamu.', 403);
  error.code = 'PTERO_SERVER_ACCESS_DENIED';
  throw error;
}

async function createSubuser(identifier, email, permissions) {
  const data = await clientRequest({ identifier }, 'POST', '/users', { email, permissions });
  return attrs(data);
}

async function updateSubuser(identifier, subuserId, permissions) {
  const data = await clientRequest({ identifier }, 'POST', `/users/${encodeURIComponent(subuserId)}`, { permissions });
  return attrs(data);
}

async function deleteSubuser(identifier, subuserId) {
  await clientRequest({ identifier }, 'DELETE', `/users/${encodeURIComponent(subuserId)}`);
  return { ok: true };
}

// ── Backups ──
async function listBackups(identifier) {
  const data = await clientRequest({ identifier }, 'GET', '/backups?per_page=50');
  return { items: (data?.data || []).map((item) => attrs(item)), total: data?.meta?.pagination?.total || (data?.data || []).length, count: data?.meta?.backup_count ?? null };
}

async function createBackup(identifier, name) {
  const data = await clientRequest({ identifier }, 'POST', '/backups', { name: name || undefined });
  return attrs(data);
}

async function deleteBackup(identifier, backupUuid) {
  await clientRequest({ identifier }, 'DELETE', `/backups/${encodeURIComponent(backupUuid)}`);
  return { ok: true };
}

async function toggleBackupLock(identifier, backupUuid) {
  const data = await clientRequest({ identifier }, 'POST', `/backups/${encodeURIComponent(backupUuid)}/lock`);
  return attrs(data);
}

async function restoreBackup(identifier, backupUuid) {
  await clientRequest({ identifier }, 'POST', `/backups/${encodeURIComponent(backupUuid)}/restore`, {}, { timeout: 60000 });
  return { ok: true };
}

async function getBackupDownloadUrl(identifier, backupUuid) {
  const data = await clientRequest({ identifier }, 'GET', `/backups/${encodeURIComponent(backupUuid)}/download`);
  return data?.attributes?.url || null;
}

// ── Network ──
async function listAllocations(identifier) {
  const data = await clientRequest({ identifier }, 'GET', '/network/allocations');
  return (data?.data || []).map((item) => attrs(item));
}

async function createAllocation(identifier) {
  const data = await clientRequest({ identifier }, 'POST', '/network/allocations');
  return attrs(data);
}

async function setPrimaryAllocation(identifier, allocationId) {
  const data = await clientRequest({ identifier }, 'POST', `/network/allocations/${encodeURIComponent(allocationId)}/primary`);
  return attrs(data);
}

async function updateAllocationNotes(identifier, allocationId, notes) {
  const data = await clientRequest({ identifier }, 'POST', `/network/allocations/${encodeURIComponent(allocationId)}`, { notes: String(notes || '').slice(0, 200) });
  return attrs(data);
}

async function deleteAllocation(identifier, allocationId) {
  await clientRequest({ identifier }, 'DELETE', `/network/allocations/${encodeURIComponent(allocationId)}`);
  return { ok: true };
}

// ── Settings ──
async function renameServer(identifier, name, description) {
  await clientRequest({ identifier }, 'POST', '/settings/rename', { name, ...(description !== undefined ? { description } : {}) });
  return { ok: true };
}

async function setDockerImage(identifier, dockerImage) {
  await clientRequest({ identifier }, 'PUT', '/settings/docker-image', { docker_image: dockerImage });
  return { ok: true };
}

// ── Activity ──
async function getActivity(identifier, perPage = 50) {
  const data = await clientRequest({ identifier }, 'GET', `/activity?per_page=${Math.min(Math.max(1, perPage), 100)}`);
  return (data?.data || []).map((item) => attrs(item));
}

module.exports = {
  PteroError, ClientApiError, configured, controlConfigured, request, attrs, createPanelUser, resetPanelPassword,
  createServer, getServer, listServers, assertServerAccess, updateBuild, syncServerLimitsToPlan, deleteServer, reinstallServer, listAllowedEggs, detectRuntime, updateStartup,
  ensureIdentifier, getWebsocketCredentials, sendPower, sendCommand, getResources, getServerDetails,
  listFiles, readFile, writeFile, createFolder, renameFile, deleteFiles, copyFile, compressFiles, decompressFile,
  chmodFiles, pullFile, getDownloadUrl, uploadFile,
  getStartup, updateStartupVariable, SUBUSER_PERMISSIONS,
  listSubusers, createSubuser, updateSubuser, deleteSubuser,
  listBackups, createBackup, deleteBackup, toggleBackupLock, restoreBackup, getBackupDownloadUrl,
  listAllocations, createAllocation, setPrimaryAllocation, updateAllocationNotes, deleteAllocation,
  renameServer, setDockerImage, getActivity
};

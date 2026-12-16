const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const multer = require('multer');
const db = require('../db');
const config = require('../config');
const security = require('../security');
const ptero = require('../services/ptero');
const control = require('../services/control');
const { asyncRoute, ownedPanelServer, cleanText } = require('./helpers');

const router = express.Router();

// Multer untuk unggah file ke container server (buffer di memori lalu diteruskan ke Wings).
const uploadBuffer = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.ptero.control.maxFileSizeMb * 1024 * 1024, files: 1 }
});

/** Validasi path relatif di dalam container (cegah traversal keluar root '/'). */
function safeRelativePath(raw, { allowRoot = false } = {}) {
  const value = String(raw ?? '/').replace(/\\/g, '/').trim();
  if (value.includes('\u0000')) throw Object.assign(new Error('Path tidak valid.'), { status: 400 });
  const segments = value.split('/').filter((part) => part && part !== '.');
  if (segments.some((part) => part === '..')) throw Object.assign(new Error('Path tidak boleh mengandung "..".'), { status: 400 });
  if (!segments.length && !allowRoot) throw Object.assign(new Error('Path file wajib diisi.'), { status: 400 });
  return `/${segments.join('/')}`;
}

function safeFileName(raw) {
  const name = cleanText(raw, 255).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+$/, '');
  if (!name) throw Object.assign(new Error('Nama file tidak valid.'), { status: 400 });
  return name;
}

function ensureControlReady(res) {
  if (!ptero.controlConfigured()) {
    res.status(503).json({ error: 'Ruang Kontrol Server belum diaktifkan. Admin perlu mengisi PTERO_CLIENT_KEY (Client API key root admin) di .env.' });
    return false;
  }
  return true;
}

/** Pastikan identifier server tersedia dan sinkron. */
async function resolveServer(req) {
  const server = await ownedPanelServer(req.user.id, req.params.id);
  if (!server.panelServer) throw new ptero.PteroError('Server tidak tersedia di panel Pterodactyl.', 404);
  if (!server.identifier) {
    const identifier = await ptero.ensureIdentifier(server);
    if (!identifier) throw Object.assign(new Error('Identifier server belum tersedia di panel.'), { status: 409 });
    db.prepare('UPDATE servers SET identifier=? WHERE id=?').run(identifier, server.id);
    server.identifier = identifier;
  }
  return server;
}

/** Bungkus handler ruang kontrol: validasi kepemilikan + konfigurasi + identifier. */
function controlRoute(handler) {
  return asyncRoute(async (req, res) => {
    if (!ensureControlReady(res)) return;
    const server = await resolveServer(req);
    return handler(req, res, server);
  });
}

// ── Ringkasan ruang kontrol (info server + izin + konfigurasi akses) ──
router.get('/:id/control', security.requireAuth, controlRoute(async (req, res, server) => {
  const [details, resources, startup, permissions] = await Promise.all([
    ptero.getServerDetails(server.identifier).catch(() => null),
    ptero.getResources(server.identifier).catch(() => null),
    ptero.getStartup(server.identifier).catch(() => null),
    Promise.resolve(ptero.SUBUSER_PERMISSIONS.map(([key, label]) => ({ key, label })))
  ]);
  const allocation = details?.allocations?.data?.find((entry) => ptero.attrs(entry)?.is_default) || details?.allocations?.data?.[0];
  const allocationAttrs = allocation ? ptero.attrs(allocation) : null;
  res.json({
    server: {
      id: server.id, name: details?.name || server.name, identifier: server.identifier,
      uuid: details?.uuid || null, eggId: server.egg_id, status: resources?.state || server.status,
      memoryMb: server.memory_mb, diskMb: server.disk_mb, cpuPercent: server.cpu_percent,
      address: allocationAttrs ? `${allocationAttrs.ip}:${allocationAttrs.port}` : null,
      allocation: allocationAttrs, sftp: details?.sftp_details || null,
      limits: details?.limits || null, featureLimits: details?.feature_limits || null,
      dockerImage: details?.docker_image || null,
      startupCommand: startup?.startupCommand || details?.invocation || null
    },
    resources,
    startup: startup ? { startupCommand: startup.startupCommand, rawStartupCommand: startup.rawStartupCommand, dockerImages: startup.dockerImages } : null,
    permissions,
    consoleBuffer: control.getConsoleBuffer(server.id),
    jobs: control.listJobs(req.user.id, server.id),
    features: {
      control: ptero.controlConfigured(),
      maxFileSizeMb: config.ptero.control.maxFileSizeMb,
      maxEditSizeKb: config.ptero.control.maxEditSizeKb,
      uploadAllowedExtensions: config.ptero.control.uploadAllowedExtensions
    }
  });
}));

// ── Power & console via REST (fallback bila WS belum tersambung) ──
router.post('/:id/power', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  const signal = String(req.body?.signal || '');
  await ptero.sendPower(server.identifier, signal);
  control.recordActivity(server.id, req.user.id, `power.${signal}`, '');
  // Update every open dashboard as soon as Pterodactyl accepts the signal.
  // This also covers browsers using the REST fallback while Wings is reconnecting.
  control.broadcastToServer(server.id, { type: 'power', signal });
  res.json({ ok: true, signal });
}));

router.post('/:id/command', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  const command = String(req.body?.command || '').trim();
  if (!command) return res.status(400).json({ error: 'Perintah tidak boleh kosong.' });
  await ptero.sendCommand(server.identifier, command);
  control.recordActivity(server.id, req.user.id, 'console.command', command.slice(0, 200));
  const line = `> ${command}`;
  control.pushConsole(server.id, line);
  control.broadcastToServer(server.id, { type: 'console', lines: [line] });
  res.json({ ok: true });
}));

router.get('/:id/resources', security.requireAuth, controlRoute(async (req, res, server) => {
  res.json(await ptero.getResources(server.identifier));
}));

// ── FILES ──
router.get('/:id/files', security.requireAuth, controlRoute(async (req, res, server) => {
  const directory = safeRelativePath(req.query.directory || '/', { allowRoot: true });
  const items = await ptero.listFiles(server.identifier, directory);
  items.sort((a, b) => Number(b.is_file) - Number(a.is_file) || String(a.name).localeCompare(String(b.name)));
  res.json({ directory, parent: control.parentPath(directory), items });
}));

router.get('/:id/files/content', security.requireAuth, controlRoute(async (req, res, server) => {
  const file = safeRelativePath(req.query.file);
  const content = await ptero.readFile(server.identifier, file);
  res.json({ file, content, size: Buffer.byteLength(content) });
}));

router.post('/:id/files/write', security.requireAuth, controlRoute(async (req, res, server) => {
  let file;
  try { file = safeRelativePath(req.body?.file); } catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
  const content = String(req.body?.content ?? '');
  if (Buffer.byteLength(content) > config.ptero.control.maxEditSizeKb * 1024) {
    return res.status(413).json({ error: `Ukuran file teks melebihi batas editor (${config.ptero.control.maxEditSizeKb} KB).` });
  }
  await ptero.writeFile(server.identifier, file, content);
  control.recordActivity(server.id, req.user.id, 'file.write', file);
  res.json({ ok: true, file, size: Buffer.byteLength(content) });
}));

router.post('/:id/files/folder', security.requireAuth, controlRoute(async (req, res, server) => {
  const root = safeRelativePath(req.body?.root || '/', { allowRoot: true });
  const name = safeFileName(req.body?.name);
  await ptero.createFolder(server.identifier, root, name);
  control.recordActivity(server.id, req.user.id, 'file.mkdir', `${root}/${name}`);
  res.json({ ok: true, path: control.joinPath(root, name) });
}));

router.post('/:id/files/rename', security.requireAuth, controlRoute(async (req, res, server) => {
  const root = safeRelativePath(req.body?.root || '/', { allowRoot: true });
  const from = safeFileName(req.body?.from);
  const to = safeFileName(req.body?.to);
  if (from === to) return res.json({ ok: true });
  await ptero.renameFile(server.identifier, root, from, to);
  control.recordActivity(server.id, req.user.id, 'file.rename', `${from} -> ${to}`);
  res.json({ ok: true, from: control.joinPath(root, from), to: control.joinPath(root, to) });
}));

router.post('/:id/files/delete', security.requireAuth, controlRoute(async (req, res, server) => {
  const root = safeRelativePath(req.body?.root || '/', { allowRoot: true });
  const files = Array.isArray(req.body?.files) ? req.body.files.map((name) => safeFileName(name)) : [];
  if (!files.length) return res.status(400).json({ error: 'Pilih minimal satu file atau folder.' });
  await ptero.deleteFiles(server.identifier, root, files);
  control.recordActivity(server.id, req.user.id, 'file.delete', files.join(', ').slice(0, 200));
  res.json({ ok: true, deleted: files });
}));

router.post('/:id/files/copy', security.requireAuth, controlRoute(async (req, res, server) => {
  const file = safeRelativePath(req.body?.file);
  await ptero.copyFile(server.identifier, file);
  control.recordActivity(server.id, req.user.id, 'file.copy', file);
  res.json({ ok: true });
}));

router.post('/:id/files/chmod', security.requireAuth, controlRoute(async (req, res, server) => {
  const root = safeRelativePath(req.body?.root || '/', { allowRoot: true });
  const files = Array.isArray(req.body?.files) ? req.body.files.map((name) => safeFileName(name)) : [];
  const mode = cleanText(req.body?.mode, 8);
  if (!files.length || !/^[0-7]{3,4}$/.test(mode)) return res.status(400).json({ error: 'File dan mode (octal, mis. 644) wajib diisi.' });
  await ptero.chmodFiles(server.identifier, root, files, mode);
  control.recordActivity(server.id, req.user.id, 'file.chmod', `${files.join(', ')} => ${mode}`);
  res.json({ ok: true });
}));

router.post('/:id/files/pull', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  const url = cleanText(req.body?.url, 500);
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'URL harus diawali http:// atau https://.' });
  const directory = safeRelativePath(req.body?.directory || '/', { allowRoot: true });
  const filename = safeFileName(req.body?.filename);
  await ptero.pullFile(server.identifier, url, directory, filename);
  control.recordActivity(server.id, req.user.id, 'file.pull', `${url} -> ${directory}/${filename}`);
  res.json({ ok: true });
}));

// Download file: stream langsung dari Wings lewat backend (token Wings tak pernah terekspos).
router.get('/:id/files/download', security.requireAuth, controlRoute(async (req, res, server) => {
  let file;
  try { file = safeRelativePath(req.query.file); } catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
  const url = await ptero.getDownloadUrl(server.identifier, file);
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!response.ok || !response.body) return res.status(502).json({ error: 'Panel gagal menyiapkan file untuk diunduh.' });
  const name = path.basename(file);
  res.setHeader('Content-Type', response.headers.get('content-type') || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/["\\\r\n]/g, '_')}"`);
  const length = response.headers.get('content-length');
  if (length) res.setHeader('Content-Length', length);
  const reader = response.body.getReader();
  try {
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (error) {
    if (!res.headersSent) res.status(502).json({ error: 'Terputus saat mengunduh file.' }); else res.destroy();
  }
  control.recordActivity(server.id, req.user.id, 'file.download', file);
}));

// Upload file (buffer -> Wings signed upload URL).
router.post('/:id/files/upload', security.requireAuth, uploadBuffer.single('file'), controlRoute(async (req, res, server) => {
  if (!req.file) return res.status(400).json({ error: 'Pilih file untuk diunggah.' });
  const directory = safeRelativePath(req.body?.directory || '/', { allowRoot: true });
  let filename;
  try { filename = safeFileName(req.file.originalname); } catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
  const allowed = config.ptero.control.uploadAllowedExtensions;
  if (allowed.length) {
    const ext = path.extname(filename).toLowerCase().replace(/^\./, '');
    if (!allowed.includes(ext)) return res.status(400).json({ error: `Ekstensi .${ext || '?'} tidak diizinkan admin.` });
  }
  await ptero.uploadFile(server.identifier, directory, filename, req.file.buffer, req.file.mimetype);
  control.recordActivity(server.id, req.user.id, 'file.upload', `${directory}/${filename}`);
  res.json({ ok: true, path: control.joinPath(directory, filename), size: req.file.size });
}));

// Kompres beberapa file/folder -> job background, hasil arsip di folder yang sama.
router.post('/:id/files/compress', security.requireAuth, controlRoute(async (req, res, server) => {
  const root = safeRelativePath(req.body?.root || '/', { allowRoot: true });
  const files = Array.isArray(req.body?.files) ? req.body.files.map((name) => safeFileName(name)) : [];
  if (!files.length) return res.status(400).json({ error: 'Pilih minimal satu file/folder untuk dikompres.' });
  const job = control.createJob({ userId: req.user.id, serverId: server.id, title: `Mengompres ${files.length} item`, type: 'compress', files });
  (async () => {
    try {
      const archive = await ptero.compressFiles(server.identifier, root, files);
      control.recordActivity(server.id, req.user.id, 'file.compress', `${files.join(', ')} -> ${archive?.name || 'arsip'}`);
      control.updateJob(job.id, { status: 'completed', result: { file: archive?.name || null, directory: root } });
    } catch (error) {
      control.updateJob(job.id, { status: 'failed', error: error.message || 'Kompres gagal.' });
    }
  })();
  res.status(202).json({ ok: true, job: control.getJob(job.id, req.user.id) });
}));

// Ekstrak/unarchive file arsip (zip, tar, tar.gz, tgz, gz, rar, 7z, dll.) di dalam container.
router.post('/:id/files/decompress', security.requireAuth, controlRoute(async (req, res, server) => {
  const root = safeRelativePath(req.body?.root || '/', { allowRoot: true });
  const file = safeFileName(req.body?.file);
  const job = control.createJob({ userId: req.user.id, serverId: server.id, title: `Mengekstrak ${file}`, type: 'decompress', files: [file] });
  (async () => {
    try {
      await ptero.decompressFile(server.identifier, root, file);
      control.recordActivity(server.id, req.user.id, 'file.decompress', `${root}/${file}`);
      control.updateJob(job.id, { status: 'completed', result: { directory: root, file } });
    } catch (error) {
      control.updateJob(job.id, { status: 'failed', error: error.message || 'Ekstrak gagal. Pastikan format arsip didukung.' });
    }
  })();
  res.status(202).json({ ok: true, job: control.getJob(job.id, req.user.id) });
}));

router.get('/:id/jobs/:jobId', security.requireAuth, asyncRoute(async (req, res) => {
  await ownedPanelServer(req.user.id, req.params.id);
  const job = control.getJob(req.params.jobId, req.user.id);
  if (!job || job.serverId !== Number(req.params.id)) return res.status(404).json({ error: 'Job tidak ditemukan.' });
  res.json({ job });
}));

// ── STARTUP ──
router.get('/:id/startup', security.requireAuth, controlRoute(async (req, res, server) => {
  res.json(await ptero.getStartup(server.identifier));
}));

router.put('/:id/startup/variable', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  const key = cleanText(req.body?.key, 120);
  if (!/^[A-Z0-9_]+$/.test(key)) return res.status(400).json({ error: 'Nama variabel tidak valid.' });
  const value = String(req.body?.value ?? '').slice(0, 2000);
  const updated = await ptero.updateStartupVariable(server.identifier, key, value);
  control.recordActivity(server.id, req.user.id, 'startup.variable', `${key} diubah`);
  res.json({ ok: true, variable: updated });
}));

router.post('/:id/startup/command', security.requireAuth, controlRoute(async (req, res) => {
  res.status(403).json({ error: 'Startup command hanya bisa diubah admin panel. Kamu dapat mengubah environment variable yang diizinkan egg.' });
}));

// ── SUBUSER ──
router.get('/:id/subusers', security.requireAuth, controlRoute(async (req, res, server) => {
  res.json({ subusers: await ptero.listSubusers(server.identifier), availablePermissions: ptero.SUBUSER_PERMISSIONS.map(([key, label]) => ({ key, label })) });
}));

router.post('/:id/subusers', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  const email = cleanText(req.body?.email, 191).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Email subuser belum valid.' });
  const allowed = new Set(ptero.SUBUSER_PERMISSIONS.map(([key]) => key));
  const permissions = Array.isArray(req.body?.permissions) ? [...new Set(req.body.permissions.map(String))].filter((key) => allowed.has(key)) : [];
  if (!permissions.length) return res.status(400).json({ error: 'Pilih minimal satu izin untuk subuser.' });
  const subuser = await ptero.createSubuser(server.identifier, email, permissions);
  control.recordActivity(server.id, req.user.id, 'subuser.create', email);
  res.status(201).json({ ok: true, subuser });
}));

router.put('/:id/subusers/:subuserId', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  const allowed = new Set(ptero.SUBUSER_PERMISSIONS.map(([key]) => key));
  const permissions = Array.isArray(req.body?.permissions) ? [...new Set(req.body.permissions.map(String))].filter((key) => allowed.has(key)) : [];
  if (!permissions.length) return res.status(400).json({ error: 'Pilih minimal satu izin untuk subuser.' });
  const subuser = await ptero.updateSubuser(server.identifier, req.params.subuserId, permissions);
  control.recordActivity(server.id, req.user.id, 'subuser.update', `${req.params.subuserId}`);
  res.json({ ok: true, subuser });
}));

router.delete('/:id/subusers/:subuserId', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  await ptero.deleteSubuser(server.identifier, req.params.subuserId);
  control.recordActivity(server.id, req.user.id, 'subuser.delete', req.params.subuserId);
  res.json({ ok: true });
}));

// ── BACKUPS ──
router.get('/:id/backups', security.requireAuth, controlRoute(async (req, res, server) => {
  res.json(await ptero.listBackups(server.identifier));
}));

router.post('/:id/backups', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  const name = cleanText(req.body?.name, 100) || undefined;
  const backup = await ptero.createBackup(server.identifier, name);
  control.recordActivity(server.id, req.user.id, 'backup.create', backup?.name || name || '');
  res.status(201).json({ ok: true, backup });
}));

router.delete('/:id/backups/:backupUuid', security.requireAuth, controlRoute(async (req, res, server) => {
  await ptero.deleteBackup(server.identifier, req.params.backupUuid);
  control.recordActivity(server.id, req.user.id, 'backup.delete', req.params.backupUuid);
  res.json({ ok: true });
}));

router.post('/:id/backups/:backupUuid/lock', security.requireAuth, controlRoute(async (req, res, server) => {
  const backup = await ptero.toggleBackupLock(server.identifier, req.params.backupUuid);
  control.recordActivity(server.id, req.user.id, 'backup.lock', req.params.backupUuid);
  res.json({ ok: true, backup });
}));

router.post('/:id/backups/:backupUuid/restore', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  await ptero.restoreBackup(server.identifier, req.params.backupUuid);
  control.recordActivity(server.id, req.user.id, 'backup.restore', req.params.backupUuid);
  res.json({ ok: true });
}));

router.get('/:id/backups/:backupUuid/download', security.requireAuth, controlRoute(async (req, res, server) => {
  const url = await ptero.getBackupDownloadUrl(server.identifier, req.params.backupUuid);
  if (!url) return res.status(404).json({ error: 'URL unduhan backup tidak tersedia.' });
  res.redirect(url);
}));

// ── NETWORK ──
router.get('/:id/network', security.requireAuth, controlRoute(async (req, res, server) => {
  res.json({ allocations: await ptero.listAllocations(server.identifier) });
}));

router.post('/:id/network/allocations', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  const allocation = await ptero.createAllocation(server.identifier);
  control.recordActivity(server.id, req.user.id, 'allocation.create', `${allocation?.ip}:${allocation?.port}`);
  res.status(201).json({ ok: true, allocation });
}));

router.post('/:id/network/allocations/:allocationId/primary', security.requireAuth, controlRoute(async (req, res, server) => {
  const allocation = await ptero.setPrimaryAllocation(server.identifier, req.params.allocationId);
  control.recordActivity(server.id, req.user.id, 'allocation.primary', req.params.allocationId);
  res.json({ ok: true, allocation });
}));

router.post('/:id/network/allocations/:allocationId/notes', security.requireAuth, controlRoute(async (req, res, server) => {
  const allocation = await ptero.updateAllocationNotes(server.identifier, req.params.allocationId, req.body?.notes || '');
  res.json({ ok: true, allocation });
}));

router.delete('/:id/network/allocations/:allocationId', security.requireAuth, controlRoute(async (req, res, server) => {
  await ptero.deleteAllocation(server.identifier, req.params.allocationId);
  control.recordActivity(server.id, req.user.id, 'allocation.delete', req.params.allocationId);
  res.json({ ok: true });
}));

// ── SETTINGS ──
router.post('/:id/settings/rename', security.requireAuth, controlRoute(async (req, res, server) => {
  const name = cleanText(req.body?.name, 100);
  const description = req.body?.description !== undefined ? cleanText(req.body?.description, 500) : undefined;
  if (name.length < 1) return res.status(400).json({ error: 'Nama server tidak boleh kosong.' });
  await ptero.renameServer(server.identifier, name, description);
  db.prepare('UPDATE servers SET name=? WHERE id=?').run(name, server.id);
  control.recordActivity(server.id, req.user.id, 'settings.rename', name);
  res.json({ ok: true });
}));

router.put('/:id/settings/docker-image', security.requireAuth, controlRoute(async (req, res, server) => {
  const image = cleanText(req.body?.dockerImage, 300);
  if (!image) return res.status(400).json({ error: 'Docker image wajib diisi.' });
  await ptero.setDockerImage(server.identifier, image);
  control.recordActivity(server.id, req.user.id, 'settings.docker-image', image);
  res.json({ ok: true });
}));

router.post('/:id/settings/reinstall', security.requireAuth, security.actionLimiter, controlRoute(async (req, res, server) => {
  await ptero.reinstallServer(server.ptero_server_id);
  db.prepare("UPDATE servers SET status='reinstalling' WHERE id=?").run(server.id);
  control.recordActivity(server.id, req.user.id, 'settings.reinstall', '');
  res.json({ ok: true });
}));

// ── ACTIVITY ──
router.get('/:id/activity', security.requireAuth, controlRoute(async (req, res, server) => {
  const [remote, local] = await Promise.all([
    ptero.getActivity(server.identifier).catch(() => []),
    Promise.resolve(db.prepare(`SELECT a.id,a.action,a.detail,a.created_at,u.username FROM server_activity a
      LEFT JOIN users u ON u.id=a.user_id WHERE a.server_id=? ORDER BY a.id DESC LIMIT 50`).all(server.id))
  ]);
  res.json({ remote, local });
}));

module.exports = router;

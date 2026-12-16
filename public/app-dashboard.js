/* Zapplink Dashboard · Ruang Kontrol Server + Profil & Pengaturan + Anti-Adblock detection.
 * Dimuat setelah app.js; memakai API global yang diekspos window.Zapp (lihat expose di app.js). */
(() => {
  'use strict';
  const Z = window.Zapp;
  if (!Z) return;
  const { $, $$, esc, api, toast, state, askCaptcha, formatDate, formatMoney } = Z;

  /* ───────────────────────── Anti-adblock detection (non-blocking) ───────────────────────── */

  const AD_BLOCK_DETECT_ID = 'zapplink-ad-probe';
  function shouldDetectAdblock() {
    return Boolean(state.config?.ads?.detectAntiAdblock && state.config?.ads?.scriptUrl && state.user && !state.user.subscriptionActive);
  }
  function detectAdblock() {
    if (!shouldDetectAdblock()) return false;
    try {
      // 1) Bait elemen berkelas iklan: adblocker umum menyembunyikan elemen ini (display:none / offset 0).
      if (!$('#' + AD_BLOCK_DETECT_ID)) {
        const bait = document.createElement('div');
        bait.id = AD_BLOCK_DETECT_ID;
        bait.className = 'adsbox ad-banner ad-placement banner_ad sponsored-ad';
        bait.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:300px;height:250px;';
        document.body.appendChild(bait);
        bait.innerHTML = '&nbsp;';
      }
      const el = $('#' + AD_BLOCK_DETECT_ID);
      // 2) Bait script: fetch ke path iklan yang biasanya diblokir (jika gagal/blocked -> adblock).
      const computed = el ? window.getComputedStyle(el) : null;
      const hiddenByAdblock = !el || el.offsetHeight === 0 || computed?.display === 'none' || computed?.visibility === 'hidden';
      if (hiddenByAdblock) return true;
      // 3) Cek script iklan apakah benar-benar termuat setelah beberapa saat; jika tidak, kemungkinan diblokir.
      const scriptLoaded = Boolean($('#ad-slot script'));
      return state.adBlockProbeFailed === true && !scriptLoaded;
    } catch { return false; }
  }
  function showAdblockPopup() {
    if ($('#adblock-dialog')) return;
    const dialog = document.createElement('dialog');
    dialog.id = 'adblock-dialog';
    dialog.className = 'dialog adblock-dialog';
    dialog.innerHTML = `
      <button class="dialog-close" data-close-adblock aria-label="Tutup"><i class="fa-solid fa-xmark"></i></button>
      <p class="eyebrow"><span class="eyebrow-bar"></span> IKLAN TERDETEKSI TERBLOKIR</p>
      <h2>Kami mendeteksi adblock aktif.</h2>
      <p class="dialog-intro">Layanan <strong>Free Hosting by Zapplink</strong> gratis dibiayai oleh iklan kecil di dashboard pengguna Free. Jika adblock aktif, iklan tidak bisa dimuat dan biaya server harus ditanggung ulang.</p>
      <div class="adblock-options">
        <div class="adblock-option"><strong><i class="fa-solid fa-shield-halved"></i> Matikan adblock untuk situs ini</strong><span>Muat ulang setelah mematikan adblock untuk mendukung layanan gratis.</span></div>
        <div class="adblock-option"><strong><i class="fa-solid fa-crown"></i> Atau aktifkan Langganan</strong><span>Langganan menghilangkan iklan dan menambah 1 slot deploy selama masa aktif.</span></div>
      </div>
      <p class="fine-print">Kami tidak memblokir aksesmu. Peringatan ini hanya muncul jika adblock terdeteksi.</p>
      <div class="adblock-actions"><button class="button button-dark" data-close-adblock>Saya mengerti</button><a class="button button-outline" href="#payments" data-close-adblock>Lihat Langganan</a></div>`;
    document.body.appendChild(dialog);
    dialog.querySelectorAll('[data-close-adblock]').forEach((node) => node.addEventListener('click', () => dialog.close()));
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    dialog.showModal();
  }
  function scheduleAdblockCheck() {
    setTimeout(() => {
      // Hanya periksa bila iklan memang seharusnya tampil di slot.
      if (!$('#ad-slot')) return;
      if (detectAdblock()) showAdblockPopup();
    }, 2500);
  }

  /* ───────────────────────── RUANG KONTROL SERVER (realtime) ───────────────────────── */

  const control = {
    serverId: null,
    data: null,
    socket: null,
    reconnectTimer: null,
    attached: false,
    authed: false,
    connection: 'disconnected',
    console: [],
    metrics: null,
    files: { directory: '/', items: [], selected: new Set() },
    editor: { file: null, content: '', dirty: false },
    tab: 'console',
    jobs: []
  };
  const MAX_CONSOLE = 500;
  let consoleEl = null;

  function wsUrl() { return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/control`; }

  function openControlSocket(serverId) {
    closeControlSocket();
    if (!state.config?.control?.enabled) return;
    control.serverId = serverId;
    control.connection = 'connecting';
    updateControlBadges();
    let socket;
    try { socket = new WebSocket(wsUrl()); }
    catch { control.connection = 'disconnected'; updateControlBadges(); return; }
    control.socket = socket;
    socket.addEventListener('open', () => {
      control.connection = 'connecting';
      socket.send(JSON.stringify({ type: 'attach', serverId }));
    });
    socket.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      handleControlMessage(msg);
    });
    socket.addEventListener('close', () => {
      if (control.socket !== socket) return;
      control.attached = false;
      control.authed = false;
      control.connection = state.activeServer === serverId ? 'reconnecting' : 'disconnected';
      updateControlBadges();
      if (state.activeServer === serverId && state.user) {
        clearTimeout(control.reconnectTimer);
        control.reconnectTimer = setTimeout(() => { if (state.activeServer === serverId) openControlSocket(serverId); }, 3500);
      }
    });
    socket.addEventListener('error', () => { /* handled by close */ });
  }
  function closeControlSocket() {
    clearTimeout(control.reconnectTimer);
    if (control.socket) {
      try { control.socket.send(JSON.stringify({ type: 'detach' })); } catch { /* ignore */ }
      try { control.socket.close(); } catch { /* ignore */ }
      control.socket = null;
    }
    control.attached = false;
    control.connection = 'disconnected';
    control.authed = false;
  }

  function handleControlMessage(msg) {
    switch (msg.type) {
      case 'hello': break;
      case 'attached':
        control.attached = true;
        control.connection = 'connecting';
        // Reset tampilan console agar buffer yang dikirim ulang tidak terduplikasi.
        control.console.length = 0;
        if (consoleEl) consoleEl.innerHTML = '';
        break;
      case 'status':
        if (msg.connection === 'authenticated') { control.connection = 'connected'; control.authed = true; }
        else if (msg.connection === 'connecting') control.connection = 'connecting';
        else if (msg.connection === 'reconnecting') control.connection = 'reconnecting';
        else if (msg.connection === 'disconnected') control.connection = 'disconnected';
        updateControlBadges();
        break;
      case 'console':
        appendConsole(msg.lines || []);
        break;
      case 'stats': applyMetrics(msg.metrics); break;
      case 'state': updateServerState(msg.state); break;
      case 'power': updateServerState({ start: 'starting', restart: 'restarting', stop: 'stopping', kill: 'stopping' }[msg.signal] || 'unknown'); break;
      case 'job': handleJob(msg.job); break;
      case 'error': toast(msg.message || 'Kendala pada console.', 'error'); if (['UPSTREAM_AUTH', 'UPSTREAM_REJECTED', 'NOT_CONFIGURED'].includes(msg.code)) { control.connection = 'disconnected'; updateControlBadges(); } break;
      default: break;
    }
  }

  function updateControlBadges() {
    const badge = $('#console-connection');
    if (badge) {
      const map = { connecting: ['Menghubungkan…', 'status-warn'], connected: ['LIVE', ''], reconnecting: ['Menyambung ulang…', 'status-warn'], disconnected: ['Terputus', 'status-off'] };
      const [label, cls] = map[control.connection] || ['Offline', 'status-off'];
      badge.textContent = label;
      badge.className = `status-badge ${cls}`;
    }
  }

  function appendConsole(lines) {
    if (!Array.isArray(lines) || !lines.length) return;
    for (const line of lines) {
      control.console.push(String(line));
      if (control.console.length > MAX_CONSOLE) control.console.shift();
    }
    if (!consoleEl) return;
    const fragment = document.createDocumentFragment();
    for (const line of lines) {
      const div = document.createElement('div');
      div.className = 'console-line';
      div.textContent = stripAnsi(String(line));
      fragment.append(div);
    }
    consoleEl.append(fragment);
    while (consoleEl.childElementCount > MAX_CONSOLE) consoleEl.firstElementChild?.remove();
    consoleEl.scrollTop = consoleEl.scrollHeight;
  }
  function stripAnsi(text) { return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, ''); }

  function applyMetrics(metrics) {
    if (!metrics) return;
    control.metrics = { ...(control.metrics || {}), ...metrics };
    const m = control.metrics;
    const set = (id, value) => { const node = $(id); if (node) node.textContent = value; };
    set('#metric-cpu', `${(Number(m.cpuAbsolute || 0)).toFixed(2)}%`);
    const memMb = Math.round(Number(m.memoryBytes || 0) / 1024 / 1024);
    const memLimitMb = Math.round(Number(m.memoryLimitBytes || 0) / 1024 / 1024);
    set('#metric-memory', memLimitMb > 0 ? `${memMb} / ${memLimitMb} MB` : `${memMb} MB`);
    set('#metric-disk', `${(Number(m.diskBytes || 0) / 1024 / 1024).toFixed(1)} MB`);
    const rx = Number(m.networkRx || 0), tx = Number(m.networkTx || 0);
    set('#metric-network', `↓ ${formatBytes(rx)} · ↑ ${formatBytes(tx)}`);
    set('#metric-uptime', m.uptimeMs ? formatDuration(m.uptimeMs / 1000) : '—');
    const bar = $('#metric-memory-bar');
    if (bar && memLimitMb > 0) bar.style.width = `${Math.min(100, Math.round((memMb / memLimitMb) * 100))}%`;
    if (m.state) updateServerState(m.state);
  }
  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
  }
  function formatDuration(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}h ${h}j ${m}m`;
    if (h > 0) return `${h}j ${m}m`;
    return `${m}m ${s % 60}d`;
  }
  function updateServerState(newState) {
    if (!newState) return;
    control.data = control.data || {};
    if (control.data.server) control.data.server.status = newState;
    const badge = $('#server-state-badge');
    if (badge) {
      const map = { running: ['RUNNING', ''], offline: ['OFFLINE', 'status-off'], starting: ['STARTING', 'status-warn'], stopping: ['STOPPING', 'status-warn'], restarting: ['RESTARTING', 'status-warn'], installing: ['INSTALLING', 'status-warn'], suspended: ['SUSPENDED', 'status-off'] };
      const [label, cls] = map[String(newState).toLowerCase()] || [String(newState).toUpperCase(), 'status-warn'];
      badge.textContent = label;
      badge.className = `status-badge ${cls}`;
    }
    $$('[data-power]', $('#dashboard-view')).forEach((btn) => {
      const sig = btn.dataset.power;
      btn.disabled = ['starting', 'stopping'].includes(newState) && sig !== 'kill';
    });
  }

  /* ── Render control view ── */

  const controlTabs = [
    ['console', 'fa-terminal', 'Console'], ['files', 'fa-folder-open', 'Files'], ['startup', 'fa-sliders', 'Startup'],
    ['subusers', 'fa-users-gear', 'Subuser'], ['backups', 'fa-archive', 'Backups'], ['network', 'fa-network-wired', 'Network'],
    ['settings', 'fa-gear', 'Settings'], ['activity', 'fa-clock-rotate-left', 'Activity']
  ];

  function renderControlShell(serverId) {
    consoleEl = null;
    const server = (state.dashboard?.servers || []).find((s) => Number(s.id) === Number(serverId));
    if (!server) { toast('Server tidak ditemukan.', 'error'); return; }
    const tabs = controlTabs.map(([key, icon, label]) => `<button class="control-tab ${control.tab === key ? 'active' : ''}" data-control-tab="${key}"><i class="fa-solid ${icon}"></i> ${label}</button>`).join('');
    $('#dashboard-view').innerHTML = `
      <div class="control-page">
        <div class="control-top">
          <div class="control-head-left">
            <button class="mini-button" data-action="control-back"><i class="fa-solid fa-arrow-left"></i> Kembali</button>
            <div><p class="eyebrow"><span class="eyebrow-bar"></span> RUANG KONTROL SERVER</p><h1>${esc(server.name)}</h1><span class="small-muted" id="server-address">Memuat alamat server…</span></div>
          </div>
          <div class="control-head-right">
            <span class="status-badge status-warn" id="console-connection">Menghubungkan…</span>
            <span class="status-badge" id="server-state-badge">—</span>
          </div>
        </div>
        <div class="metric-row" aria-label="Metrik realtime server">
          <div class="metric-card"><span><i class="fa-solid fa-microchip"></i> CPU Load</span><strong id="metric-cpu">—</strong></div>
          <div class="metric-card"><span><i class="fa-solid fa-memory"></i> Memory</span><strong id="metric-memory">—</strong><div class="metric-bar"><i id="metric-memory-bar"></i></div></div>
          <div class="metric-card"><span><i class="fa-solid fa-hard-drive"></i> Disk</span><strong id="metric-disk">—</strong></div>
          <div class="metric-card"><span><i class="fa-solid fa-right-left"></i> Network</span><strong id="metric-network">—</strong></div>
          <div class="metric-card"><span><i class="fa-solid fa-stopwatch"></i> Uptime</span><strong id="metric-uptime">—</strong></div>
        </div>
        <div class="control-nav" role="tablist">${tabs}</div>
        <div class="control-body" id="control-body"><div class="empty-state">Memuat ruang kontrol…</div></div>
      </div>`;
    $$('.control-tab', $('#dashboard-view')).forEach((btn) => btn.addEventListener('click', () => {
      control.tab = btn.dataset.controlTab;
      $$('.control-tab').forEach((item) => item.classList.toggle('active', item === btn));
      loadControlTab();
    }));
    loadControlData(serverId);
  }

  async function loadControlData(serverId) {
    try {
      const data = await api(`/api/servers/${serverId}/control`);
      control.serverId = Number(serverId);
      control.data = data;
      control.jobs = data.jobs || [];
      const address = data.server.address || '—';
      const addressNode = $('#server-address');
      if (addressNode) addressNode.textContent = `Address: ${address} · ID ${data.server.identifier}`;
      const addressOnly = $('#metric-address'); if (addressOnly) addressOnly.textContent = address;
      if (data.resources) applyMetrics({ ...data.resources, memoryLimitBytes: data.server.limits?.memory ? data.server.limits.memory * 1024 * 1024 : (data.server.memoryMb || 0) * 1024 * 1024, uptimeMs: data.resources.uptimeMs });
      updateServerState(data.server.status);
      // Sambungkan console realtime (hanya saat fitur control aktif).
      if (state.config?.control?.enabled) openControlSocket(Number(serverId));
      else control.connection = 'disconnected', updateControlBadges();
      await loadControlTab(true);
    } catch (error) {
      const body = $('#control-body');
      if (body) body.innerHTML = `<div class="notice notice-danger"><i class="fa-solid fa-triangle-exclamation"></i><div>${esc(error.message)}</div></div>`;
      toast(error.message, 'error');
    }
  }

  async function loadControlTab(fromInitial = false) {
    const body = $('#control-body');
    if (!body || !control.serverId) return;
    const id = control.serverId;
    try {
      if (control.tab === 'console') {
        body.innerHTML = `
          <div class="console-wrap">
            <div class="console-bar"><span><i class="fa-solid fa-circle status-dot"></i> LIVE CONSOLE</span>
              <button class="mini-button" data-console-action="clear"><i class="fa-solid fa-eraser"></i> Bersihkan</button></div>
            <div class="console-output" id="console-output" aria-live="polite"></div>
            <form class="console-form" id="console-form"><input name="command" autocomplete="off" maxlength="2000" placeholder="Ketik command lalu Enter… (mis. say halo)" aria-label="Command console"><button class="button button-dark button-small" type="submit"><i class="fa-solid fa-paper-plane"></i> Kirim</button></form>
          </div>
          <div class="power-row">
            <button class="power-btn power-start" data-power="start"><i class="fa-solid fa-play"></i> Start</button>
            <button class="power-btn power-restart" data-power="restart"><i class="fa-solid fa-rotate"></i> Restart</button>
            <button class="power-btn power-stop" data-power="stop"><i class="fa-solid fa-stop"></i> Stop</button>
            <button class="power-btn power-kill" data-power="kill"><i class="fa-solid fa-skull-crossbones"></i> Kill</button>
          </div>
          <p class="small-muted">Console dikirim lewat WebSocket aman di backend. Token panel tidak pernah sampai ke browser.</p>`;
        consoleEl = $('#console-output');
        if (consoleEl) {
          if (control.console.length) {
            const lines = control.console.slice();
            control.console.length = 0;
            appendConsole(lines);
          } else if (Array.isArray(control.data?.consoleBuffer) && control.data.consoleBuffer.length) {
            appendConsole(control.data.consoleBuffer);
          }
        }
        updateServerState(control.data?.server?.status || 'unknown');
        if (state.config?.control?.enabled && control.connection === 'disconnected') openControlSocket(id);
        $('#console-form')?.addEventListener('submit', (event) => {
          event.preventDefault();
          const input = $('input[name="command"]', event.target);
          const command = input.value.trim();
          if (!command) return;
          if (control.socket?.readyState === WebSocket.OPEN && control.attached) {
            control.socket.send(JSON.stringify({ type: 'command', command }));
          } else {
            api(`/api/servers/${id}/command`, { method: 'POST', body: { command } })
              .catch((error) => toast(error.message, 'error'));
          }
          input.value = '';
        });
      } else if (control.tab === 'files') {
        await loadFilesView();
      } else if (control.tab === 'startup') {
        await loadStartupView();
      } else if (control.tab === 'subusers') {
        await loadSubusersView();
      } else if (control.tab === 'backups') {
        await loadBackupsView();
      } else if (control.tab === 'network') {
        await loadNetworkView();
      } else if (control.tab === 'settings') {
        await loadSettingsView();
      } else if (control.tab === 'activity') {
        await loadActivityView();
      }
    } catch (error) {
      body.innerHTML = `<div class="notice notice-danger"><i class="fa-solid fa-triangle-exclamation"></i><div>${esc(error.message)}</div></div>`;
    }
  }

  /* ── FILES ── */
  function fileIcon(item) {
    if (!item.is_file) return '<i class="fa-solid fa-folder file-icon folder"></i>';
    const ext = String(item.name).split('.').pop().toLowerCase();
    if (['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz'].includes(ext)) return '<i class="fa-solid fa-file-zipper file-icon archive"></i>';
    if (['js', 'json', 'ts', 'py', 'php', 'html', 'css', 'sh', 'yml', 'yaml', 'txt', 'md', 'log', 'env', 'properties', 'toml', 'xml'].includes(ext)) return '<i class="fa-solid fa-file-code file-icon code"></i>';
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext)) return '<i class="fa-solid fa-file-image file-icon image"></i>';
    return '<i class="fa-solid fa-file file-icon"></i>';
  }
  function formatSize(bytes) { return formatBytes(bytes); }

  async function loadFilesView(directory) {
    const body = $('#control-body');
    const id = control.serverId;
    const dir = directory || control.files.directory || '/';
    body.innerHTML = '<div class="empty-state">Memuat file…</div>';
    const data = await api(`/api/servers/${id}/files?directory=${encodeURIComponent(dir)}`);
    control.files.directory = data.directory;
    control.files.items = data.items || [];
    control.files.selected = new Set();
    renderFilesView();
  }

  function renderFilesView() {
    const body = $('#control-body');
    if (!body) return;
    const { directory, parent, items } = { ...control.files, parent: parentPath(control.files.directory) };
    const crumbs = ['/', ...directory.split('/').filter(Boolean)].map((part, index, arr) => {
      const path = index === 0 ? '/' : '/' + arr.slice(1, index + 1).join('/');
      return `<button class="crumb" data-file-dir="${esc(path)}">${index === 0 ? '<i class="fa-solid fa-hard-drive"></i> root' : esc(part)}</button>`;
    }).join('<span class="crumb-sep">/</span>');
    const rows = items.map((item) => `
      <tr data-file-row="${esc(item.name)}" data-is-file="${item.is_file ? 1 : 0}">
        <td><input type="checkbox" class="file-check" data-file-check="${esc(item.name)}"></td>
        <td class="file-name-cell">${fileIcon(item)} <button class="file-link" data-file-open="${esc(item.name)}" data-is-file="${item.is_file ? 1 : 0}">${esc(item.name)}</button></td>
        <td>${item.is_file ? formatSize(item.size) : '—'}</td>
        <td>${esc(formatDate(item.modified_at))}</td>
        <td class="file-actions">
          ${item.is_file ? `<button class="mini-button" data-file-edit="${esc(item.name)}"><i class="fa-solid fa-pen"></i></button><button class="mini-button" data-file-download="${esc(item.name)}"><i class="fa-solid fa-download"></i></button>` : ''}
          <button class="mini-button" data-file-rename="${esc(item.name)}"><i class="fa-solid fa-i-cursor"></i></button>
          <button class="mini-button danger" data-file-delete="${esc(item.name)}"><i class="fa-solid fa-trash"></i></button>
        </td>
      </tr>`).join('');
    body.innerHTML = `
      <div class="files-toolbar">
        <div class="files-crumbs">${crumbs}</div>
        <div class="files-actions">
          <button class="mini-button" data-files-action="refresh"><i class="fa-solid fa-rotate"></i> Refresh</button>
          <button class="mini-button" data-files-action="new-folder"><i class="fa-solid fa-folder-plus"></i> Folder baru</button>
          <button class="mini-button" data-files-action="new-file"><i class="fa-solid fa-file-circle-plus"></i> File baru</button>
          <label class="mini-button upload-btn"><i class="fa-solid fa-cloud-arrow-up"></i> Upload<input type="file" id="file-upload-input" hidden></label>
          <label class="mini-button upload-btn"><i class="fa-solid fa-file-zipper"></i> Upload arsip<input type="file" id="archive-upload-input" accept=".zip,.tar,.tar.gz,.tgz,.gz,.rar,.7z" hidden></label>
        </div>
      </div>
      <div class="files-bulkbar" id="files-bulkbar" hidden>
        <span id="files-selected-count">0 terpilih</span>
        <button class="mini-button" data-files-action="compress"><i class="fa-solid fa-file-zipper"></i> Kompres</button>
        <button class="mini-button" data-files-action="extract"><i class="fa-solid fa-file-zipper"></i> Ekstrak</button>
        <button class="mini-button" data-files-action="chmod"><i class="fa-solid fa-key"></i> Chmod</button>
        <button class="mini-button danger" data-files-action="delete-selected"><i class="fa-solid fa-trash"></i> Hapus terpilih</button>
      </div>
      <div class="files-table-wrap"><table class="files-table"><thead><tr><th><input type="checkbox" id="file-check-all"></th><th>Nama</th><th>Ukuran</th><th>Diubah</th><th>Aksi</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="5"><div class="empty-state">Folder kosong.</div></td></tr>`}</tbody></table></div>
      ${directory !== '/' ? `<button class="mini-button" data-file-dir="${esc(parent)}"><i class="fa-solid fa-turn-up"></i> Naik ke folder atas</button>` : ''}
      <div id="editor-panel"></div>`;
    $('#file-check-all')?.addEventListener('change', (event) => {
      $$('.file-check').forEach((box) => { box.checked = event.target.checked; });
      syncFileSelection();
    });
    $$('.file-check').forEach((box) => box.addEventListener('change', syncFileSelection));
  }
  function parentPath(directory) {
    const clean = String(directory || '/').replace(/\/+$/, '');
    if (!clean || clean === '/') return '/';
    const parts = clean.split('/').filter(Boolean); parts.pop();
    return '/' + parts.join('/');
  }
  function syncFileSelection() {
    control.files.selected = new Set($$('.file-check:checked').map((box) => box.dataset.fileCheck));
    const bar = $('#files-bulkbar');
    if (bar) { bar.hidden = !control.files.selected.size; $('#files-selected-count').textContent = `${control.files.selected.size} terpilih`; }
  }
  async function refreshFiles() { try { await loadFilesView(control.files.directory); } catch (error) { toast(error.message, 'error'); } }

  function openEditor(file, content) {
    const panel = $('#editor-panel');
    if (!panel) return;
    control.editor = { file, content, dirty: false };
    panel.innerHTML = `
      <div class="editor-box">
        <div class="editor-head"><strong><i class="fa-solid fa-pen-to-square"></i> ${esc(file)}</strong><span class="small-muted" id="editor-status">Tersimpan</span><button class="mini-button" data-editor-close><i class="fa-solid fa-xmark"></i> Tutup</button></div>
        <textarea id="editor-textarea" spellcheck="false">${esc(content)}</textarea>
        <div class="editor-actions"><button class="button button-dark button-small" data-editor-save><i class="fa-solid fa-floppy-disk"></i> Simpan</button><span class="small-muted">Batas editor ${state.config?.control?.maxEditSizeKb || 512} KB</span></div>
      </div>`;
    const textarea = $('#editor-textarea');
    textarea.addEventListener('input', () => { control.editor.dirty = true; const st = $('#editor-status'); if (st) st.textContent = 'Belum disimpan'; });
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  async function saveEditor() {
    const id = control.serverId; const { file } = control.editor;
    const content = $('#editor-textarea')?.value ?? '';
    const path = joinRemote(control.files.directory, file);
    try {
      await api(`/api/servers/${id}/files/write`, { method: 'POST', body: { file: path, content } });
      control.editor.dirty = false;
      const st = $('#editor-status'); if (st) st.textContent = 'Tersimpan';
      toast('File disimpan.', 'success'); await refreshFiles();
    } catch (error) { toast(error.message, 'error'); }
  }
  function joinRemote(directory, name) { return (directory === '/' ? '/' : directory.replace(/\/+$/, '') + '/') + name; }

  async function handleFileAction(action, dataset, event) {
    const id = control.serverId; const dir = control.files.directory;
    try {
      if (action === 'refresh') return refreshFiles();
      if (action === 'new-folder') {
        const name = window.prompt('Nama folder baru:'); if (!name) return;
        await api(`/api/servers/${id}/files/folder`, { method: 'POST', body: { root: dir, name } });
        toast('Folder dibuat.', 'success'); return refreshFiles();
      }
      if (action === 'new-file') {
        const name = window.prompt('Nama file baru (mis. config.yml):'); if (!name) return;
        await api(`/api/servers/${id}/files/write`, { method: 'POST', body: { file: joinRemote(dir, name), content: '' } });
        toast('File dibuat.', 'success'); await refreshFiles();
        return openEditor(name, '');
      }
      if (action === 'compress') {
        const files = [...control.files.selected]; if (!files.length) return toast('Pilih file/folder terlebih dahulu.', 'error');
        const result = await api(`/api/servers/${id}/files/compress`, { method: 'POST', body: { root: dir, files } });
        toast(`Kompres dimulai (job ${result.job?.id || ''}).`, 'success'); control.jobs.unshift(result.job); return;
      }
      if (action === 'extract') {
        const candidates = control.files.selected.size ? [...control.files.selected] : [];
        const target = candidates.length === 1 ? candidates[0] : window.prompt('Nama file arsip yang akan diekstrak:');
        if (!target) return toast('Pilih satu file arsip untuk diekstrak.', 'error');
        const result = await api(`/api/servers/${id}/files/decompress`, { method: 'POST', body: { root: dir, file: target } });
        toast(`Ekstrak dimulai (job ${result.job?.id || ''}).`, 'success'); control.jobs.unshift(result.job); return;
      }
      if (action === 'chmod') {
        const files = [...control.files.selected]; if (!files.length) return toast('Pilih file terlebih dahulu.', 'error');
        const mode = window.prompt('Mode octal (mis. 644 atau 755):', '644'); if (!mode) return;
        await api(`/api/servers/${id}/files/chmod`, { method: 'POST', body: { root: dir, files, mode } });
        toast('Permission diubah.', 'success'); return refreshFiles();
      }
      if (action === 'delete-selected') {
        const files = [...control.files.selected]; if (!files.length) return;
        if (!window.confirm(`Hapus ${files.length} item terpilih? Tindakan ini tidak dapat dibatalkan.`)) return;
        await api(`/api/servers/${id}/files/delete`, { method: 'POST', body: { root: dir, files } });
        toast('Item dihapus.', 'success'); return refreshFiles();
      }
      if (action === 'open') {
        const name = dataset.fileOpen;
        if (dataset.isFile === '1') {
          try {
            const data = await api(`/api/servers/${id}/files/content?file=${encodeURIComponent(joinRemote(dir, name))}`);
            openEditor(name, data.content);
          } catch (error) { toast(error.message, 'error'); }
        } else { await loadFilesView(joinRemote(dir, name)); }
        return;
      }
      if (action === 'edit') {
        try {
          const data = await api(`/api/servers/${id}/files/content?file=${encodeURIComponent(joinRemote(dir, dataset.fileEdit))}`);
          openEditor(dataset.fileEdit, data.content);
        } catch (error) { toast(error.message, 'error'); }
        return;
      }
      if (action === 'download') {
        const link = document.createElement('a');
        link.href = `/api/servers/${id}/files/download?file=${encodeURIComponent(joinRemote(dir, dataset.fileDownload))}`;
        link.download = dataset.fileDownload; document.body.append(link); link.click(); link.remove(); return;
      }
      if (action === 'rename') {
        const to = window.prompt('Nama baru:', dataset.fileRename); if (!to || to === dataset.fileRename) return;
        await api(`/api/servers/${id}/files/rename`, { method: 'POST', body: { root: dir, from: dataset.fileRename, to } });
        toast('Nama diubah.', 'success'); return refreshFiles();
      }
      if (action === 'delete') {
        if (!window.confirm(`Hapus "${dataset.fileDelete}"?`)) return;
        await api(`/api/servers/${id}/files/delete`, { method: 'POST', body: { root: dir, files: [dataset.fileDelete] } });
        toast('Item dihapus.', 'success'); return refreshFiles();
      }
      if (action === 'dir') { await loadFilesView(dataset.fileDir); return; }
    } catch (error) { toast(error.message, 'error'); }
  }

  async function handleFileUpload(input) {
    const file = input.files?.[0]; if (!file) return;
    const id = control.serverId;
    const form = new FormData();
    form.append('file', file); form.append('directory', control.files.directory);
    try {
      toast(`Mengunggah ${file.name}…`);
      await api(`/api/servers/${id}/files/upload`, { method: 'POST', body: form });
      toast('File diunggah.', 'success'); await refreshFiles();
      // Jika arsip, langsung tawarkan ekstrak.
      if (/\.(zip|tar|gz|tgz|rar|7z)$/i.test(file.name)) {
        if (window.confirm(`Arsip "${file.name}" terunggah. Ekstrak sekarang?`)) {
          const result = await api(`/api/servers/${id}/files/decompress`, { method: 'POST', body: { root: control.files.directory, file: file.name } });
          toast('Ekstrak dimulai.', 'success'); control.jobs.unshift(result.job);
        }
      }
    } catch (error) { toast(error.message, 'error'); }
    finally { input.value = ''; }
  }

  /* ── Jobs (kompres/ekstrak) ── */
  function handleJob(job) {
    if (!job) return;
    const existing = control.jobs.findIndex((item) => item.id === job.id);
    if (existing >= 0) control.jobs[existing] = job; else control.jobs.unshift(job);
    renderJobs();
    if (job.status === 'completed') {
      toast(`${job.title} selesai.`, 'success');
      if (control.tab === 'files') refreshFiles();
    } else if (job.status === 'failed') {
      toast(`${job.title} gagal: ${job.error || 'tidak diketahui'}`, 'error');
    }
  }
  function renderJobs() {
    const node = $('#files-jobs');
    if (!node) return;
    node.innerHTML = control.jobs.slice(0, 5).map((job) => `<div class="job-row"><span class="status-badge ${job.status === 'completed' ? '' : job.status === 'failed' ? 'status-off' : 'status-warn'}">${esc(job.status)}</span><span>${esc(job.title)}</span>${job.error ? `<small>${esc(job.error)}</small>` : ''}</div>`).join('');
  }

  /* ── STARTUP ── */
  async function loadStartupView() {
    const body = $('#control-body'); const id = control.serverId;
    const data = await api(`/api/servers/${id}/startup`);
    const vars = data.variables || [];
    const images = Object.entries(data.dockerImages || {}).map(([key, value]) => `<option value="${esc(key)}">${esc(value)}</option>`).join('');
    body.innerHTML = `
      <div class="panel-box"><h3>Startup Command</h3><p>Perintah startup menentukan bagaimana server dijalankan oleh egg.</p>
        <div class="credential-box"><code>${esc(data.startupCommand || '—')}</code></div>
        <p class="small-muted">Startup command hanya dapat diubah admin panel. Semua variabel di bawah dapat kamu atur sesuai izin egg.</p></div>
      <div class="panel-box" style="margin-top:12px"><h3>Environment Variables</h3>
        ${vars.length ? vars.map((v) => `<form class="var-row" data-form="startup-var" data-key="${esc(v.env_variable)}">
          <div><strong>${esc(v.name)}</strong> <code>${esc(v.env_variable)}</code><p class="small-muted">${esc(v.description || '')}</p></div>
          <input class="field" name="value" value="${esc(v.server_value ?? v.default_value ?? '')}" placeholder="${esc(v.default_value ?? '')}">
          <button class="mini-button" type="submit"><i class="fa-solid fa-floppy-disk"></i> Simpan</button></form>`).join('') : '<div class="empty-state">Egg ini tidak mendefinisikan variabel startup.</div>'}
      </div>
      <div class="panel-box" style="margin-top:12px"><h3>Docker Image</h3>
        <form class="dashboard-form" data-form="docker-image"><label>Image yang tersedia di egg<select class="field" id="docker-image-select">${images || '<option value="">—</option>'}</select></label>
        <label>Atau ketik manual<input name="dockerImage" placeholder="ghcr.io/pterodactyl/yolks:nodejs_20" value="${esc(control.data?.server?.dockerImage || '')}"></label>
        <button class="button button-dark button-small" type="submit">Simpan image</button></form></div>`;
    const select = $('#docker-image-select');
    if (select) select.addEventListener('change', () => { if (select.value) $('input[name="dockerImage"]').value = select.value; });
  }

  /* ── SUBUSERS ── */
  async function loadSubusersView() {
    const body = $('#control-body'); const id = control.serverId;
    const data = await api(`/api/servers/${id}/subusers`);
    const permissions = data.availablePermissions || [];
    const permBoxes = permissions.map((p) => `<label class="perm-check"><input type="checkbox" name="perm" value="${esc(p.key)}"><span><strong>${esc(p.key)}</strong><small>${esc(p.label)}</small></span></label>`).join('');
    const rows = (data.subusers || []).map((user) => `<div class="subuser-row">
      <div><strong><i class="fa-solid fa-user"></i> ${esc(user.email)}</strong><small>Ditambahkan ${esc(formatDate(user.created_at))}</small><div class="perm-tags">${(user.permissions || []).map((perm) => `<span class="perm-tag">${esc(perm)}</span>`).join('')}</div></div>
      <div class="subuser-actions"><button class="mini-button" data-subuser-edit="${esc(user.uuid || user.id)}" data-perms="${esc(JSON.stringify(user.permissions || []))}"><i class="fa-solid fa-pen"></i> Izin</button>
      <button class="mini-button danger" data-subuser-delete="${esc(user.uuid || user.id)}"><i class="fa-solid fa-trash"></i> Hapus</button></div></div>`).join('');
    body.innerHTML = `
      <div class="panel-box"><h3>Tambah Subuser</h3><p>Subuser bisa masuk ke server ini dengan izin yang kamu tentukan.</p>
        <form class="dashboard-form" data-form="subuser-add"><label>Email akun panel<input type="email" name="email" required placeholder="teman@email.com"></label>
          <div class="perm-grid" id="perm-grid">${permBoxes}</div>
          <div class="quick-perms"><button type="button" class="mini-button" data-perm-preset="all">Pilih semua</button><button type="button" class="mini-button" data-perm-preset="none">Kosongkan</button><button type="button" class="mini-button" data-perm-preset="console">Console saja</button></div>
          <button class="button button-dark button-small" type="submit"><i class="fa-solid fa-user-plus"></i> Tambah subuser</button></form></div>
      <div class="panel-box" style="margin-top:12px"><h3>Subuser Server</h3>${rows || '<div class="empty-state">Belum ada subuser.</div>'}</div>`;
  }

  /* ── BACKUPS ── */
  async function loadBackupsView() {
    const body = $('#control-body'); const id = control.serverId;
    const data = await api(`/api/servers/${id}/backups`);
    const rows = (data.items || []).map((backup) => `<div class="backup-row">
      <div><strong><i class="fa-solid fa-archive"></i> ${esc(backup.name || backup.uuid)}</strong>
        <small>${backup.bytes ? formatBytes(backup.bytes) : '—'} · ${esc(formatDate(backup.created_at))} · ${esc(backup.is_successful === false ? 'gagal' : 'ok')}${backup.is_locked ? ' · terkunci' : ''}</small>
        ${backup.checksum ? `<code class="backup-hash">sha256:${esc(String(backup.checksum).slice(0, 24))}…</code>` : ''}</div>
      <div class="backup-actions">
        <button class="mini-button" data-backup-lock="${esc(backup.uuid)}" data-locked="${backup.is_locked ? 1 : 0}"><i class="fa-solid fa-${backup.is_locked ? 'lock-open' : 'lock'}"></i> ${backup.is_locked ? 'Buka' : 'Kunci'}</button>
        <a class="mini-button" href="/api/servers/${id}/backups/${esc(backup.uuid)}/download" target="_blank" rel="noopener"><i class="fa-solid fa-download"></i> Unduh</a>
        <button class="mini-button" data-backup-restore="${esc(backup.uuid)}"><i class="fa-solid fa-clock-rotate-left"></i> Restore</button>
        <button class="mini-button danger" data-backup-delete="${esc(backup.uuid)}"><i class="fa-solid fa-trash"></i> Hapus</button></div></div>`).join('');
    body.innerHTML = `
      <div class="panel-box"><h3>Buat Backup</h3>
        <p>Backup diambil dari file server yang sedang berjalan (except folder yang dikecualikan egg).</p>
        <form class="backup-create" data-form="backup-create"><input class="field" name="name" maxlength="100" placeholder="Nama backup (opsional)"><button class="button button-dark button-small" type="submit"><i class="fa-solid fa-plus"></i> Buat backup</button></form>
        <p class="small-muted">${data.count !== null ? `Kuota backup: ${data.count}` : ''}${data.total ? ` · Total ${data.total} backup` : ''}</p></div>
      <div class="panel-box" style="margin-top:12px"><h3>Daftar Backup</h3>${rows || '<div class="empty-state">Belum ada backup.</div>'}</div>`;
  }

  /* ── NETWORK ── */
  async function loadNetworkView() {
    const body = $('#control-body'); const id = control.serverId;
    const data = await api(`/api/servers/${id}/network`);
    const rows = (data.allocations || []).map((alloc) => `<div class="alloc-row ${alloc.is_default ? 'alloc-primary' : ''}">
      <div><strong><code>${esc(alloc.ip)}:${esc(alloc.port)}</code>${alloc.is_default ? ' <span class="status-badge">PRIMARY</span>' : ''}</strong>
        <small>Alias: ${esc(alloc.alias || '—')} · Catatan: ${esc(alloc.notes || '—')}</small></div>
      <div class="alloc-actions">
        ${alloc.is_default ? '' : `<button class="mini-button" data-alloc-primary="${esc(alloc.id)}"><i class="fa-solid fa-star"></i> Jadikan primary</button>`}
        <button class="mini-button" data-alloc-notes="${esc(alloc.id)}" data-notes="${esc(alloc.notes || '')}"><i class="fa-solid fa-note-sticky"></i> Catatan</button>
        ${alloc.is_default ? '' : `<button class="mini-button danger" data-alloc-delete="${esc(alloc.id)}"><i class="fa-solid fa-trash"></i> Hapus</button>`}
      </div></div>`).join('');
    body.innerHTML = `
      <div class="panel-box"><div class="head-split"><div><h3>Allocations & Port</h3><p>Alamat yang dapat digunakan untuk terhubung ke server.</p></div><button class="mini-button" data-alloc-create><i class="fa-solid fa-plus"></i> Tambah allocation</button></div>
        ${rows || '<div class="empty-state">Belum ada allocation.</div>'}</div>`;
  }

  /* ── SETTINGS ── */
  async function loadSettingsView() {
    const body = $('#control-body'); const id = control.serverId;
    const server = control.data?.server || {};
    body.innerHTML = `
      <div class="panel-box"><h3>Identitas Server</h3>
        <form class="dashboard-form" data-form="server-rename"><label>Nama server<input name="name" required maxlength="100" value="${esc(server.name || '')}"></label>
          <label>Deskripsi<input name="description" maxlength="500" placeholder="Deskripsi server (opsional)"></label>
          <button class="button button-dark button-small" type="submit">Simpan nama</button></form></div>
      <div class="panel-box" style="margin-top:12px"><h3>Informasi Server</h3>
        <div class="info-grid">
          <div><span>Identifier</span><strong><code>${esc(server.identifier || '—')}</code></strong></div>
          <div><span>Address</span><strong><code>${esc(server.address || '—')}</code></strong></div>
          <div><span>SFTP</span><strong><code>${esc(server.sftp ? `${server.sftp.ip}:${server.sftp.port}` : '—')}</code></strong></div>
          <div><span>Docker Image</span><strong><code>${esc(server.dockerImage || '—')}</code></strong></div>
          <div><span>RAM</span><strong>${Number(server.memoryMb || 0).toLocaleString('id-ID')} MB</strong></div>
          <div><span>CPU</span><strong>${Number(server.cpuPercent || 0)}%</strong></div>
          <div><span>Disk</span><strong>${Number(server.diskMb || 0).toLocaleString('id-ID')} MB</strong></div>
          <div><span>Status</span><strong id="settings-status">${esc(server.status || '—')}</strong></div>
        </div></div>
      <div class="panel-box" style="margin-top:12px"><h3>Zona Berbahaya</h3>
        <p>Reinstall akan menjalankan ulang skrip egg dan dapat menimpa file server.</p>
        <button class="button button-outline" data-action="control-reinstall"><i class="fa-solid fa-rotate"></i> Reinstall server</button></div>`;
  }

  /* ── ACTIVITY ── */
  async function loadActivityView() {
    const body = $('#control-body'); const id = control.serverId;
    const data = await api(`/api/servers/${id}/activity`);
    const remote = (data.remote || []).map((entry) => `<div class="activity-row">
      <span class="activity-actor"><i class="fa-solid fa-user"></i> ${esc(entry.actor?.email || entry.actor?.username || 'sistem')}</span>
      <div><strong>${esc(entry.event || entry.action || 'activity')}</strong>${entry.properties ? `<code>${esc(JSON.stringify(entry.properties).slice(0, 180))}</code>` : ''}<small>${esc(formatDate(entry.timestamp || entry.created_at, true))}</small></div></div>`).join('');
    const local = (data.local || []).map((entry) => `<div class="activity-row">
      <span class="activity-actor"><i class="fa-solid fa-shield-halved"></i> Zapplink · ${esc(entry.username || 'user')}</span>
      <div><strong>${esc(entry.action)}</strong>${entry.detail ? `<code>${esc(entry.detail)}</code>` : ''}<small>${esc(formatDate(entry.created_at, true))}</small></div></div>`).join('');
    body.innerHTML = `
      <div class="panel-box"><h3>Aktivitas dari Panel</h3>${remote || '<div class="empty-state">Belum ada aktivitas dari panel.</div>'}</div>
      <div class="panel-box" style="margin-top:12px"><h3>Aktivitas dari Ruang Kontrol</h3>${local || '<div class="empty-state">Belum ada aktivitas lewat Ruang Kontrol.</div>'}</div>`;
  }

  /* ── Event delegation untuk ruang kontrol ── */
  document.addEventListener('click', async (event) => {
    const target = event.target;
    const powerBtn = target.closest('[data-power]');
    if (powerBtn && control.serverId) {
      const signal = powerBtn.dataset.power;
      if (signal === 'kill' && !window.confirm('Kill akan menghentikan server paksa. Lanjutkan?')) return;
      if (signal === 'stop' && !window.confirm('Stop server sekarang?')) return;
      try {
        // Use the acknowledged API request; the backend broadcasts the accepted signal
        // to every open dashboard immediately, even while the Wings socket reconnects.
        await api(`/api/servers/${control.serverId}/power`, { method: 'POST', body: { signal } });
        toast(`Sinyal ${signal} dikirim.`, 'success');
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    const clearConsole = target.closest('[data-console-action="clear"]');
    if (clearConsole) { control.console.length = 0; if (consoleEl) consoleEl.innerHTML = ''; return; }

    const fileAction = target.closest('[data-files-action]');
    if (fileAction) return handleFileAction(fileAction.dataset.filesAction, fileAction.dataset, event);
    if (target.closest('[data-file-open]')) { const t = target.closest('[data-file-open]'); return handleFileAction('open', t.dataset, event); }
    if (target.closest('[data-file-edit]')) { const t = target.closest('[data-file-edit]'); return handleFileAction('edit', t.dataset, event); }
    if (target.closest('[data-file-download]')) { const t = target.closest('[data-file-download]'); return handleFileAction('download', t.dataset, event); }
    if (target.closest('[data-file-rename]')) { const t = target.closest('[data-file-rename]'); return handleFileAction('rename', t.dataset, event); }
    if (target.closest('[data-file-delete]')) { const t = target.closest('[data-file-delete]'); return handleFileAction('delete', t.dataset, event); }
    if (target.closest('[data-file-dir]')) { const t = target.closest('[data-file-dir]'); return handleFileAction('dir', t.dataset, event); }
    if (target.closest('[data-editor-close]')) { const panel = $('#editor-panel'); if (panel) panel.innerHTML = ''; return; }
    if (target.closest('[data-editor-save]')) return saveEditor();

    if (target.closest('[data-action="control-back"]')) { closeControlSocket(); state.activeServer = null; await Z.loadDashboard?.(); return; }
    if (target.closest('[data-action="control-reinstall"]') && control.serverId) {
      if (!window.confirm('Reinstall server? Skrip egg akan dijalankan ulang dan bisa menimpa file.')) return;
      try { await api(`/api/servers/${control.serverId}/settings/reinstall`, { method: 'POST', body: {} }); toast('Reinstall dimulai.', 'success'); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
    const preset = target.closest('[data-perm-preset]');
    if (preset) {
      const boxes = $$('#perm-grid input[type="checkbox"]');
      const mode = preset.dataset.permPreset;
      boxes.forEach((box) => { box.checked = mode === 'all' ? true : mode === 'none' ? false : ['websocket.connect', 'control.console', 'control.start', 'control.stop', 'control.restart'].includes(box.value); });
      return;
    }
    const subEdit = target.closest('[data-subuser-edit]');
    if (subEdit && control.serverId) {
      let perms = []; try { perms = JSON.parse(subEdit.dataset.perms || '[]'); } catch { /* ignore */ }
      const existing = $$('#perm-grid input[type="checkbox"]');
      if (!existing.length) return toast('Muat ulang tab Subuser untuk mengatur izin.', 'error');
      existing.forEach((box) => { box.checked = perms.includes(box.value); });
      const grid = $('#perm-grid'); grid.scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast('Izin subuser dimuat — ubah lalu klik Tambah subuser untuk menerapkan.', 'success');
      return;
    }
    const subDelete = target.closest('[data-subuser-delete]');
    if (subDelete && control.serverId) {
      if (!window.confirm('Hapus subuser ini?')) return;
      try { await api(`/api/servers/${control.serverId}/subusers/${encodeURIComponent(subDelete.dataset.subuserDelete)}`, { method: 'DELETE' }); toast('Subuser dihapus.', 'success'); await loadSubusersView(); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
    const backupLock = target.closest('[data-backup-lock]');
    if (backupLock && control.serverId) {
      try { await api(`/api/servers/${control.serverId}/backups/${backupLock.dataset.backupLock}/lock`, { method: 'POST', body: {} }); await loadBackupsView(); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
    const backupRestore = target.closest('[data-backup-restore]');
    if (backupRestore && control.serverId) {
      if (!window.confirm('Restore backup ini? Data server saat ini akan diganti.')) return;
      try { await api(`/api/servers/${control.serverId}/backups/${backupRestore.dataset.backupRestore}/restore`, { method: 'POST', body: {} }); toast('Restore backup dimulai.', 'success'); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
    const backupDelete = target.closest('[data-backup-delete]');
    if (backupDelete && control.serverId) {
      if (!window.confirm('Hapus backup ini?')) return;
      try { await api(`/api/servers/${control.serverId}/backups/${backupDelete.dataset.backupDelete}`, { method: 'DELETE' }); toast('Backup dihapus.', 'success'); await loadBackupsView(); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (target.closest('[data-alloc-create]') && control.serverId) {
      try { await api(`/api/servers/${control.serverId}/network/allocations`, { method: 'POST', body: {} }); toast('Allocation ditambahkan.', 'success'); await loadNetworkView(); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
    const allocPrimary = target.closest('[data-alloc-primary]');
    if (allocPrimary && control.serverId) {
      try { await api(`/api/servers/${control.serverId}/network/allocations/${allocPrimary.dataset.allocPrimary}/primary`, { method: 'POST', body: {} }); toast('Allocation utama diperbarui.', 'success'); await loadNetworkView(); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
    const allocNotes = target.closest('[data-alloc-notes]');
    if (allocNotes && control.serverId) {
      const notes = window.prompt('Catatan allocation:', allocNotes.dataset.notes || ''); if (notes === null) return;
      try { await api(`/api/servers/${control.serverId}/network/allocations/${allocNotes.dataset.allocNotes}/notes`, { method: 'POST', body: { notes } }); toast('Catatan disimpan.', 'success'); await loadNetworkView(); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
    const allocDelete = target.closest('[data-alloc-delete]');
    if (allocDelete && control.serverId) {
      if (!window.confirm('Hapus allocation ini?')) return;
      try { await api(`/api/servers/${control.serverId}/network/allocations/${allocDelete.dataset.allocDelete}`, { method: 'DELETE' }); toast('Allocation dihapus.', 'success'); await loadNetworkView(); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
  });

  document.addEventListener('change', (event) => {
    if (event.target.id === 'file-upload-input' || event.target.id === 'archive-upload-input') handleFileUpload(event.target);
  });

  document.addEventListener('submit', async (event) => {
    const form = event.target;
    const kind = form.dataset.form;
    if (!kind || !control.serverId) return;
    const id = control.serverId;
    try {
      if (kind === 'startup-var') {
        event.preventDefault();
        const value = form.querySelector('input[name="value"]').value;
        await api(`/api/servers/${id}/startup/variable`, { method: 'PUT', body: { key: form.dataset.key, value } });
        toast(`Variabel ${form.dataset.key} disimpan.`, 'success'); return;
      }
      if (kind === 'docker-image') {
        event.preventDefault();
        const dockerImage = form.querySelector('input[name="dockerImage"]').value.trim();
        await api(`/api/servers/${id}/settings/docker-image`, { method: 'PUT', body: { dockerImage } });
        toast('Docker image diperbarui.', 'success'); return loadControlData(id);
      }
      if (kind === 'subuser-add') {
        event.preventDefault();
        const formData = new FormData(form);
        const permissions = formData.getAll('perm').map(String);
        const email = String(formData.get('email') || '');
        if (!permissions.length) return toast('Pilih minimal satu izin.', 'error');
        await api(`/api/servers/${id}/subusers`, { method: 'POST', body: { email, permissions } });
        toast('Subuser ditambahkan.', 'success'); return loadSubusersView();
      }
      if (kind === 'backup-create') {
        event.preventDefault();
        const name = form.querySelector('input[name="name"]')?.value.trim() || undefined;
        await api(`/api/servers/${id}/backups`, { method: 'POST', body: { name } });
        toast('Backup dibuat.', 'success'); return loadBackupsView();
      }
      if (kind === 'server-rename') {
        event.preventDefault();
        const values = Object.fromEntries(new FormData(form).entries());
        await api(`/api/servers/${id}/settings/rename`, { method: 'POST', body: values });
        toast('Nama server diperbarui.', 'success'); await Z.loadDashboard?.(); return;
      }
    } catch (error) { toast(error.message, 'error'); }
  });

  /* Ekspor ke window.Zapp */
  Z.control = { open: renderControlShell, close: closeControlSocket, state: control };
  Z.scheduleAdblockCheck = scheduleAdblockCheck;
  Z.detectAdblock = detectAdblock;
  Z.showAdblockPopup = showAdblockPopup;
  Z.formatBytes = formatBytes;
  Z.formatDuration = formatDuration;
})();

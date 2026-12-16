/* Zapplink Dashboard · Profil & Pengaturan lengkap.
 * Bagian: profil, avatar (karakter otomatis / Discord PP / URL kustom), tampilan, notifikasi,
 * privasi, keamanan (password, sesi, email, kredensial panel), data akun, dan anti-farm. */
(() => {
  'use strict';
  const Z = window.Zapp;
  if (!Z) return;
  const { $, $$, esc, api, toast, state, askCaptcha, formatDate } = Z;

  const profileState = { data: null, sessions: [], busy: false };

  const ACCENTS = [['green', '#25483a'], ['orange', '#e78354'], ['yellow', '#e7c958'], ['blue', '#3f6ea6'], ['rose', '#b85267']];
  const THEMES = [['light', 'Terang', 'fa-sun'], ['dark', 'Gelap', 'fa-moon'], ['system', 'Ikuti sistem', 'fa-circle-half-stroke']];
  const DENSITIES = [['comfortable', 'Nyaman'], ['compact', 'Padat']];
  const TIMEZONES = ['Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura', 'Asia/Singapore', 'UTC'];
  const AVATAR_STYLES = [['character', 'Karakter otomatis'], ['discord', 'Foto profil Discord'], ['custom', 'URL kustom']];

  function applyProfileTheme(profile) {
    const root = document.documentElement;
    const theme = profile?.theme || 'light';
    const dark = theme === 'dark' || (theme === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.accent = profile?.accent || 'green';
    root.dataset.density = profile?.density || 'comfortable';
    root.dataset.reduceMotion = profile?.reduce_motion ? '1' : '0';
  }

  function avatarPreviewNode(avatar) {
    if (!avatar?.url) return '<div class="avatar-block">?</div>';
    return `<img class="profile-avatar-img" src="${esc(avatar.url)}" alt="Foto profil" loading="lazy" referrerpolicy="no-referrer">`;
  }

  async function refreshProfile() {
    const data = await api('/api/account/me');
    profileState.data = normalizeProfileData(data, profileState.data);
    return profileState.data;
  }

  function normalizeProfileData(data, previous = null) {
    const user = { ...(previous?.user || {}), ...(data?.user || {}) };
    return {
      ...(previous || {}), ...(data || {}), user,
      preferences: data?.preferences || data?.user?.preferences || previous?.preferences || user.preferences || {},
      quota: data?.quota || previous?.quota || state.dashboard?.quota || { used: 0, total: 0 },
      antifarm: data?.antifarm || previous?.antifarm || null
    };
  }

  async function loadSessions() {
    try { profileState.sessions = (await api('/api/account/sessions')).sessions || []; }
    catch { profileState.sessions = []; }
    return profileState.sessions;
  }

  /* ── Render halaman pengaturan ── */
  async function renderProfileSettings(container, section = 'profile') {
    const sections = [
      ['profile', 'fa-id-card', 'Profil'],
      ['avatar', 'fa-image-portrait', 'Foto profil'],
      ['appearance', 'fa-palette', 'Tampilan'],
      ['notifications', 'fa-bell', 'Notifikasi'],
      ['privacy', 'fa-user-shield', 'Privasi'],
      ['security', 'fa-lock', 'Keamanan'],
      ['panel', 'fa-server', 'Akun panel'],
      ['antifarm', 'fa-shield-halved', 'Verifikasi klaim'],
      ['data', 'fa-database', 'Data akun']
    ];
    container.innerHTML = `
      <div class="settings-page">
        <div class="settings-side">
          <p class="eyebrow"><span class="eyebrow-bar"></span> PENGATURAN</p>
          <h2>Atur akunmu<br>selengkap mungkin.</h2>
          <div class="settings-nav">${sections.map(([key, icon, label]) => `<button class="${section === key ? 'active' : ''}" data-settings-section="${key}"><i class="fa-solid ${icon}"></i> ${label}</button>`).join('')}</div>
        </div>
        <div class="settings-main" id="settings-main"><div class="empty-state">Memuat pengaturan…</div></div>
      </div>`;
    $$('.settings-nav button', container).forEach((btn) => btn.addEventListener('click', () => {
      $$('.settings-nav button', container).forEach((b) => b.classList.toggle('active', b === btn));
      renderProfileSection(btn.dataset.settingsSection);
    }));
    await renderProfileSection(section);
  }

  async function renderProfileSection(section) {
    const main = $('#settings-main'); if (!main) return;
    try {
      let data = profileState.data || await refreshProfile();
      if (section === 'antifarm' && !data.antifarm) {
        data = { ...data, antifarm: await api('/api/antifarm/status') };
        profileState.data = data;
      }
      const { user } = data;
      const preferences = data.preferences || user.preferences || {};
      const profile = user.profile || {};
      const avatar = user.avatar || {};
      if (section === 'profile') return sectionProfile(main, user, profile, avatar);
      if (section === 'avatar') return sectionAvatar(main, user, profile, avatar);
      if (section === 'appearance') return sectionAppearance(main, profile);
      if (section === 'notifications') return sectionNotifications(main, preferences);
      if (section === 'privacy') return sectionPrivacy(main, preferences);
      if (section === 'security') return sectionSecurity(main, user);
      if (section === 'panel') return sectionPanel(main, user);
      if (section === 'antifarm') return sectionAntifarm(main, data);
      if (section === 'data') return sectionData(main, data);
    } catch (error) {
      main.innerHTML = `<div class="notice notice-danger"><i class="fa-solid fa-triangle-exclamation"></i><div>${esc(error.message)}</div></div>`;
    }
  }

  function sectionProfile(main, user, profile, avatar) {
    main.innerHTML = `
      <div class="settings-section-form">
        <div class="settings-form-head"><div class="settings-avatar-preview">${avatarPreviewNode(avatar)}</div><div><h3>Profil publik</h3><p>Informasi ini tampil di halaman profilmu.</p></div></div>
        <form class="dashboard-form" data-form="profile">
          <div class="form-grid-2">
            <label>Nama tampilan<input name="display_name" maxlength="48" value="${esc(profile.display_name || '')}" placeholder="Nama yang dipanggil orang"></label>
            <label>Kata ganti / pronouns<input name="pronouns" maxlength="32" value="${esc(profile.pronouns || '')}" placeholder="mis. he/him, she/her"></label>
          </div>
          <label>Bio<textarea name="bio" maxlength="280" placeholder="Ceritakan tentang dirimu atau proyekmu">${esc(profile.bio || '')}</textarea></label>
          <div class="form-grid-2">
            <label>Lokasi<input name="location" maxlength="64" value="${esc(profile.location || '')}" placeholder="mis. Jakarta, Indonesia"></label>
            <label>Perusahaan / komunitas<input name="company" maxlength="64" value="${esc(profile.company || '')}" placeholder="mis. Komunitas Dev ID"></label>
          </div>
          <label>Situs web<input name="website" maxlength="200" value="${esc(profile.website || '')}" placeholder="https://…"></label>
          <div class="form-grid-2">
            <label>Zona waktu<select name="timezone">${TIMEZONES.map((tz) => `<option value="${tz}" ${profile.timezone === tz ? 'selected' : ''}>${tz === 'Asia/Jakarta' ? 'WIB — Asia/Jakarta' : tz === 'Asia/Makassar' ? 'WITA — Asia/Makassar' : tz === 'Asia/Jayapura' ? 'WIT — Asia/Jayapura' : tz}</option>`).join('')}</select></label>
            <label>Bahasa<select name="language"><option value="id" ${profile.language === 'id' ? 'selected' : ''}>Bahasa Indonesia</option><option value="en" ${profile.language === 'en' ? 'selected' : ''}>English</option></select></label>
          </div>
          <label>Warna banner profil<input type="color" name="banner_color" value="${esc(profile.banner_color || '#25483a')}"></label>
          <button class="button button-dark button-small" type="submit"><i class="fa-solid fa-floppy-disk"></i> Simpan profil</button>
        </form>
      </div>`;
  }

  function sectionAvatar(main, user, profile, avatar) {
    const style = profile.avatar_style || 'character';
    main.innerHTML = `
      <div class="settings-section-form">
        <div class="settings-form-head"><div class="settings-avatar-preview">${avatarPreviewNode(avatar)}</div><div><h3>Foto profil</h3><p>Default memakai karakter otomatis. Khusus akun Discord, foto langsung diambil dari PP Discord.</p></div></div>
        <div class="segmented">${AVATAR_STYLES.map(([key, label]) => `<button class="${style === key ? 'active' : ''}" data-avatar-style="${key}">${label}</button>`).join('')}</div>

        <div class="avatar-panel" id="avatar-panel-character" ${style === 'character' ? '' : 'hidden'}>
          <p>Seed menentukan karakter. Kosongkan untuk acak.</p>
          <form class="dashboard-form" data-form="avatar-character"><div class="inline-form"><input name="seed" maxlength="48" value="${esc(profile.avatar_seed || '')}" placeholder="seed karakter (mis. kopi-pagi)"><button class="button button-dark button-small" type="submit"><i class="fa-solid fa-shuffle"></i> Terapkan</button></div></form>
          <p class="small-muted">Karakter dibuat dari <code>${esc(state.config?.avatar?.characterBaseUrl || 'api.dicebear.com')}</code> — tanpa iklan, tanpa API key.</p>
        </div>

        <div class="avatar-panel" id="avatar-panel-discord" ${style === 'discord' ? '' : 'hidden'}>
          <p>Masukkan ID Discord (17–20 digit). Ketika kamu masuk lewat Discord OAuth, foto profil langsung tersinkron. Di luar OAuth, kita mengambil profil publik Discord sesuai progresif.</p>
          <form class="dashboard-form" data-form="avatar-discord">
            <label>ID Discord<input name="discordId" value="${esc(profile.discord_user_id || user.discord_id || '')}" placeholder="mis. 94490510688792576"></label>
            <button class="button button-dark button-small" type="submit"><i class="fa-brands fa-discord"></i> Ambil PP Discord</button>
          </form>
          ${profile.discord_username ? `<p class="small-muted">Terakhir sinkron: <strong>@${esc(profile.discord_username)}</strong> · ${esc(formatDate(profile.discord_synced_at, true))}</p>` : ''}
        </div>

        <div class="avatar-panel" id="avatar-panel-custom" ${style === 'custom' ? '' : 'hidden'}>
          <p>Tempel URL gambar langsung (https).</p>
          <form class="dashboard-form" data-form="avatar-custom"><div class="inline-form"><input name="url" maxlength="500" value="${esc(profile.avatar_url || '')}" placeholder="https://contoh.com/foto.png"><button class="button button-dark button-small" type="submit">Simpan URL</button></div></form>
        </div>
      </div>`;
    $$('[data-avatar-style]', main).forEach((btn) => btn.addEventListener('click', () => {
      $$('[data-avatar-style]', main).forEach((b) => b.classList.toggle('active', b === btn));
      ['character', 'discord', 'custom'].forEach((key) => { const panel = $(`#avatar-panel-${key}`); if (panel) panel.hidden = key !== btn.dataset.avatarStyle; });
    }));
  }

  function sectionAppearance(main, profile) {
    main.innerHTML = `
      <div class="settings-section-form">
        <h3>Tampilan</h3><p class="small-muted">Perubahan langsung diterapkan ke dashboard-mu.</p>
        <form class="dashboard-form" data-form="appearance">
          <label>Tema</label><div class="segmented">${THEMES.map(([key, label, icon]) => `<button type="button" class="${(profile.theme || 'light') === key ? 'active' : ''}" data-theme-choice="${key}"><i class="fa-solid ${icon}"></i> ${label}</button>`).join('')}</div>
          <input type="hidden" name="theme" value="${esc(profile.theme || 'light')}">
          <label>Warna aksen</label><div class="swatches">${ACCENTS.map(([key, color]) => `<button type="button" class="swatch ${(profile.accent || 'green') === key ? 'active' : ''}" data-accent-choice="${key}" style="background:${color}" aria-label="Aksen ${key}"></button>`).join('')}</div>
          <input type="hidden" name="accent" value="${esc(profile.accent || 'green')}">
          <label>Kepadatan tampilan</label><div class="segmented">${DENSITIES.map(([key, label]) => `<button type="button" class="${(profile.density || 'comfortable') === key ? 'active' : ''}" data-density-choice="${key}">${label}</button>`).join('')}</div>
          <input type="hidden" name="density" value="${esc(profile.density || 'comfortable')}">
          <label class="checkbox-row"><input type="checkbox" name="reduce_motion" ${profile.reduce_motion ? 'checked' : ''}><span>Kurangi animasi (reduce motion)</span></label>
          <button class="button button-dark button-small" type="submit"><i class="fa-solid fa-floppy-disk"></i> Simpan tampilan</button>
        </form>
      </div>`;
    const bindChoice = (attr, name, root = main) => $$(`[data-${attr}-choice]`, root).forEach((btn) => btn.addEventListener('click', () => {
      $$(`[data-${attr}-choice]`, root).forEach((b) => b.classList.toggle('active', b === btn));
      const input = $(`input[name="${name}"]`, root);
      if (input) input.value = btn.getAttribute(`data-${attr}-choice`);
      applyProfileTheme({ theme: $('input[name="theme"]', root)?.value, accent: $('input[name="accent"]', root)?.value, density: $('input[name="density"]', root)?.value, reduce_motion: $('input[name="reduce_motion"]', root)?.checked });
    }));
    bindChoice('theme', 'theme'); bindChoice('accent', 'accent'); bindChoice('density', 'density');
  }

  function prefToggle(name, label, description, checked) {
    return `<label class="toggle-row"><input type="checkbox" name="${name}" ${checked ? 'checked' : ''}><span class="toggle"></span><span><strong>${label}</strong><small>${description}</small></span></label>`;
  }

  function sectionNotifications(main, prefs) {
    main.innerHTML = `
      <div class="settings-section-form">
        <h3>Notifikasi</h3>
        <form class="dashboard-form" data-form="preferences">
          <div class="toggle-group"><p class="group-label">Email</p>
            ${prefToggle('email_attendance', 'Absensi & streak', 'Pengingat klaim harian dan bonus streak.', prefs.email_attendance)}
            ${prefToggle('email_payment', 'Pembayaran', 'Status tagihan QRIS dan persetujuan.', prefs.email_payment)}
            ${prefToggle('email_ticket', 'Tiket bantuan', 'Balasan admin pada tiketmu.', prefs.email_ticket)}
            ${prefToggle('email_server_status', 'Status server', 'Server offline, restart, atau reinstal.', prefs.email_server_status)}
            ${prefToggle('email_security', 'Keamanan akun', 'Login baru dan perubahan password.', prefs.email_security)}
            ${prefToggle('email_product', 'Info produk', 'Fitur baru dan penawaran.', prefs.email_product)}
          </div>
          <div class="toggle-group"><p class="group-label">Di dashboard</p>
            ${prefToggle('inapp_tickets', 'Notifikasi tiket', 'Muncul di lonceng notifikasi.', prefs.inapp_tickets)}
            ${prefToggle('inapp_payments', 'Notifikasi pembayaran', 'Tagihan dibuat, disetujui, ditolak.', prefs.inapp_payments)}
            ${prefToggle('inapp_rewards', 'Notifikasi hadiah', 'Absensi dan referral masuk.', prefs.inapp_rewards)}
          </div>
          <button class="button button-dark button-small" type="submit"><i class="fa-solid fa-floppy-disk"></i> Simpan notifikasi</button>
        </form>
      </div>`;
  }

  function sectionPrivacy(main, prefs) {
    main.innerHTML = `
      <div class="settings-section-form">
        <h3>Privasi</h3><p class="small-muted">Atur apa yang orang lain lihat tentang akunmu.</p>
        <form class="dashboard-form" data-form="preferences">
          <div class="toggle-group">
            ${prefToggle('public_profile', 'Profil publik', 'Orang lain bisa membuka halaman profilmu.', prefs.public_profile)}
            ${prefToggle('show_servers', 'Tampilkan jumlah server', 'Jumlah server tampil di profil publik.', prefs.show_servers)}
            ${prefToggle('show_coins', 'Tampilkan saldo koin', 'Saldo ZapCoin tampil di profil publik.', prefs.show_coins)}
            ${prefToggle('show_online', 'Tampilkan status online', 'Status online tampil di profil publik.', prefs.show_online)}
          </div>
          <button class="button button-dark button-small" type="submit"><i class="fa-solid fa-floppy-disk"></i> Simpan privasi</button>
        </form>
      </div>`;
  }

  function sectionSecurity(main, user) {
    main.innerHTML = `
      <div class="settings-section-form">
        <h3>Keamanan akun</h3>
        <form class="dashboard-form" data-form="password">
          ${user.has_password ? '<label>Kata sandi saat ini<input type="password" name="currentPassword" autocomplete="current-password" required></label>' : '<p class="small-muted">Akun ini belum memiliki kata sandi manual.</p>'}
          <div class="form-grid-2">
            <label>Kata sandi baru<input type="password" name="newPassword" minlength="10" maxlength="128" autocomplete="new-password" required></label>
            <label>Ulangi kata sandi baru<input type="password" name="confirmPassword" minlength="10" maxlength="128" autocomplete="new-password" required></label>
          </div>
          <button class="button button-dark button-small" type="submit"><i class="fa-solid fa-key"></i> Ubah kata sandi</button>
        </form>
        <hr class="settings-sep">
        <h3>Sesi & perangkat</h3>
        <div id="session-list" class="session-list"><div class="empty-state">Memuat sesi…</div></div>
        <button class="button button-outline button-small" data-settings-action="revoke-sessions"><i class="fa-solid fa-arrow-right-from-bracket"></i> Keluar dari semua perangkat lain</button>
      </div>`;
    loadSessions().then((sessions) => {
      const list = $('#session-list');
      if (!list) return;
      list.innerHTML = sessions.length ? sessions.map((s) => `<div class="session-row"><div><strong><i class="fa-solid fa-desktop"></i> ${s.current ? 'Sesi ini' : 'Sesi lain'}</strong><small>${esc(s.device?.ua || 'Perangkat tidak dikenal')}</small></div><span class="status-badge ${s.current ? '' : 'status-warn'}">${s.current ? 'AKTIF' : 'KEDALUWARSA ' + esc(formatDate(s.expires))}</span></div>`).join('') : '<div class="empty-state">Tidak ada sesi aktif.</div>';
    });
  }

  function sectionPanel(main, user) {
    main.innerHTML = `
      <div class="settings-section-form">
        <h3>Akun panel Pterodactyl</h3>
        ${user.ptero_user_id && user.email ? `<div class="info-grid"><div><span>Username panel</span><strong><code>${esc(user.ptero_username || '—')}</code></strong></div><div><span>ID pengguna panel</span><strong><code>${esc(user.ptero_user_id)}</code></strong></div></div>
          <button class="button button-dark button-small" data-settings-action="panel-reset"><i class="fa-solid fa-key"></i> Buat password panel baru</button>
          <p class="small-muted">Password ditampilkan sekali saja. Simpan baik-baik.</p>`
        : `<p>Akun panel disinkronkan otomatis saat dashboard dibuka. Email akun diperlukan agar proses ini bisa berjalan.</p>
          ${!user.email || !user.has_password ? `<form class="dashboard-form" data-form="credentials"><label>Email panel<input type="email" name="email" value="${esc(user.email || '')}" required></label><label>Kata sandi akun<input type="password" name="password" minlength="10" maxlength="128" required></label><button class="button button-dark button-small" type="submit">Simpan kredensial</button></form>` : ''}`}
        <hr class="settings-sep">
        <h3>Email akun</h3>
        <p class="small-muted">Email saat ini: <strong>${esc(user.email || 'belum ada')}</strong></p>
        ${user.ptero_user_id && user.email ? '<p class="small-muted">Email tidak bisa diubah setelah akun panel dibuat.</p>' : `<form class="dashboard-form" data-form="email-change"><div class="inline-form"><input type="email" name="email" value="${esc(user.email || '')}" placeholder="email@kamu.id" required><button class="button button-dark button-small" type="submit">Ganti email</button></div></form>`}
      </div>`;
  }

  function sectionAntifarm(main, data) {
    const af = data.antifarm || { restrictions: [], recent: [], sharedIp: false };
    const active = af.activeRestriction;
    const restrictions = (af.restrictions || []).map((r) => `<div class="restriction-row"><div><strong>${esc(r.scope)}</strong><small>${esc(r.reason)}</small><small>${esc(formatDate(r.created_at, true))} · ${esc(r.status)}${r.expires_at ? ` · sampai ${esc(formatDate(r.expires_at, true))}` : ''}</small></div><span class="status-badge ${r.status === 'active' || r.status === 'appeal_pending' ? 'status-warn' : ''}">${esc(r.status)}</span></div>`).join('');
    main.innerHTML = `
      <div class="settings-section-form">
        <h3>Verifikasi klaim & anti-farm</h3>
        <p class="small-muted">Sistem membatasi klaim Free (absensi & referral) per IP publik dan perangkat untuk mencegah farm akun. Pembelian/langganan berbayar tidak terpengaruh.</p>
        ${af.sharedIp ? `<div class="notice"><i class="fa-solid fa-wifi"></i><div>Jaringan ini terdeteksi sebagai <strong>IP bersama (CGNAT/Wi-Fi publik/kost)</strong>. Pembatasan mengikuti perangkat, bukan IP, agar pengguna asli di jaringan yang sama tidak saling memblokir.</div></div>` : ''}
        ${active ? `<div class="notice notice-danger"><i class="fa-solid fa-triangle-exclamation"></i><div><strong>Pembatasan aktif:</strong> ${esc(active.reason)}${active.expires_at ? ` (sampai ${esc(formatDate(active.expires_at, true))})` : ''}.<br>Jika kamu pengguna asli yang terkena pembatasan otomatis, ajukan verifikasi lewat tiket di bawah.</div></div>` : '<div class="notice"><i class="fa-solid fa-circle-check"></i><div>Tidak ada pembatasan aktif pada akunmu.</div></div>'}
        <form class="dashboard-form" data-form="antifarm-appeal">
          <label>Ajukan tiket verifikasi (jika kamu merasa pembatasan keliru)<textarea name="message" maxlength="1500" placeholder="Jelaskan kondisi jaringan/perangkatmu, misalnya: saya memakai Wi-Fi kosan bersama teman…"></textarea></label>
          <button class="button button-dark button-small" type="submit"><i class="fa-solid fa-ticket"></i> Ajukan verifikasi</button>
        </form>
        <hr class="settings-sep">
        <h3>Riwayat pembatasan</h3>
        ${restrictions || '<div class="empty-state">Belum ada riwayat pembatasan.</div>'}
      </div>`;
  }

  function sectionData(main, data) {
    main.innerHTML = `
      <div class="settings-section-form">
        <h3>Data akun</h3>
        <p class="small-muted">Unduh salinan data akunmu (profil, server, saldo, tiket, dan pembayaran) dalam format JSON.</p>
        <a class="button button-dark button-small" href="/api/account/export" download><i class="fa-solid fa-file-arrow-down"></i> Unduh data akun (JSON)</a>
        <hr class="settings-sep">
        <h3>Ringkasan akun</h3>
        <div class="info-grid">
          <div><span>Username</span><strong>${esc(data.user.username)}</strong></div>
          <div><span>Email</span><strong>${esc(data.user.email || '—')}</strong></div>
          <div><span>Kode referral</span><strong><code>${esc(data.user.referral_code)}</code></strong></div>
          <div><span>Bergabung</span><strong>${esc(formatDate(data.user.created_at))}</strong></div>
          <div><span>Saldo</span><strong>${Number(data.user.coins).toLocaleString('id-ID')} ${esc(state.config.coinName)}</strong></div>
          <div><span>Server</span><strong>${data.quota.used} / ${data.quota.total}</strong></div>
        </div>
      </div>`;
  }

  /* ── Submit handlers ── */
  document.addEventListener('submit', async (event) => {
    const form = event.target;
    const kind = form.dataset.form;
    if (!kind || !form.closest('.settings-page')) return;
    if (kind === 'profile') {
      event.preventDefault();
      const payload = Object.fromEntries(new FormData(form).entries());
      try {
        const result = await api('/api/account/profile', { method: 'PATCH', body: payload });
        profileState.data = normalizeProfileData(result, profileState.data); applyProfileTheme(result.user.profile);
        toast('Profil disimpan.', 'success'); Z.onProfileUpdated?.(result);
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (kind === 'appearance') {
      event.preventDefault();
      const data = new FormData(form);
      const payload = { theme: data.get('theme'), accent: data.get('accent'), density: data.get('density'), reduce_motion: data.get('reduce_motion') === 'on' };
      try {
        const result = await api('/api/account/profile', { method: 'PATCH', body: payload });
        profileState.data = normalizeProfileData(result, profileState.data); applyProfileTheme(result.user.profile);
        toast('Tampilan diterapkan.', 'success'); Z.onProfileUpdated?.(result);
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (kind === 'preferences') {
      event.preventDefault();
      const data = new FormData(form);
      const payload = {};
      for (const key of ['email_attendance', 'email_payment', 'email_ticket', 'email_server_status', 'email_security', 'email_product', 'inapp_tickets', 'inapp_payments', 'inapp_rewards', 'public_profile', 'show_servers', 'show_coins', 'show_online']) {
        if (form.elements[key]) payload[key] = form.elements[key].checked;
      }
      try {
        const result = await api('/api/account/preferences', { method: 'PATCH', body: payload });
        profileState.data.preferences = result.preferences || profileState.data.user.preferences || {};
        profileState.data.user.preferences = profileState.data.preferences;
        toast('Preferensi disimpan.', 'success');
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (kind === 'avatar-character') {
      event.preventDefault();
      try {
        const result = await api('/api/account/avatar/character', { method: 'POST', body: { seed: form.elements.seed.value } });
        profileState.data = normalizeProfileData(result, profileState.data); toast('Karakter avatar diperbarui.', 'success'); Z.onProfileUpdated?.(result); await renderProfileSection('avatar');
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (kind === 'avatar-custom') {
      event.preventDefault();
      try {
        const result = await api('/api/account/avatar/custom', { method: 'POST', body: { url: form.elements.url.value } });
        profileState.data = normalizeProfileData(result, profileState.data); toast('URL avatar disimpan.', 'success'); Z.onProfileUpdated?.(result); await renderProfileSection('avatar');
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (kind === 'avatar-discord') {
      event.preventDefault();
      const btn = form.querySelector('button[type="submit"]'); btn.disabled = true;
      try {
        const result = await api('/api/account/avatar/discord', { method: 'POST', body: { discordId: form.elements.discordId.value } });
        profileState.data = normalizeProfileData(result, profileState.data); toast('Foto profil Discord tersinkron.', 'success'); Z.onProfileUpdated?.(result); await renderProfileSection('avatar');
      } catch (error) { toast(error.message, 'error'); }
      finally { btn.disabled = false; }
      return;
    }
    if (kind === 'password') {
      event.preventDefault();
      const data = new FormData(form);
      if (data.get('newPassword') !== data.get('confirmPassword')) return toast('Konfirmasi kata sandi baru tidak sama.', 'error');
      try {
        await api('/api/account/password', { method: 'POST', body: { currentPassword: data.get('currentPassword') || '', newPassword: data.get('newPassword') } });
        form.reset(); toast('Kata sandi diubah. Sesi lain telah dikeluarkan.', 'success');
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (kind === 'email-change') {
      event.preventDefault();
      const token = await askCaptcha(); if (!token) return;
      try { await api('/api/account/email', { method: 'POST', body: { email: form.elements.email.value, captchaToken: token } }); toast('Email diperbarui.', 'success'); await Z.loadDashboard(); profileState.data = await refreshProfile(); await renderProfileSection('panel'); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (kind === 'credentials') {
      event.preventDefault();
      const token = await askCaptcha(); if (!token) return;
      const data = Object.fromEntries(new FormData(form).entries()); data.captchaToken = token;
      try { await api('/api/account/credentials', { method: 'POST', body: data }); toast('Kredensial akun tersimpan.', 'success'); await Z.loadDashboard(); profileState.data = await refreshProfile(); await renderProfileSection('panel'); }
      catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (kind === 'antifarm-appeal') {
      event.preventDefault();
      try {
        const result = await api('/api/antifarm/appeal', { method: 'POST', body: { message: form.elements.message.value } });
        toast(`Tiket verifikasi #${result.ticketId} dibuat. Admin akan meninjau.`, 'success'); form.reset();
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
  });

  document.addEventListener('click', async (event) => {
    const action = event.target.closest('[data-settings-action]');
    if (!action || !action.closest('.settings-page')) return;
    try {
      if (action.dataset.settingsAction === 'revoke-sessions') {
        if (!window.confirm('Keluarkan semua sesi lain? Perangkat lain akan logout.')) return;
        const result = await api('/api/account/sessions/revoke', { method: 'POST', body: {} });
        toast(`${result.revoked} sesi lain dikeluarkan.`, 'success'); await renderProfileSection('security');
      }
      if (action.dataset.settingsAction === 'panel-reset') {
        const captchaToken = await askCaptcha(); if (!captchaToken) return;
        const result = await api('/api/panel/reset-password', { method: 'POST', body: { captchaToken } });
        Z.showResult?.('Kredensial panel baru', `<h2>Simpan password sekarang.</h2><p>Password ini tidak disimpan dan tidak dapat dilihat kembali.</p><div class="credential-box"><strong>Username: <code>${esc(result.username)}</code></strong><strong>Password: <code>${esc(result.password)}</code></strong></div>`);
      }
    } catch (error) { toast(error.message, 'error'); }
  });

  Z.openProfileSettings = (container, section) => renderProfileSettings(container, section);
  Z.applyProfileTheme = applyProfileTheme;
  Z.refreshProfile = refreshProfile;
})();

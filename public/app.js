(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const state = { csrf: '', config: null, user: null, dashboard: null, authMode: 'login', adLoaded: false, activeSection: 'overview', activeServer: null, activeTicketId: null, ticketPollTimer: null, dashboardPollTimer: null, dashboardRefreshInFlight: false, dashboardLoadVersion: 0, dashboardRendered: false, tickets: [] };
  const DEVICE_KEY = 'zapplink_device_token';
  function deviceToken() {
    try {
      let token = localStorage.getItem(DEVICE_KEY);
      if (!token) { token = crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`; localStorage.setItem(DEVICE_KEY, token); }
      return token;
    } catch { return ''; }
  }
  const BASE_FETCH = window.fetch.bind(window);
  window.fetch = (input, options = {}) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url.startsWith('/api/') || url.startsWith(location.origin + '/api/')) {
      const headers = new Headers(options.headers || {});
      const token = deviceToken();
      if (token && !headers.has('X-Device-Token')) headers.set('X-Device-Token', token);
      options = { ...options, headers };
    }
    return BASE_FETCH(input, options);
  };
  const authDialog = $('#auth-dialog');
  const captchaDialog = $('#captcha-dialog');
  const resultDialog = $('#result-dialog');

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }
  function formatMoney(value) { return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(Number(value) || 0); }
  function formatDate(value, time = false) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', ...(time ? { timeStyle: 'short' } : {}), timeZone: 'Asia/Jakarta' }).format(date);
  }
  function jakartaDate(value = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(value);
    const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${fields.year}-${fields.month}-${fields.day}`;
  }
  function relativeDate(value) {
    if (!value) return '—';
    const delta = Math.ceil((new Date(value).getTime() - Date.now()) / 86400000);
    return delta <= 0 ? 'kedaluwarsa' : `${delta} hari lagi`;
  }
  function toast(message, kind = '') {
    const node = document.createElement('div');
    node.className = `toast ${kind}`;
    node.textContent = message;
    $('#toast-region').append(node);
    setTimeout(() => node.remove(), 4800);
  }
  async function api(url, options = {}, captchaRetried = false) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = new Headers(options.headers || {});
    headers.set('Accept', 'application/json');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && state.csrf) headers.set('X-CSRF-Token', state.csrf);
    const requestBody = options.body;
    let body = requestBody;
    if (body && !(body instanceof FormData) && typeof body !== 'string') {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(body);
    }
    if (body instanceof FormData && body.has('captchaToken')) headers.set('X-Captcha-Token', body.get('captchaToken'));
    const response = await fetch(url, { ...options, method, headers, body, credentials: 'same-origin' });
    const contentType = response.headers.get('content-type') || '';
    const result = contentType.includes('application/json') ? await response.json() : await response.text();
    if (!response.ok) {
      if (!captchaRetried && typeof result === 'object' && result?.code === 'CAPTCHA_REQUIRED') {
        const captchaToken = await askCaptcha();
        if (!captchaToken) return null;
        let retryBody;
        if (requestBody instanceof FormData) {
          retryBody = new FormData();
          for (const [key, value] of requestBody.entries()) retryBody.append(key, value);
          retryBody.set('captchaToken', captchaToken);
        } else if (typeof requestBody === 'string') {
          try { retryBody = { ...JSON.parse(requestBody), captchaToken }; }
          catch { retryBody = requestBody; }
        } else retryBody = { ...(requestBody || {}), captchaToken };
        return api(url, { ...options, body: retryBody }, true);
      }
      const apiError = new Error(typeof result === 'object' ? result.error : result || 'Permintaan tidak dapat diproses.');
      apiError.status = response.status;
      apiError.code = typeof result === 'object' ? result.code : undefined;
      if (response.status === 401 && apiError.code === 'AUTH_REQUIRED' && state.user) {
        state.user = null;
        if (/^\/dashboard\/?$/.test(location.pathname)) history.replaceState({}, '', '/');
        showLanding();
      }
      throw apiError;
    }
    return result;
  }

  function applyTheme(user) {
    const profile = user?.profile || {};
    const root = document.documentElement;
    const theme = profile.theme || 'light';
    const dark = theme === 'dark' || (theme === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.accent = profile.accent || 'green';
    root.dataset.density = profile.density || 'comfortable';
    root.dataset.reduceMotion = profile.reduce_motion ? '1' : '0';
  }
  function setAdminVisibility(user) {
    const isAdmin = user?.role === 'admin';
    ['#admin-link', '#header-admin-link'].forEach((selector) => { const node = $(selector); if (node) node.hidden = !isAdmin; });
  }

  async function initialLoad() {
    try {
      const [csrf, config] = await Promise.all([api('/api/csrf'), api('/api/config')]);
      state.csrf = csrf.token;
      state.config = config;
      applyPublicConfig();
      loadPlanComparison();
      const referralCode = new URLSearchParams(location.search).get('ref');
      if (referralCode) {
        await api('/api/referrals/capture', { method: 'POST', body: { code: referralCode } });
        history.replaceState({}, '', location.pathname + location.hash);
      }
      // Status panel tidak perlu menahan pemulihan sesi atau tampilan dashboard.
      updateHealth();
      const session = await api('/api/me');
      state.csrf = session.csrfToken || state.csrf;
      state.user = session.user;
      applyTheme(state.user);
      setAdminVisibility(state.user);
      if (state.user && /^\/dashboard\/?$/.test(location.pathname)) await loadDashboard();
      else {
        showLanding();
        if (!state.user && /^\/dashboard\/?$/.test(location.pathname)) openAuth('login');
      }
      const authError = new URLSearchParams(location.search).get('authError');
      if (authError) toast(authError === 'discord_email' ? 'Discord tidak membagikan email terverifikasi.' : authError === 'telegram_invalid' ? 'Login Telegram tidak valid, batal, atau captcha sudah kedaluwarsa.' : authError === 'suspended' ? 'Akun ditangguhkan. Hubungi admin melalui kanal dukungan.' : 'Login Discord dibatalkan atau tidak dapat diverifikasi.', 'error');
    } catch (error) {
      toast(error.message, 'error');
      if (/^\/dashboard\/?$/.test(location.pathname) && !state.user) showLanding();
    }
  }

  function applyPublicConfig() {
    if (!state.config) return;
    const summary = $('#free-resource-summary');
    if (summary) summary.textContent = `${state.config.freeResources.memoryMb} MB RAM · ${state.config.freeResources.cpuPercent}% CPU`;
    const price = $('#subscription-price');
    if (price) price.innerHTML = `${esc(formatMoney(state.config.subscription.priceIdr))} <small>/ ${esc(state.config.subscription.days)} hari</small>`;
  }

  async function loadPlanComparison() {
    const table = $('#plan-compare');
    if (!table) return;
    try {
      const data = await api('/api/plans');
      const free = data.free;
      const paid = (data.plans || []).slice(0, 4);
      const cols = [free, ...paid];
      const gb = (mb) => (Number(mb) >= 1024 ? `${(Number(mb) / 1024).toFixed(Number(mb) % 1024 === 0 ? 0 : 1)} GB` : `${Number(mb)} MB`);
      table.querySelector('thead tr').innerHTML = `<th>Fitur</th>${cols.map((c) => `<th>${esc(c.name)}</th>`).join('')}`;
      const rows = [
        ['Harga', (c) => c.priceIdr > 0 ? `${esc(formatMoney(c.priceIdr))} / ${c.durationDays}h` : 'Rp0'],
        ['CPU', (c) => `${c.cpu}%`],
        ['RAM', (c) => gb(c.memoryMb)],
        ['Disk', (c) => gb(c.diskMb)],
        ['Slot deploy', (c) => String(c.maxServers)],
        ['Masa aktif', (c) => c.key === 'free' ? 'Selamanya' : `${c.durationDays} hari`],
        ['Bebas iklan', (c) => c.adFree ? '<i class="fa-solid fa-check"></i> Ya' : '—']
      ];
      table.querySelector('tbody').innerHTML = rows.map(([label, fn]) => `<tr><td>${label}</td>${cols.map((c) => `<td>${fn(c)}</td>`).join('')}</tr>`).join('');
      // Render kartu paket berbayar dari config
      const grid = $('#plans-grid');
      if (grid) {
        const paidCard = (plan, featured) => `<article class="plan-card ${featured ? 'plan-featured' : ''}"><div class="plan-top"><span class="plan-label">PAKET ${esc(plan.name.toUpperCase())}</span><span class="plan-tag ${featured ? 'tag-dark' : ''}">${plan.adFree ? 'TANPA IKLAN' : 'BERIKLAN'}</span></div><p class="plan-price">${esc(formatMoney(plan.priceIdr))} <small>/ ${plan.durationDays} hari</small></p><p class="plan-description">${plan.maxServers} slot deploy · ${gb(plan.memoryMb)} RAM · ${plan.cpu}% CPU.</p><ul class="check-list"><li><i class="fa-solid fa-check"></i><span>${gb(plan.diskMb)} disk</span></li><li><i class="fa-solid fa-check"></i><span>${plan.maxServers} slot deploy</span></li><li><i class="fa-solid fa-check"></i><span>${plan.cpu}% CPU · ${gb(plan.memoryMb)} RAM</span></li><li><i class="fa-solid fa-check"></i><span>${plan.adFree ? 'Dashboard bebas iklan' : 'Beriklan'}</span></li></ul><button class="button button-dark button-full" data-open-auth="login">Pilih ${esc(plan.name)} <i class="fa-solid fa-arrow-right"></i></button></article>`;
        const cards = [
          `<article class="plan-card"><div class="plan-top"><span class="plan-label">PAKET FREE</span><span class="plan-tag">MULAI DI SINI</span></div><p class="plan-price">Rp0 <small>/ selamanya</small></p><p class="plan-description">Untuk mencoba proyek dan belajar mengelola server.</p><ul class="check-list"><li><i class="fa-solid fa-check"></i><span>${free.maxServers} slot deploy awal</span></li><li><i class="fa-solid fa-check"></i><span>${gb(free.memoryMb)} RAM · ${free.cpu}% CPU · ${gb(free.diskMb)} disk</span></li><li><i class="fa-solid fa-check"></i><span>ZapCoin, absensi, dan referral</span></li><li class="muted-item"><i class="fa-solid fa-minus"></i><span>Banner Adsterra di dashboard</span></li></ul><button class="button button-outline button-full" data-open-auth="register">Daftar gratis</button></article>`,
          ...paid.map((plan, i) => paidCard(plan, i === 1 || (paid.length === 1)))
        ];
        grid.innerHTML = cards.join('');
        grid.classList.toggle('plans-grid-many', paid.length >= 2);
      }
    } catch (error) { console.error('plan comparison failed:', error); }
  }

  async function updateHealth() {
    try {
      const data = await api('/api/health');
      const status = data.panel === 'online' ? 'Panel terhubung' : data.panel === 'not_configured' ? 'Panel belum disambungkan' : 'Panel sedang tidak merespons';
      const processUptime = data.processUptimeSeconds < 3600 ? `${Math.floor(data.processUptimeSeconds / 60)} menit` : `${Math.floor(data.processUptimeSeconds / 3600)} jam ${Math.floor(data.processUptimeSeconds % 3600 / 60)} menit`;
      $('#service-status').textContent = data.panel === 'online' ? `Panel aktif · proses ${processUptime}` : status;
      $('#hero-status').textContent = data.panel === 'online' ? 'Aktif' : 'Periksa konfigurasi';
      $('#panel-health').textContent = data.panel === 'online' ? 'Tersedia' : data.panel === 'not_configured' ? 'Belum terhubung' : 'Perlu diperiksa';
      $('#health-time').textContent = formatDate(data.checkedAt, true);
      if (data.panel !== 'online') $('.status-dot', $('.announcement-bar')).classList.add('offline');
    } catch {
      $('#service-status').textContent = 'Status layanan belum dapat diperiksa';
      $('#hero-status').textContent = 'Tidak tersedia';
      $('#panel-health').textContent = 'Tidak tersedia';
      $('.status-dot', $('.announcement-bar')).classList.add('offline');
    }
  }

  function showLanding() {
    document.body.classList.remove('dashboard-route');
    document.body.classList.remove('dashboard-pending');
    $('#public-view').hidden = false;
    $('#dashboard-view').hidden = true;
    $('#login-open').hidden = Boolean(state.user);
    $('#dashboard-link').hidden = !state.user;
    $('#coin-dashboard-link').textContent = state.user ? 'Buka dashboard →' : 'Masuk untuk mulai →';
    setAdminVisibility(state.user);
    applyTheme(state.user);
  }

  function showDashboardLoading() {
    document.body.classList.add('dashboard-route', 'dashboard-pending');
    $('#public-view').hidden = true;
    $('#dashboard-view').hidden = false;
    $('#dashboard-view').innerHTML = '<div class="dashboard-route-loading" role="status"><i class="fa-solid fa-circle-notch fa-spin"></i><span>Memuat dashboard…</span></div>';
  }

  async function loadCaptcha(container, options = {}) {
    const data = await api('/api/captcha');
    container.replaceChildren();
    if (data.mode === 'turnstile') {
      if (!data.siteKey) throw new Error('Turnstile belum dikonfigurasi.');
      let widget = null;
      let tokenValue = '';
      const render = () => {
        container.replaceChildren();
        const target = document.createElement('div');
        container.append(target);
        tokenValue = '';
        options.onToken?.('');
        if (window.turnstile && widget) window.turnstile.remove(widget);
        widget = window.turnstile?.render(target, { sitekey: data.siteKey, callback: (token) => { tokenValue = token; options.onToken?.(token); }, 'expired-callback': () => { tokenValue = ''; options.onToken?.(''); } });
      };
      if (!window.turnstile) {
        await new Promise((resolve, reject) => {
          let script = $('script[data-turnstile]');
          if (script) { script.addEventListener('load', resolve, { once: true }); setTimeout(resolve, 2500); return; }
          script = document.createElement('script');
          script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
          script.async = true; script.defer = true; script.dataset.turnstile = '1';
          script.onload = resolve; script.onerror = () => reject(new Error('Turnstile tidak dapat dimuat.'));
          document.head.append(script);
        });
      }
      render();
      return { getToken: () => tokenValue, reload: render };
    }
    const wrap = document.createElement('div');
    wrap.className = 'captcha-custom';
    const text = document.createElement('p');
    text.className = 'captcha-question';
    text.textContent = data.question;
    const input = document.createElement('input');
    input.type = 'text'; input.autocomplete = 'off'; input.inputMode = 'numeric'; input.maxLength = 2; input.required = true;
    input.placeholder = 'Jawaban'; input.setAttribute('aria-label', 'Jawaban captcha');
    const reload = document.createElement('button');
    reload.type = 'button'; reload.className = 'mini-button'; reload.textContent = 'Captcha baru';
    reload.addEventListener('click', () => loadCaptcha(container, options).then((next) => { container._captcha = next; if (options.onLoaded) options.onLoaded(next); }).catch((error) => toast(error.message, 'error')));
    wrap.append(text, input, reload);
    container.append(wrap);
    return { getToken: () => input.value.trim(), reload: () => reload.click() };
  }

  function openAuth(mode = 'login') {
    if (state.user) {
      if (!/^\/dashboard\/?$/.test(location.pathname)) location.assign('/dashboard');
      return;
    }
    state.authMode = mode;
    setAuthMode(mode);
    if (!authDialog.open) authDialog.showModal();
  }
  function setAuthMode(mode) {
    state.authMode = mode;
    const register = mode === 'register';
    $('#auth-title').textContent = register ? 'Buat akun Zapplink' : 'Masuk ke akun';
    $('#login-form').hidden = register;
    $('#register-form').hidden = !register;
    $$('[data-auth-tab]').forEach((button) => button.classList.toggle('active', button.dataset.authTab === mode));
    $('#telegram-widget').replaceChildren();
  }

  function askCaptcha() {
    return new Promise(async (resolve) => {
      const container = $('#action-captcha');
      $('#action-captcha-token').value = '';
      const form = $('#captcha-form');
      const submit = $('button[type="submit"]', form);
      submit.disabled = true;
      const onToken = (token) => { $('#action-captcha-token').value = token; submit.disabled = !token; };
      const bindInput = () => {
        const input = container.querySelector('input');
        if (!input) return;
        if (!input.dataset.captchaBound) {
          input.dataset.captchaBound = '1';
          input.addEventListener('input', () => onToken(input.value.trim()));
        }
        onToken(input.value.trim());
      };
      try {
        const challenge = await loadCaptcha(container, { onToken, onLoaded: bindInput });
        container._captcha = challenge;
        if (state.config?.captcha?.mode !== 'turnstile') bindInput();
      } catch (error) { toast(error.message, 'error'); resolve(null); return; }
      if (captchaDialog.open) captchaDialog.close();
      captchaDialog.showModal();
      const finish = (token) => {
        form.removeEventListener('submit', onSubmit);
        $('[data-captcha-cancel]').removeEventListener('click', onCancel);
        captchaDialog.removeEventListener('cancel', onCancel);
        captchaDialog.close(); resolve(token);
      };
    const onSubmit = (event) => { event.preventDefault(); finish($('#action-captcha-token').value || container._captcha?.getToken() || challenge.getToken()); };
      const onCancel = () => finish(null);
      form.addEventListener('submit', onSubmit, { once: true });
      $('[data-captcha-cancel]').addEventListener('click', onCancel, { once: true });
      captchaDialog.addEventListener('cancel', onCancel, { once: true });
    });
  }

  async function submitAuth(form, mode) {
    const formData = new FormData(form);
    const body = Object.fromEntries(formData.entries());
    if (mode === 'register') {
      const confirm = form.querySelector('input[name="passwordConfirm"]');
      if (!confirm) return toast('Isi ulangi kata sandi terlebih dahulu.', 'error');
      const password = form.querySelector('input[name="password"]');
      if (password.value !== confirm.value) return toast('Konfirmasi kata sandi tidak sama.', 'error');
      body.passwordConfirm = confirm.value;
      body.referralCode = new URLSearchParams(location.search).get('ref') || '';
    }
    const button = $('button[type="submit"]', form); button.disabled = true;
    try {
      const result = await api(`/api/auth/${mode}`, { method: 'POST', body });
      if (!result) return;
      state.user = result.user; state.csrf = result.csrfToken || state.csrf;
      applyTheme(state.user); setAdminVisibility(state.user);
      authDialog.close();
      toast(mode === 'register' ? 'Akun berhasil dibuat.' : 'Berhasil masuk.', 'success');
      if (/^\/dashboard\/?$/.test(location.pathname)) {
        showDashboardLoading();
        await loadDashboard();
      } else {
        showLanding();
      }
    } catch (error) {
      toast(error.message, 'error');
    } finally { button.disabled = false; }
  }

  let paymentPollTimer = null;
  function paymentDialogHtml(result, title = 'Tagihan dibuat') {
    const isQrisMethod = String(result.paymentMethod || 'QRIS').toUpperCase().includes('QRIS') || !result.paymentMethod;
    const channelLabel = paymentChannels().find((c) => c.code.toLowerCase() === String(result.paymentMethod || '').toLowerCase())?.label || result.paymentName || result.paymentMethod || 'QRIS';
    const modeLabel = result.qrMode === 'wijayapay' ? (isQrisMethod ? 'QRIS Gateway (otomatis)' : `${channelLabel} (otomatis)`) : result.qrMode === 'dynamic' ? 'QRIS Dinamis' : result.qrMode === 'static' ? 'QRIS Statis' : 'QRIS';
    const qr = result.qrDataUrl ? `<img class="payment-qr" src="${result.qrDataUrl}" alt="QR pembayaran" width="240" height="240">` : (result.paymentMethod && !isQrisMethod ? '' : '<div class="notice">QRIS belum dikonfigurasi. Gunakan instruksi pembayaran manual.</div>');
    const vaBox = result.vaNumber ? `<div class="credential-box va-box"><strong>${esc(channelLabel)}</strong><code class="va-number">${esc(result.vaNumber)}</code><span class="small-muted">Salin nomor lalu bayar di aplikasi/ATM bank terkait</span></div>` : '';
    const planInfo = result.plan ? `<div class="credential-box"><strong>Paket ${esc(result.plan.name)} · ${esc(result.plan.durationDays)} hari</strong><small>${esc(result.plan.maxServers)} slot · ${esc(result.plan.memoryMb)} MB RAM · ${esc(result.plan.cpu)}% CPU · ${(result.plan.diskMb / 1024).toFixed(1)} GB disk · ${result.plan.adFree ? 'Bebas iklan' : 'Beriklan'}</small></div>` : '';
    const total = Number(result.totalBayar || result.amountIdr || 0);
    const fee = Number(result.fee || 0);
    const expired = result.expiredAt ? `<p class="small-muted"><i class="fa-regular fa-clock"></i> Bayar sebelum <strong>${esc(result.expiredAt)}</strong></p>` : '';
    const fallback = result.gatewayFallback ? `<div class="notice"><i class="fa-solid fa-circle-info"></i><div>${esc(result.gatewayFallback)}</div></div>` : '';
    showResult(title, `<h2>Tagihan ${esc(result.id)}</h2><p>${esc(result.label)} · ${esc(formatMoney(result.amountIdr))}</p>${planInfo}${vaBox}${qr}<div class="payment-amount"><span>Total bayar</span><strong>${esc(formatRupiah(total))}</strong>${fee > 0 ? `<small>termasuk biaya layanan ${esc(formatRupiah(fee))}</small>` : ''}</div><p class="payment-mode"><span class="status-badge">${esc(modeLabel)}</span></p>${expired}${fallback}<p>${esc(result.instructions)}</p><p class="small-muted" id="payment-status-line"><i class="fa-solid fa-spinner fa-spin"></i> Menunggu pembayaran terverifikasi otomatis…</p><details class="payment-proof"><summary>Sudah bayar tapi belum terdeteksi? Kirim bukti</summary><form class="dashboard-form" id="proof-upload" data-payment-id="${esc(result.id)}"><label>Unggah bukti pembayaran<input type="file" name="proof" accept="image/jpeg,image/png,image/webp,application/pdf" required></label><button class="button button-dark button-sm" type="submit">Kirim bukti</button></form></details>`);
    startPaymentPolling(result.id);
  }
  function formatRupiah(value) { return `Rp${Number(value || 0).toLocaleString('id-ID')}`; }
  function stopPaymentPolling() { if (paymentPollTimer) { clearInterval(paymentPollTimer); paymentPollTimer = null; } }
  resultDialog.addEventListener('close', stopPaymentPolling);
  resultDialog.addEventListener('cancel', stopPaymentPolling);
  function startPaymentPolling(paymentId) {
    stopPaymentPolling();
    let attempts = 0;
    const check = async () => {
      attempts += 1;
      if (attempts > 240) { stopPaymentPolling(); return; }
      try {
        const data = await api(`/api/payments/${encodeURIComponent(paymentId)}/status`);
        const status = data.payment?.status;
        const line = $('#payment-status-line');
        if (status === 'paid') {
          stopPaymentPolling();
          if (line) line.innerHTML = '<i class="fa-solid fa-circle-check"></i> Pembayaran terverifikasi! Paket/upgrade sedang diterapkan…';
          toast('Pembayaran berhasil!', 'success');
          setTimeout(() => { if (resultDialog.open) resultDialog.close(); loadDashboard(); }, 1400);
          return;
        }
        if (status === 'expired' || status === 'failed' || status === 'rejected') {
          stopPaymentPolling();
          if (line) line.innerHTML = `<i class="fa-solid fa-circle-xmark"></i> Tagihan ${esc(status)}. Buat tagihan baru jika diperlukan.`;
          return;
        }
        if (line && attempts % 3 === 1) line.innerHTML = `<i class="fa-solid fa-hourglass-half"></i> Menunggu pembayaran… (status: ${esc(status || 'pending')})`;
      } catch { /* coba lagi */ }
    };
    check();
    paymentPollTimer = setInterval(check, 5000);
  }

  function paymentChannels() {
    const gw = state.config?.paymentGateways || {};
    return Array.isArray(gw.channels) ? gw.channels : [];
  }
  function askPaymentMethod(kind, planLabel) {
    const channels = paymentChannels();
    if (!channels.length) return Promise.resolve('');
    return new Promise((resolve) => {
      const categories = [...new Set(channels.map((c) => c.category))];
      const groups = categories.map((cat) => `<div class="paymethod-group"><p class="paymethod-cat">${esc(cat)}</p><div class="paymethod-grid">${channels.filter((c) => c.category === cat).map((c) => `<label class="paymethod-opt"><input type="radio" name="paymethod-choice" value="${esc(c.code)}"><span><i class="fa-solid ${esc(c.icon || 'fa-money-bill')}"></i> ${esc(c.label)}</span></label>`).join('')}</div></div>`).join('');
      const preferred = state.config.paymentGateways.defaultMethod || 'QRIS';
      showResult('Pilih metode pembayaran', `<h2>Bayar dengan apa?</h2><p>${esc(planLabel || 'Tagihan')} · pilih metode yang kamu inginkan. <strong>Retail (Alfamart/Indomaret) tidak tersedia.</strong></p><form id="paymethod-form" class="dashboard-form"><div class="paymethod-box">${groups}</div><button class="button button-dark button-full" type="submit"><i class="fa-solid fa-arrow-right"></i> Lanjutkan pembayaran</button></form>`);
      const form = $('#paymethod-form');
      const pre = form?.querySelector(`input[value="${CSS.escape(preferred)}"]`) || form?.querySelector('input');
      if (pre) pre.checked = true;
      const finish = (value) => { form?.removeEventListener('submit', onSubmit); resultDialog.removeEventListener('close', onClose); resolve(value); };
      const onSubmit = (ev) => { ev.preventDefault(); const chosen = form.querySelector('input[name="paymethod-choice"]:checked')?.value; resultDialog.close(); finish(chosen || preferred); };
      const onClose = () => finish(null);
      form?.addEventListener('submit', onSubmit);
      resultDialog.addEventListener('close', onClose, { once: true });
    });
  }

  function showResult(title, content) {
    $('#result-content').innerHTML = `<p class="eyebrow"><span class="eyebrow-bar"></span> ${esc(title.toUpperCase())}</p>${content}`;
    resultDialog.showModal();
  }
  function resourceLabel(status) {
    const map = { installing: ['Sedang dipasang', 'status-warn'], reinstalling: ['Reinstall berjalan', 'status-warn'], egg_changed: ['Konfigurasi egg diperbarui', 'status-warn'], egg_changed_install_failed: ['Reinstall belum berjalan', 'status-warn'], missing_grace_period: ['Masa tenggang 3 hari', 'status-off'], missing: ['Tidak ditemukan', 'status-off'], suspended: ['Ditangguhkan', 'status-off'], running: ['Berjalan', ''], offline: ['Offline', 'status-off'] };
    return map[status] || [status || 'Status belum tersedia', 'status-warn'];
  }
  function runtimeBadge(runtime) {
    if (!runtime) return '';
    return `<span class="runtime-tag runtime-${esc(runtime.key || 'other')}"><i class="fa-solid ${runtimeIcon(runtime.key)}"></i> ${esc(runtime.label || 'Runtime')}</span>`;
  }
  function runtimeIcon(key) {
    const map = { bun: 'fa-bowl-food', nodejs: 'fa-brands fa-node-js', python: 'fa-brands fa-python', go: 'fa-code', java: 'fa-mug-hot', php: 'fa-brands fa-php', ruby: 'fa-gem', dotnet: 'fa-code', rust: 'fa-gears', generic: 'fa-box', other: 'fa-cube' };
    return map[key] || 'fa-cube';
  }
  function findEgg(eggs, eggId) { return (eggs || []).find((egg) => Number(egg.id) === Number(eggId)) || null; }

  function renderServer(server, eggs) {
    let [label, statusClass] = resourceLabel(server.status);
    const missing = server.status === 'missing_grace_period' || server.status === 'missing';
    const panelAccessOk = server.panel_access === true;
    const panelAccessBlocked = state.config.panelConnected && !missing && !panelAccessOk;
    if (panelAccessBlocked) {
      label = server.panel_access === false ? 'Akses Pterodactyl tidak cocok' : 'Akses Pterodactyl belum diverifikasi';
      statusClass = server.panel_access === false ? 'status-off' : 'status-warn';
    }
    const currentEgg = findEgg(eggs, server.egg_id);
    const eggOptions = eggs.map((egg) => `<option value="${Number(egg.id)}" ${Number(egg.id) === Number(server.egg_id) ? 'selected' : ''}>${esc(egg.runtime?.label || 'Egg')} — ${esc(egg.name)}</option>`).join('');
    const controlReady = Boolean(state.config.control?.enabled);
    return `<article class="server-card">
      ${missing ? `<div class="notice notice-danger"><i class="fa-solid fa-triangle-exclamation"></i><div><strong>Server tidak aktif.</strong><br>Akan dihapus otomatis pada ${esc(formatDate(server.missing_delete_at))}. Hapus sekarang bila tidak diperlukan.</div></div>` : ''}
      ${panelAccessBlocked ? `<div class="notice notice-danger"><i class="fa-solid fa-shield-halved"></i><div>${server.panel_access === false ? 'Server tidak terverifikasi sebagai milik atau subuser akun Pterodactyl ini. Pengelolaan dikunci sampai akses panel cocok.' : 'Akses server belum bisa diverifikasi dari Pterodactyl. Coba muat ulang dashboard; pengelolaan dikunci sementara.'}</div></div>` : ''}
      <div class="server-card-top"><div><strong class="server-name">${esc(server.name)}</strong><span class="server-sub">ID panel ${esc(server.ptero_server_id)} · ${currentEgg ? esc(currentEgg.name) : `Egg ${esc(server.egg_id || '—')}`}</span></div><span class="status-badge ${statusClass}">${esc(label)}</span></div>
      <div class="server-runtime-row">${currentEgg ? runtimeBadge(currentEgg.runtime) : ''}${currentEgg?.image ? `<code class="runtime-image">${esc(currentEgg.image)}</code>` : ''}</div>
      <div class="server-specs"><div><span>RAM</span><strong>${Number(server.memory_mb).toLocaleString('id-ID')} MB</strong></div><div><span>CPU</span><strong>${Number(server.cpu_percent).toLocaleString('id-ID')}%</strong></div><div><span>Disk</span><strong>${(Number(server.disk_mb) / 1024).toFixed(1)} GB</strong></div></div>
      <p class="server-usage-note">${panelAccessBlocked ? 'Tindakan server dibuka lagi setelah kepemilikan atau akses Pterodactyl terverifikasi.' : controlReady ? 'Kontrol penuh tersedia di Ruang Kontrol Server tanpa keluar dari website ini.' : 'Pemakaian langsung: buka panel Pterodactyl. Admin dapat mengaktifkan Ruang Kontrol Server.'}</p>
      <div class="server-actions">${!missing && !panelAccessBlocked && controlReady ? `<button class="mini-button control-open-btn" data-action="control-open" data-id="${server.id}"><i class="fa-solid fa-terminal"></i> Kontrol server</button>` : ''}${!panelAccessBlocked && state.config.panelUrl ? `<a class="mini-button" href="${esc(state.config.panelUrl)}" target="_blank" rel="noopener">Buka panel <i class="fa-solid fa-arrow-up-right-from-square"></i></a>` : ''}
      ${!missing && !panelAccessBlocked ? `<button class="mini-button" data-action="reinstall" data-id="${server.id}">Reinstall</button><button class="mini-button" data-action="egg" data-id="${server.id}"><i class="fa-solid fa-repeat"></i> Ganti runtime</button>` : ''}
      ${missing ? `<button class="mini-button danger" data-action="delete-server" data-id="${server.id}">Hapus sekarang</button>` : !panelAccessBlocked ? `<button class="mini-button danger" data-action="delete-server" data-id="${server.id}">Hapus server</button>` : ''}</div>
      ${!missing && !panelAccessBlocked && eggs.length ? `<div class="server-egg-select"><select class="field" data-egg-for="${server.id}" aria-label="Runtime baru"><option value="">Pilih runtime tujuan…</option>${eggOptions}</select></div>` : ''}
    </article>`;
  }

  const dashboardSections = new Set(['overview', 'servers', 'wallet', 'payments', 'support', 'settings']);
  const preserveDashboardChildren = new Set(['ad-slot', 'settings-container', 'user-ticket-inbox', 'user-ticket-chat']);

  function sectionFromLocation() {
    const section = String(location.hash || '').slice(1);
    return dashboardSections.has(section) ? section : 'overview';
  }

  function switchDashboardSection(section, { push = false, scroll = true, closeMenu = true } = {}) {
    if (!dashboardSections.has(section)) section = 'overview';
    state.activeSection = section;
    const dashboard = $('#dashboard-view .dashboard-main');
    if (dashboard) {
      $$('[data-dashboard-page]', dashboard).forEach((page) => { page.hidden = page.id !== section; });
      $$('.sidebar-nav [data-scroll]').forEach((button) => {
        const active = button.dataset.scroll === section;
        button.classList.toggle('active', active);
        if (active) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
      });
      const nav = $('#dashboard-nav-links');
      if (closeMenu && nav && window.matchMedia('(max-width: 900px)').matches) {
        nav.closest('.dashboard-sidebar')?.classList.remove('nav-open');
        const toggle = $('.dashboard-nav-toggle');
        if (toggle) toggle.setAttribute('aria-expanded', 'false');
      }
    }
    document.body.dataset.dashboardSection = section;
    if (push && /^\/dashboard\/?$/.test(location.pathname)) history.pushState({ dashboardSection: section }, '', `/dashboard#${section}`);
    if (scroll) window.scrollTo(0, 0);
  }

  function syncFormValue(current, value) {
    if (current instanceof HTMLInputElement) {
      if (current.type !== 'file') current.value = value.value;
      current.checked = value.checked;
    } else if (current instanceof HTMLTextAreaElement) current.value = value.value;
    else if (current instanceof HTMLSelectElement && [...current.options].some((option) => option.value === value.value)) current.value = value.value;
    else if (current instanceof HTMLDetailsElement) current.open = value.open;
  }

  function morphNode(current, next) {
    if (!current || !next || current.nodeType !== next.nodeType || (current.nodeType === 1 && current.tagName !== next.tagName)) {
      const replacement = next.cloneNode(true);
      current?.replaceWith(replacement);
      return replacement;
    }
    if (current.nodeType === Node.TEXT_NODE || current.nodeType === Node.COMMENT_NODE) {
      if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
      return current;
    }
    if (current.nodeType !== Node.ELEMENT_NODE) return current;
    if (preserveDashboardChildren.has(current.id)) return current;

    const formValue = current instanceof HTMLInputElement && current.type !== 'file'
      ? { value: current.value, checked: current.checked }
      : current instanceof HTMLTextAreaElement || current instanceof HTMLSelectElement
        ? { value: current.value }
        : current instanceof HTMLDetailsElement ? { open: current.open } : null;
    const scrollTop = current.scrollTop;
    const attributes = new Set([...current.attributes].map((attribute) => attribute.name));
    for (const attribute of [...next.attributes]) {
      if (current.getAttribute(attribute.name) !== attribute.value) current.setAttribute(attribute.name, attribute.value);
      attributes.delete(attribute.name);
    }
    for (const name of attributes) current.removeAttribute(name);

    morphChildren(current, next);
    if (formValue) syncFormValue(current, formValue);
    if (scrollTop) current.scrollTop = scrollTop;
    return current;
  }

  function morphChildren(currentParent, nextParent) {
    const nextNodes = [...nextParent.childNodes];
    const count = Math.max(currentParent.childNodes.length, nextNodes.length);
    for (let index = 0; index < count; index += 1) {
      const current = currentParent.childNodes[index];
      const next = nextNodes[index];
      if (!next) { current?.remove(); continue; }
      if (!current) { currentParent.append(next.cloneNode(true)); continue; }
      morphNode(current, next);
    }
  }

  function morphHtml(target, html) {
    const template = document.createElement('template');
    template.innerHTML = html;
    morphChildren(target, template.content);
  }

  async function refreshDashboardData() {
    if (state.dashboardRefreshInFlight || !state.user || !state.dashboard || state.activeServer || document.visibilityState !== 'visible' || !/^\/dashboard\/?$/.test(location.pathname)) return;
    state.dashboardRefreshInFlight = true;
    const loadVersion = state.dashboardLoadVersion;
    try {
      const [data, eggsResult] = await Promise.all([
        api('/api/dashboard'),
        api('/api/eggs').catch(() => null)
      ]);
      if (!state.user || state.activeServer || loadVersion !== state.dashboardLoadVersion || document.visibilityState !== 'visible' || !/^\/dashboard\/?$/.test(location.pathname)) return;
      const cached = state.dashboard;
      state.dashboard = {
        ...data,
        eggs: eggsResult?.eggs || cached.eggs || [], runtimes: eggsResult?.runtimes || cached.runtimes || [], autoDetect: eggsResult?.autoDetect ?? cached.autoDetect,
        defaultEggId: eggsResult?.defaultEggId || cached.defaultEggId,
        catalog: cached.catalog || [], paymentCatalog: cached.paymentCatalog || [], staticLoaded: true
      };
      state.tickets = data.tickets || state.tickets;
      state.user = { ...state.user, ...data.user };
      applyTheme(state.user);
      setAdminVisibility(state.user);
      renderDashboard(data);
      installAd(data.user);
    } catch (error) {
      if (error.code === 'ACCOUNT_SUSPENDED') await loadDashboard();
    } finally {
      state.dashboardRefreshInFlight = false;
    }
  }

  async function loadDashboard() {
    if (!state.user) return;
    state.dashboardLoadVersion += 1;
    if (state.ticketPollTimer) { clearInterval(state.ticketPollTimer); state.ticketPollTimer = null; }
    if (window.Zapp?.control?.close) window.Zapp.control.close();
    state.activeServer = null;
    state.activeSection = sectionFromLocation();
    try {
      const cached = state.dashboard;
      const staticLoaded = Boolean(cached?.staticLoaded);
      const [data, eggsResult, catalogResult, paymentCatalog] = await Promise.all([
        api('/api/dashboard'),
        staticLoaded ? Promise.resolve({ eggs: cached.eggs, runtimes: cached.runtimes, autoDetect: cached.autoDetect }) : api('/api/eggs').catch(() => ({ eggs: [] })),
        staticLoaded ? Promise.resolve({ items: cached.catalog }) : api('/api/redemptions/catalog'),
        staticLoaded ? Promise.resolve({ items: cached.paymentCatalog }) : api('/api/payments/catalog')
      ]);
      state.dashboard = { ...data, staticLoaded: true };
      state.dashboard.eggs = eggsResult.eggs || [];
      state.dashboard.runtimes = eggsResult.runtimes || [];
      state.dashboard.autoDetect = Boolean(eggsResult.autoDetect);
      state.dashboard.defaultEggId = eggsResult.defaultEggId || state.dashboard.eggs[0]?.id || null;
      state.dashboard.catalog = catalogResult.items || [];
      state.dashboard.paymentCatalog = paymentCatalog.items || [];
      state.tickets = data.tickets || [];
      document.body.classList.add('dashboard-route');
      document.body.classList.remove('dashboard-pending');
      $('#public-view').hidden = true;
      $('#dashboard-view').hidden = false;
      $('#login-open').hidden = true;
      $('#dashboard-link').hidden = true;
      renderDashboard(data);
      renderUserTicketInbox(state.tickets);
      if (state.activeTicketId && state.tickets.some((ticket) => Number(ticket.id) === Number(state.activeTicketId))) {
        loadUserTicketThread(state.activeTicketId).catch(() => {});
      }
      state.ticketPollTimer = setInterval(() => {
        if (!state.user || document.visibilityState !== 'visible' || !/^\/dashboard\/?$/.test(location.pathname)) return;
        refreshUserTickets().catch(() => {});
      }, 7000);
      if (!state.dashboardPollTimer) state.dashboardPollTimer = setInterval(() => refreshDashboardData().catch(() => {}), 12000);
      maybeTerms(data.user);
      installAd(data.user);
      scheduleAdblockProbe();
    } catch (error) {
      if (error.code === 'ACCOUNT_SUSPENDED') {
        state.user = null;
        if (/^\/dashboard\/?$/.test(location.pathname)) history.replaceState({}, '', '/');
        showLanding();
      } else if (/^\/dashboard\/?$/.test(location.pathname) && $('#dashboard-view')) {
        $('#dashboard-view').hidden = false;
        $('#dashboard-view').innerHTML = '<div class="dashboard-route-loading dashboard-route-error"><i class="fa-solid fa-triangle-exclamation"></i><strong>Dashboard belum dapat dimuat.</strong><span>Periksa koneksi lalu coba lagi.</span><button class="button button-dark" data-action="dashboard-retry">Coba lagi</button></div>';
      }
      toast(error.message, 'error');
    }
  }

  function termsKey(user) { return `zapplink_terms_${user?.id || 'guest'}_${state.config?.termsVersion || 'current'}`; }
  function maybeTerms(user) {
    // Tampil otomatis saat pertama masuk dashboard:
    // - jika user sudah menyetujui versi ini dan memilih "jangan munculkan lagi" -> skip.
    // - jika localStorage versi ini sudah menerima -> skip (kunjungan berikutnya tidak terganggu).
    const acceptedHidden = user.terms_hidden && user.terms_version === state.config.termsVersion;
    const acceptedLocally = Boolean(localStorage.getItem(termsKey(user)));
    if (acceptedHidden || acceptedLocally || state.termsDismissed === termsKey(user)) return;
    const dialog = $('#terms-dialog');
    if (dialog && !dialog.open) { const hide = $('#terms-hide'); if (hide) hide.checked = false; dialog.showModal(); }
  }

  function adFormat(ads) {
    const format = String(ads?.format || 'auto').toLowerCase();
    if (format !== 'auto') return format;
    const url = String(ads?.scriptUrl || '');
    // invoke.js (popunder/social bar/in-page push) tidak memakai atOptions.
    if (/invoke\.js/i.test(url)) return 'invoke';
    // URL zona spesifik (mis. https://domain/22/<key>) + zoneId -> display banner (atOptions + script zona).
    return ads?.zoneId ? 'banner' : 'script';
  }
  function installAd(user) {
    const slot = $('#ad-slot');
    const ads = state.config?.ads || {};
    if (!slot || user.subscriptionActive || user.planAdFree || !ads.scriptUrl) return;
    // Slot dibuat ulang setiap dashboard di-render; jangan pasang dua kali di slot yang sama.
    if (slot.querySelector('script')) return;
    const scriptUrl = ads.scriptUrl;
    try { if (new URL(scriptUrl).protocol !== 'https:') return; } catch { return; }
    const format = adFormat(ads);
    const effective = format;
    const mount = document.createElement('div');
    mount.className = 'ad-mount';
    mount.dataset.format = effective;
    if ((effective === 'banner' || effective === 'native') && ads.zoneId) {
      // Format Display Banner / Native Banner Adsterra: butuh global atOptions sebelum script zona dimuat.
      window.atOptions = {
        key: ads.zoneId,
        format: effective === 'native' ? 'native' : 'iframe',
        height: Number(ads.height) || (effective === 'native' ? 250 : 90),
        width: Number(ads.width) || (effective === 'native' ? 300 : 728),
        params: {}
      };
    }
    const script = document.createElement('script');
    script.async = true;
    script.src = scriptUrl;
    script.referrerPolicy = 'no-referrer';
    if (effective === 'invoke') script.dataset.cfasync = 'false';
    script.onerror = () => { state.adBlockProbeFailed = true; window.Zapp?.scheduleAdblockCheck?.(); };
    mount.append(script);
    slot.append(mount);
  }
  function scheduleAdblockProbe() { setTimeout(() => window.Zapp?.scheduleAdblockCheck?.(), 1800); }

  function renderDashboard(data) {
    const user = data.user;
    const eggs = state.dashboard.eggs || [];
    const attendance = data.attendance || {};
    const claimedToday = attendance.last_claim_date === jakartaDate();
    const yesterday = jakartaDate(new Date(Date.now() - 86400000));
    const nextStreak = attendance.last_claim_date === yesterday ? (Number(attendance.streak_day || 0) % 7) + 1 : 1;
    const claimAmount = Math.round(5 * (1 + 0.05 * (nextStreak - 1)));
    const slots = data.quota;
    const plan = data.plan || { key: 'free', name: 'Free', isPaid: false, status: 'none', plans: [] };
    const planPaid = Boolean(plan.isPaid);
    const adFree = Boolean(planPaid && plan.adFree);
    const planExpired = plan.status === 'expired';
    const subscription = planPaid ? `${plan.name} · Aktif · ${plan.daysLeft ?? 0} hari lagi` : planExpired ? `${plan.name || plan.lastPlanKey || 'Paket'} · Expired` : 'Free';
    const planName = planPaid ? plan.name : planExpired ? 'Expired' : 'Free';
    const planDaysLabel = planPaid ? `${plan.daysLeft ?? 0} hari` : '—';
    const planPlans = plan.plans || [];
    const planCards = planPlans.map((item) => {
      const current = planPaid && item.key === plan.key;
      const upgrade = planPaid && item.priceIdr > (plan.priceIdr ?? 0);
      const actionLabel = current ? 'Perpanjang' : planPaid ? (upgrade ? 'Upgrade' : 'Ganti') : 'Pilih paket';
      return `<article class="plan-option ${current ? 'current' : ''}"><h4>${esc(item.name)}</h4><span class="plan-option-price">${esc(formatMoney(item.priceIdr))} <small>/ ${item.durationDays} hari</small></span><small>${item.maxServers} slot · ${item.memoryMb} MB RAM<br>${item.cpu}% CPU · ${(item.diskMb / 1024).toFixed(1)} GB disk<br>${item.adFree ? 'Bebas iklan' : 'Beriklan'}</small>${current ? '<span class="status-badge">PAKET AKTIF</span>' : ''}<button class="mini-button" data-action="buy-plan" data-plan="${esc(item.key)}">${actionLabel}${current ? ' <i class="fa-solid fa-rotate"></i>' : ' <i class="fa-solid fa-arrow-right"></i>'}</button></article>`;
    }).join('');
    const planBanner = planPaid
      ? `<div class="plan-active-banner"><div><h3>Paket ${esc(plan.name)} aktif</h3><p>Berlaku sampai <strong>${esc(formatDate(plan.expiresAt))}</strong> · sisa <strong>${plan.daysLeft ?? 0} hari</strong> · mulai ${esc(formatDate(plan.startedAt))}</p><div class="plan-progress"><i style="width:${Math.max(4, Math.min(100, Math.round(((plan.daysLeft ?? 0) / Math.max(1, Number(planPlans.find((p) => p.key === plan.key)?.durationDays || 30))) * 100)))}%"></i></div></div><button class="button button-dark button-small" data-action="buy-plan" data-plan="${esc(plan.key)}"><i class="fa-solid fa-rotate"></i> Perpanjang</button></div>`
      : planExpired ? `<div class="plan-active-banner expired"><div><h3>Paket berbayar kamu telah berakhir</h3><p>Akun kembali ke paket Free. Data akun dan server tetap aman. Perpanjang atau pilih paket untuk mengaktifkan kembali.</p></div><button class="button button-dark button-small" data-action="buy-plan" data-plan="${esc(plan.lastPlanKey || planPlans[0]?.key || '')}"><i class="fa-solid fa-rotate"></i> Perpanjang sekarang</button></div>`
      : '';
    const planHistoryRows = (data.planHistory || []).length
      ? data.planHistory.map((h) => `<div class="history-row"><span>${esc(String(h.action).replaceAll('_', ' '))} · ${esc(h.plan_key)}<br><small>${esc(formatDate(h.created_at, true))}</small></span><b>${h.amount_idr ? esc(formatMoney(h.amount_idr)) : '—'}</b></div>`).join('')
      : '<div class="empty-state">Belum ada riwayat paket.</div>';
    const missingServers = data.servers.filter((server) => server.status === 'missing_grace_period');
    const payments = data.payments.length ? data.payments.map((payment) => `<div class="payment-row"><div><strong>${esc(payment.id)}</strong><small>${esc(formatMoney(payment.amount_idr))} · ${esc(formatDate(payment.created_at))}</small></div><span class="status-badge ${payment.status === 'paid' ? '' : 'status-warn'}">${esc(payment.status)}</span></div>`).join('') : '<div class="empty-state">Belum ada tagihan.</div>';
    const ledger = data.ledger.length ? data.ledger.map((entry) => `<div class="history-row"><span>${esc(entry.reason.replaceAll('_', ' '))}<br><small>${esc(formatDate(entry.created_at, true))}</small></span><b class="${entry.amount >= 0 ? 'amount-positive' : 'amount-negative'}">${entry.amount >= 0 ? '+' : ''}${entry.amount} ${esc(state.config.coinName)}</b></div>`).join('') : '<div class="empty-state">Riwayat saldo akan muncul di sini.</div>';
    const serverCards = data.servers.length ? data.servers.map((server) => renderServer(server, eggs)).join('') : '<div class="empty-state">Belum ada server. Gunakan formulir deploy setelah menghubungkan panel.</div>';
    const runtimes = state.dashboard.runtimes || [];
    const deployRuntimeOptions = runtimes.length
      ? runtimes.map((rt) => `<optgroup label="${esc(rt.label)} (${rt.eggs.length})">${rt.eggs.map((egg) => `<option value="${Number(egg.id)}" ${Number(egg.id) === Number(state.dashboard.defaultEggId) ? 'selected' : ''}>${esc(egg.name)}${egg.image ? ` · ${esc(String(egg.image).split('/').pop())}` : ''}</option>`).join('')}</optgroup>`).join('')
      : '<option value="">Tidak ada runtime yang terdeteksi</option>';
    const deployRuntimeChips = runtimes.slice(0, 6).map((rt) => `<span class="runtime-chip"><i class="fa-solid ${runtimeIcon(rt.key)}"></i> ${esc(rt.label)} <b>${rt.eggs.length}</b></span>`).join('');
    const eggOptions = eggs.map((egg) => `<option value="${Number(egg.id)}">${esc(egg.nest)} / ${esc(egg.name)}</option>`).join('');
    const redemptionOptions = state.dashboard.catalog.map((item) => `<div class="redeem-option"><strong>${esc(item.label)}</strong><span>${item.cost} ${esc(state.config.coinName)}</span><button class="mini-button" data-action="redeem" data-item="${esc(item.key)}">Tukarkan</button></div>`).join('');
    const panelConnected = state.config.panelConnected;
    const showAccountForm = !user.email || !user.has_password;
    const firstRender = !state.dashboardRendered;
    const needsDashboardShell = !$('.dashboard-page', $('#dashboard-view'));
    const mobileNavOpen = Boolean($('.dashboard-sidebar')?.classList.contains('nav-open'));
    const dashboardMarkup = `
      <div class="dashboard-page">
        <aside class="dashboard-sidebar" aria-label="Navigasi dashboard">
          <div class="sidebar-user"><div class="avatar-block avatar-profile">${user.avatar?.url ? `<img src="${esc(user.avatar.url)}" alt="Foto profil" referrerpolicy="no-referrer">` : esc(user.username.slice(0, 1))}</div><div><strong>${esc(user.profile?.display_name || user.username)}</strong><span>${esc(user.role === 'admin' ? 'Administrator' : user.email || 'Akun Telegram')}</span></div></div>
          <nav class="sidebar-nav" id="dashboard-nav-links" aria-label="Halaman dashboard"><button data-scroll="overview"><i class="fa-solid fa-table-columns"></i><span>Ringkasan</span></button><button data-scroll="servers"><i class="fa-solid fa-server"></i><span>Server</span></button><button data-scroll="wallet"><i class="fa-solid fa-coins"></i><span>ZapCoin</span></button><button data-scroll="payments"><i class="fa-solid fa-receipt"></i><span>Pembayaran</span></button><button data-scroll="support"><i class="fa-solid fa-life-ring"></i><span>Bantuan</span></button><button data-scroll="settings"><i class="fa-solid fa-gear"></i><span>Pengaturan</span></button></nav>
          <div class="dashboard-navbar-tools"><div class="dashboard-coin-balance" aria-live="polite"><i class="fa-solid fa-coins"></i><span><small>Saldo ${esc(state.config.coinName)}</small><strong data-dashboard-coin-balance>${Number(user.coins).toLocaleString('id-ID')}</strong></span></div><button class="dashboard-nav-toggle" type="button" aria-controls="dashboard-nav-links" aria-expanded="false"><i class="fa-solid fa-bars"></i><span>Menu</span></button><div class="sidebar-bottom"><button data-action="panel-reset"><i class="fa-solid fa-key"></i><span>Reset password panel</span></button>${user.role === 'admin' ? '<a class="sidebar-admin" href="/admin"><i class="fa-solid fa-shield-halved"></i><span>Admin</span></a>' : ''}<button data-action="logout"><i class="fa-solid fa-arrow-right-from-bracket"></i><span>Keluar</span></button></div></div>
        </aside>
        <div class="dashboard-main">
          <section id="overview" data-dashboard-page><div class="dashboard-header"><div><p>AKUN / RINGKASAN</p><h1>Halo, ${esc(user.username)}.</h1></div><div class="dashboard-header-actions"><a class="button button-outline" href="/" title="Kembali ke beranda">Beranda</a>${state.config.panelUrl ? `<a class="button button-dark" href="${esc(state.config.panelUrl)}" target="_blank" rel="noopener">Buka panel <i class="fa-solid fa-arrow-up-right-from-square"></i></a>` : ''}</div></div>
            <div class="stats-grid"><article class="stat-card"><span class="stat-label">Saldo ${esc(state.config.coinName)} <i class="fa-solid fa-coins"></i></span><strong>${Number(user.coins).toLocaleString('id-ID')}</strong></article><article class="stat-card"><span class="stat-label">Slot deploy <i class="fa-solid fa-server"></i></span><strong>${slots.used}<small> / ${slots.total}</small></strong></article><article class="stat-card"><span class="stat-label">Paket <i class="fa-solid fa-box"></i></span><strong class="stat-plan">${esc(planName)}</strong></article><article class="stat-card"><span class="stat-label">Sisa masa aktif <i class="fa-regular fa-clock"></i></span><strong class="stat-plan">${esc(planDaysLabel)}</strong></article><article class="stat-card"><span class="stat-label">Streak hari ini <i class="fa-regular fa-calendar-check"></i></span><strong>${attendance.streak_day || 0}<small> / 7</small></strong></article></div>
            ${missingServers.map((server) => `<div class="notice notice-danger"><i class="fa-solid fa-triangle-exclamation"></i><div>Server <strong>${esc(server.name)}</strong> tidak ditemukan di panel setelah restore. Server akan dibersihkan pada ${esc(formatDate(server.missing_delete_at))}. Kamu bisa menghapusnya sekarang dari bagian Server.</div></div>`).join('')}
          </section>
          <section class="dashboard-section" id="servers" data-dashboard-page><div class="dashboard-section-head"><div><h2>Server milikmu</h2><p>Kepemilikan diperiksa langsung lewat API Pterodactyl untuk setiap server dan tindakan.</p></div><span class="status-badge ${panelConnected ? '' : 'status-warn'}">${panelConnected ? 'PANEL TERHUBUNG' : 'PANEL BELUM DIATUR'}</span></div>
            ${data.panel_sync_error ? `<div class="notice notice-danger"><i class="fa-solid fa-triangle-exclamation"></i><div>Sinkronisasi akun Pterodactyl gagal: ${esc(data.panel_sync_error)}</div></div>` : ''}
            ${panelConnected ? `<form class="dashboard-form deploy-form" data-form="create-server"><div class="deploy-head"><div><label>Nama server<input name="name" maxlength="100" placeholder="Contoh: server-komunitas" required></label></div><div><label>Runtime yang dipakai<select name="eggId" required>${deployRuntimeOptions}</select></label></div></div><div class="runtime-detect-row"><span class="small-muted"><i class="fa-solid fa-magnifying-glass"></i> ${state.dashboard.autoDetect ? 'Terdeteksi otomatis dari panel' : 'Dibatasi admin'} · pilih runtime lalu deploy:</span>${deployRuntimeChips}</div><button class="button button-dark" type="submit" ${!eggs.length || slots.used >= slots.total ? 'disabled' : ''}>Deploy server <i class="fa-solid fa-plus"></i></button>${slots.used >= slots.total ? '<small>Slot penuh. Tukarkan ZapCoin atau aktifkan tambahan slot.</small>' : ''}</form>` : '<div class="empty-state">Admin perlu mengisi konfigurasi Pterodactyl di file .env sebelum deploy diaktifkan.</div>'}
            <div class="server-grid">${serverCards}</div>
          </section>
          ${!adFree ? `<section class="ad-container" id="ad-slot"><div class="ad-label">IKLAN</div>${state.config.ads.scriptUrl ? '' : '<span class="small-muted">Slot iklan Free · Adsterra belum dikonfigurasi</span>'}</section>` : ''}
          <section class="dashboard-section" id="wallet" data-dashboard-page><div class="dashboard-section-head"><div><h2>ZapCoin</h2><p>Saldo aman saat streak terputus. Semua perubahan dicatat.</p></div><span class="status-badge">${Number(user.coins)} ${esc(state.config.coinName)}</span></div>
            <div class="split-grid"><div class="panel-box"><h3>Absensi harian</h3><p>${claimedToday ? `Hari ke-${attendance.streak_day || 0} dari 7 sudah dicatat.` : `Klaim hari ke-${nextStreak}; bonus ${(nextStreak - 1) * 5}% dibulatkan ke koin utuh.`}</p><div class="attendance-box"><div><strong>${claimedToday ? 'Sudah diklaim hari ini' : 'Klaim hari ini'}</strong><span>${claimedToday ? 'Besok kembali untuk menjaga streak.' : 'Streak yang terputus mulai lagi dari hari pertama.'}</span><div class="streak-dots">${Array.from({ length: 7 }, (_, i) => `<span class="${i < (attendance.streak_day || 0) ? 'on' : ''}"></span>`).join('')}</div></div><button class="button button-dark" data-action="attendance" ${claimedToday ? 'disabled' : ''}>${claimedToday ? 'Selesai' : `Klaim +${claimAmount}`}</button></div></div>
              <div class="panel-box"><h3>Ajak teman</h3><p>Kamu dan temanmu mendapat 5 koin setelah akun baru login pertama.</p><div class="referral-field"><input readonly value="${esc(data.referralLink)}" id="referral-link"><button class="mini-button" data-action="copy-referral">Salin</button></div><p class="small-muted" style="margin:8px 0 0">Kode: ${esc(user.referral_code)} · ${data.referralStats.total} undangan · ${data.referralStats.rewarded} hadiah sudah dicatat</p></div></div>
            <div class="panel-box" style="margin-top:14px"><h3>Tukar saldo</h3><p>Peningkatan spesifikasi disinkronkan ke panel sebelum saldo dipotong permanen. Jika panel menolak, saldo dikembalikan.</p>${data.servers.length ? `<label class="form-label">Server untuk peningkatan<select class="field" id="redeem-server">${data.servers.filter((s) => !['missing','missing_grace_period'].includes(s.status)).map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>` : '<p class="small-muted">Deploy server sebelum menukar upgrade spesifikasi.</p>'}<div class="redemption-grid" style="margin-top:10px">${redemptionOptions}</div></div>
            <div class="split-grid" style="margin-top:14px"><div class="panel-box"><h3>Riwayat saldo</h3><div class="history-list">${ledger}</div></div><div class="panel-box"><h3>Akun panel</h3>${user.ptero_user_id && user.email ? `<p>Username panel: <strong>${esc(user.ptero_username)}</strong></p><button class="mini-button" data-action="panel-reset">Buat password panel baru</button><p class="small-muted">Password hanya ditampilkan sekali setelah reset.</p>` : '<p>Akun panel disinkronkan saat dashboard dibuka. Tambahkan email akun bila belum ada.</p>'}</div></div>
          </section>
          <section class="dashboard-section" id="payments" data-dashboard-page><div class="dashboard-section-head"><div><h2>Paket &amp; Pembayaran</h2><p>Bandingkan paket, perpanjang, atau upgrade lewat QRIS dinamis.</p></div><span class="status-badge ${planPaid ? '' : 'status-warn'}">${esc(subscription)}</span></div>
            ${planBanner}
            <div class="split-grid" style="grid-template-columns:1fr;"><div class="panel-box"><h3>Pilih atau upgrade paket</h3><p>Paket berbayar menaikkan CPU, RAM, disk, slot deploy, dan menyembunyikan iklan selama masa aktif. Perubahan limit server disinkronkan ke panel.</p><div class="plan-cards">${planCards || '<div class="empty-state">Belum ada paket berbayar yang dikonfigurasi admin.</div>'}</div></div></div>
            <div class="split-grid" style="margin-top:14px"><div class="panel-box"><h3>Upgrade server via QRIS</h3><p>Upgrade manual khusus server diterapkan setelah pembayaran disetujui.</p><form class="dashboard-form" data-form="payment-request"><label>Produk<select name="kind" id="payment-kind">${state.dashboard.paymentCatalog.filter((item) => !String(item.key).startsWith('plan:')).map((item) => `<option value="${esc(item.key)}" data-needs-server="${item.needsServer}">${esc(item.label)} · ${esc(formatMoney(item.priceIdr))}</option>`).join('')}</select></label><label id="payment-server-wrap">Server tujuan<select class="field" name="serverId">${data.servers.filter((server) => !['missing','missing_grace_period'].includes(server.status)).map((server) => `<option value="${server.id}">${esc(server.name)}</option>`).join('')}</select></label><button class="button button-dark" type="submit">Buat tagihan QRIS <i class="fa-solid fa-arrow-right"></i></button></form></div><div class="panel-box"><h3>Riwayat tagihan &amp; paket</h3>${payments}<div style="margin-top:10px">${planHistoryRows}</div></div></div>
          </section>
          <section class="dashboard-section" id="support" data-dashboard-page><div class="dashboard-section-head"><div><h2>Bantuan</h2><p>Kendala server, migrasi egg, dan verifikasi pembayaran.</p></div></div>
            <div class="ticket-layout">
              <div class="panel-box ticket-create-panel"><h3>Mulai percakapan</h3><p>Buat tiket sekali, lalu lanjutkan chat dengan admin di ruang percakapan.</p><form class="dashboard-form" data-form="ticket"><label>Kategori<select name="category"><option value="support">Pertanyaan umum</option><option value="technical">Kendala teknis</option><option value="payment">Pembayaran</option><option value="egg_migration">Migrasi egg</option></select></label><label>Subjek<input name="subject" required minlength="4" maxlength="120" placeholder="Contoh: server tidak bisa dinyalakan"></label><label>Pesan awal<textarea name="message" required minlength="10" maxlength="4000" placeholder="Jelaskan kendalanya agar admin bisa membantu."></textarea></label><label class="ticket-file-label"><span><i class="fa-solid fa-paperclip"></i> Lampirkan gambar (opsional)</span><input name="image" type="file" accept="image/jpeg,image/png,image/webp"></label><small class="small-muted">JPG, PNG, atau WebP · maksimal 6 MB</small><button class="button button-dark" type="submit">Kirim tiket</button></form></div>
              <div class="ticket-room"><div class="panel-box ticket-inbox-panel"><div class="ticket-panel-title"><div><h3>Tiket dan percakapan</h3><p>Pilih tiket untuk melihat balasan atau mengirim pesan baru.</p></div></div><div class="ticket-inbox" id="user-ticket-inbox"></div></div><section class="ticket-chat" id="user-ticket-chat"><div class="ticket-chat-empty"><i class="fa-regular fa-comments"></i><strong>Pilih tiket untuk mulai chat</strong><span>Pesan dan lampiran gambar akan tampil di sini.</span></div></section></div>
            </div>
          </section>
          <section class="dashboard-section" id="settings" data-dashboard-page><div class="dashboard-section-head"><div><h2>Pengaturan akun</h2><p>Profil, foto profil, tampilan, notifikasi, privasi, keamanan, dan verifikasi klaim.</p></div></div>
            <div id="settings-container"><div class="empty-state">Membuka pengaturan…</div></div>
          </section>
        </div>
      </div>`;
    if (needsDashboardShell) $('#dashboard-view').innerHTML = dashboardMarkup;
    else {
      morphHtml($('#dashboard-view'), dashboardMarkup);
      if (mobileNavOpen && window.matchMedia('(max-width: 620px)').matches) {
        $('.dashboard-sidebar')?.classList.add('nav-open');
        $('.dashboard-nav-toggle')?.setAttribute('aria-expanded', 'true');
      }
    }
    state.dashboardRendered = true;
    switchDashboardSection(state.activeSection, { scroll: false, closeMenu: false });
    const paymentKind = $('#payment-kind');
    if (paymentKind) $('#payment-server-wrap').hidden = paymentKind.selectedOptions[0]?.dataset.needsServer !== 'true';
    if (firstRender && window.Motion?.animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const cards = $$('.stat-card, .server-card, .panel-box', $('#dashboard-view'));
      cards.forEach((card, index) => window.Motion.animate(card, { opacity: [0, 1], y: [8, 0] }, { duration: 0.28, delay: Math.min(index * 0.025, 0.2), ease: 'easeOut' }));
    }
    // Muat modul Pengaturan lengkap (profil, avatar, tampilan, notifikasi, dsb).
    const settingsContainer = $('#settings-container');
    if (settingsContainer && window.Zapp?.openProfileSettings && !settingsContainer.dataset.mounted) {
      settingsContainer.dataset.mounted = 'true';
      window.Zapp.openProfileSettings(settingsContainer, 'profile').catch((error) => { delete settingsContainer.dataset.mounted; settingsContainer.innerHTML = `<div class="notice notice-danger">${esc(error.message)}</div>`; });
    }
  }

  function renderUserTicketInbox(tickets = state.tickets) {
    const inbox = $('#user-ticket-inbox');
    if (!inbox) return;
    state.tickets = tickets || [];
    const inboxHtml = state.tickets.length ? state.tickets.map((ticket) => {
      const active = Number(ticket.id) === Number(state.activeTicketId);
      const status = ticket.status === 'closed' ? 'Selesai' : ticket.claimed_by_username ? 'Sedang ditangani' : 'Menunggu admin';
      const statusClass = ticket.status === 'closed' ? '' : 'status-warn';
      const preview = ticket.latest_message || (ticket.latest_has_image ? 'Lampiran gambar' : 'Belum ada pesan');
      return `<button class="ticket-inbox-item ${active ? 'active' : ''}" type="button" data-user-ticket-select="${Number(ticket.id)}">
        <span class="ticket-inbox-top"><strong>#${Number(ticket.id)} · ${esc(ticket.subject)}</strong><span class="status-badge ${statusClass}">${status}</span></span>
        <small>${esc(ticket.category)} · ${esc(formatDate(ticket.last_activity || ticket.updated_at, true))}</small>
        <span class="ticket-inbox-preview">${esc(preview)}${ticket.latest_has_image ? ' · 📎 gambar' : ''}</span>
        <small>${ticket.claimed_by_username ? `Admin ${esc(ticket.claimed_by_username)} menangani tiket ini` : `${Number(ticket.message_count || 0)} pesan`}</small>
      </button>`;
    }).join('') : '<div class="empty-state">Belum ada tiket. Buat tiket untuk mulai berbicara dengan admin.</div>';
    morphHtml(inbox, inboxHtml);
  }

  async function loadUserTicketThread(ticketId, { scrollToBottom = true } = {}) {
    const pane = $('#user-ticket-chat');
    if (!pane) return;
    state.activeTicketId = Number(ticketId);
    renderUserTicketInbox();
    if (Number(pane.dataset.ticketId) !== Number(ticketId) || !pane.querySelector('.ticket-chat-head')) {
      morphHtml(pane, '<div class="ticket-chat-empty"><i class="fa-solid fa-spinner fa-spin"></i><strong>Memuat percakapan...</strong></div>');
    }
    const result = await api(`/api/tickets/${encodeURIComponent(ticketId)}/messages`);
    const ticket = result.ticket;
    const status = ticket.status === 'closed' ? 'Selesai' : (state.tickets.find((item) => Number(item.id) === Number(ticket.id))?.claimed_by_username ? `Ditangani ${state.tickets.find((item) => Number(item.id) === Number(ticket.id)).claimed_by_username}` : 'Menunggu admin');
    const note = `<div class="ticket-closed-note" ${ticket.status === 'closed' ? '' : 'hidden'}>Tiket ini sudah ditutup. Kirim pesan baru jika masih perlu bantuan; tiket akan dibuka kembali otomatis.</div>`;
    const messages = result.messages.map((message) => {
      const mine = Number(message.senderId) === Number(state.user.id);
      const image = message.imageUrl ? `<a class="ticket-image-link" href="${esc(message.imageUrl)}" target="_blank" rel="noopener"><img src="${esc(message.imageUrl)}" alt="Lampiran percakapan" loading="lazy"></a>` : '<a class="ticket-image-link" hidden><img alt="Lampiran percakapan"></a>';
      const sender = message.senderRole === 'admin'
        ? (message.senderName === 'Admin' ? 'Admin' : `Admin ${message.senderName}`)
        : message.senderName;
      return `<article class="ticket-message ${mine ? 'mine' : 'theirs'}"><div class="ticket-message-meta"><strong>${mine ? 'Kamu' : esc(sender)}</strong><time>${esc(formatDate(message.createdAt, true))}</time></div><p ${message.message ? '' : 'hidden'}>${esc(message.message || '')}</p>${image}</article>`;
    }).join('') || '<div class="empty-state">Belum ada pesan di percakapan ini.</div>';
    pane.dataset.ticketId = String(ticket.id);
    morphHtml(pane, `<header class="ticket-chat-head"><div><p>PERCAKAPAN TIKET #${Number(ticket.id)}</p><h3>${esc(ticket.subject)}</h3></div><span class="status-badge ${ticket.status === 'closed' ? '' : 'status-warn'}">${esc(status)}</span></header>${note}<div class="ticket-chat-messages" id="user-ticket-messages">${messages}</div>
      <form class="ticket-chat-composer" data-form="ticket-message" data-ticket-id="${Number(ticket.id)}"><textarea name="message" maxlength="4000" placeholder="Tulis pesan ke admin…"></textarea><div class="ticket-composer-actions"><label class="ticket-attach-button"><i class="fa-solid fa-paperclip"></i> Gambar<input type="file" name="image" accept="image/jpeg,image/png,image/webp"></label><small>JPG, PNG, WebP · maks. 6 MB</small><button class="button button-dark button-small" type="submit">Kirim <i class="fa-solid fa-arrow-up"></i></button></div></form>`);
    if (scrollToBottom) {
      const messagesPane = $('#user-ticket-messages');
      if (messagesPane) messagesPane.scrollTop = messagesPane.scrollHeight;
    }
  }

  async function refreshUserTickets() {
    const result = await api('/api/tickets');
    state.tickets = result.tickets || [];
    renderUserTicketInbox();
    if (state.activeTicketId && state.tickets.some((ticket) => Number(ticket.id) === Number(state.activeTicketId))) {
      const pane = $('#user-ticket-messages');
      const nearBottom = !pane || pane.scrollHeight - pane.scrollTop - pane.clientHeight < 80;
      await loadUserTicketThread(state.activeTicketId, { scrollToBottom: nearBottom });
    }
  }

  async function actionRequest(url, body = {}) {
    return api(url, { method: 'POST', body });
  }

  async function handleClick(event) {
    const dashboardNavItem = event.target.closest('.sidebar-nav [data-scroll]');
    if (dashboardNavItem) {
      event.preventDefault();
      switchDashboardSection(dashboardNavItem.dataset.scroll, { push: true });
      return;
    }
    const dashboardNavToggle = event.target.closest('.dashboard-nav-toggle');
    if (dashboardNavToggle) {
      const sidebar = dashboardNavToggle.closest('.dashboard-sidebar');
      const open = sidebar?.classList.toggle('nav-open') || false;
      dashboardNavToggle.setAttribute('aria-expanded', String(open));
      return;
    }
    const open = event.target.closest('[data-open-auth]');
    if (open) return openAuth(open.dataset.openAuth);
    if (event.target.closest('[data-close-dialog]')) { authDialog.close(); return; }
    if (event.target.closest('[data-close-result]')) { stopPaymentPolling(); resultDialog.close(); return; }
    if (event.target.closest('[data-close-terms]')) { finishTerms(false); return; }
    if (event.target.closest('#terms-accept')) { finishTerms($('#terms-hide').checked); return; }
    if (event.target.closest('[data-auth-tab]')) return setAuthMode(event.target.closest('[data-auth-tab]').dataset.authTab);
    const ticketSelect = event.target.closest('[data-user-ticket-select]');
    if (ticketSelect) return loadUserTicketThread(ticketSelect.dataset.userTicketSelect).catch((error) => toast(error.message, 'error'));
    if (event.target.closest('#menu-toggle')) {
      const button = $('#menu-toggle');
      const nav = $('.desktop-nav');
      const open = nav.classList.toggle('mobile-open');
      button.setAttribute('aria-expanded', String(open));
      return;
    }
    if (event.target.closest('.desktop-nav a')) {
      $('.desktop-nav').classList.remove('mobile-open');
      $('#menu-toggle').setAttribute('aria-expanded', 'false');
    }
    const action = event.target.closest('[data-action]');
    if (!action) return;
    try {
      if (action.dataset.action === 'dashboard-retry') { await loadDashboard(); return; }
      if (action.dataset.action === 'logout') {
        await api('/api/auth/logout', { method: 'POST', body: {} });
        state.user = null;
        if (state.ticketPollTimer) clearInterval(state.ticketPollTimer);
        state.ticketPollTimer = null;
        if (state.dashboardPollTimer) clearInterval(state.dashboardPollTimer);
        state.dashboardPollTimer = null;
        state.activeTicketId = null;
        location.assign('/');
        return;
      }
      if (action.dataset.action === 'copy-referral') {
        await navigator.clipboard.writeText($('#referral-link').value); toast('Tautan referral disalin.', 'success');
      }
      if (action.dataset.action === 'attendance') {
        const result = await actionRequest('/api/attendance/claim'); if (result) { toast(`Absensi masuk: +${result.amount} ${state.config.coinName}.`, 'success'); await loadDashboard(); }
      }
      if (action.dataset.action === 'panel-reset') {
        const result = await actionRequest('/api/panel/reset-password'); if (!result) return;
        showResult('Kredensial panel baru', `<h2>Simpan password sekarang.</h2><p>Password ini tidak disimpan dan tidak dapat dilihat kembali. Jika hilang, buat reset baru.</p><div class="credential-box"><strong>Username: <code>${esc(result.username)}</code></strong><strong>Password: <code>${esc(result.password)}</code></strong></div><p><a class="button button-dark" href="${esc(result.panelUrl)}" target="_blank" rel="noopener">Buka panel <i class="fa-solid fa-arrow-up-right-from-square"></i></a></p>`);
      }
      if (action.dataset.action === 'control-open') {
        state.activeServer = Number(action.dataset.id);
        if (window.Zapp?.control?.open) window.Zapp.control.open(Number(action.dataset.id));
        else toast('Modul Ruang Kontrol belum termuat. Muat ulang halaman.', 'error');
        return;
      }
      if (action.dataset.action === 'delete-server') {
        if (!window.confirm('Hapus server ini dari panel? Data di server akan terhapus dan tidak dapat dipulihkan.')) return;
        const result = await actionRequest(`/api/servers/${action.dataset.id}/delete`); if (result) { toast('Server dihapus.', 'success'); await loadDashboard(); }
      }
      if (action.dataset.action === 'reinstall') {
        if (!window.confirm('Reinstall dapat menjalankan ulang skrip pemasangan pada server. Pastikan data penting sudah dicadangkan. Lanjutkan?')) return;
        const result = await actionRequest(`/api/servers/${action.dataset.id}/reinstall`); if (result) { toast('Permintaan reinstall dikirim.', 'success'); await loadDashboard(); }
      }
      if (action.dataset.action === 'buy-plan') {
        const planKey = action.dataset.plan;
        if (!planKey) return toast('Pilih paket terlebih dahulu.', 'error');
        const planInfo = (state.dashboard.plan?.plans || []).find((p) => p.key === planKey);
        const method = await askPaymentMethod('plan', planInfo ? `Paket ${planInfo.name}` : 'Paket');
        if (method === null) return; // batal
        const result = await actionRequest('/api/payments', { kind: `plan:${planKey}`, ...(method ? { paymentMethod: method } : {}) });
        if (!result) return;
        paymentDialogHtml(result, 'Tagihan paket dibuat');
        return;
      }
      if (action.dataset.action === 'egg') {
        const select = $(`[data-egg-for="${action.dataset.id}"]`);
        const eggId = Number(select?.value);
        if (!eggId) return toast('Pilih runtime tujuan terlebih dahulu.', 'error');
        const targetEgg = findEgg(state.dashboard.eggs, eggId);
        const targetLabel = targetEgg ? `${targetEgg.runtime?.label || 'Runtime'} (${targetEgg.name})` : 'runtime baru';
        if (!window.confirm(`Ganti runtime server ke ${targetLabel}? Konfigurasi startup diganti dan server akan di-reinstall. Skrip egg dapat mengubah atau menimpa berkas server. Cadangkan data dahulu. Lanjutkan?`)) return;
        const result = await actionRequest(`/api/servers/${action.dataset.id}/egg`, { eggId, confirmDataReset: true }); if (result) { toast(`Runtime diganti ke ${targetEgg?.runtime?.label || 'egg baru'}, reinstall dimulai.`, 'success'); await loadDashboard(); }
      }
      if (action.dataset.action === 'redeem') {
        const serverId = $('#redeem-server')?.value;
        const item = state.dashboard.catalog.find((entry) => entry.key === action.dataset.item);
        if (item && !['extra_slot'].includes(item.type) && !serverId) return toast('Deploy server sebelum menukar upgrade.', 'error');
        const result = await actionRequest('/api/redemptions', { itemKey: action.dataset.item, ...(serverId ? { serverId } : {}) });
        if (result) { toast('Penukaran berhasil diproses.', 'success'); await loadDashboard(); }
      }
    } catch (error) { toast(error.message, 'error'); }
  }

  function finishTerms(saveAccount) {
    const dialog = $('#terms-dialog');
    const key = termsKey(state.user);
    dialog.close();
    if (!state.user) return;
    // Klik "Saya Mengerti & Setuju": catat persetujuan versi ini ke database.
    // - Checkbox "Jangan munculkan lagi" dicentang -> terms_hidden=1 di DB + localStorage (tidak muncul di kunjungan berikutnya).
    // - Tidak dicentang -> tetap tersimpan persetujuan versi, dialog akan muncul lagi di kunjungan berikutnya.
    state.termsDismissed = key;
    if (saveAccount) {
      localStorage.setItem(key, '1');
      api('/api/preferences/terms', { method: 'POST', body: { hidden: true } }).catch((error) => toast(error.message, 'error'));
    } else {
      api('/api/preferences/terms', { method: 'POST', body: { hidden: false } }).catch(() => {});
    }
  }

  async function handleSubmit(event) {
    const form = event.target;
    if (form.id === 'login-form' || form.id === 'register-form') {
      event.preventDefault(); return submitAuth(form, form.id === 'register-form' ? 'register' : 'login');
    }
    if (form.id === 'captcha-form') return;
    const kind = form.dataset.form;
    if (!kind && form.id !== 'proof-upload') return;
    event.preventDefault();
    if (kind === 'ticket' || kind === 'ticket-message') {
      try {
        const payload = new FormData(form);
        if (kind === 'ticket') {
          const result = await api('/api/tickets', { method: 'POST', body: payload });
          if (!result) return;
          state.activeTicketId = Number(result.id);
          form.reset();
          toast('Tiket terkirim. Admin akan membalas lewat chat ini.', 'success');
          await loadDashboard();
        } else {
          const ticketId = Number(form.dataset.ticketId);
          await api(`/api/tickets/${ticketId}/messages`, { method: 'POST', body: payload });
          form.reset();
          await refreshUserTickets();
        }
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    try {
      if (kind === 'create-server') {
        const payload = Object.fromEntries(new FormData(form).entries());
        const result = await actionRequest('/api/servers', { name: payload.name, eggId: Number(payload.eggId) });
        if (result) {
          if (result.credentials) showResult('Kredensial panel dibuat', `<h2>Simpan password panel.</h2><p>Password ini hanya ditampilkan sekarang.</p><div class="credential-box"><strong>Username: <code>${esc(result.credentials.username)}</code></strong><strong>Password: <code>${esc(result.credentials.password)}</code></strong></div><p><a class="button button-dark" href="${esc(result.panelUrl)}" target="_blank" rel="noopener">Buka panel</a></p>`);
          toast('Server masuk antrean pemasangan.', 'success'); await loadDashboard();
        }
      }
      if (kind === 'credentials') {
        const payload = Object.fromEntries(new FormData(form).entries());
        const result = await actionRequest('/api/account/credentials', payload); if (result) { toast('Kredensial akun tersimpan.', 'success'); await loadDashboard(); }
      }
      if (kind === 'payment-request') {
        const values = Object.fromEntries(new FormData(form).entries());
        const product = state.dashboard.paymentCatalog.find((item) => item.key === values.kind);
        if (product?.needsServer && !values.serverId) return toast('Deploy server sebelum membeli upgrade spesifikasi.', 'error');
        const method = await askPaymentMethod('upgrade', product ? product.label : 'Upgrade');
        if (method === null) return;
        const result = await actionRequest('/api/payments', { kind: values.kind, ...(values.serverId ? { serverId: values.serverId } : {}), ...(method ? { paymentMethod: method } : {}) });
        if (!result) return;
        paymentDialogHtml(result, 'Tagihan dibuat');
      }
      if (form.id === 'proof-upload') {
        const data = new FormData(form);
        const result = await api(`/api/payments/${encodeURIComponent(form.dataset.paymentId)}/proof`, { method: 'POST', body: data });
        if (!result) return;
        resultDialog.close(); toast('Bukti terkirim untuk pemeriksaan admin.', 'success'); await loadDashboard();
      }
    } catch (error) { toast(error.message, 'error'); }
  }

  async function onDiscord() {
    try {
      const result = await api('/api/auth/discord/start', { method: 'POST', body: {} });
      if (!result) return;
      location.href = result.url;
    } catch (error) { toast(error.message, 'error'); }
  }
  function mountTelegramWidget() {
    if (!state.config?.providers.telegram || $('#telegram-widget script')) return;
    const container = $('#telegram-widget'); container.replaceChildren();
    const script = document.createElement('script');
    script.async = true; script.src = 'https://telegram.org/js/telegram-widget.js?22';
    script.dataset.telegramLogin = state.config.providers.telegramUsername;
    script.dataset.size = 'large'; script.dataset.userpic = 'false'; script.dataset.authUrl = state.telegramAuthUrl;
    container.append(script);
  }

  document.addEventListener('click', handleClick);
  document.addEventListener('submit', handleSubmit);
  const syncDashboardLocation = () => {
    if (state.user && /^\/dashboard\/?$/.test(location.pathname) && $('.dashboard-page')) switchDashboardSection(sectionFromLocation(), { scroll: false });
  };
  window.addEventListener('popstate', syncDashboardLocation);
  window.addEventListener('hashchange', syncDashboardLocation);
  document.addEventListener('change', (event) => {
    if (event.target.id === 'payment-kind') $('#payment-server-wrap').hidden = event.target.selectedOptions[0]?.dataset.needsServer !== 'true';
  });
  $('#discord-login').addEventListener('click', onDiscord);
  $('#telegram-login').addEventListener('click', () => {
    if (!state.config?.providers.telegram) return toast('Login Telegram belum disiapkan oleh admin.', 'error');
    api('/api/auth/telegram/prepare', { method: 'POST', body: {} })
      .then((result) => { if (!result) return; state.telegramAuthUrl = result.authUrl; mountTelegramWidget(); })
      .catch((error) => { toast(error.message, 'error'); });
  });
  $('[data-captcha-cancel]').addEventListener('click', () => captchaDialog.close());
  authDialog.addEventListener('click', (event) => { if (event.target === authDialog) authDialog.close(); });
  $('#terms-dialog').addEventListener('cancel', () => finishTerms(false));
  // Ekspos API internal untuk modul dashboard lanjutan (Ruang Kontrol & Pengaturan).
  window.Zapp = {
    $, $$, esc, api, toast, state, askCaptcha, formatDate, formatMoney, showResult,
    loadDashboard: () => loadDashboard(), refreshProfile: async () => { const me = await api('/api/account/me'); state.user = { ...state.user, ...me.user }; applyTheme(state.user); return me; },
    onProfileUpdated: (result) => { if (result?.user) { state.user = { ...state.user, ...result.user, profile: result.user.profile, avatar: result.user.avatar }; applyTheme(state.user); } },
    applyTheme
  };
  initialLoad();
})();

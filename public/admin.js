(() => {
  'use strict';
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const state = { csrf: '', config: null, tab: 'users', tickets: [], activeTicketId: null, adminId: null, ticketPollTimer: null, ticketScrollTop: 0, ticketNearBottom: true, eggSettings: null };
  const captchaDialog = $('#admin-captcha');
  const captchaForm = $('#admin-captcha-form');

  function esc(value) { return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }
  function money(value) { return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(Number(value) || 0); }
  function date(value) { return value ? new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jakarta' }).format(new Date(value)) : '—'; }
  function toast(message, kind = '') {
    const node = document.createElement('div'); node.className = `toast ${kind}`; node.textContent = message; $('#toast-region').append(node); setTimeout(() => node.remove(), 5000);
  }
  async function api(url, options = {}, captchaRetried = false) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = new Headers(options.headers || {}); headers.set('Accept', 'application/json');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && state.csrf) headers.set('X-CSRF-Token', state.csrf);
    const requestBody = options.body;
    let body = requestBody;
    if (body && !(body instanceof FormData) && typeof body !== 'string') { headers.set('Content-Type', 'application/json'); body = JSON.stringify(body); }
    if (body instanceof FormData && body.has('captchaToken')) headers.set('X-Captcha-Token', body.get('captchaToken'));
    const response = await fetch(url, { ...options, method, headers, body, credentials: 'same-origin' });
    const json = (response.headers.get('content-type') || '').includes('application/json');
    const result = json ? await response.json() : await response.text();
    if (!response.ok) {
      if (!captchaRetried && typeof result === 'object' && result?.code === 'CAPTCHA_REQUIRED') {
        const captchaToken = await waitForCaptcha();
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
      throw new Error(typeof result === 'object' ? result.error : result || 'Permintaan gagal.');
    }
    return result;
  }

  function waitForCaptcha() {
    return new Promise(async (resolve) => {
      const container = $('#admin-captcha-widget'); container.replaceChildren();
      const button = $('button[type="submit"]', captchaForm); button.disabled = true;
      const finish = (token) => { captchaForm.removeEventListener('submit', submit); $('#captcha-cancel').removeEventListener('click', cancel); captchaDialog.removeEventListener('cancel', cancel); captchaDialog.close(); resolve(token); };
      const submit = (event) => { event.preventDefault(); finish(readToken()); };
      const cancel = () => finish(null);
      let token = '';
      const readToken = () => token || container.querySelector('input')?.value.trim() || '';
      try {
        const challenge = await api('/api/captcha');
        if (challenge.mode === 'custom') {
          const wrap = document.createElement('div'); wrap.className = 'captcha-custom';
          const question = document.createElement('p'); question.className = 'captcha-question'; question.textContent = challenge.question;
          const input = document.createElement('input'); input.autocomplete = 'off'; input.inputMode = 'numeric'; input.maxLength = 2; input.required = true; input.placeholder = 'Jawaban'; input.setAttribute('aria-label', 'Jawaban captcha');
          input.addEventListener('input', () => { button.disabled = !input.value.trim(); });
          wrap.append(question, input); container.append(wrap); button.disabled = true;
        } else {
          if (!challenge.siteKey) throw new Error('Turnstile belum dikonfigurasi.');
          let script = $('script[data-turnstile]');
          if (!window.turnstile) await new Promise((res, rej) => {
            if (script) { script.addEventListener('load', res, { once: true }); setTimeout(res, 2500); return; }
            script = document.createElement('script'); script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; script.async = true; script.dataset.turnstile = '1'; script.onload = res; script.onerror = () => rej(new Error('Turnstile tidak dapat dimuat.')); document.head.append(script);
          });
          const target = document.createElement('div'); container.append(target);
          window.turnstile.render(target, { sitekey: challenge.siteKey, callback: (value) => { token = value; button.disabled = false; }, 'expired-callback': () => { token = ''; button.disabled = true; } });
        }
      } catch (error) { toast(error.message, 'error'); resolve(null); return; }
      captchaForm.addEventListener('submit', submit); $('#captcha-cancel').addEventListener('click', cancel); captchaDialog.addEventListener('cancel', cancel); captchaDialog.showModal();
    });
  }

  function showTab(name) {
    state.tab = name;
    $$('[data-tab]').forEach((button) => button.classList.toggle('active', button.dataset.tab === name));
    $$('.admin-panel').forEach((panel) => panel.classList.toggle('active', panel.id === `tab-${name}`));
  }
  async function refreshSummary() {
    const data = await api('/api/admin/summary');
    const values = [['Pengguna', data.users], ['Server tercatat', data.servers], ['Tiket terbuka', data.openTickets], ['Tagihan menunggu', data.pendingPayments], ['Referral menunggu', data.outstandingReferrals]];
    $('#admin-summary').innerHTML = values.map(([label, value]) => `<article class="admin-kpi"><span>${esc(label)}</span><strong>${Number(value).toLocaleString('id-ID')}</strong></article>`).join('');
  }
  async function loadUsers(query = '') {
    const { users } = await api(`/api/admin/users?q=${encodeURIComponent(query)}`);
    $('#users-body').innerHTML = users.length ? users.map((user) => `<tr><td><div class="admin-user"><strong>${esc(user.username)}</strong><small>${esc(user.email || 'Belum ada email')} · ID ${user.id}</small></div></td><td>${user.role === 'admin' ? '<span class="status-badge">ADMIN</span>' : 'Pengguna'}</td><td><span class="status-badge ${user.status === 'suspended' ? 'status-off' : ''}">${esc(user.status)}</span>${user.role !== 'admin' ? `<br><button class="mini-button ${user.status === 'active' ? 'danger' : ''}" data-action="user-status" data-id="${user.id}" data-status="${user.status === 'active' ? 'suspended' : 'active'}">${user.status === 'active' ? 'Tangguhkan' : 'Pulihkan'}</button>` : ''}</td><td><strong>${Number(user.coins).toLocaleString('id-ID')}</strong></td><td><span class="small-muted">${esc(user.referral_code)}</span><br><span class="small-muted">${user.referral_rewarded ? 'Referral reward' : '—'}</span></td><td><form class="coin-adjust" data-form="coin" data-user-id="${user.id}"><input type="number" name="amount" step="1" min="-10000" max="10000" placeholder="+/- koin" required><input name="reason" maxlength="120" placeholder="Alasan" required><button class="mini-button">Simpan</button></form></td></tr>`).join('') : '<tr><td colspan="6"><div class="empty-state">Pengguna tidak ditemukan.</div></td></tr>';
  }
  async function loadTickets() {
    const { tickets } = await api('/api/admin/tickets');
    const oldPane = $('#admin-ticket-messages');
    if (oldPane) {
      state.ticketScrollTop = oldPane.scrollTop;
      state.ticketNearBottom = oldPane.scrollHeight - oldPane.scrollTop - oldPane.clientHeight < 80;
    }
    state.tickets = tickets || [];
    const inbox = state.tickets.length ? state.tickets.map((ticket) => {
      const active = Number(ticket.id) === Number(state.activeTicketId);
      const status = ticket.status === 'closed' ? 'Selesai' : ticket.claimed_by_username ? `Admin ${ticket.claimed_by_username}` : 'Belum di-claim';
      const preview = ticket.latest_message || (ticket.latest_has_image ? 'Lampiran gambar' : 'Belum ada pesan');
      return `<button class="ticket-inbox-item ${active ? 'active' : ''}" type="button" data-admin-ticket-select="${Number(ticket.id)}"><span class="ticket-inbox-top"><strong>#${Number(ticket.id)} · ${esc(ticket.subject)}</strong><span class="status-badge ${ticket.status === 'closed' ? '' : 'status-warn'}">${ticket.status === 'closed' ? 'Selesai' : 'Terbuka'}</span></span><small>${esc(ticket.username)} · ${esc(ticket.category)}</small><span class="ticket-inbox-preview">${esc(preview)}${ticket.latest_has_image ? ' · 📎 gambar' : ''}</span><small>${esc(status)} · ${Number(ticket.message_count || 0)} pesan</small></button>`;
    }).join('') : '<div class="empty-state">Belum ada tiket bantuan.</div>';
    $('#tickets-list').innerHTML = `<div class="ticket-admin-layout"><section class="panel-box ticket-admin-inbox-panel"><div class="ticket-panel-title"><div><h3>Inbox tiket</h3><p>Pilih tiket untuk membuka percakapan.</p></div><button class="mini-button" data-refresh="tickets"><i class="fa-solid fa-rotate"></i> Segarkan</button></div><div class="ticket-inbox" id="admin-ticket-inbox">${inbox}</div></section><section class="ticket-chat" id="admin-ticket-chat"><div class="ticket-chat-empty"><i class="fa-regular fa-comments"></i><strong>Pilih tiket untuk membalas</strong><span>Claim tiket agar admin lain tahu kamu sedang menangani percakapan.</span></div></section></div>`;
    if (state.activeTicketId && state.tickets.some((ticket) => Number(ticket.id) === Number(state.activeTicketId))) {
      await loadAdminTicketThread(state.activeTicketId, { scrollToBottom: state.ticketNearBottom });
    } else if (state.activeTicketId) state.activeTicketId = null;
  }

  async function loadAdminTicketThread(ticketId, { scrollToBottom = true } = {}) {
    const pane = $('#admin-ticket-chat');
    if (!pane) return;
    state.activeTicketId = Number(ticketId);
    const ticket = state.tickets.find((row) => Number(row.id) === Number(ticketId));
    if (!ticket) return;
    $('#admin-ticket-inbox')?.querySelectorAll('[data-admin-ticket-select]').forEach((button) => button.classList.toggle('active', Number(button.dataset.adminTicketSelect) === Number(ticketId)));
    pane.innerHTML = '<div class="ticket-chat-empty"><i class="fa-solid fa-spinner fa-spin"></i><strong>Memuat percakapan…</strong></div>';
    const result = await api(`/api/tickets/${encodeURIComponent(ticketId)}/messages`);
    const claimAction = Number(ticket.claimed_by) === Number(state.adminId)
      ? '<button class="mini-button" data-action="ticket-release" data-id="' + Number(ticket.id) + '">Lepas claim</button>'
      : ticket.claimed_by
        ? `<span class="ticket-claimed-label"><i class="fa-solid fa-user-check"></i> Diklaim ${esc(ticket.claimed_by_username || 'admin lain')}</span>`
        : `<button class="mini-button" data-action="ticket-claim" data-id="${Number(ticket.id)}">Claim tiket</button>`;
    const statusAction = ticket.status === 'closed'
      ? `<button class="mini-button" data-action="ticket-reopen" data-id="${Number(ticket.id)}">Buka kembali</button>`
      : `<button class="mini-button" data-action="ticket-close" data-id="${Number(ticket.id)}">Tutup tiket</button>`;
    const messages = result.messages.map((message) => {
      const mine = message.senderRole === 'admin' && Number(message.senderId) === Number(state.adminId);
      const image = message.imageUrl ? `<a class="ticket-image-link" href="${esc(message.imageUrl)}" target="_blank" rel="noopener"><img src="${esc(message.imageUrl)}" alt="Lampiran percakapan" loading="lazy"></a>` : '';
      const sender = message.senderRole === 'admin'
        ? (message.senderName === 'Admin' ? 'Admin' : `Admin ${message.senderName}`)
        : message.senderName;
      return `<article class="ticket-message ${mine ? 'mine' : 'theirs'}"><div class="ticket-message-meta"><strong>${mine ? 'Kamu' : esc(sender)}</strong><time>${esc(date(message.createdAt))}</time></div>${message.message ? `<p>${esc(message.message)}</p>` : ''}${image}</article>`;
    }).join('') || '<div class="empty-state">Belum ada pesan di tiket ini.</div>';
    pane.innerHTML = `<header class="ticket-chat-head"><div><p>TIKET #${Number(ticket.id)} · ${esc(ticket.username)}${ticket.email ? ` · ${esc(ticket.email)}` : ''}</p><h3>${esc(ticket.subject)}</h3><small>${esc(ticket.category)} · dibuat ${esc(date(ticket.created_at))}</small></div><span class="status-badge ${ticket.status === 'closed' ? '' : 'status-warn'}">${ticket.status === 'closed' ? 'Selesai' : 'Terbuka'}</span></header><div class="ticket-admin-actions">${claimAction}${statusAction}<button class="mini-button danger" data-action="ticket-delete" data-id="${Number(ticket.id)}">Hapus tiket</button></div>${ticket.status === 'closed' ? '<div class="ticket-closed-note">Tiket ditutup. Admin dapat membukanya kembali untuk melanjutkan chat.</div>' : ''}<div class="ticket-chat-messages" id="admin-ticket-messages">${messages}</div><form class="ticket-chat-composer" data-form="ticket-reply" data-ticket-id="${Number(ticket.id)}"><textarea name="message" maxlength="4000" placeholder="Balas pesan pengguna…"></textarea><div class="ticket-composer-actions"><label class="ticket-attach-button"><i class="fa-solid fa-paperclip"></i> Gambar<input type="file" name="image" accept="image/jpeg,image/png,image/webp"></label><small>JPG, PNG, WebP · maks. 6 MB</small><button class="button button-dark button-small" type="submit">Balas <i class="fa-solid fa-arrow-up"></i></button></div></form>`;
    const messagesPane = $('#admin-ticket-messages');
    if (messagesPane) {
      messagesPane.addEventListener('scroll', () => {
        state.ticketScrollTop = messagesPane.scrollTop;
        state.ticketNearBottom = messagesPane.scrollHeight - messagesPane.scrollTop - messagesPane.clientHeight < 80;
      });
      messagesPane.scrollTop = scrollToBottom ? messagesPane.scrollHeight : Math.min(state.ticketScrollTop, messagesPane.scrollHeight);
    }
  }
  async function loadPayments() {
    const { payments } = await api('/api/admin/payments');
    $('#payments-list').innerHTML = payments.length ? payments.map((payment) => `<article class="admin-record"><div class="admin-record-head"><div><strong>${esc(payment.id)} · ${esc(money(payment.amount_idr))}</strong><small>${esc(payment.username)} · ${esc(payment.email || 'tanpa email')} · ${esc(date(payment.created_at))}</small></div><span class="status-badge ${payment.status === 'paid' ? '' : 'status-warn'}">${esc(payment.status)}</span></div><div class="admin-record-body">Produk: ${esc(payment.kind)}${payment.proof_path ? `\nBukti pembayaran: tersedia` : '\nBukti pembayaran: belum ada'}</div><div class="admin-payment-actions">${payment.proof_path ? `<a class="mini-button" href="/api/admin/payments/${encodeURIComponent(payment.id)}/proof" target="_blank" rel="noopener">Lihat bukti <i class="fa-solid fa-arrow-up-right-from-square"></i></a>` : ''}${['pending','manual_review'].includes(payment.status) ? `<button class="mini-button" data-action="approve-payment" data-id="${esc(payment.id)}">Setujui</button><button class="mini-button danger" data-action="reject-payment" data-id="${esc(payment.id)}">Tolak</button>` : ''}</div></article>`).join('') : '<div class="empty-state">Belum ada tagihan.</div>';
  }
  async function loadEggSettings() {
    const note = $('#egg-settings-note');
    const list = $('#egg-settings-list');
    note.textContent = 'Mengambil daftar egg dari panel Pterodactyl…';
    list.innerHTML = '<div class="empty-state">Memuat egg…</div>';
    let data;
    try { data = await api('/api/admin/eggs'); }
    catch (error) {
      note.textContent = 'Daftar egg belum berhasil dimuat.';
      list.innerHTML = `<div class="empty-state egg-load-error"><span>${esc(error.message)}</span><button class="mini-button" type="button" data-action="egg-retry">Coba lagi</button></div>`;
      return;
    }
    state.eggSettings = data;
    if (!data.configured) {
      note.textContent = 'Pterodactyl belum dikonfigurasi, jadi daftar egg belum bisa dibaca.';
      list.innerHTML = '<div class="empty-state">Hubungkan panel Pterodactyl terlebih dahulu.</div>';
      return;
    }
    const count = (data.selectedEggIds || []).length;
    note.textContent = data.selectionConfigured
      ? `${count} egg dipilih. Perubahan ini langsung berlaku di formulir deploy user.`
      : 'Belum ada pilihan admin tersimpan. Semua egg yang tersedia saat ini dipilih otomatis.';
    if (data.environmentAllowlist?.length) note.textContent += ` Daftar dibatasi juga oleh PTERO_ALLOWED_EGGS (${data.environmentAllowlist.join(', ')}).`;
    const selected = new Set((data.selectedEggIds || []).map(Number));
    const eggs = data.eggs || [];
    list.innerHTML = eggs.length ? eggs.map((egg) => `<label class="admin-egg-option"><input type="checkbox" name="eggIds" value="${Number(egg.id)}" ${selected.has(Number(egg.id)) ? 'checked' : ''}><span><strong>${esc(egg.name)}</strong><small>${esc(egg.nest || 'Nest tidak diketahui')} · ${esc(egg.runtime?.label || 'Lainnya')}${egg.image ? ` · ${esc(String(egg.image).split('/').pop())}` : ''}</small></span></label>`).join('') : '<div class="empty-state">Panel belum memiliki egg yang bisa dipakai.</div>';
  }

  async function refreshAll() { await Promise.all([refreshSummary(), loadUsers($('#user-search input')?.value || ''), loadTickets(), loadPayments(), loadAntifarm(), loadPlans()]); }

  async function loadPlans() {
    const data = await api('/api/admin/plans');
    const list = $('#plans-list');
    if (!list) return;
    const fmtMoney = (n) => new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(Number(n) || 0);
    list.innerHTML = (data.plans || []).map((p) => `<article class="admin-record"><div class="admin-record-head"><div><strong>${esc(p.name)} <span class="small-muted">(${esc(p.key)})</span></strong><small>${fmtMoney(p.priceIdr)} · ${p.durationDays} hari · ${p.maxServers} slot · ${p.cpu}% CPU · ${p.memoryMb} MB RAM · ${(p.diskMb / 1024).toFixed(1)} GB disk · ${p.adFree ? 'bebas iklan' : 'beriklan'}</small></div><span class="status-badge ${p.active ? '' : 'status-off'}">${p.active ? 'AKTIF' : 'NONAKTIF'}</span></div><form class="admin-reply plan-edit-form" data-form="plan-edit" data-key="${esc(p.key)}">
      <input name="name" value="${esc(p.name)}" placeholder="Nama" required>
      <input name="priceIdr" type="number" min="0" value="${p.priceIdr}" placeholder="Harga (IDR)" required>
      <input name="durationDays" type="number" min="1" value="${p.durationDays}" placeholder="Durasi hari" required>
      <input name="maxServers" type="number" min="1" value="${p.maxServers}" placeholder="Slot deploy" required>
      <input name="cpu" type="number" min="0" value="${p.cpu}" placeholder="CPU %" required>
      <input name="memoryMb" type="number" min="0" value="${p.memoryMb}" placeholder="RAM MB" required>
      <input name="diskMb" type="number" min="0" value="${p.diskMb}" placeholder="Disk MB" required>
      <label class="checkbox-row"><input type="checkbox" name="adFree" ${p.adFree ? 'checked' : ''}><span>Bebas iklan</span></label>
      <label class="checkbox-row"><input type="checkbox" name="active" ${p.active ? 'checked' : ''}><span>Aktif</span></label>
      <button class="mini-button">Simpan</button></form></article>`).join('') || '<div class="empty-state">Belum ada paket berbayar.</div>';
    const select = $('#plan-activate-select');
    if (select) select.innerHTML = (data.plans || []).map((p) => `<option value="${esc(p.key)}">${esc(p.name)} (${p.durationDays} hari)</option>`).join('');
    const history = await api('/api/admin/plan-history').catch(() => ({ history: [] }));
    $('#plan-history').innerHTML = history.history.length ? `<div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Waktu</th><th>Akun</th><th>Paket</th><th>Aksi</th><th>Nominal</th><th>Berlaku sampai</th></tr></thead><tbody>${history.history.slice(0, 60).map((h) => `<tr><td>${esc(date(h.created_at))}</td><td>${esc(h.username)}</td><td>${esc(h.plan_key)}</td><td><span class="status-badge ${h.action === 'expired' ? 'status-off' : ''}">${esc(h.action)}</span></td><td>${h.amount_idr ? fmtMoney(h.amount_idr) : '—'}</td><td>${h.expires_at ? esc(date(h.expires_at)) : '—'}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty-state">Belum ada riwayat paket.</div>';
  }

  async function loadAntifarm() {
    const data = await api('/api/admin/antifarm');
    const cfg = data.config || {};
    $('#antifarm-config').innerHTML = [['Status', cfg.enabled ? 'AKTIF' : 'NONAKTIF'], ['Maks klaim / IP / hari', cfg.maxClaimsPerIpPerDay], ['Maks akun / IP / hari', cfg.maxAccountsPerIpPerDay], ['Maks akun / perangkat / hari', cfg.maxAccountsPerDevicePerDay], ['Ambang IP bersama', cfg.sharedIpThreshold], ['Durasi pembatasan (menit)', cfg.restrictionMinutes]].map(([label, value]) => `<article class="admin-kpi"><span>${esc(label)}</span><strong>${esc(value)}</strong></article>`).join('');
    $('#antifarm-restrictions').innerHTML = data.restrictions.length ? data.restrictions.map((r) => `<div class="admin-record"><div class="admin-record-head"><div><strong>#${r.id} · ${esc(r.username)} · ${esc(r.scope)}</strong><small>${esc(r.email || '')} · ${esc(date(r.created_at))}${r.ticket_id ? ` · tiket #${r.ticket_id}` : ''}</small></div><span class="status-badge ${['active', 'appeal_pending'].includes(r.status) ? 'status-warn' : ''}">${esc(r.status)}</span></div><div class="admin-record-body">${esc(r.reason)}${r.expires_at ? `
Sampai: ${esc(date(r.expires_at))}` : ''}</div><div class="admin-payment-actions">${['active', 'appeal_pending'].includes(r.status) ? `<button class="mini-button" data-action="antifarm-lift" data-id="${r.id}">Cabut pembatasan</button>` : ''}</div></div>`).join('') : '<div class="empty-state">Tidak ada pembatasan.</div>';
    $('#antifarm-devices').innerHTML = `
      <h4 style="margin:0 0 6px;font-size:.76rem">Perangkat dipakai >1 akun</h4>
      ${data.devices.length ? data.devices.map((d) => `<div class="admin-record"><div class="admin-record-body"><code>${esc(String(d.fingerprint_hash).slice(0, 24))}…</code> · ${d.accounts} akun · user ID: ${esc(d.user_ids || '—')} · terakhir ${esc(date(d.last_seen))}</div></div>`).join('') : '<div class="empty-state">Tidak ada perangkat ganda.</div>'}
      <h4 style="margin:12px 0 6px;font-size:.76rem">Prefix IP bersama (CGNAT)</h4>
      ${data.sharedIps.length ? data.sharedIps.map((s) => `<div class="admin-record"><div class="admin-record-body"><code>${esc(String(s.ip_prefix).slice(0, 16))}…</code> · ${s.accounts} akun · ${esc(s.last_seen)}</div></div>`).join('') : '<div class="empty-state">Belum ada IP bersama terdeteksi.</div>'}`;
    $('#antifarm-events').innerHTML = data.events.length ? `<div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Waktu</th><th>Akun</th><th>Jenis</th><th>Aksi</th><th>Alasan</th></tr></thead><tbody>${data.events.slice(0, 60).map((e) => `<tr><td>${esc(date(e.created_at))}</td><td>${esc(e.username || ('#' + (e.user_id || '—')))}</td><td>${esc(e.kind)}</td><td><span class="status-badge ${e.action === 'allowed' ? '' : 'status-warn'}">${esc(e.action)}</span></td><td>${esc(e.reason || '—')}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty-state">Belum ada event.</div>';
    const { events } = await api('/api/admin/payment-events');
    $('#payment-events').innerHTML = events.length ? events.map((ev) => `<div class="admin-record"><div class="admin-record-head"><div><strong>Rp${Number(ev.amount_idr).toLocaleString('id-ID')} · ${esc(ev.sender_name || '—')}</strong><small>${esc(ev.source_app || '—')} · ${esc(date(ev.created_at))} · event ${esc(ev.event_id)}</small></div><span class="status-badge ${ev.matched ? '' : 'status-warn'}">${ev.matched ? 'COCOK' : 'BELUM COCOK'}</span></div>${ev.matched ? '' : `<div class="admin-payment-actions"><button class="mini-button" data-action="match-event" data-id="${ev.id}">Cocokkan ke tagihan pending</button></div>`}</div>`).join('') : '<div class="empty-state">Belum ada event QRIS Hook.</div>';
  }

  document.addEventListener('click', async (event) => {
    const tab = event.target.closest('[data-tab]');
    if (tab) {
      showTab(tab.dataset.tab);
      if (tab.dataset.tab === 'tickets') loadTickets().catch((error) => toast(error.message, 'error'));
      if (tab.dataset.tab === 'eggs') loadEggSettings();
      return;
    }
    const ticketSelect = event.target.closest('[data-admin-ticket-select]');
    if (ticketSelect) return loadAdminTicketThread(Number(ticketSelect.dataset.adminTicketSelect)).catch((error) => toast(error.message, 'error'));
    const refresh = event.target.closest('[data-refresh]'); if (refresh) return refresh.dataset.refresh === 'tickets' ? loadTickets().catch((e) => toast(e.message, 'error')) : refresh.dataset.refresh === 'antifarm' ? loadAntifarm().catch((e) => toast(e.message, 'error')) : loadPayments().catch((e) => toast(e.message, 'error'));
    const action = event.target.closest('[data-action]'); if (!action) return;
    try {
      if (action.dataset.action === 'egg-retry') { await loadEggSettings(); return; }
      if (['ticket-claim', 'ticket-release', 'ticket-close', 'ticket-reopen', 'ticket-delete'].includes(action.dataset.action)) {
        const id = Number(action.dataset.id);
        if (action.dataset.action === 'ticket-delete' && !window.confirm(`Hapus tiket #${id} beserta seluruh pesan dan lampirannya? Tindakan ini tidak dapat dibatalkan.`)) return;
        if (action.dataset.action === 'ticket-claim') await api(`/api/admin/tickets/${id}/claim`, { method: 'POST', body: {} });
        if (action.dataset.action === 'ticket-release') await api(`/api/admin/tickets/${id}/claim`, { method: 'POST', body: { release: true } });
        if (action.dataset.action === 'ticket-close') await api(`/api/admin/tickets/${id}/status`, { method: 'POST', body: { status: 'closed' } });
        if (action.dataset.action === 'ticket-reopen') await api(`/api/admin/tickets/${id}/status`, { method: 'POST', body: { status: 'open' } });
        if (action.dataset.action === 'ticket-delete') {
          await api(`/api/admin/tickets/${id}`, { method: 'DELETE' });
          if (Number(state.activeTicketId) === id) state.activeTicketId = null;
        }
        toast(action.dataset.action === 'ticket-claim' ? 'Tiket berhasil di-claim.' : action.dataset.action === 'ticket-release' ? 'Claim tiket dilepas.' : action.dataset.action === 'ticket-close' ? 'Tiket ditutup.' : action.dataset.action === 'ticket-reopen' ? 'Tiket dibuka kembali.' : 'Tiket dan lampirannya dihapus.', 'success');
        await Promise.all([refreshSummary(), loadTickets()]);
        return;
      }
      let endpoint;
      let body = {};
      if (action.dataset.action === 'approve-payment') endpoint = `/api/admin/payments/${encodeURIComponent(action.dataset.id)}/approve`;
      else if (action.dataset.action === 'reject-payment') endpoint = `/api/admin/payments/${encodeURIComponent(action.dataset.id)}/reject`;
      else if (action.dataset.action === 'user-status') { endpoint = `/api/admin/users/${encodeURIComponent(action.dataset.id)}/status`; body.status = action.dataset.status; }
      else if (action.dataset.action === 'antifarm-lift') endpoint = `/api/admin/antifarm/restrictions/${encodeURIComponent(action.dataset.id)}/lift`;
      else if (action.dataset.action === 'match-event') endpoint = `/api/admin/payment-events/${encodeURIComponent(action.dataset.id)}/match`;
      const result = await api(endpoint, { method: 'POST', body });
      if (!result) return;
      toast(action.dataset.action === 'approve-payment' ? 'Pembayaran disetujui.' : action.dataset.action === 'reject-payment' ? 'Pembayaran ditolak.' : action.dataset.action === 'antifarm-lift' ? 'Pembatasan dicabut.' : action.dataset.action === 'match-event' ? 'Event dicocokkan dan pembayaran diproses.' : action.dataset.status === 'active' ? 'Akun dipulihkan.' : 'Akun ditangguhkan.', 'success'); await refreshAll();
    } catch (error) { toast(error.message, 'error'); }
  });

  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (form.id === 'egg-settings-form') {
      event.preventDefault();
      const eggIds = $$('input[name="eggIds"]:checked', form).map((input) => Number(input.value));
      const button = $('button[type="submit"]', form);
      button.disabled = true;
      try {
        const result = await api('/api/admin/eggs', { method: 'PUT', body: { eggIds } });
        if (!result) return;
        toast(`Pilihan egg disimpan. ${result.selectedEggIds.length} egg tersedia untuk user.`, 'success');
        await loadEggSettings();
      } catch (error) { toast(error.message, 'error'); }
      finally { button.disabled = false; }
      return;
    }
    if (form.id === 'user-search') { event.preventDefault(); return loadUsers(new FormData(form).get('q') || '').catch((e) => toast(e.message, 'error')); }
    if (form.id === 'antifarm-restrict-form') {
      event.preventDefault();
      const values = Object.fromEntries(new FormData(form).entries());
      try {
        const result = await api('/api/admin/antifarm/restrict', { method: 'POST', body: { userId: Number(values.userId), scope: values.scope, reason: values.reason } });
        if (!result) return;
        toast('Pembatasan dipasang.', 'success'); form.reset(); await loadAntifarm();
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (form.id === 'restore-form') {
      event.preventDefault();
      const data = new FormData(form);
      if (!data.get('confirm')) return toast('Konfirmasi pemulihan data terlebih dahulu.', 'error');
      data.delete('confirm');
      const button = $('button[type="submit"]', form); button.disabled = true; button.textContent = 'Memeriksa panel dan memulihkan…';
      try {
        const result = await api('/api/admin/restore', { method: 'POST', body: data });
        if (!result) return;
        $('#restore-status').hidden = false;
        $('#restore-status').textContent = `Restore selesai. ${result.users} pengguna, ${result.servers} server, ${result.ledger} catatan saldo, ${result.tickets} tiket, dan ${result.payments} tagihan diproses; ${result.missing} server tidak ditemukan dan masuk masa tenggang ${result.gracePeriodDays} hari.`;
        toast('Restore selesai.', 'success'); await refreshAll();
      } catch (error) { toast(error.message, 'error'); }
      finally { button.disabled = false; button.textContent = 'Periksa dan restore'; }
      return;
    }
    if (form.id === 'plan-activate-form') {
      event.preventDefault();
      const values = Object.fromEntries(new FormData(form).entries());
      try {
        const result = await api(`/api/admin/plans/${encodeURIComponent(values.planKey)}/activate`, { method: 'POST', body: { userId: Number(values.userId) } });
        if (!result) return;
        toast('Paket diaktifkan untuk user.', 'success'); form.reset(); await loadPlans();
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    const kind = form.dataset.form;
    if (!kind) return;
    event.preventDefault();
    if (kind === 'ticket-reply') {
      const button = $('button[type="submit"]', form);
      button.disabled = true;
      try {
        await api(`/api/tickets/${Number(form.dataset.ticketId)}/messages`, { method: 'POST', body: new FormData(form) });
        form.reset();
        toast('Balasan terkirim.', 'success');
        await Promise.all([refreshSummary(), loadTickets()]);
      } catch (error) { toast(error.message, 'error'); }
      finally { button.disabled = false; }
      return;
    }
    try {
      const values = Object.fromEntries(new FormData(form).entries());
      if (kind === 'coin') { const result = await api(`/api/admin/users/${form.dataset.userId}/coins`, { method: 'POST', body: { amount: Number(values.amount), reason: values.reason } }); if (!result) return; }
      if (kind === 'reply') { const result = await api(`/api/admin/tickets/${form.dataset.ticketId}/reply`, { method: 'POST', body: { reply: values.reply, status: values.status } }); if (!result) return; }
      if (kind === 'plan-edit') {
        const result = await api(`/api/admin/plans/${encodeURIComponent(form.dataset.key)}`, { method: 'PUT', body: {
          name: values.name, priceIdr: Number(values.priceIdr), durationDays: Number(values.durationDays), maxServers: Number(values.maxServers),
          cpu: Number(values.cpu), memoryMb: Number(values.memoryMb), diskMb: Number(values.diskMb), adFree: form.elements.adFree.checked, active: form.elements.active.checked
        } });
        if (!result) return;
        toast('Paket disimpan.', 'success'); await loadPlans(); return;
      }
      toast(kind === 'coin' ? 'Saldo diperbarui dan tercatat.' : 'Balasan tiket terkirim.', 'success'); await refreshAll();
    } catch (error) { toast(error.message, 'error'); }
  });

  $('#backup-download').addEventListener('click', async () => {
    try {
      const response = await fetch('/api/admin/backup', { headers: { 'X-CSRF-Token': state.csrf }, credentials: 'same-origin' });
      if (!response.ok) throw new Error((await response.json()).error || 'Backup tidak dapat diunduh.');
      const blob = await response.blob(); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = 'zapplink-backup.sqlite'; a.click(); URL.revokeObjectURL(url); toast('Backup diunduh.', 'success');
    } catch (error) { toast(error.message, 'error'); }
  });
  $('#egg-select-all').addEventListener('click', () => $$('#egg-settings-list input[name="eggIds"]').forEach((input) => { input.checked = true; }));
  $('#egg-select-none').addEventListener('click', () => $$('#egg-settings-list input[name="eggIds"]').forEach((input) => { input.checked = false; }));
  $('#backup-send').addEventListener('click', async () => {
    try { await api('/api/admin/backup/send', { method: 'POST', body: {} }); toast('Backup dikirim ke chat admin Telegram.', 'success'); }
    catch (error) { toast(error.message, 'error'); }
  });
  $('#admin-logout').addEventListener('click', async () => {
    try { await api('/api/auth/logout', { method: 'POST', body: {} }); location.href = '/'; }
    catch (error) { toast(error.message, 'error'); }
  });
  $('#captcha-cancel').addEventListener('click', () => captchaDialog.close());

  async function init() {
    try {
      state.csrf = (await api('/api/csrf')).token;
      state.config = await api('/api/config');
      const session = await api('/api/me'); state.csrf = session.csrfToken || state.csrf;
      if (session.user?.role !== 'admin') {
        $('#admin-identity').textContent = 'Akses admin diperlukan';
        $('.admin-wrap').innerHTML = '<section class="admin-box"><h2>Sesi administrator tidak tersedia</h2><p>Masuk menggunakan akun yang memiliki role admin untuk membuka halaman ini.</p><a class="button button-dark" href="/dashboard">Ke halaman akun</a></section>';
        return;
      }
      $('#admin-identity').textContent = `Admin · ${session.user.username}`;
      state.adminId = Number(session.user.id);
      await refreshAll();
      state.ticketPollTimer = setInterval(() => {
        if (state.tab !== 'tickets' || document.visibilityState !== 'visible') return;
        Promise.all([refreshSummary(), loadTickets()]).catch(() => {});
      }, 7000);
    } catch (error) { toast(error.message, 'error'); }
  }
  init();
})();

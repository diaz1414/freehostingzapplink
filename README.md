# Free Hosting by Zapplink

Aplikasi web Node.js dan SQLite untuk mengelola akun hosting, server Pterodactyl, ZapCoin, tiket, pembayaran QRIS, dan administrasi. Frontend berbahasa Indonesia; kredensial panel dan Application API hanya diproses di backend.

## Jalankan aplikasi

Persyaratan: Node.js 20 atau lebih baru, npm, dan penyimpanan persisten untuk file SQLite.

```sh
npm install
cp .env.example .env
npm start
```

Di Windows PowerShell, salin konfigurasi dengan `Copy-Item .env.example .env`. Isi `.env` sebelum menjalankan aplikasi. Untuk pengembangan gunakan `npm run dev`.

Di panel hosting Node.js, atur direktori kerja ke folder proyek, versi runtime Node ke 20+, lalu gunakan `npm start` sebagai perintah startup. Pastikan panel menyediakan disk persisten dan port aplikasi dari variabel `PORT`. `better-sqlite3` adalah modul native; bila instalasi npm membangun modul dari sumber, server memerlukan compiler/build tools yang sesuai.

### Kalau `better-sqlite3` gagal dimuat (mis. Node 24 / npm ignore-scripts)

Error `Could not locate the bindings file ... better_sqlite3.node` berarti binary native belum terbangun. Ada dua cara:

1. **Rebuild native** (disarankan bila build tools tersedia): `npm rebuild better-sqlite3` (atau `npm install` tanpa `--ignore-scripts`).
2. **Fallback otomatis ke `node:sqlite`** — aplikasi otomatis memakai modul SQLite bawaan Node (Node ≥ 22.5, termasuk Node 24) bila `better-sqlite3` gagal dimuat. Tidak perlu compile apa pun. Paksa mode ini dengan `FORCE_NODE_SQLITE=1` di `.env`. Semua fitur (transaksi, backup, restore) berjalan sama.

Untuk production, gunakan HTTPS di reverse proxy, set `NODE_ENV=production`, dan isi `APP_URL` dengan URL publik HTTPS. Buat secret sesi acak, misalnya `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`, lalu pasang hasilnya pada `SESSION_SECRET`. Jangan commit `.env`, database, atau folder `uploads/`.

### Akun admin

Pilihan paling sederhana adalah mengisi `ADMIN_BOOTSTRAP_EMAIL` dan `ADMIN_BOOTSTRAP_PASSWORD` sebelum aplikasi pertama kali dijalankan. Akun admin dibuat bila email tersebut belum ada. Simpan kata sandi bootstrap dengan aman; kosongkan kedua nilai itu setelah akun dibuat. `ADMIN_EMAILS` dapat memetakan alamat email tepercaya yang sudah terdaftar ke role admin.

Dashboard admin berada di `/admin`. Admin dapat mencari dan menangguhkan/memulihkan akun pengguna, menyesuaikan saldo dengan catatan ledger, membalas tiket, memeriksa pembayaran, dan memulihkan backup.

## Konfigurasi Pterodactyl

Isi nilai berikut di `.env`:

- `PTERO_URL`: URL panel tanpa akhiran `/api`.
- `PTERO_PANEL_URL`: URL yang dibuka pengguna untuk masuk ke panel.
- `PTERO_APP_KEY`: Application API key `ptla_...`; simpan hanya di backend.
- `PTERO_SERVER_OWNER_ID`: opsional. Isi ID akun panel automation/admin (mis. `1`) jika fork panel menerapkan Owner Lock. Server baru dibuat atas nama akun ini dan akun panel user ditambahkan sebagai subuser dengan izin kontrol server. Zapplink mencocokkan user/server di database dan memverifikasi owner atau subuser aktual lewat Pterodactyl API pada dashboard dan setiap aksi server.
- `PTERO_NODE_ID`: node tempat aplikasi memilih allocation kosong untuk deploy. Boleh dikosongkan agar aplikasi mencari otomatis node yang memiliki allocation kosong; mode ini memerlukan izin Application API untuk membaca Nodes dan Allocations.
- `PTERO_EGG_ID` dan `PTERO_ALLOWED_EGGS`: egg default dan daftar ID egg yang boleh dipilih, dipisahkan koma.
- **Auto-detect runtime**: bila `PTERO_ALLOWED_EGGS` dikosongkan, aplikasi memindai **semua egg di panel** dan mengelompokkannya per runtime (Node.js, Python, Bun, Go, Java, PHP, dll). User memilih runtime saat create server dan dapat mengganti runtime kapan saja setelah server dibuat (konfigurasi startup diganti lalu reinstall). Isi `PTERO_ALLOWED_EGGS` hanya bila ingin membatasi pilihan.
- `PTERO_MEMORY_LIMIT`, `PTERO_CPU_LIMIT`, `PTERO_DISK_LIMIT`, serta batas lainnya: kapasitas awal server.
- `PTERO_STARTUP_VARIABLES`: objek JSON dengan nilai environment egg, misalnya `{"SERVER_JARFILE":"server.jar"}`.
- `PTERO_DOCKER_IMAGE` dan `PTERO_DEFAULT_STARTUP`: override global opsional. Jika kosong, aplikasi mengambil image dan perintah startup dari egg; override startup berlaku untuk semua egg yang diizinkan.

Buat Application API key dengan hak yang dibutuhkan untuk mengelola users, servers, nodes/allocations, nests, dan eggs. Key tersebut memberi akses admin luas. Deploy memerlukan alamat email pada akun Zapplink agar akun panel dapat dibuat. Akun Telegram dapat mengisi email dan kata sandi manual di bagian Pengaturan akun. Lihat dokumentasi [Application API Pterodactyl](https://docs.pterodactyl.io/v1/api) untuk endpoint dan izin panel yang digunakan.

Username dan kata sandi panel dibuat secara acak saat akun panel dibuat dan setiap kali di-reset. Kredensial baru hanya ditampilkan sekali; aplikasi tidak menyimpan kata sandinya.

Daftar egg yang diizinkan membatasi deploy dan migrasi egg. Migrasi menggunakan [endpoint update startup](https://docs.pterodactyl.io/v1/api/application-servers/patch-update-startup), lalu menjalankan [endpoint reinstall](https://docs.pterodactyl.io/v1/api/application-servers/post-reinstall-server). Pengguna diminta mengonfirmasi tindakan karena skrip egg dapat mengubah berkas server. Atur variabel startup egg melalui `PTERO_STARTUP_VARIABLES`; nilai yang diwajibkan egg tanpa default akan menghentikan deploy/migrasi.

Dashboard menampilkan batas RAM, CPU, dan disk yang dibaca dari data server. Perubahan batas memakai [endpoint update build](https://docs.pterodactyl.io/v1/api/application-servers/patch-update-build). Pengguna dapat melihat pemakaian live di panel Pterodactyl; dashboard ini menampilkan kapasitas tersetel. Status di halaman depan memeriksa ketersediaan Application API dan waktu hidup proses aplikasi, bukan laporan uptime historis atau metrik Wings.

## Login, captcha, dan bot

- Manual: username, email, dan kata sandi; kata sandi aplikasi di-hash dengan bcrypt.
- Discord: buat OAuth2 application, set `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, dan `DISCORD_REDIRECT_URI`. Tambahkan URL yang sama sebagai redirect URI di Developer Portal. Scope `identify` dan `email` digunakan.
- Telegram: buat bot dengan BotFather, isi `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_BOT_USERNAME`. Login memakai Telegram Login Widget dan pemeriksaan tanda tangan server. Setelah widget disiapkan, arahkan webhook bot ke `https://<APP_URL>/api/webhooks/telegram` dan isi `TELEGRAM_WEBHOOK_SECRET`.
- Bot Discord opsional mengubah presence menjadi teks pemantauan dari `DISCORD_STATUS_TEXT` setelah login dengan `DISCORD_BOT_TOKEN`.
- `CAPTCHA_MODE=custom` memakai tantangan matematika pendek dengan TTL lima menit. `CAPTCHA_MODE=turnstile` memerlukan `TURNSTILE_SITE_KEY` dan `TURNSTILE_SECRET_KEY`; token diverifikasi oleh backend ke endpoint Cloudflare Siteverify.

Bot Telegram menjawab `/status`, `/help`, dan `/support`. Jika `TELEGRAM_ADMIN_CHAT_ID` diisi, backup SQLite dikirim berkala menurut `TELEGRAM_BACKUP_INTERVAL_HOURS` dan bisa dikirim manual dari dashboard admin. Set webhook memakai secret token Telegram; jangan menaruh token bot di frontend.

## ZapCoin, paket, dan iklan

`COIN_NAME` mengatur nama saldo, sedangkan batas server dan nilai paket diatur di `.env`. Langganan menyembunyikan iklan dan memberi satu slot deploy tambahan selama masa aktif. Absensi memakai tanggal Asia/Jakarta: hari pertama memberi 5 koin, bonus 5% bertambah sampai hari ke-7, pembulatan memakai `Math.round`, dan siklus berikutnya kembali ke hari pertama. Terlewat satu hari membuat streak berikutnya kembali ke hari pertama tanpa mengurangi saldo.

Referral memberi 5 koin kepada kedua akun sekali setelah akun baru berhasil login. `referral_rewarded` dan ledger mencegah hadiah ganda. Upgrade ZapCoin mengurangi saldo di transaksi SQLite, mengirim perubahan resource ke panel, dan mencatat pengembalian saldo jika panel menolak perubahan.

Harga langganan dan QRIS upgrade diatur melalui `SUBSCRIPTION_PRICE_IDR`, `SUBSCRIPTION_DAYS`, serta `PAYMENT_PRICE_*`. Isi `ADSTERRA_SCRIPT_URL` (HTTPS) dan `ADSTERRA_ZONE_ID` untuk menampilkan script zona Adsterra hanya di dashboard pengguna Free. Halaman landing tidak memuat iklan. Langganan aktif menyembunyikan slot iklan.

## Pembayaran QRIS

Tidak ada penyedia QRIS tertentu yang disebutkan di brief, jadi implementasi menyediakan alur QRIS statis dan kontrak webhook generik:

1. Pengguna membuat tagihan. Jika `QRIS_STATIC_PAYLOAD` diisi, aplikasi membuat gambar QR dari payload tersebut.
2. Jika webhook tidak tersedia atau tertunda, pengguna dapat membayar lalu mengunggah bukti. Tagihan masuk antrean `manual_review` dan admin dapat menyetujui atau menolak.
3. Webhook provider diarahkan ke `POST /api/webhooks/qris`. Kirim JSON `{"invoice_id":"ZP-...","status":"paid"}` dan header `x-qris-signature` berisi HMAC-SHA256 heksadesimal atas byte body mentah, menggunakan `QRIS_HOOK_SECRET`.

Kontrak ini tidak membuat invoice dinamis pada provider tertentu. Untuk provider yang mengirim format/signature berbeda, adaptasikan route webhook dan proses pembuatan invoice. Jangan menganggap pembayaran berhasil berdasarkan redirect browser.

## Ruang Kontrol Server (di dalam website, realtime)

Semua kontrol server berada di dashboard tanpa mengalihkan user ke panel luar. Isi satu `PTERO_CLIENT_KEY` (Client API key `ptlc_...`) di environment backend. Key ini tidak dikirim ke browser atau disisipkan ke server Pterodactyl. Setiap pengguna memiliki identitas user panel sendiri yang dicocokkan berdasarkan email dan otomatis dibuat jika belum ada di panel aktif. Jika panel menerapkan Owner Lock, isi `PTERO_SERVER_OWNER_ID` dengan ID akun automation; server dibuat atas nama akun tersebut dan user panel ditambahkan sebagai subuser. Zapplink memeriksa pasangan `user_id <-> server_id` di SQLite serta memastikan owner/subuser server cocok lewat Pterodactyl API sebelum dashboard menampilkan kontrol dan setiap aksi server.

- **Console Realtime** — log live via WebSocket (`/ws/control`), kirim command, tombol power Start/Restart/Stop/Kill.
- **Metrik** — Address, Uptime, CPU Load, Memory, Disk, dan Network (dari stats Wings, fallback REST polling).
- **Files** — jelajah folder/file, buat file/folder, edit teks/kode, upload, download, rename, hapus, copy, chmod, pull URL, serta **kompres & ekstrak arsip** (zip/tar/gz/rar/7z) langsung di container.
- **Startup** — lihat startup command dan ubah environment variable sesuai izin egg; ganti Docker image.
- **Subuser** — tambah, atur permission, atau hapus subuser server.
- **Backups, Network, Settings, Activity** — backup (buat/kunci/unduh/restore/hapus), allocation & port, rename server, reinstall, dan log aktivitas.

## Profil & Pengaturan lengkap

Dashboard memiliki halaman **Pengaturan** dengan bagian: Profil publik, Foto profil, Tampilan, Notifikasi, Privasi, Keamanan, Akun panel, Verifikasi klaim (anti-farm), dan Data akun.

- Avatar default memakai **karakter otomatis** (DiceBear SVG publik). Untuk akun Discord, foto profil diambil langsung dari **PP Discord** (OAuth langsung tersinkron; atau isi ID Discord di Pengaturan → Foto profil).
- Tampilan mendukung tema terang/gelap/ikut sistem, warna aksen, kepadatan, dan reduce motion.
- Pengaturan tersimpan di SQLite (`user_profiles`, `user_preferences`) dan diterapkan saat login.

## Sistem paket & langganan berbayar

Dashboard dan landing menampilkan perbandingan paket **Free** vs paket berbayar (default: **Starter/Basic, Pro, Max**) — CPU, RAM, disk, slot deploy, masa aktif, dan status bebas iklan.

- **Konfigurasi**: paket default di `PAID_PLANS` (.env) di-seed sekali ke tabel SQLite `plans`; setelah itu admin mengubah nama, harga, durasi, slot, CPU/RAM/disk, aktif/nonaktif lewat `/admin` → tab **Paket**. Free memakai `PTERO_MEMORY_LIMIT`/`PTERO_DISK_LIMIT`/`PTERO_CPU_LIMIT`.
- **Pembelian**: pilih paket di dashboard → tagihan QRIS dinamis (`kind = plan:<key>`). Aktivasi terjadi saat webhook QRIS Hook cocok atau admin menyetujui. Mendukung **perpanjang (renew)** paket yang sama (masa aktif ditambah dari tanggal expired) dan **upgrade** ke tier lebih tinggi.
- **Sinkronisasi**: saat paket aktif, `plan_key`, `plan_started_at`, `plan_expires_at`, `plan_status` diperbarui di SQLite, limit server milik user disinkronkan ke Pterodactyl Application API (`PATCH /servers/:id/build`), kuota deploy mengikuti paket, dan seluruh iklan Adsterra disembunyikan (`adFree`).
- **Dashboard** menampilkan nama paket, sisa masa aktif/hari, tanggal berakhir, tombol perpanjang/upgrade, serta riwayat paket (`plan_history`).
- **Expired**: saat masa aktif berakhir (timer berkala + saat startup), status paket ditandai `expired`, riwayat dicatat, notifikasi perpanjangan muncul di dashboard, dan (bila `PLAN_EXPIRY_DOWNGRADE=true`) limit server diturunkan ke batas Free tanpa menghapus data akun/server. Peringatan H-`PLAN_EXPIRY_WARN_DAYS` dikirim sebelum expired.

## Anti-farm (IP publik & perangkat)

Deteksi identitas dilakukan di backend: IP dinormalisasi lalu di-hash (HMAC), ditambah device cookie `httpOnly` bertanda tangan server + token `localStorage` yang di-hash. Mengatur `ANTI_FARM_*` di `.env`:

- Membatasi klaim Free (absensi, referral, registrasi) per IP publik dan per perangkat; akun yang berbagi perangkat dengan pengundang tidak mendapat hadiah referral.
- **Aman untuk IP bersama (CGNAT/Wi-Fi publik/warnet/kost)**: bila prefix /24 terdeteksi dipakai banyak akun, pembatasan berbasis IP dilonggarkan dan penilaian berpindah ke device fingerprint sehingga pengguna asli tidak ikut terblokir.
- **Pembelian/langganan berbayar tidak pernah dibatasi** oleh anti-farm.
- Pengguna bisa mengajukan **tiket verifikasi** dari Pengaturan → Verifikasi klaim; admin dapat mencabut pembatasan dan memantau semuanya di `/admin` → tab **Anti-farm**.

## Pembayaran WijayaPay (gateway utama, multi-metode)

Selain QRIS dinamis, tagihan dapat dibuat lewat **WijayaPay** ([docs](https://docs.wijayapay.com/)) — aktif bila `WIJAYAPAY_MERCHANT_CODE` + `WIJAYAPAY_API_KEY` terisi di `.env`.

- `POST /api/transaction/create` (signature `md5(code_merchant+api_key+ref_id)` di header `X-Signature`), `POST /api/get-status`, dan webhook `POST /api/webhooks/wijayapay` (diverifikasi `X-Signature`, balas `{"status":true}`).
- **Metode yang tersedia** (pengguna memilih di dialog pembayaran): **QRIS**, **E-Wallet** (GoPay, OVO, DANA, ShopeePay, LinkAja), dan **Virtual Account** (BRI, BCA, BNI, BSI, Mandiri, Permata, Maybank, Muamalat, CIMB, Danamon, NEO, OCBC). **Retail (Alfamart/Indomaret) sengaja dilarang** — tidak tampil di UI dan ditolak backend.
- Status pembayaran disinkronkan otomatis lewat webhook dan pengecekan `get-status` saat tagihan dibuka; jika gateway gagal, tagihan otomatis turun ke QRIS dinamis (qrisnamis) + webhook QRIS Hook sebagai cadangan.

## QRIS dinamis (qrisnamis) & QRIS Hook

Tagihan pembayaran memakai QRIS dinamis yang dibuat library `qrisnamis` dari `QRIS_STATIC_PAYLOAD` (nominal + `referenceId` tagihan tertanam di QR). Webhook `POST /api/webhooks/qris` menerima dua format:

1. **QRIS Hook (Android)** — payload `{ event_id, type: "qris.payment.success", payment: { amount, sender_name }, ... }` dengan header `X-Webhook-Secret` (nilai = `QRIS_HOOK_SECRET`) atau HMAC `x-qris-signature`. Event dicocokkan ke tagihan pending berdasarkan nominal unik dalam jendela waktu; admin dapat mencocokkan manual event yang belum cocok di `/admin` → **Pembayaran**.
2. **Format generik lama** — `{ invoice_id, status: "paid" }` + HMAC-SHA256 raw body.

## Syarat, Privasi & pop-up persetujuan

- Halaman lengkap: `/terms` (Terms of Service: larangan keras/acceptable use, anti-farm, data & uptime, pembayaran non-refundable) dan `/privacy` (data yang dikumpulkan termasuk IP publik & hash device fingerprint, keamanan data, tidak dijual ke pihak ketiga).
- Saat pertama masuk dashboard, dialog ringkasan otomatis muncul: 4 poin penting + tautan Terms/Privacy, tombol **Saya Mengerti & Setuju**, dan checkbox **Jangan munculkan lagi** yang disimpan di database (`users.terms_hidden`, `users.terms_version`) dan localStorage. Naikkan `TERMS_VERSION` untuk memunculkan ulang dialog ke semua pengguna.

## Backup dan restore

Unduh backup dari dashboard admin atau aktifkan backup Telegram. Upload `.sqlite` melalui tab **Backup & restore**. Aplikasi memeriksa integritas SQLite, menyelaraskan akun dan riwayat terkait dari file, lalu memeriksa setiap `ptero_server_id` ke panel sebelum transaksi restore diterapkan. Server dengan respons 404 ditandai `missing_grace_period` dan mendapat waktu tiga hari; server dapat dihapus lebih awal pengguna. Jika API panel tidak bisa dihubungi atau menolak kredensial, proses dibatalkan agar kegagalan koneksi tidak dianggap server hilang.

Backup berisi hash kata sandi dan saldo akun. Batasi akses pada file dan hapus backup lokal yang tidak lagi diperlukan. Bukti pembayaran tidak termasuk di file database; file bukti tetap berada dalam folder `uploads/`.

## Struktur

```text
server.js                 Express app, endpoint, webhook, bot, dan admin API
src/config.js             pembacaan konfigurasi environment
src/db.js                 skema SQLite dan migrasi ringan
src/sqlite.js             pembuka SQLite: better-sqlite3 + fallback node:sqlite
src/security.js           session SQLite, CSRF, role, rate limit, captcha
src/services/ptero.js     Application API + Client API (ruang kontrol) dan operasi server
src/services/control.js   WebSocket console realtime, job kompres/ekstrak, buffer console
src/services/antifarm.js  deteksi IP publik & perangkat, pembatasan klaim, banding tiket
src/services/qris.js      QRIS dinamis via qrisnamis + render gambar QR
src/services/avatar.js    avatar karakter otomatis & sinkron PP Discord
src/services/rewards.js   ZapCoin, referral, absensi, notifikasi, data dashboard
src/services/plans.js     paket berbayar: seed, aktivasi/renew/upgrade, expired, sinkron limit
src/routes/control.js     endpoint Ruang Kontrol Server (files, startup, subuser, dll)
src/routes/account.js     endpoint profil, pengaturan, avatar, notifikasi, keamanan
public/index.html         landing page, autentikasi, dashboard pengguna
public/terms.html         halaman Syarat & Ketentuan
public/privacy.html       halaman Kebijakan Privasi
public/app.js             frontend pengguna (utama)
public/app-dashboard.js   modul Ruang Kontrol + deteksi anti-adblock
public/app-profile.js     modul Profil & Pengaturan lengkap
public/admin.html         dashboard administrator (termasuk tab Anti-farm)
public/styles.css         gaya responsif dan komponen aplikasi
.env.example              daftar konfigurasi yang tersedia
```

Database default tersimpan di `data/zapplink.sqlite`. Arahkan `DATABASE_PATH` ke volume persisten pada panel. Jangan letakkan file database di folder publik.

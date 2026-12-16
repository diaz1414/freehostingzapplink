const path = require('node:path');

function csv(value) {
  return String(value || '').split(',').map((part) => part.trim()).filter(Boolean);
}

function json(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on', 'ya'].includes(String(value).trim().toLowerCase());
}

function int(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

const config = {
  env: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 3000),
  appUrl: (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, ''),
  sessionSecret: process.env.SESSION_SECRET || '',
  databasePath: path.resolve(process.env.DATABASE_PATH || './data/zapplink.sqlite'),
  trustProxy: Number(process.env.TRUST_PROXY || 0),
  adminEmails: csv(process.env.ADMIN_EMAILS).map((email) => email.toLowerCase()),
  bootstrapAdminEmail: (process.env.ADMIN_BOOTSTRAP_EMAIL || '').toLowerCase(),
  bootstrapAdminPassword: process.env.ADMIN_BOOTSTRAP_PASSWORD || '',
  coinName: process.env.COIN_NAME || 'ZapCoin',
  termsVersion: process.env.TERMS_VERSION || '2026-02',
  maxServersPerUser: Number(process.env.MAX_SERVERS_PER_USER || 5),
  ptero: {
    url: (process.env.PTERO_URL || '').replace(/\/$/, ''),
    key: process.env.PTERO_APP_KEY || '',
    clientKey: process.env.PTERO_CLIENT_KEY || '',
    panelUrl: (process.env.PTERO_PANEL_URL || process.env.PTERO_URL || '').replace(/\/$/, ''),
    serverOwnerId: Number(process.env.PTERO_SERVER_OWNER_ID || 0),
    nodeId: Number(process.env.PTERO_NODE_ID || 0),
    eggId: Number(process.env.PTERO_EGG_ID || 0),
    allowedEggs: csv(process.env.PTERO_ALLOWED_EGGS).map(Number).filter(Number.isFinite),
    image: process.env.PTERO_DOCKER_IMAGE || '',
    startup: process.env.PTERO_DEFAULT_STARTUP || '',
    memory: Number(process.env.PTERO_MEMORY_LIMIT || 1024),
    disk: Number(process.env.PTERO_DISK_LIMIT || 2048),
    cpu: Number(process.env.PTERO_CPU_LIMIT || 100),
    swap: Number(process.env.PTERO_SWAP_LIMIT || 0),
    io: Number(process.env.PTERO_IO_LIMIT || 500),
    featureLimits: json(process.env.PTERO_FEATURE_LIMITS, { databases: 0, allocations: 1, backups: 1 }),
    startupVariables: json(process.env.PTERO_STARTUP_VARIABLES, {}),
    defaultName: process.env.PTERO_DEFAULT_SERVER_NAME || 'Zapplink Server',
    timeout: Number(process.env.PTERO_TIMEOUT_MS || 10000),
    // Ruang kontrol server (Client API) — semua nilai dipakai hanya di backend.
    control: {
      // Batas ukuran file yang boleh ditulis/diunggah lewat Ruang Kontrol (MB).
      maxFileSizeMb: Math.max(1, int(process.env.PTERO_MAX_FILE_MB, 16)),
      // Batas ukuran file teks yang bisa dibuka di editor (KB).
      maxEditSizeKb: Math.max(16, int(process.env.PTERO_MAX_EDIT_KB, 512)),
      // Interval polling metrik fallback saat WebSocket tidak tersedia (ms).
      metricsPollMs: Math.max(1500, int(process.env.PTERO_METRICS_POLL_MS, 4000)),
      // Jumlah baris console yang disimpan di ring buffer per server.
      consoleBufferLines: Math.max(50, int(process.env.PTERO_CONSOLE_BUFFER_LINES, 400)),
      // Allowlist upload: kosong = izinkan semua.
      uploadAllowedExtensions: csv(process.env.PTERO_UPLOAD_ALLOWLIST).map((ext) => ext.toLowerCase().replace(/^\./, '')),
      // Override Origin untuk Wings; bila kosong, Ruang Kontrol memakai origin PTERO_PANEL_URL/PTERO_URL.
      wsOrigin: process.env.PTERO_WS_ORIGIN || ''
    }
  },
  captcha: {
    mode: (process.env.CAPTCHA_MODE || 'custom').toLowerCase(),
    siteKey: process.env.TURNSTILE_SITE_KEY || '',
    secretKey: process.env.TURNSTILE_SECRET_KEY || ''
  },
  discord: {
    clientId: process.env.DISCORD_CLIENT_ID || '',
    clientSecret: process.env.DISCORD_CLIENT_SECRET || '',
    redirectUri: process.env.DISCORD_REDIRECT_URI || '',
    botToken: process.env.DISCORD_BOT_TOKEN || '',
    statusText: process.env.DISCORD_STATUS_TEXT || 'Memantau layanan Zapplink'
  },
  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN || '',
    botUsername: (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, ''),
    adminChatId: process.env.TELEGRAM_ADMIN_CHAT_ID || '',
    webhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || '',
    backupIntervalHours: Math.max(1, Number(process.env.TELEGRAM_BACKUP_INTERVAL_HOURS || 24))
  },
  payment: {
    webhookSecret: process.env.QRIS_HOOK_SECRET || '',
    staticPayload: (process.env.QRIS_STATIC_PAYLOAD || '').trim(),
    manualInstructions: process.env.QRIS_MANUAL_INSTRUCTIONS || 'Scan QRIS toko, lalu unggah bukti pembayaran.',
    dynamicEnabled: bool(process.env.QRIS_DYNAMIC_ENABLED, true),
    subscriptionPrice: Number(process.env.SUBSCRIPTION_PRICE_IDR || 25000),
    subscriptionDays: Number(process.env.SUBSCRIPTION_DAYS || 30),
    prices: {
      extra_slot: Number(process.env.PAYMENT_PRICE_EXTRA_SLOT || 10000),
      cpu_25: Number(process.env.PAYMENT_PRICE_CPU_25 || 8000),
      ram_256: Number(process.env.PAYMENT_PRICE_RAM_256 || 8000),
      ram_512: Number(process.env.PAYMENT_PRICE_RAM_512 || 14000),
      disk_1024: Number(process.env.PAYMENT_PRICE_DISK_1024 || 7000),
      disk_2048: Number(process.env.PAYMENT_PRICE_DISK_2048 || 12000)
    },
    // WijayaPay (gateway pembayaran utama). Lihat https://docs.wijayapay.com/
    // Bila codeMerchant + apiKey terisi, tagihan dibuat lewat API WijayaPay (QRIS dinamis resmi).
    // QRIS Hook tetap menjadi backup/fallback (webhook /api/webhooks/qris).
    wijayapay: {
      enabled: bool(process.env.WIJAYAPAY_ENABLED, true),
      codeMerchant: process.env.WIJAYAPAY_MERCHANT_CODE || '',
      apiKey: process.env.WIJAYAPAY_API_KEY || '',
      baseUrl: (process.env.WIJAYAPAY_BASE_URL || 'https://gateway.wijayapay.com').replace(/\/$/, ''),
      codePayment: process.env.WIJAYAPAY_CODE_PAYMENT || 'QRIS',
      // Opsional: Merchat ID & Store ID QRIS terdaftar (harus berpasangan). Kosong = QRIS default.
      merchantId: process.env.WIJAYAPAY_MERCHANT_ID || '',
      storeId: process.env.WIJAYAPAY_STORE_ID || '',
      // URL callback yang dikirim saat create payment. Kosong = pakai APP_URL/api/webhooks/qris.
      callbackUrl: process.env.WIJAYAPAY_CALLBACK_URL || '',
      // Masa berlaku tagihan (menit). Kosong = default WijayaPay 24 jam.
      expiryMinutes: Math.max(0, int(process.env.WIJAYAPAY_EXPIRY_MINUTES, 0)),
      timeout: Math.max(3000, int(process.env.WIJAYAPAY_TIMEOUT_MS, 12000))
    }
  },
  ads: {
    // Adsterra (hanya di dashboard paket Free).
    // Format didukung:
    //  - 'script'   : script URL tunggal (banner/native dengan atOptions langsung di URL, atau script custom).
    //  - 'banner'   : Display Banner (atOptions key + format 'iframe' + height) -> script invoke.js.
    //  - 'native'   : Native Banner (atOptions key + format 'native' + height + width) -> script invoke.js.
    //  - 'invoke'   : Popunder / Social Bar / In-Page Push -> cukup URL invoke.js (tanpa atOptions).
    // Format 'auto' menebak dari URL: invoke.js + zoneId -> 'invoke' (popunder/social bar), selain itu 'script'.
    scriptUrl: process.env.ADSTERRA_SCRIPT_URL || '',
    zoneId: process.env.ADSTERRA_ZONE_ID || '',
    format: (process.env.ADSTERRA_FORMAT || 'auto').toLowerCase(),
    width: int(process.env.ADSTERRA_WIDTH, 0),
    height: int(process.env.ADSTERRA_HEIGHT, 0),
    detectAntiAdblock: bool(process.env.AD_DETECT_ANTI_ADBLOCK, true)
  },
  antiFarm: {
    enabled: bool(process.env.ANTI_FARM_ENABLED, true),
    // Batas klaim (absensi + referral) per IP publik per hari.
    maxClaimsPerIpPerDay: Math.max(1, int(process.env.ANTI_FARM_MAX_CLAIMS_PER_IP, 2)),
    // Batas jumlah akun berbeda per IP publik per hari untuk klaim.
    maxAccountsPerIpPerDay: Math.max(1, int(process.env.ANTI_FARM_MAX_ACCOUNTS_PER_IP, 2)),
    // Batas jumlah akun berbeda per device fingerprint per hari.
    maxAccountsPerDevicePerDay: Math.max(1, int(process.env.ANTI_FARM_MAX_ACCOUNTS_PER_DEVICE, 1)),
    // Batas registrasi per IP publik per jam (CGNAT tetap longgar).
    maxRegistrationsPerIpPerHour: Math.max(1, int(process.env.ANTI_FARM_MAX_REGISTRATIONS_IP_HOUR, 4)),
    // Jumlah anggota /24 yang mengklaim pada IP yang sama untuk menandai CGNAT.
    sharedIpThreshold: Math.max(2, int(process.env.ANTI_FARM_SHARED_IP_THRESHOLD, 3)),
    // Durasi pembatasan klaim otomatis (menit).
    restrictionMinutes: Math.max(5, int(process.env.ANTI_FARM_RESTRICT_MINUTES, 1440)),
    // Seberapa lama data anti-farm disimpan (hari).
    retentionDays: Math.max(1, int(process.env.ANTI_FARM_RETENTION_DAYS, 30)),
    // Kunci hash identitas (HMAC) — fallback ke SESSION_SECRET.
    hashSecret: process.env.ANTI_FARM_HASH_SECRET || process.env.SESSION_SECRET || 'zapplink-dev-hash-secret'
  },
  avatar: {
    // Sumber karakter avatar otomatis. Default DiceBear (SVG publik), bisa diganti.
    characterStyle: process.env.AVATAR_CHARACTER_STYLE || 'adventurer-neutral',
    characterBaseUrl: (process.env.AVATAR_CHARACTER_BASE_URL || 'https://api.dicebear.com/9.x').replace(/\/$/, '')
  },
  qrisnamis: {
    // Fee opsional untuk QRIS dinamis: kosong = tanpa fee. Format: fixed:500 atau percent:1.5
    fee: process.env.QRIS_DYNAMIC_FEE || ''
  },
  // Paket langganan berbayar. Default dapat diubah lewat .env atau halaman admin (tabel plans).
  // Nilai JSON: array { key,name,priceIdr,durationDays,maxServers,cpu,memoryMb,diskMb,adFree }
  plans: json(process.env.PAID_PLANS, [
    { key: 'basic', name: 'Starter', priceIdr: 15000, durationDays: 30, maxServers: 2, cpu: 150, memoryMb: 1536, diskMb: 3072, adFree: true },
    { key: 'pro', name: 'Pro', priceIdr: 30000, durationDays: 30, maxServers: 3, cpu: 250, memoryMb: 2560, diskMb: 6144, adFree: true },
    { key: 'max', name: 'Max', priceIdr: 50000, durationDays: 30, maxServers: 5, cpu: 400, memoryMb: 4096, diskMb: 10240, adFree: true }
  ]),
  // Pengaturan saat paket berbayar expired: downgrade=true berarti server otomatis diturunkan ke limit Free.
  planExpiry: {
    downgrade: bool(process.env.PLAN_EXPIRY_DOWNGRADE, true),
    warnDays: Math.max(1, int(process.env.PLAN_EXPIRY_WARN_DAYS, 3))
  }
};

module.exports = config;

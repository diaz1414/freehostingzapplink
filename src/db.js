const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const config = require('./config');

fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
const db = new Database(config.databasePath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    email TEXT COLLATE NOCASE UNIQUE,
    password_hash TEXT,
    role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','admin')),
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')),
    discord_id TEXT UNIQUE,
    telegram_id TEXT UNIQUE,
    ptero_user_id INTEGER,
    ptero_username TEXT,
    referral_code TEXT NOT NULL UNIQUE,
    referred_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    referral_rewarded INTEGER NOT NULL DEFAULT 0,
    coins INTEGER NOT NULL DEFAULT 0,
    extra_slots INTEGER NOT NULL DEFAULT 0,
    subscription_expires_at TEXT,
    terms_hidden INTEGER NOT NULL DEFAULT 0,
    terms_version TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS servers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ptero_server_id INTEGER NOT NULL UNIQUE,
    identifier TEXT,
    name TEXT NOT NULL,
    egg_id INTEGER,
    memory_mb INTEGER NOT NULL DEFAULT 0,
    disk_mb INTEGER NOT NULL DEFAULT 0,
    cpu_percent INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'unknown',
    missing_since TEXT,
    missing_delete_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS attendance (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    last_claim_date TEXT,
    streak_day INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS coin_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL,
    reason TEXT NOT NULL,
    metadata_json TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS redemptions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    server_id INTEGER REFERENCES servers(id) ON DELETE SET NULL,
    item_key TEXT NOT NULL,
    cost INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    message TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'support',
    status TEXT NOT NULL DEFAULT 'open',
    admin_reply TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    amount_idr INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    payload_json TEXT,
    proof_path TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    paid_at TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (
    sid TEXT PRIMARY KEY,
    sess TEXT NOT NULL,
    expire INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS server_reservations (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS user_profiles (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    display_name TEXT,
    bio TEXT,
    pronouns TEXT,
    location TEXT,
    website TEXT,
    company TEXT,
    timezone TEXT DEFAULT 'Asia/Jakarta',
    language TEXT DEFAULT 'id',
    theme TEXT DEFAULT 'light',
    accent TEXT DEFAULT 'green',
    density TEXT DEFAULT 'comfortable',
    reduce_motion INTEGER NOT NULL DEFAULT 0,
    avatar_style TEXT DEFAULT 'character',
    avatar_seed TEXT,
    avatar_url TEXT,
    banner_color TEXT,
    discord_user_id TEXT,
    discord_username TEXT,
    discord_avatar_hash TEXT,
    discord_synced_at TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS user_preferences (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    email_attendance INTEGER NOT NULL DEFAULT 1,
    email_payment INTEGER NOT NULL DEFAULT 1,
    email_ticket INTEGER NOT NULL DEFAULT 1,
    email_server_status INTEGER NOT NULL DEFAULT 1,
    email_security INTEGER NOT NULL DEFAULT 1,
    email_product INTEGER NOT NULL DEFAULT 0,
    inapp_tickets INTEGER NOT NULL DEFAULT 1,
    inapp_payments INTEGER NOT NULL DEFAULT 1,
    inapp_rewards INTEGER NOT NULL DEFAULT 1,
    public_profile INTEGER NOT NULL DEFAULT 1,
    show_servers INTEGER NOT NULL DEFAULT 0,
    show_coins INTEGER NOT NULL DEFAULT 1,
    show_online INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'info',
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    link TEXT,
    read_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS device_fingerprints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    fingerprint_hash TEXT NOT NULL,
    ip_hash TEXT,
    ip_prefix TEXT,
    user_agent TEXT,
    first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, fingerprint_hash)
  );
  CREATE TABLE IF NOT EXISTS ip_registry (
    ip_hash TEXT NOT NULL,
    date TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'claim',
    count INTEGER NOT NULL DEFAULT 1,
    ip_prefix TEXT,
    first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (ip_hash, date, user_id, kind)
  );
  CREATE TABLE IF NOT EXISTS anti_farm_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    ip_hash TEXT,
    ip_prefix TEXT,
    fingerprint_hash TEXT,
    kind TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT,
    metadata_json TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS anti_farm_restrictions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    reason TEXT NOT NULL,
    ip_hash TEXT,
    fingerprint_hash TEXT,
    expires_at TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    ticket_id INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lifted_at TEXT
  );
  CREATE TABLE IF NOT EXISTS server_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id INTEGER REFERENCES servers(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS payment_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT UNIQUE,
    payment_id TEXT,
    amount_idr INTEGER,
    sender_name TEXT,
    source_app TEXT,
    raw_json TEXT,
    matched INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS plans (
    key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    price_idr INTEGER NOT NULL DEFAULT 0,
    duration_days INTEGER NOT NULL DEFAULT 30,
    max_servers INTEGER NOT NULL DEFAULT 1,
    cpu INTEGER NOT NULL DEFAULT 100,
    memory_mb INTEGER NOT NULL DEFAULT 1024,
    disk_mb INTEGER NOT NULL DEFAULT 2048,
    ad_free INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS plan_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_key TEXT NOT NULL,
    action TEXT NOT NULL,
    amount_idr INTEGER,
    started_at TEXT,
    expires_at TEXT,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_plan_history_user ON plan_history(user_id, id);
  CREATE INDEX IF NOT EXISTS idx_servers_user ON servers(user_id);
  CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
  CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expire ON sessions(expire);
  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at);
  CREATE INDEX IF NOT EXISTS idx_anti_farm_ip ON ip_registry(ip_hash, date);
  CREATE INDEX IF NOT EXISTS idx_anti_farm_events_user ON anti_farm_events(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_anti_farm_restrict_user ON anti_farm_restrictions(user_id, status);
  CREATE INDEX IF NOT EXISTS idx_activity_server ON server_activity(server_id, id);
`);

// Small forward-only migrations keep older backups usable as the app evolves.
const userColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
for (const [name, definition] of [
  ['extra_slots', "INTEGER NOT NULL DEFAULT 0"],
  ['terms_hidden', 'INTEGER NOT NULL DEFAULT 0'],
  ['terms_version', 'TEXT'],
  ['ptero_username', 'TEXT'],
  ['referral_rewarded', 'INTEGER NOT NULL DEFAULT 0'],
  ['status', "TEXT NOT NULL DEFAULT 'active'"],
  ['plan_key', "TEXT NOT NULL DEFAULT 'free'"],
  ['plan_started_at', 'TEXT'],
  ['plan_expires_at', 'TEXT'],
  ['plan_status', "TEXT NOT NULL DEFAULT 'none'"]
]) {
  if (!userColumns.has(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
}

module.exports = db;

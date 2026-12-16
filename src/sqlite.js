/**
 * Lapisan database SQLite yang tahan lingkungan.
 *
 * Utamakan `better-sqlite3` (native). Bila binary native tidak tersedia
 * (mis. container Node 24 tanpa build tools / npm ignore-scripts), otomatis
 * fallback ke modul bawaan Node `node:sqlite` (Node >= 22.5) dengan API
 * yang kompatibel dengan pemakaian di aplikasi ini:
 *   db.prepare(sql).get(...args) / .all(...args) / .run(...args)  -> { changes, lastInsertRowid }
 *   db.exec(sql), db.pragma(str[, { simple: true }]), db.transaction(fn)
 *   db.backup(path) (bila tersedia), db.close()
 */
const fs = require('node:fs');
const path = require('node:path');

class NodeSqliteStatement {
  constructor(stmt) { this.stmt = stmt; }
  all(...args) { return this.stmt.all(...args); }
  get(...args) { return this.stmt.get(...args); }
  run(...args) {
    const result = this.stmt.run(...args);
    return { changes: Number(result?.changes ?? 0), lastInsertRowid: result?.lastInsertRowid ?? 0 };
  }
}

class NodeSqliteAdapter {
  constructor(filename, options = {}) {
    const { DatabaseSync } = require('node:sqlite');
    this.db = new DatabaseSync(filename, options);
  }
  prepare(sql) { return new NodeSqliteStatement(this.db.prepare(sql)); }
  exec(sql) { return this.db.exec(sql); }
  pragma(expression, options = {}) {
    // better-sqlite3: db.pragma('foreign_keys = ON'), db.pragma('quick_check', { simple: true })
    if (options && options.simple) {
      const row = this.db.prepare(`PRAGMA ${expression}`).get();
      return row ? Object.values(row)[0] : undefined;
    }
    const rows = this.db.prepare(`PRAGMA ${expression}`).all();
    return rows;
  }
  transaction(fn) {
    return (...args) => {
      this.db.exec('BEGIN');
      try {
        const result = fn(...args);
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
    };
  }
  async backup(destination) {
    const { backup } = require('node:sqlite');
    await backup(this.db, destination);
  }
  close() { try { this.db.close(); } catch { /* ignore */ } }
}

function openDatabase(filename, options = {}) {
  const forceNodeSqlite = ['1', 'true', 'yes'].includes(String(process.env.FORCE_NODE_SQLITE || '').toLowerCase());
  try {
    if (forceNodeSqlite) throw new Error('FORCE_NODE_SQLITE aktif');
    const Database = require('better-sqlite3');
    return new Database(filename, options);
  } catch (nativeError) {
    try {
      if (typeof process.versions !== 'object' || !process.versions.node) throw new Error('not node');
      const adapter = new NodeSqliteAdapter(filename, options);
      console.warn('[db] better-sqlite3 tidak tersedia, memakai node:sqlite bawaan Node. Pesan:', nativeError.message.split('\n')[0]);
      return adapter;
    } catch (nodeError) {
      const detail = `better-sqlite3: ${nativeError.message}\nnode:sqlite: ${nodeError.message}`;
      const error = new Error(`Modul SQLite tidak tersedia. Pasang dependencies ulang atau jalankan:\n  npm rebuild better-sqlite3\n${detail}`);
      error.code = 'SQLITE_UNAVAILABLE';
      throw error;
    }
  }
}

function ensureDirectory(file) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
}

module.exports = { openDatabase, ensureDirectory, NodeSqliteAdapter };

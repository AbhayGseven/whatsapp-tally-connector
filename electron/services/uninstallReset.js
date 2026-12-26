// Uninstall: the app is left as if freshly installed - EXCEPT the Voucher Approval scan
// position ("Scanned up to AlterID") and the license of this PC.
//
// The Windows uninstaller (build/installer.nsh) runs the app once with UNINSTALL_RESET_FLAG
// before it removes the program files; never on an automatic update.
//
// Kept:
//   - va_sync_state, va_type_sync: each company's / voucher type's last AlterID. Every company
//     is remembered in removed_companies, so adding the same Tally company again gives it the
//     same ID and Voucher Approval reads on from the AlterID it had reached (old Optional
//     vouchers are not sent again).
//   - settings device_uuid and license.*: the license stays active on this PC (no new PC place).
//   - "Local State": Chromium's file with the key that safeStorage (the encrypted license
//     record) needs.
// Removed: everything else - companies, rules, settings, senders, people, logs, queues, the
// WhatsApp login (sessions), PDFs, AI keys, caches.
import fs from 'node:fs';
import path from 'node:path';
import { closeDatabase, getDb, openDatabase, rememberRemovedCompany } from './database.js';

export const UNINSTALL_RESET_FLAG = '--wtc-uninstall-reset';

export const KEEP_TABLES = new Set(['va_sync_state', 'va_type_sync', 'removed_companies']);
export const keepSetting = (key) => key === 'device_uuid' || String(key).startsWith('license.');
export const KEEP_FILES = new Set(['connector.db', 'connector.db-wal', 'connector.db-shm', 'Local State']);

// dir: the app's data directory. -> { companies, tables, files } (what was cleared).
export function resetForUninstall(dir) {
  openDatabase(dir);
  const db = getDb();
  const result = { companies: 0, tables: 0, files: [] };
  try {
    // Remember every company's ID (Tally GUID + name) before the companies are removed.
    for (const c of db.prepare('SELECT id, guid, name FROM tally_companies').all()) {
      rememberRemovedCompany({ id: c.id, guid: c.guid, name: c.name });
      result.companies += 1;
    }
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name)
      .filter((name) => !KEEP_TABLES.has(name));
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      for (const name of tables) {
        const quoted = `"${name.replace(/"/g, '""')}"`;
        if (name === 'settings') {
          const keys = db.prepare('SELECT key FROM settings').all().map((r) => r.key).filter((k) => !keepSetting(k));
          const del = db.prepare('DELETE FROM settings WHERE key = ?');
          for (const k of keys) del.run(k);
        } else {
          db.exec(`DELETE FROM ${quoted}`);
        }
        result.tables += 1;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
    // The removed rows must not stay readable in the file.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
  } finally {
    closeDatabase();
  }

  // Every other file and folder of the app: WhatsApp login, PDFs, caches ...
  for (const name of fs.readdirSync(dir)) {
    if (KEEP_FILES.has(name)) continue;
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      result.files.push(name);
    } catch {
      // in use: the uninstaller removes what is left after the app has closed
    }
  }
  return result;
}

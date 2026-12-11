// Opens a fresh SQLite database (all migrations) in a temporary folder.
// Each test file runs in its own process, so one database per file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, insertCompany } from '../../electron/services/database.js';

export function openTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtc-test-'));
  openDatabase(dir);
  return dir;
}

export function addCompany(id = 'c1', name = 'Test') {
  return insertCompany({ id, guid: `guid-${id}`, name, companyNumber: '1', booksFrom: '1-Apr-2026' });
}

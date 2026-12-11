// Owns the on-disk WhatsApp authentication state, one directory per account:
//
//   %APPDATA%\WhatsApp Tally Connector\sessions\<accountId>\
//
// The directory sits in the Windows user profile (protected by per-user ACLs)
// and is never uploaded, logged or shared. Application updates and uninstall
// never touch it. Each computer creates its own sessions by scanning a QR code;
// session files must never be copied between computers.
import fs from 'node:fs';
import path from 'node:path';
import { useMultiFileAuthState } from 'baileys';

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isValidAccountId(id) {
  return typeof id === 'string' && ACCOUNT_ID.test(id);
}

export class SessionManager {
  #root;

  constructor(userDataDir) {
    this.#root = path.join(userDataDir, 'sessions');
    fs.mkdirSync(this.#root, { recursive: true, mode: 0o700 });
  }

  #dir(accountId) {
    // Account IDs are UUIDs we generate; validating them rules out path traversal.
    if (!isValidAccountId(accountId)) throw new Error('Invalid account id');
    return path.join(this.#root, accountId);
  }

  async loadAuthState(accountId) {
    const dir = this.#dir(accountId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return useMultiFileAuthState(dir);
  }

  // True once a QR code has been scanned and the linked identity was saved.
  hasSession(accountId) {
    const credsFile = path.join(this.#dir(accountId), 'creds.json');
    try {
      return Boolean(JSON.parse(fs.readFileSync(credsFile, 'utf8'))?.me?.id);
    } catch {
      return false;
    }
  }

  // Windows refuses to remove a folder while files in it are still being
  // written or are open (ENOTEMPTY / EBUSY / EPERM), e.g. right after a link
  // when WhatsApp is still saving keys: try again for a few seconds.
  async deleteSession(accountId) {
    await fs.promises.rm(this.#dir(accountId), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

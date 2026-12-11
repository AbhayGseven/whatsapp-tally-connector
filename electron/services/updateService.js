// Automatic application updates via electron-updater (generic HTTPS provider).
//
// Updates replace only the program files in the installation directory.
// WhatsApp sessions, the device UUID and the SQLite queues live in the
// per-user data directory (%APPDATA%\WhatsApp Tally Connector), which the
// installer never touches, so sessions survive every update.
//
// Updates are enabled only when the installer was built with UPDATE_URL set
// (electron-builder then writes resources/app-update.yml).
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import electronUpdater from 'electron-updater';
import { appState } from './appState.js';
import { markQuitting } from './trayService.js';

const { autoUpdater } = electronUpdater;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 30 * 1000;

let timer = null;

export function isUpdateSupported() {
  return app.isPackaged && fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'));
}

function check() {
  autoUpdater.checkForUpdates().catch(() => {
    // Reported through the 'error' event.
  });
}

export function initAutoUpdates() {
  if (!isUpdateSupported()) {
    appState.update('update', { status: 'disabled' });
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = null;

  autoUpdater.on('checking-for-update', () => appState.update('update', { status: 'checking' }));
  autoUpdater.on('update-not-available', () =>
    appState.update('update', { status: 'up_to_date', lastCheck: Date.now() }),
  );
  autoUpdater.on('update-available', (info) =>
    appState.update('update', { status: 'downloading', version: info.version, lastCheck: Date.now() }),
  );
  autoUpdater.on('update-downloaded', (info) =>
    appState.update('update', { status: 'ready', version: info.version }),
  );
  autoUpdater.on('error', (error) => {
    appState.update('update', { status: 'error', lastCheck: Date.now() });
    appState.reportError('update', error?.message ?? 'Update check failed.');
  });

  setTimeout(check, FIRST_CHECK_DELAY_MS);
  timer = setInterval(check, CHECK_INTERVAL_MS);
}

// Restarts into the downloaded version. The installer runs silently and
// relaunches the application afterwards.
export function installDownloadedUpdate() {
  if (appState.snapshot().update.status !== 'ready') {
    throw new Error('No downloaded update is ready to install.');
  }
  // The updater closes windows before 'before-quit'; let them close instead of
  // hiding to the tray.
  markQuitting();
  setImmediate(() => autoUpdater.quitAndInstall(true, true));
  return true;
}

export function stopAutoUpdates() {
  if (timer) clearInterval(timer);
  timer = null;
}

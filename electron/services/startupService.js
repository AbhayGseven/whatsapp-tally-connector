// Start automatically when the user signs in (installed builds only):
// - Windows: the per-user Run registry key
//   (HKCU\Software\Microsoft\Windows\CurrentVersion\Run); the uninstaller removes
//   the entry (see build/installer.nsh).
// - Linux (.deb / AppImage): an XDG autostart entry in ~/.config/autostart.
//   TryExec makes the desktop skip it if the app has been uninstalled.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { getSetting, setSetting } from './database.js';

// Must match the value name removed in build/installer.nsh.
export const RUN_KEY_NAME = 'WhatsApp Tally Connector';
const LOGIN_ARG = '--launched-at-login';
const AUTOSTART_FILE = 'whatsapp-tally-connector.desktop';

export const launchedAtLogin = process.argv.includes(LOGIN_ARG);

export function isStartupSupported() {
  return app.isPackaged && (process.platform === 'win32' || process.platform === 'linux');
}

function loginItemOptions() {
  return { path: process.execPath, args: [LOGIN_ARG] };
}

// ---- Linux (XDG autostart) ----------------------------------------------

function autostartPath() {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'autostart', AUTOSTART_FILE);
}

// An AppImage runs from a temporary mount; $APPIMAGE is the file the user keeps.
function linuxExecutable() {
  return process.env.APPIMAGE || process.execPath;
}

function desktopQuote(value) {
  return `"${value.replace(/(["`$\\])/g, '\\$1')}"`;
}

function writeAutostart(enabled) {
  const file = autostartPath();
  if (!enabled) {
    fs.rmSync(file, { force: true });
    return;
  }
  const exe = linuxExecutable();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      '[Desktop Entry]',
      'Type=Application',
      `Name=${RUN_KEY_NAME}`,
      'Comment=Keeps WhatsApp connected to Tally',
      `Exec=${desktopQuote(exe)} ${LOGIN_ARG}`,
      `TryExec=${exe}`,
      'Icon=whatsapp-tally-connector',
      'Terminal=false',
      'X-GNOME-Autostart-enabled=true',
      '',
    ].join('\n'),
    { mode: 0o644 },
  );
}

// ---- public API -----------------------------------------------------------

export function getStartupEnabled() {
  if (!isStartupSupported()) return false;
  if (process.platform === 'linux') return fs.existsSync(autostartPath());
  return app.getLoginItemSettings(loginItemOptions()).openAtLogin;
}

export function setStartupEnabled(enabled) {
  if (!isStartupSupported()) {
    throw new Error('Start automatically is only available in the installed application.');
  }
  if (process.platform === 'linux') {
    writeAutostart(Boolean(enabled));
  } else {
    app.setLoginItemSettings({
      ...loginItemOptions(),
      openAtLogin: Boolean(enabled),
      enabled: Boolean(enabled),
      name: RUN_KEY_NAME,
    });
  }
  setSetting('startup.configured', true);
  return getStartupEnabled();
}

// A connector should come back after a restart, so startup is enabled on first
// launch. Once the user changes it, their choice is kept.
export function applyDefaultStartup() {
  if (!isStartupSupported() || getSetting('startup.configured')) return;
  setStartupEnabled(true);
}

// The AppImage file may have been moved since autostart was set up: keep the
// entry pointing at the current location.
export function refreshStartupEntry() {
  if (process.platform === 'linux' && isStartupSupported() && getStartupEnabled()) writeAutostart(true);
}

export function getStartupInfo() {
  return { supported: isStartupSupported(), enabled: getStartupEnabled(), platform: process.platform };
}

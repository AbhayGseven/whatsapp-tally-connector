// Tests release/WhatsApp-Tally-Connector-Setup.exe on Ubuntu inside a throw-away
// Wine prefix:
//   1. silent install       -> program files, shortcuts, Programs & Features entry
//   2. first run            -> %APPDATA% database + device UUID, "Start with Windows"
//   3. reinstall (upgrade)  -> device UUID and data preserved
//   4. silent uninstall     -> program files, shortcuts and startup entry removed,
//                              %APPDATA% (WhatsApp sessions, UUID) kept
//
// Wine limitations handled here (they do not affect real Windows):
//   - Wine's powershell.exe is a stub that returns 0 for everything, which makes
//     the installer think the app is running. It is disabled so the installer
//     uses its tasklist fallback.
//   - Wine maps the Windows Desktop to ~/Desktop and creates Linux menu entries;
//     both are isolated so the test leaves nothing behind.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { projectRoot } from './electron-runner.js';

const SETUP = path.join(projectRoot, 'release', 'WhatsApp-Tally-Connector-Setup.exe');
const APP_NAME = 'WhatsApp Tally Connector';
const INSTALL_DIR_NAME = 'WhatsAppTallyConnector';
const EXE = 'WhatsAppTallyConnector.exe';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const UNINSTALL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';

const results = [];
const check = (name, condition, detail = '') => {
  results.push(Boolean(condition));
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

if (!fs.existsSync(SETUP)) {
  console.error('Installer not found. Run: npm run dist:win');
  process.exit(1);
}

const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'wec-wine-'));
const env = {
  ...process.env,
  WINEPREFIX: prefix,
  WINEDEBUG: '-all',
  WINEDLLOVERRIDES: 'mscoree,mshtml=;powershell.exe=d;winemenubuilder.exe=d',
};
delete env.ELECTRON_RUN_AS_NODE;

const wine = (args, opts = {}) =>
  spawnSync('wine', args, { env, encoding: 'utf8', timeout: opts.timeout ?? 240000, ...opts });
const wineserver = (flag) => spawnSync('wineserver', [flag], { env });

const userDir = path.join(prefix, 'drive_c', 'users', os.userInfo().username);
const installDir = path.join(userDir, 'AppData', 'Local', 'Programs', INSTALL_DIR_NAME);
const appDataDir = path.join(userDir, 'AppData', 'Roaming', APP_NAME);
const desktopLnk = path.join(userDir, 'Desktop', `${APP_NAME}.lnk`);
const startMenuLnk = path.join(userDir, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${APP_NAME}.lnk`);

function regQuery(key) {
  return wine(['reg', 'query', key, '/s']).stdout ?? '';
}

function readDeviceUuid() {
  const db = new DatabaseSync(path.join(appDataDir, 'connector.db'));
  try {
    const row = db.prepare(`SELECT value FROM settings WHERE key = 'device_uuid'`).get();
    return row ? JSON.parse(row.value) : null;
  } finally {
    db.close();
  }
}

function runAppFor(seconds) {
  wine([path.join(installDir, EXE), '--no-sandbox', '--disable-gpu'], { timeout: seconds * 1000, stdio: 'ignore' });
  wineserver('-k');
  wineserver('-w');
}

function install() {
  const r = wine([SETUP, '/S']);
  wineserver('-w');
  return r.status;
}

try {
  console.log(`Wine prefix: ${prefix}`);
  wine(['wineboot', '-i'], { timeout: 180000 });
  wineserver('-w');
  // Keep the Windows Desktop inside the prefix instead of ~/Desktop.
  const desktop = path.join(userDir, 'Desktop');
  fs.rmSync(desktop, { force: true, recursive: false });
  fs.mkdirSync(desktop, { recursive: true });

  // 1. Install
  check('Silent install exits 0', install() === 0);
  check('Program installed per-user', fs.existsSync(path.join(installDir, EXE)), installDir);
  check('Uninstaller present', fs.existsSync(path.join(installDir, `Uninstall ${INSTALL_DIR_NAME}.exe`)));
  check('Desktop shortcut created', fs.existsSync(desktopLnk));
  check('Start Menu shortcut created', fs.existsSync(startMenuLnk));
  const uninstallReg = regQuery(UNINSTALL_KEY);
  check('Registered in Programs & Features', uninstallReg.includes(`DisplayName    REG_SZ    ${APP_NAME}`));
  check('Publisher shown in Programs & Features', uninstallReg.includes('Publisher    REG_SZ    Gseven Computer Business Pvt Ltd'));
  check('Support link in Programs & Features', uninstallReg.includes('HelpLink    REG_SZ    mailto:support@gseven.in'));
  const exeBytes = fs.readFileSync(path.join(installDir, EXE));
  const utf16 = (text) => Buffer.from(text, 'utf16le');
  check(
    'EXE file properties carry company + copyright',
    exeBytes.includes(utf16('Gseven Computer Business Pvt Ltd')) && exeBytes.includes(utf16('Copyright © ')),
  );

  // 2. First run
  runAppFor(40);
  check('App created database in %APPDATA%', fs.existsSync(path.join(appDataDir, 'connector.db')));
  const uuid = readDeviceUuid();
  check('Device UUID generated', /^[0-9a-f-]{36}$/.test(uuid ?? ''), uuid);
  const runReg = regQuery(RUN_KEY);
  check('Start with Windows enabled by default', runReg.includes(APP_NAME) && runReg.includes('--launched-at-login'));

  // 3. Upgrade-style reinstall over the existing installation
  check('Reinstall (upgrade) exits 0', install() === 0);
  check('Device UUID preserved across reinstall', readDeviceUuid() === uuid);

  // 4. Uninstall
  const uninstaller = path.join(installDir, `Uninstall ${INSTALL_DIR_NAME}.exe`);
  const un = wine([uninstaller, '/S', '/currentuser']);
  wineserver('-w');
  // The NSIS uninstaller copies itself to %TEMP% and finishes asynchronously.
  for (let i = 0; i < 30 && fs.existsSync(path.join(installDir, EXE)); i += 1) {
    spawnSync('sleep', ['1']);
  }
  check('Silent uninstall exits 0', un.status === 0);
  check('Program files removed', !fs.existsSync(path.join(installDir, EXE)));
  check('Shortcuts removed', !fs.existsSync(desktopLnk) && !fs.existsSync(startMenuLnk));
  check('Start with Windows entry removed', !regQuery(RUN_KEY).includes(APP_NAME));
  check('Programs & Features entry removed', !regQuery(UNINSTALL_KEY).includes(`DisplayName    REG_SZ    ${APP_NAME}`));
  check('User data (sessions, UUID) kept after uninstall', fs.existsSync(appDataDir) && readDeviceUuid() === uuid);
} finally {
  wineserver('-k');
  fs.rmSync(prefix, { recursive: true, force: true });
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);

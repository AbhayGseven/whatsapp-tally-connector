// Builds release/WhatsApp-Tally-Connector-Setup.exe on Ubuntu using a native
// Wine installation (no Docker). Wine is needed by electron-builder to embed
// the icon, version info and asar integrity hash into the Windows .exe.
//
//   npm run dist:win
//   LICENSE_SERVER_URL=https://erp.example.com LICENSE_PUBLIC_KEY=<key> npm run dist:win
//   UPDATE_URL=https://updates.example.com/wec LICENSE_SERVER_URL=... LICENSE_PUBLIC_KEY=... npm run dist:win
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { build as viteBuild } from 'vite';
import builder from 'electron-builder';
import { projectRoot } from './electron-runner.js';
import { ensureCloudflared } from './fetch-cloudflared.js';
import config from '../electron-builder.config.js';

const { build, Platform, Arch } = builder;

function fail(message) {
  console.error(`\n[build-win] ${message}\n`);
  process.exit(1);
}

function checkWine() {
  if (process.platform === 'win32') return;
  const result = spawnSync('wine', ['--version'], { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    fail(
      'Wine is not installed. Install it with:\n' +
        '  sudo dpkg --add-architecture i386\n' +
        '  sudo apt update\n' +
        '  sudo apt install -y wine wine64 wine32:i386',
    );
  }
  console.log(`[build-win] ${result.stdout.trim()}`);
}

function configureWine() {
  // A dedicated Wine prefix keeps the build independent of ~/.wine.
  process.env.WINEPREFIX ??= path.join(os.homedir(), '.cache', 'whatsapp-tally-connector', 'wine');
  fs.mkdirSync(process.env.WINEPREFIX, { recursive: true });
  process.env.WINEDEBUG ??= '-all';
  // Prevent the first-run Mono/Gecko installer dialogs, which would hang the build.
  process.env.WINEDLLOVERRIDES ??= 'mscoree,mshtml=';
  delete process.env.ELECTRON_RUN_AS_NODE;
}

// npm installs only this computer's native part of @ngrok/ngrok (the WhatsApp API's
// built-in tunnel). The Windows build needs the Windows one: fetch the same version.
function ensureWindowsNgrok() {
  const target = path.join(projectRoot, 'node_modules', '@ngrok', 'ngrok-win32-x64-msvc');
  const version = JSON.parse(fs.readFileSync(path.join(projectRoot, 'node_modules', '@ngrok', 'ngrok', 'package.json'), 'utf8')).version;
  try {
    if (JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')).version === version) return;
  } catch {
    // not there yet
  }
  console.log(`[build-win] Fetching @ngrok/ngrok-win32-x64-msvc@${version} ...`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ngrok-win-'));
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const pack = spawnSync(npm, ['pack', `@ngrok/ngrok-win32-x64-msvc@${version}`, '--silent'], { cwd: tmp, encoding: 'utf8' });
  if (pack.status !== 0) fail(`Could not download the Windows ngrok module:\n${pack.stderr}`);
  const tarball = path.join(tmp, pack.stdout.trim().split('\n').pop());
  const untar = spawnSync('tar', ['-xzf', tarball, '-C', tmp], { encoding: 'utf8' });
  if (untar.status !== 0) fail(`Could not unpack the Windows ngrok module:\n${untar.stderr}`);
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(path.join(tmp, 'package'), target, { recursive: true });
  fs.rmSync(tmp, { recursive: true, force: true });
}

async function main() {
  for (const file of ['build/icon.ico', 'build/installer.nsh']) {
    if (!fs.existsSync(path.join(projectRoot, file))) fail(`Missing ${file}. Run: npm run icons`);
  }

  checkWine();
  configureWine();
  ensureWindowsNgrok();

  await ensureCloudflared('win'); // bundled for customers' own Cloudflare tunnels
  console.log('[build-win] Building renderer...');
  await viteBuild({ root: projectRoot, logLevel: 'warn' });

  console.log(
    `[build-win] Packaging for Windows x64 (auto-update: ${config.publish ? config.publish[0].url : 'disabled'})...`,
  );
  const artifacts = await build({
    projectDir: projectRoot,
    targets: Platform.WINDOWS.createTarget('nsis', Arch.x64),
    config,
    publish: 'never',
  });

  console.log('\n[build-win] Done:');
  for (const file of artifacts) console.log(`  ${path.relative(projectRoot, file)}`);
}

main().catch((error) => fail(error?.stack ?? String(error)));

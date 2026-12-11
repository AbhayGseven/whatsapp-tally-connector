// Shared helper used by the dev/preview/smoke scripts to launch Electron.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Ubuntu 23.10+ restricts unprivileged user namespaces through AppArmor, which
// breaks Chromium's sandbox for an Electron binary inside node_modules unless
// chrome-sandbox is owned by root with the setuid bit. This only affects local
// Linux development; the packaged Windows application keeps the sandbox.
function linuxNeedsNoSandbox() {
  if (process.platform !== 'linux' || process.env.ELECTRON_KEEP_SANDBOX === '1') {
    return false;
  }
  try {
    const restricted =
      fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1';
    const sandboxBinary = path.join(path.dirname(electronPath), 'chrome-sandbox');
    const stat = fs.statSync(sandboxBinary);
    const setuidRoot = stat.uid === 0 && (stat.mode & 0o4000) !== 0;
    return restricted && !setuidRoot;
  } catch {
    return false;
  }
}

export function launchElectron({ env = {}, extraArgs = [] } = {}) {
  const args = ['.', ...extraArgs];
  if (linuxNeedsNoSandbox()) {
    console.warn(
      '[electron] AppArmor blocks the Chromium sandbox for the dev binary; starting with --no-sandbox.\n' +
        '           See README "Linux development sandbox" to enable it permanently.',
    );
    args.push('--no-sandbox');
  }
  // VS Code (itself Electron) exports ELECTRON_RUN_AS_NODE=1 to its terminals
  // and tasks, which would make our binary behave as plain Node.js.
  const childEnv = { ...process.env, ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  return spawn(electronPath, args, {
    cwd: projectRoot,
    stdio: 'inherit',
    env: childEnv,
  });
}

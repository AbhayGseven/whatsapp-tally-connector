// Some npm versions skip dependency lifecycle scripts, which leaves the
// Electron package without its binary. Download it if it is missing.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electronDir = path.join(root, 'node_modules', 'electron');
const pathFile = path.join(electronDir, 'path.txt');

if (!fs.existsSync(electronDir)) {
  process.exit(0);
}

if (!fs.existsSync(pathFile)) {
  console.log('[ensure-electron] Electron binary missing, downloading...');
  const result = spawnSync(process.execPath, [path.join(electronDir, 'install.js')], {
    stdio: 'inherit',
    cwd: electronDir,
  });
  process.exit(result.status ?? 1);
}

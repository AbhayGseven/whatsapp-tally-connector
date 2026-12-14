// Raw machine identifier. Only its hash (crypto.hashMachineId) leaves the PC.
//   Windows: HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid (set when Windows is installed)
//   Linux:   /etc/machine-id
//   macOS:   IOPlatformUUID
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 10_000 }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout)),
    );
  });
}

export async function readMachineId() {
  if (process.platform === 'win32') {
    const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    const out = await run(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64']);
    const match = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{36})/);
    if (match) return match[1];
  } else if (process.platform === 'darwin') {
    const out = await run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
    const match = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
    if (match) return match[1];
  } else {
    for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const id = fs.readFileSync(file, 'utf8').trim();
        if (id) return id;
      } catch {
        // try the next one
      }
    }
  }
  throw new Error('Could not read this computer\'s machine id.');
}

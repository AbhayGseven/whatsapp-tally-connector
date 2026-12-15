// Downloads cloudflared (Cloudflare Tunnel, Apache-2.0) for the WhatsApp API's per-customer
// tunnel and checks it against the pinned SHA-256. The builds bundle it as a resource.
//
//   node scripts/fetch-cloudflared.js linux|win     (the builds call ensureCloudflared)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLOUDFLARED_VERSION = '2026.12.0';
const FILES = {
  win: {
    asset: 'cloudflared-windows-amd64.exe',
    name: 'cloudflared.exe',
    sha256: 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba',
  },
  linux: {
    asset: 'cloudflared-linux-amd64',
    name: 'cloudflared',
    sha256: '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef',
  },
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const vendorDir = (platform) => path.join(root, 'build', 'vendor', 'cloudflared', platform);

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export async function ensureCloudflared(platform) {
  const spec = FILES[platform];
  if (!spec) throw new Error(`No cloudflared for "${platform}".`);
  const dir = vendorDir(platform);
  const target = path.join(dir, spec.name);
  if (fs.existsSync(target) && sha256(target) === spec.sha256) return target;

  const url = `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${spec.asset}`;
  console.log(`[cloudflared] downloading ${spec.asset} ${CLOUDFLARED_VERSION} ...`);
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`cloudflared download failed: HTTP ${response.status} (${url})`);
  const data = Buffer.from(await response.arrayBuffer());
  const digest = crypto.createHash('sha256').update(data).digest('hex');
  if (digest !== spec.sha256) throw new Error(`cloudflared checksum mismatch (got ${digest}); not using it.`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(target, data, { mode: 0o755 });
  return target;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureCloudflared(process.argv[2] ?? (process.platform === 'win32' ? 'win' : 'linux'))
    .then((file) => console.log(`[cloudflared] ready: ${file}`))
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}

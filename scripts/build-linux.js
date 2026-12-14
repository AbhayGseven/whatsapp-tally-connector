// Builds the Ubuntu packages on Ubuntu (no Docker, no Wine):
//   release/whatsapp-tally-connector_<version>_amd64.deb
//   release/WhatsApp-Tally-Connector-<version>.AppImage
//
//   LICENSE_SERVER_URL=https://erp.example.com LICENSE_PUBLIC_KEY=<key> npm run dist:linux
import path from 'node:path';
import { build as viteBuild } from 'vite';
import builder from 'electron-builder';
import { projectRoot } from './electron-runner.js';
import { ensureCloudflared } from './fetch-cloudflared.js';
import config from '../electron-builder.config.js';

const { build, Platform, Arch } = builder;

function fail(message) {
  console.error(`\n[build-linux] ${message}\n`);
  process.exit(1);
}

async function main() {
  if (process.platform !== 'linux') fail('Build the Linux packages on Linux.');
  delete process.env.ELECTRON_RUN_AS_NODE;

  await ensureCloudflared('linux'); // bundled for customers' own Cloudflare tunnels
  console.log('[build-linux] Building renderer...');
  await viteBuild({ root: projectRoot, logLevel: 'warn' });

  console.log('[build-linux] Packaging .deb and AppImage (x64)...');
  const artifacts = await build({
    projectDir: projectRoot,
    targets: Platform.LINUX.createTarget(['deb', 'AppImage'], Arch.x64),
    config: { ...config, publish: null },
    publish: 'never',
  });

  console.log('\n[build-linux] Done:');
  for (const file of artifacts) console.log(`  ${path.relative(projectRoot, file)}`);
}

main().catch((error) => fail(error?.stack ?? String(error)));

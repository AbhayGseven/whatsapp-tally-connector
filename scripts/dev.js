// npm run dev      -> Vite dev server with hot reload + Electron
// npm run preview  -> production renderer build + Electron (no dev server)
// In dev, Electron restarts by itself when a file in electron/ changes.
// .env: DEV_LICENSING=on checks the license with the Firebase project of .env
// (FIREBASE_PROJECT_ID / FIREBASE_API_KEY); off (default) runs without licensing.
import fs from 'node:fs';
import path from 'node:path';
import { createServer, build } from 'vite';
import { launchElectron, projectRoot } from './electron-runner.js';
import { loadEnv } from './env.js';

loadEnv();

const preview = process.argv.includes('--preview');
const RESTART_EXIT_CODE = 75; // electron/main.js asks for a fresh start

async function run() {
  let server = null;
  // Dev uses its own data folder (.dev-data), separate from the installed app.
  // Electron's single-instance lock is tied to that folder, so dev can run while
  // the installed exe is open in the tray, instead of just focusing the old window.
  const env = {
    CONNECTOR_USER_DATA_DIR: process.env.CONNECTOR_USER_DATA_DIR || path.join(projectRoot, '.dev-data'),
  };
  if (process.env.DEV_LICENSING === 'on') {
    env.GWT_FIREBASE_PROJECT_ID = process.env.GWT_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || '';
    env.GWT_FIREBASE_API_KEY = process.env.GWT_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY || '';
    console.log(`[dev] licensing on: Firebase project ${env.GWT_FIREBASE_PROJECT_ID || '(not set in .env)'}`);
  }

  if (preview) {
    await build({ root: projectRoot, logLevel: 'warn' });
  } else {
    // DEV_PORT runs a second dev copy next to one already using 5173.
    const port = Number(process.env.DEV_PORT) || undefined;
    server = await createServer({ root: projectRoot, ...(port ? { server: { port } } : {}) });
    await server.listen();
    server.printUrls();
    env.VITE_DEV_SERVER_URL = server.resolvedUrls.local[0];
  }

  // Anything after `--` is passed to Electron, e.g. npm run dev -- --remote-debugging-port=9222
  const extraArgs = process.argv.slice(2).filter((arg) => arg !== '--preview');

  const shutdown = async (code) => {
    if (server) await server.close();
    process.exit(code ?? 0);
  };

  let child = null;
  let restarting = false;
  const start = () => {
    child = launchElectron({ env, extraArgs });
    child.on('exit', (code) => {
      // 75: the app asks for a fresh start (e.g. license activated again after a lock).
      if (restarting || code === RESTART_EXIT_CODE) {
        restarting = false;
        if (code === RESTART_EXIT_CODE) console.log('[dev] the app asked for a restart');
        start();
      } else {
        shutdown(code);
      }
    });
  };
  start();

  // Vite hot-reloads the page, but the Electron main process (electron/*.js)
  // only loads its code at start. Restart it when that code changes, so the
  // window never runs new page code against old main-process code.
  if (!preview) {
    let timer = null;
    fs.watch(path.join(projectRoot, 'electron'), { recursive: true }, (_event, file) => {
      if (!file || !/\.(c?js|mjs)$/.test(file)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (restarting || !child) return;
        console.log(`\n[dev] electron/${file.replace(/\\/g, '/')} changed - restarting Electron...`);
        restarting = true;
        child.kill();
      }, 300);
    });
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      restarting = false;
      child?.kill(signal);
    });
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});

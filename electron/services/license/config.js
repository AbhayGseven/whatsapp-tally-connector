// Which Firebase project holds the licenses (Firestore: serials/<Tally serial>).
//
// Packaged builds: baked into the app's package.json ("gwtLicense") by
// electron-builder (FIREBASE_PROJECT_ID / FIREBASE_API_KEY at build time). It sits
// inside app.asar, which the asar integrity fuse protects, and environment variables
// are never read, so a customer cannot point the app at another project.
//
// Development (unpackaged): GWT_FIREBASE_PROJECT_ID / GWT_FIREBASE_API_KEY override it.
// With neither set, licensing is off ("dev" state) so the app can be worked on.
import fs from 'node:fs';
import path from 'node:path';

const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const API_KEY = /^[A-Za-z0-9_-]{20,60}$/;

export function resolveLicenseConfig({ meta, env = {}, isPackaged }) {
  let projectId = meta?.projectId ?? null;
  let apiKey = meta?.apiKey ?? null;
  if (!isPackaged) {
    projectId = env.GWT_FIREBASE_PROJECT_ID || projectId;
    apiKey = env.GWT_FIREBASE_API_KEY || apiKey;
  }
  const configured = typeof projectId === 'string' && PROJECT.test(projectId) && (apiKey === null || (typeof apiKey === 'string' && API_KEY.test(apiKey)));
  return {
    configured,
    projectId: configured ? projectId : null,
    apiKey: configured ? apiKey : null,
    // A packaged app with extra trusted certificates could be shown a fake license server.
    untrustedCertificates: Boolean(isPackaged && env.NODE_EXTRA_CA_CERTS),
    // Only an unpackaged app without any license settings runs unlicensed.
    devBypass: !isPackaged && !projectId,
  };
}

export function loadLicenseConfig(app) {
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')).gwtLicense ?? null;
  } catch {
    meta = null;
  }
  return resolveLicenseConfig({ meta, env: process.env, isPackaged: app.isPackaged });
}

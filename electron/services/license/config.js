// Where the license server is and which public key signs its licenses.
//
// Packaged builds: baked into the app's package.json ("gwtLicense") by
// electron-builder from LICENSE_SERVER_URL / LICENSE_PUBLIC_KEY at build time.
// The package.json sits inside app.asar, which the asar integrity fuse protects,
// and environment variables are never read, so a customer cannot point the app
// at another server.
//
// Development (unpackaged): GWT_LICENSE_SERVER_URL / GWT_LICENSE_PUBLIC_KEY
// override it. With neither set, licensing is off ("dev" state) so the app can
// be worked on without a license server.
import fs from 'node:fs';
import path from 'node:path';
import { isValidPublicKey } from './crypto.js';

// http is allowed in development, and always for a server on this same computer
// (localhost / 127.0.0.1): that traffic never leaves the PC.
export function isValidServerUrl(url, { allowHttp = false } = {}) {
  try {
    const u = new URL(url);
    if (u.username || u.password || u.search || u.hash) return false;
    const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    return u.protocol === 'https:' || (u.protocol === 'http:' && (allowHttp || loopback));
  } catch {
    return false;
  }
}

export function resolveLicenseConfig({ meta, env = {}, isPackaged }) {
  let serverUrl = meta?.serverUrl ?? null;
  let publicKey = meta?.publicKey ?? null;
  if (!isPackaged) {
    serverUrl = env.GWT_LICENSE_SERVER_URL || serverUrl;
    publicKey = env.GWT_LICENSE_PUBLIC_KEY || publicKey;
  }
  const configured =
    isValidServerUrl(serverUrl, { allowHttp: !isPackaged }) && isValidPublicKey(publicKey);
  return {
    configured,
    serverUrl: configured ? String(serverUrl).replace(/\/+$/, '') : null,
    publicKey: configured ? publicKey : null,
    // Only an unpackaged app without any license settings runs unlicensed.
    devBypass: !isPackaged && !serverUrl && !publicKey,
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

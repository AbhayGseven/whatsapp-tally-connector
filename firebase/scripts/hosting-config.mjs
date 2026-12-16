// Writes hosting/firebase-config.js (the admin page's Firebase config and admin e-mail)
// from the project's .env. Runs by itself before "firebase deploy" (firebase.json
// predeploy); the file is not committed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv, requireEnv } from '../../scripts/env.js';

loadEnv();
const config = {
  apiKey: requireEnv('FIREBASE_API_KEY'),
  authDomain: requireEnv('FIREBASE_AUTH_DOMAIN'),
  projectId: requireEnv('FIREBASE_PROJECT_ID'),
  storageBucket: requireEnv('FIREBASE_STORAGE_BUCKET'),
  messagingSenderId: requireEnv('FIREBASE_MESSAGING_SENDER_ID'),
  appId: requireEnv('FIREBASE_APP_ID'),
};
const admin = requireEnv('ADMIN_EMAIL', 'the Google account of the admin page (also in firestore.rules)');
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hosting', 'firebase-config.js');
fs.writeFileSync(
  file,
  `// Made from .env by firebase/scripts/hosting-config.mjs - do not edit, not committed.\n` +
    `export const FIREBASE_CONFIG = ${JSON.stringify(config, null, 2)};\n` +
    `export const ADMIN_EMAIL = ${JSON.stringify(admin)}; // must match firestore.rules\n`,
);
console.log(`hosting-config: wrote ${path.relative(process.cwd(), file)} for project ${config.projectId}`);

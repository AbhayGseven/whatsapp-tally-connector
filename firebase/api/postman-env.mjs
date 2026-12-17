// Makes a Postman environment from the project's .env: firebase/api/local.postman_environment.json
// (project_id, api_key, email, password - the password as a secret). Import it in Postman
// next to the collection and choose it top right. It is never committed (.gitignore).
//   node firebase/api/postman-env.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv, requireEnv } from '../../scripts/env.js';

loadEnv();
const values = [
  ['project_id', requireEnv('FIREBASE_PROJECT_ID'), 'default'],
  ['api_key', requireEnv('FIREBASE_API_KEY'), 'default'],
  ['email', requireEnv('SERIAL_API_EMAIL'), 'default'],
  ['password', requireEnv('SERIAL_API_PASSWORD'), 'secret'],
  // your own access token (the first in LICENCE_API_TOKENS) for Create / Update / Delete
  ['access_token', (process.env.LICENCE_API_TOKENS || '').split(',')[0].split(':').slice(1).join(':'), 'secret'],
];
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'local.postman_environment.json');
const env = {
  id: 'gwt-serial-api-local',
  name: `Serial API (${values[0][1]}, from .env)`,
  values: values.map(([key, value, type]) => ({ key, value, type, enabled: true })),
  _postman_variable_scope: 'environment',
};
fs.writeFileSync(file, JSON.stringify(env, null, 2), { mode: 0o600 });
console.log(`wrote ${file}`);

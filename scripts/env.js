// Loads the project's .env (settings and secrets, never committed; see .env.example) into
// process.env. Values already set in the environment win. No .env: nothing happens.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ENV_FILE = path.join(PROJECT_ROOT, '.env');

export function loadEnv(file = ENV_FILE) {
  if (!fs.existsSync(file)) return false;
  const before = { ...process.env };
  process.loadEnvFile(file);
  Object.assign(process.env, before); // the real environment wins over .env
  return true;
}

// A required setting, or a clear error that says where to put it.
export function requireEnv(name, hint = '') {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. Add it to .env (see .env.example)${hint ? `: ${hint}` : ''}.`);
  return value;
}

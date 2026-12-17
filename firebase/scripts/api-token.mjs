// Your own access tokens for Create / Update / Delete from outside software.
// The tokens stay in the project's .env (LICENCE_API_TOKENS = "label:token,label:token");
// firestore.rules gets only their SHA-256 (tokenHashes()).
//   node firebase/scripts/api-token.mjs new <label>      e.g. postman, erp - one per software
//   node firebase/scripts/api-token.mjs list
//   node firebase/scripts/api-token.mjs remove <label>
// Then publish the rules: cd firebase && firebase deploy --only firestore:rules
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV_FILE } from '../../scripts/env.js';

const RULES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'firestore.rules');
const [cmd, label] = process.argv.slice(2);
const envText = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
const line = envText.match(/^LICENCE_API_TOKENS=(.*)$/m);
const tokens = String(line?.[1] ?? '').split(',').map((t) => t.trim()).filter(Boolean).map((t) => {
  const i = t.indexOf(':');
  return { label: t.slice(0, i), token: t.slice(i + 1) };
});
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');

function save(list) {
  const value = `LICENCE_API_TOKENS=${list.map((t) => `${t.label}:${t.token}`).join(',')}`;
  const next = line ? envText.replace(/^LICENCE_API_TOKENS=.*$/m, value)
    : `${envText.trimEnd()}\n\n# Your own access tokens (Create / Update / Delete from outside software): label:token,...\n${value}\n`;
  fs.writeFileSync(ENV_FILE, next, { mode: 0o600 });
  const rules = fs.readFileSync(RULES, 'utf8');
  const hashes = list.map((t) => `'${hash(t.token)}'`).join(', ');
  if (!/return \[[^\]]*\]; \/\/ TOKEN-HASHES/.test(rules)) throw new Error('TOKEN-HASHES line not found in firestore.rules');
  fs.writeFileSync(RULES, rules.replace(/return \[[^\]]*\]; \/\/ TOKEN-HASHES/, `return [${hashes}]; // TOKEN-HASHES`));
}

if (cmd === 'new') {
  if (!/^[a-z0-9_-]{1,30}$/i.test(label ?? '')) throw new Error('Give a label: letters, digits, - or _ (e.g. postman).');
  if (tokens.some((t) => t.label === label)) throw new Error(`A token "${label}" exists. Remove it first.`);
  const token = `gwt_${crypto.randomBytes(30).toString('base64url')}`;
  save([...tokens, { label, token }]);
  console.log(`token "${label}" saved in .env (LICENCE_API_TOKENS), starts with ${token.slice(0, 10)}...`);
  console.log('now publish: cd firebase && firebase deploy --only firestore:rules');
} else if (cmd === 'remove') {
  if (!tokens.some((t) => t.label === label)) throw new Error(`No token "${label}".`);
  save(tokens.filter((t) => t.label !== label));
  console.log(`token "${label}" removed - now publish: cd firebase && firebase deploy --only firestore:rules`);
} else {
  for (const t of tokens) console.log(`${t.label.padEnd(16)} ${t.token.slice(0, 10)}...`);
  if (!tokens.length) console.log('no tokens: node firebase/scripts/api-token.mjs new postman');
}

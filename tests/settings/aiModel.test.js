// Settings page: AI model name per company (default gpt-6) next to the OpenAI API key.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { CompanySettingsService, DEFAULT_AI_MODEL } from '../../electron/services/companySettingsService.js';

const KEY = 'sk-test_abcdefghijklmnopqrstuvwxyz1234';
const calls = [];
let reply = () => ({ status: 200, body: {} });
const fetchStub = async (url, init) => {
  calls.push({ url, init });
  const { status, body } = reply(url, init);
  return { ok: status < 400, status, json: async () => body };
};
const svc = new CompanySettingsService();

before(() => {
  openTempDb();
  addCompany('c1', 'Test');
  addCompany('c2', 'Other');
  svc.init({ encrypt: async (s) => Buffer.from(s).toString('base64'), decrypt: async (b) => Buffer.from(b, 'base64').toString(), fetch: fetchStub });
});

test('default model is gpt-6 until one is saved', async () => {
  assert.equal(DEFAULT_AI_MODEL, 'gpt-6');
  const info = await svc.get('c1');
  assert.deepEqual({ name: info.model.name, isDefault: info.model.isDefault }, { name: 'gpt-6', isDefault: true });
  assert.equal(svc.getModel('c1'), 'gpt-6');
});

test('a saved model is per company; empty or the default name goes back to default', async () => {
  const info = await svc.setModel('c1', '  gpt-5-mini ');
  assert.equal(info.model.name, 'gpt-5-mini');
  assert.equal(info.model.isDefault, false);
  assert.equal(svc.getModel('c2'), 'gpt-6', 'other company unchanged');
  assert.equal((await svc.setModel('c1', '')).model.isDefault, true);
  await svc.setModel('c1', 'gpt-5-mini');
  assert.equal((await svc.setModel('c1', 'gpt-6')).model.isDefault, true);
});

test('invalid model names are refused', async () => {
  await assert.rejects(svc.setModel('c1', 'gpt 6.1'), /valid model name/);
  await assert.rejects(svc.setModel('c1', '../x'), /valid model name/);
});

test('testModel asks OpenAI for the model with the key; 404 = unknown model', async () => {
  await assert.rejects(svc.testModel('c1', 'gpt-6', null), /Save an OpenAI API key/);
  await svc.setApiKey('c1', KEY);
  calls.length = 0;
  assert.deepEqual(await svc.testModel('c1', '', null), { ok: true, model: 'gpt-6' });
  assert.match(calls[0].url, /\/v1\/models\/gpt-6$/);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  reply = () => ({ status: 404, body: {} });
  await assert.rejects(svc.testModel('c1', 'gpt-nope', null), /no model "gpt-nope"/);
  reply = () => ({ status: 200, body: {} });
});

test('chat uses the company model unless a model is passed', async () => {
  await svc.setModel('c1', 'gpt-5-mini');
  reply = () => ({ status: 200, body: { choices: [{ message: { content: 'hi' } }] } });
  calls.length = 0;
  assert.equal(await svc.chat('c1', [{ role: 'user', content: 'x' }]), 'hi');
  assert.equal(JSON.parse(calls[0].init.body).model, 'gpt-5-mini');
  await svc.chat('c1', [{ role: 'user', content: 'x' }], { model: 'other-model' });
  assert.equal(JSON.parse(calls[1].init.body).model, 'other-model');
});

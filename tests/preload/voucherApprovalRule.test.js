// The preload bridge passes only known fields: the rule's Min amount must get through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { createRequire } from 'node:module';

test('Voucher Approval saveRule sends Min and Max amount to the app', async () => {
  const calls = [];
  let api = null;
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (_name, value) => (api = value) },
    ipcRenderer: { invoke: async (channel, payload) => (calls.push({ channel, payload }), { ok: true, data: [] }), on() {}, removeListener() {} },
  };
  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'electron' ? fakeElectron : realLoad.call(this, request, ...rest);
  };
  try {
    createRequire(import.meta.url)('../../electron/preload.cjs');
  } finally {
    Module._load = realLoad;
  }
  const va = Object.values(api).find((v) => v && typeof v.saveRule === 'function');
  await va.saveRule('c1', { voucherType: 'Sales Order', minAmount: '100', amountLimit: '10000', approverType: 'number', approverValue: '9876543210' });
  const { rule } = calls.at(-1).payload;
  assert.equal(calls.at(-1).channel, 'va:save-rule');
  assert.equal(rule.minAmount, '100');
  assert.equal(rule.amountLimit, '10000');
});

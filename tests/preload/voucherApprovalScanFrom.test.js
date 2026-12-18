// Add-on: the preload bridge sends the "Scanned up to AlterID" edit to the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { createRequire } from 'node:module';

test('Voucher Approval setScanFrom sends company, voucher type and AlterID', async () => {
  const calls = [];
  let api = null;
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (_name, value) => (api = value) },
    ipcRenderer: { invoke: async (channel, payload) => (calls.push({ channel, payload }), { ok: true, data: {} }), on() {}, removeListener() {} },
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
  const va = Object.values(api).find((v) => v && typeof v.setScanFrom === 'function');
  await va.setScanFrom('c1', 'Sales', 120);
  assert.equal(calls.at(-1).channel, 'va:set-scan-from');
  assert.deepEqual(calls.at(-1).payload, { companyId: 'c1', voucherType: 'Sales', alterId: 120 });
});

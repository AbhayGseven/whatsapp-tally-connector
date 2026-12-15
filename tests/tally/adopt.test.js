// License page: a Tally address that answered with its serial is saved, replacing an older one.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb } from '../helpers/tempDb.js';
import { TallyService } from '../../electron/services/tallyService.js';

const tally = new TallyService({ client: {} });
before(() => openTempDb());

test('the address that answered becomes the saved one, also replacing an old ngrok address', () => {
  assert.equal(tally.getConfig(), null);
  tally.adoptConfig({ host: 'old-1234.ngrok-free.app', port: 443, secure: true });
  assert.deepEqual(tally.getConfig(), { host: 'old-1234.ngrok-free.app', port: 443, secure: true });
  tally.adoptConfig({ host: 'new-5678.ngrok-free.app', port: 443, secure: true });
  assert.deepEqual(tally.getConfig(), { host: 'new-5678.ngrok-free.app', port: 443, secure: true });
  tally.adoptConfig({ host: '192.168.1.10', port: 9000 });
  assert.deepEqual(tally.getConfig(), { host: '192.168.1.10', port: 9000 });
});

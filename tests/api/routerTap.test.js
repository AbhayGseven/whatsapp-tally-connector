// Message router: a tap sees every message (with an attachment summary) and never
// takes it away from the features' handlers.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb } from '../helpers/tempDb.js';
import { MessageRouter, mediaSummary } from '../../electron/services/messageRouter.js';

before(() => openTempDb()); // the router looks up the number's company

test('tap sees every message, handlers still get it', async () => {
  const router = new MessageRouter();
  const tapped = [];
  const handled = [];
  router.tap((msg) => tapped.push(msg));
  router.tap(() => {
    throw new Error('a broken tap is ignored');
  });
  router.register('feature', (msg) => {
    handled.push(msg.messageId);
    return true;
  });
  await router.dispatch({
    accountId: 'acc1',
    socket: null,
    upsert: {
      type: 'notify',
      messages: [
        { key: { id: 'M1', remoteJid: '919876543210@s.whatsapp.net' }, message: { conversation: 'Hi' }, pushName: 'Ravi' },
        { key: { id: 'M2', remoteJid: '919876543210@s.whatsapp.net' }, message: { documentMessage: { mimetype: 'application/pdf', fileName: 'po.pdf', caption: 'PO 7' } } },
        { key: { id: 'M3', remoteJid: '919876543210@s.whatsapp.net', fromMe: true }, message: { conversation: 'own' } },
      ],
    },
  });
  assert.deepEqual(tapped.map((m) => m.messageId), ['M1', 'M2'], 'own messages are not taps');
  assert.deepEqual(handled, ['M1', 'M2']);
  assert.equal(tapped[0].senderNumber, '919876543210');
  assert.deepEqual(tapped[1].media, { type: 'document', mimetype: 'application/pdf', filename: 'po.pdf', caption: 'PO 7' });
  assert.equal(tapped[1].text, 'PO 7');
});

test('media summary', () => {
  assert.equal(mediaSummary({ conversation: 'x' }), null);
  assert.equal(mediaSummary({ imageMessage: { mimetype: 'image/jpeg' } }).type, 'image');
  assert.deepEqual(mediaSummary({ locationMessage: { degreesLatitude: 12.9, degreesLongitude: 77.6 } }), { type: 'location', latitude: 12.9, longitude: 77.6 });
});

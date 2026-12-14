// Cloud API attachments: safe URL downloads and the right WhatsApp message per file type.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaError, downloadMedia, isPrivateAddress, mediaMessage } from '../../electron/services/api/media.js';

const publicLookup = async () => [{ address: '93.184.216.34' }];
const reply = (status, body = '', headers = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: (h) => headers[h.toLowerCase()] ?? null },
  body: (async function* () {
    if (body) yield Buffer.from(body);
  })(),
});

test('private and local addresses are refused', () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.10', '172.20.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:192.168.1.1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('downloads a public URL with its content type', async () => {
  const file = await downloadMedia('https://example.com/a.pdf', {
    lookup: publicLookup,
    fetch: async () => reply(200, '%PDF', { 'content-type': 'application/pdf; charset=binary' }),
  });
  assert.equal(file.buffer.toString(), '%PDF');
  assert.equal(file.contentType, 'application/pdf');
});

test('refuses private hosts, also behind a redirect, and wrong schemes', async () => {
  await assert.rejects(downloadMedia('http://192.168.1.10/x', { lookup: publicLookup, fetch: async () => reply(200, 'x') }), MediaError);
  await assert.rejects(
    downloadMedia('https://tally.local/x', { lookup: async () => [{ address: '192.168.1.5' }], fetch: async () => reply(200) }),
    /private network/,
  );
  let calls = 0;
  await assert.rejects(
    downloadMedia('https://example.com/x', {
      lookup: async (host) => [{ address: host === 'example.com' ? '93.184.216.34' : '10.0.0.1' }],
      fetch: async () => (calls++ === 0 ? reply(302, '', { location: 'http://internal.example/secret' }) : reply(200, 'secret')),
    }),
    /private network/,
  );
  await assert.rejects(downloadMedia('file:///etc/passwd', { lookup: publicLookup }), MediaError);
});

test('too big: by header or while reading', async () => {
  await assert.rejects(
    downloadMedia('https://example.com/big', { lookup: publicLookup, maxBytes: 3, fetch: async () => reply(200, 'x', { 'content-length': '10' }) }),
    /larger than/,
  );
  await assert.rejects(
    downloadMedia('https://example.com/big', { lookup: publicLookup, maxBytes: 3, fetch: async () => reply(200, 'abcdef') }),
    /larger than/,
  );
});

test('message type per file', () => {
  const b = Buffer.from('x');
  assert.deepEqual(Object.keys(mediaMessage(b, { mimetype: 'image/jpeg', caption: 'Hi' })).sort(), ['caption', 'image', 'mimetype']);
  assert.ok(mediaMessage(b, { mimetype: 'video/mp4' }).video);
  assert.ok(mediaMessage(b, { mimetype: 'audio/ogg' }).audio);
  assert.equal(mediaMessage(b, { mimetype: 'audio/ogg', caption: 'x' }).caption, undefined);
  const doc = mediaMessage(b, { mimetype: 'application/pdf', filename: 'inv.pdf', caption: 'Invoice' });
  assert.deepEqual([doc.fileName, doc.caption, doc.mimetype], ['inv.pdf', 'Invoice', 'application/pdf']);
  assert.ok(mediaMessage(b, { mimetype: 'image/svg+xml', filename: 'a.svg' }).document, 'svg goes as a document');
});

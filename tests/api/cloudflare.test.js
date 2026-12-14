// Each connector's own Cloudflare Tunnel: cloudflared run with the customer's token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { CloudflareTunnel, isTunnelToken, normalizeHostname } from '../../electron/services/api/cloudflare.js';

const TOKEN = Buffer.from(JSON.stringify({ a: 'account', t: 'tunnel-id', s: 'secret' })).toString('base64');
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

function fakeCloudflared() {
  const runs = [];
  const spawn = (binary, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: false });
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit('exit', 0));
    };
    child.log = (line) => child.stderr.write(`${line}\n`);
    runs.push({ binary, args, env: options.env, child });
    return child;
  };
  return { runs, spawn };
}

const health = (ok = true) => async () => ({
  ok,
  status: ok ? 200 : 502,
  json: async () => (ok ? { ok: true, service: 'whatsapp-tally-connector' } : {}),
});

test('token is passed in the environment, never on the command line; online once the hostname reaches the API', async () => {
  const cf = fakeCloudflared();
  const tunnel = new CloudflareTunnel({ binary: () => '/opt/cloudflared', spawn: cf.spawn, fetch: health(true) });
  const st = await tunnel.start({ token: TOKEN, hostname: 'wa.example.com' });
  assert.deepEqual([st.state, st.url], ['starting', 'https://wa.example.com']);
  const [run] = cf.runs;
  assert.deepEqual(run.args, ['tunnel', '--no-autoupdate', 'run']);
  assert.ok(!run.args.join(' ').includes(TOKEN), 'not visible in the process list');
  assert.equal(run.env.TUNNEL_TOKEN, TOKEN);
  run.child.log('2026-12-14T10:00:00Z INF Registered tunnel connection connIndex=0');
  await tick();
  assert.equal(tunnel.status().state, 'online');
  await tunnel.stop();
  assert.equal(run.child.killed, true);
  assert.equal(tunnel.status().state, 'off');
});

test('connected but the hostname does not reach the API: says how to route it', async () => {
  const cf = fakeCloudflared();
  const tunnel = new CloudflareTunnel({ binary: () => '/opt/cloudflared', spawn: cf.spawn, fetch: health(false) });
  await tunnel.start({ token: TOKEN, hostname: 'https://wa.example.com' });
  cf.runs[0].child.log('INF Registered tunnel connection');
  await tick();
  const st = tunnel.status();
  assert.equal(st.state, 'no_route');
  assert.match(st.error, /wa\.example\.com.*http:\/\/localhost/);
  await tunnel.stop();
});

test('a refused token is explained, and cloudflared is restarted', async () => {
  const cf = fakeCloudflared();
  const tunnel = new CloudflareTunnel({ binary: () => '/opt/cloudflared', spawn: cf.spawn, fetch: health(true) });
  await tunnel.start({ token: TOKEN, hostname: 'wa.example.com' });
  cf.runs[0].child.log('ERR Register tunnel error from server side error="Unauthorized: Invalid tunnel secret"');
  await tick();
  cf.runs[0].child.emit('exit', 1);
  const st = tunnel.status();
  assert.equal(st.state, 'error');
  assert.match(st.error, /refused the tunnel token/);
  assert.match(st.error, /Trying again in 5 s/);
  await tunnel.stop(); // no restart after stop
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(cf.runs.length, 1);
});

test('missing token, hostname or cloudflared', async () => {
  const cf = fakeCloudflared();
  const tunnel = new CloudflareTunnel({ binary: () => '/opt/cloudflared', spawn: cf.spawn, fetch: health(true) });
  assert.equal((await tunnel.start({ token: null, hostname: 'wa.example.com' })).state, 'needs_token');
  assert.equal((await tunnel.start({ token: 'not-a-token', hostname: 'wa.example.com' })).state, 'error');
  assert.equal((await tunnel.start({ token: TOKEN, hostname: '' })).state, 'needs_url');
  const noBinary = new CloudflareTunnel({ binary: () => null, spawn: cf.spawn });
  assert.match((await noBinary.start({ token: TOKEN, hostname: 'wa.example.com' })).error, /cloudflared is missing/);
  assert.equal(cf.runs.length, 0);
});

test('token and hostname checks', () => {
  assert.equal(isTunnelToken(TOKEN), true);
  assert.equal(isTunnelToken('eyJ0aGlzIjoibm90In0='), false);
  assert.equal(isTunnelToken('garbage'), false);
  assert.equal(normalizeHostname('wa.example.com'), 'https://wa.example.com');
  assert.equal(normalizeHostname('https://wa.example.com/v1/'), 'https://wa.example.com');
  assert.equal(normalizeHostname(''), '');
  assert.equal(normalizeHostname('http://wa.example.com'), null, 'Cloudflare hostnames are https');
  assert.equal(normalizeHostname('https://wa.example.com/other'), null);
  assert.equal(normalizeHostname('localhost'), null);
});

test('the real refusal (cloudflared keeps running): shown at once', async () => {
  const cf = fakeCloudflared();
  const tunnel = new CloudflareTunnel({ binary: () => '/opt/cloudflared', spawn: cf.spawn, fetch: health(true) });
  await tunnel.start({ token: TOKEN, hostname: 'wa.example.com' });
  cf.runs[0].child.log('2026-12-14T06:51:13Z ERR Register tunnel error from server side error="Failed to get tunnel" connIndex=0 event=0 ip=198.41.192.7');
  await tick();
  assert.equal(tunnel.status().state, 'error');
  assert.match(tunnel.status().error, /refused the tunnel token/);
  // the token fixed in the dashboard: cloudflared connects on its own retry
  cf.runs[0].child.log('INF Registered tunnel connection connIndex=0');
  await tick();
  assert.equal(tunnel.status().state, 'online');
  await tunnel.stop();
});

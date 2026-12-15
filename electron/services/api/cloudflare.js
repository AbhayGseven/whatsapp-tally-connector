// Cloudflare Tunnel for the WhatsApp API, one per connector installation: each customer
// creates a tunnel in their own Cloudflare account (Zero Trust > Networks > Tunnels),
// routes their own hostname to http://localhost:<API port>, and pastes the tunnel token
// and that hostname on the WhatsApp API page. The token is stored encrypted on that PC.
//
// The app runs the bundled cloudflared ("tunnel run") with the token in its environment
// (TUNNEL_TOKEN), never on the command line, so other programs cannot read it from the
// process list. It restarts cloudflared when it stops, and checks that the hostname really
// reaches the API.
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const RESTART_MIN_MS = 5_000;
const RESTART_MAX_MS = 60_000;
const CHECK_TIMEOUT_MS = 10_000;

// A Cloudflare tunnel token is base64 of {"a": account, "t": tunnel id, "s": secret}.
export function isTunnelToken(token) {
  try {
    const value = JSON.parse(Buffer.from(String(token).trim(), 'base64').toString('utf8'));
    return Boolean(value?.a && value?.t && value?.s);
  } catch {
    return false;
  }
}

// https://wa.example.com (a scheme-less host gets https://).
export function normalizeHostname(value) {
  const raw = String(value ?? '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  if (!raw) return '';
  const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || !u.hostname.includes('.')) return null;
    return `https://${u.host}`;
  } catch {
    return null;
  }
}

// The bundled binary: resources/cloudflared/ in the installed app, build/vendor/ in development.
export function cloudflaredPath({ isPackaged, resourcesPath, appPath, platform = process.platform } = {}) {
  const name = platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const candidates = isPackaged
    ? [path.join(resourcesPath, 'cloudflared', name)]
    : [path.join(appPath, 'build', 'vendor', 'cloudflared', platform === 'win32' ? 'win' : 'linux', name)];
  return candidates.find((file) => fs.existsSync(file)) ?? null;
}

export class CloudflareTunnel extends EventEmitter {
  #child = null;
  #stopped = true;
  #restartTimer = null;
  #failures = 0;
  #options = null;
  #status = { state: 'off', url: null, error: null };
  #deps;

  // deps: { binary: () => path | null, spawn?, fetch? }
  constructor(deps) {
    super();
    this.#deps = { spawn: nodeSpawn, fetch: globalThis.fetch, ...deps };
  }

  status() {
    return { ...this.#status };
  }

  #set(patch) {
    this.#status = { ...this.#status, ...patch };
    this.emit('change', this.status());
  }

  // { token, hostname } -> starts (or restarts) the tunnel.
  async start({ token, hostname }) {
    await this.stop();
    const refuse = (state, error = null) => {
      this.#set({ state, url: null, error });
      return this.status();
    };
    if (!token) return refuse('needs_token');
    if (!isTunnelToken(token)) return refuse('error', 'The Cloudflare tunnel token is not valid. Copy it again from the Cloudflare dashboard.');
    const url = normalizeHostname(hostname);
    if (!url) return refuse('needs_url');
    const binary = this.#deps.binary();
    if (!binary) return refuse('error', 'cloudflared is missing from this installation. Reinstall the connector.');
    this.#options = { token, url, binary };
    this.#stopped = false;
    this.#failures = 0;
    this.#launch();
    return this.status();
  }

  #launch() {
    const { token, url, binary } = this.#options;
    this.#set({ state: 'starting', url, error: null });
    const child = this.#deps.spawn(binary, ['tunnel', '--no-autoupdate', 'run'], {
      env: { ...process.env, TUNNEL_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.#child = child;
    let lastProblem = null;
    const onLine = (line) => {
      if (/Registered tunnel connection/i.test(line)) {
        this.#failures = 0;
        if (this.#status.state !== 'online') this.#checkRoute();
      } else if (/unauthorized|invalid tunnel secret|failed to get tunnel|token.*(invalid|not valid)|failed to unmarshal/i.test(line)) {
        // cloudflared keeps retrying by itself: say so now, do not wait for it to exit
        lastProblem = 'Cloudflare refused the tunnel token (tunnel not found or deleted). Copy the token again from the Cloudflare dashboard.';
        this.#set({ state: 'error', error: lastProblem });
      } else if (/\bERR\b/.test(line)) {
        lastProblem = line.replace(/^.*\bERR\b\s*/, '').slice(0, 200);
        if (this.#status.state === 'starting') this.#set({ state: 'error', error: lastProblem });
      }
    };
    for (const stream of [child.stdout, child.stderr]) {
      let buffer = '';
      stream?.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        lines.forEach(onLine);
      });
    }
    child.on('error', (error) => {
      lastProblem = `cloudflared could not start: ${error.message}`;
    });
    child.on('exit', () => {
      if (this.#child !== child) return;
      this.#child = null;
      if (this.#stopped) return;
      this.#failures += 1;
      const delay = Math.min(RESTART_MAX_MS, RESTART_MIN_MS * 2 ** (this.#failures - 1));
      this.#set({ state: 'error', error: `${lastProblem ?? 'cloudflared stopped.'} Trying again in ${Math.round(delay / 1000)} s.` });
      this.#restartTimer = setTimeout(() => this.#launch(), delay);
      this.#restartTimer.unref?.();
    });
  }

  // Connected to Cloudflare; does the hostname really reach this API?
  async #checkRoute() {
    const { url } = this.#options ?? {};
    if (!url) return;
    try {
      const response = await this.#deps.fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
      const body = await response.json().catch(() => null);
      if (response.ok && body?.service === 'whatsapp-tally-connector') {
        this.#set({ state: 'online', error: null });
        return;
      }
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (this.#stopped) return;
      this.#set({
        state: 'no_route',
        error: `Connected to Cloudflare, but ${url} does not reach the API (${error?.message ?? error}). In the Cloudflare dashboard, give the tunnel the public hostname ${new URL(url).host} with service http://localhost and this API's port.`,
      });
    }
  }

  async stop() {
    this.#stopped = true;
    clearTimeout(this.#restartTimer);
    const child = this.#child;
    this.#child = null;
    if (child) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 5_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill();
      });
    }
    if (this.#status.state !== 'off') this.#set({ state: 'off', url: null, error: null });
  }
}

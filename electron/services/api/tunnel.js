// Public access to the WhatsApp API from the internet (the PC itself is behind the
// office router):
//   cloudflare  the customer's own Cloudflare Tunnel (their account, their hostname): the
//           app runs the bundled cloudflared with their tunnel token (cloudflare.js).
//   ngrok   the app opens an ngrok tunnel itself (@ngrok/ngrok, in-process: nothing to
//           install). Needs the customer's ngrok authtoken; a reserved domain keeps the
//           address the same after every restart.
//   custom  the customer runs their own tunnel (Cloudflare Tunnel, port forwarding ...);
//           the app only shows that address.
//   off     only this PC (and the office network, if allowed) can call the API.
import { EventEmitter } from 'node:events';

export class Tunnel extends EventEmitter {
  #listener = null;
  #status = { mode: 'off', state: 'off', url: null, error: null };
  #load;
  #cloudflare;

  // load: () => the @ngrok/ngrok module (tests pass a fake one)
  // cloudflare: a CloudflareTunnel (null: that mode is not available)
  constructor({ load = () => import('@ngrok/ngrok'), cloudflare = null } = {}) {
    super();
    this.#load = load;
    this.#cloudflare = cloudflare;
    this.#cloudflare?.on('change', (st) => {
      if (this.#status.mode === 'cloudflare') this.#set({ state: st.state, url: st.url, error: st.error });
    });
  }

  status() {
    return { ...this.#status };
  }

  #set(patch) {
    this.#status = { ...this.#status, ...patch };
    this.emit('change', this.status());
  }

  async start({ mode, port, token, domain, customUrl, cloudflareToken, cloudflareHostname }) {
    await this.stop();
    if (mode === 'cloudflare') {
      if (!this.#cloudflare) {
        this.#set({ mode, state: 'error', url: null, error: 'Cloudflare Tunnel is not available in this build.' });
        return this.status();
      }
      this.#set({ mode, state: 'starting', url: null, error: null });
      const st = await this.#cloudflare.start({ token: cloudflareToken, hostname: cloudflareHostname });
      this.#set({ mode, state: st.state, url: st.url, error: st.error });
      return this.status();
    }
    if (mode === 'custom') {
      this.#set({ mode, state: customUrl ? 'online' : 'needs_url', url: customUrl || null, error: null });
      return this.status();
    }
    if (mode !== 'ngrok') {
      this.#set({ mode: 'off', state: 'off', url: null, error: null });
      return this.status();
    }
    if (!token) {
      this.#set({ mode, state: 'needs_token', url: null, error: null });
      return this.status();
    }
    this.#set({ mode, state: 'starting', url: null, error: null });
    try {
      const ngrok = await this.#load();
      this.#listener = await ngrok.forward({
        addr: `127.0.0.1:${port}`,
        authtoken: token,
        ...(domain ? { domain } : {}),
      });
      this.#set({ state: 'online', url: this.#listener.url(), error: null });
    } catch (error) {
      this.#listener = null;
      this.#set({ state: 'error', url: null, error: explain(error) });
    }
    return this.status();
  }

  async stop() {
    await this.#cloudflare?.stop();
    const listener = this.#listener;
    this.#listener = null;
    if (listener) {
      try {
        await listener.close();
      } catch {
        // already closed
      }
    }
    if (this.#status.state !== 'off') this.#set({ state: 'off', url: null, error: null });
  }
}

// ngrok's error codes, in words a customer understands.
function explain(error) {
  const text = String(error?.message ?? error);
  if (/ERR_NGROK_105|authtoken.*(invalid|not valid)|authentication failed/i.test(text)) return 'The ngrok authtoken is not valid. Copy it again from dashboard.ngrok.com.';
  if (/ERR_NGROK_108|simultaneous|session limit/i.test(text)) return 'Your ngrok account is already used by another program (free accounts allow one at a time). Close it, or use a paid ngrok plan.';
  if (/ERR_NGROK_(313|319|320|335)|domain/i.test(text)) return `ngrok refused the domain: ${text}`;
  return `ngrok could not start: ${text}`;
}

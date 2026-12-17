// Keeps a feature from piling work onto a busy Tally (Tally answers one request at a time,
// and a large request it is still working on is not stopped when the app stops waiting).
//
//  - One request at a time: the feature's next request waits until the last one is done.
//  - After a request timed out, Tally may still be working on it: before the next request a
//    light "is Tally running?" (GET) is sent first. Only when Tally answers it in time is the
//    real request sent; otherwise nothing is sent and the caller gets a TallyError (the scan
//    tries again later) - so requests never stack up inside Tally.
//  - A short pause between two requests gives Tally room for its own work.
//  - Speed limit (from the Action Queue settings): at most requestsPerMinute() requests in
//    any requestWindowMinutes() minutes (a batch, e.g. 30 every 1 min or 100 every 5 min);
//    the next one waits for its turn. With a limit set, the
//    request's own time (requestTimeoutMs) starts when it is sent, not while it waits.
import { TallyError } from './tallyApi.js';

const MINUTE_MS = 60_000;

export class TallyGuard {
  #chain = Promise.resolve();
  #busy = false; // the last request timed out: Tally may still be working on it
  #lastEnd = 0;
  #sentAt = []; // times requests were sent within the window (speed limit)

  // requestsPerMinute: () => number | null - read before every request (a changed setting
  // applies at once); null / 0 = no limit. requestTimeoutMs: the time Tally gets for one
  // request, counted from when it is sent (used only with a limit).
  constructor({
    pingTimeoutMs = 8_000,
    gapMs = 100,
    requestsPerMinute = () => null,
    requestWindowMinutes = () => 1,
    requestTimeoutMs = 120_000,
    now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {}) {
    this.pingTimeoutMs = pingTimeoutMs;
    this.gapMs = gapMs;
    this.requestsPerMinute = requestsPerMinute;
    this.requestWindowMinutes = requestWindowMinutes;
    this.requestTimeoutMs = requestTimeoutMs;
    this.now = now;
    this.sleep = sleep;
  }

  // { count, windowMs } or null (no limit).
  #limit() {
    try {
      const n = Number(this.requestsPerMinute?.());
      if (!Number.isFinite(n) || n < 1) return null;
      const minutes = Number(this.requestWindowMinutes?.());
      const every = Number.isFinite(minutes) && minutes >= 1 ? minutes : 1;
      return { count: Math.floor(n), windowMs: every * MINUTE_MS };
    } catch {
      return null;
    }
  }

  // Waits until one more request fits in the window.
  async #waitForTurn({ count, windowMs }) {
    for (;;) {
      const now = this.now();
      this.#sentAt = this.#sentAt.filter((t) => now - t < windowMs);
      if (this.#sentAt.length < count) return;
      await this.sleep(this.#sentAt[0] + windowMs - now);
    }
  }

  get busy() {
    return this.#busy;
  }

  wrapFetch(baseFetch = globalThis.fetch) {
    return (url, options = {}) => {
      const run = this.#chain.then(() => this.#send(baseFetch, url, options));
      this.#chain = run.catch(() => {}); // the next request waits for this one, success or not
      return run;
    };
  }

  async #send(baseFetch, url, options) {
    const wait = this.#lastEnd + this.gapMs - this.now();
    if (wait > 0) await this.sleep(wait);
    const limit = this.#limit();
    if (limit) await this.#waitForTurn(limit);
    try {
      if (this.#busy) {
        try {
          const ping = await baseFetch(url, { method: 'GET', signal: AbortSignal.timeout(this.pingTimeoutMs) });
          await ping.arrayBuffer();
          this.#busy = false;
        } catch {
          throw new TallyError(
            'Tally is still busy with an earlier request (it did not answer in time). Nothing more was sent; ' +
              'the next scan tries again.',
          );
        }
      }
      // With a speed limit, waiting for a turn is expected: the request gets its full time from
      // now on (the caller's timer, started before the wait, is not used).
      if (limit) options = { ...options, signal: AbortSignal.timeout(this.requestTimeoutMs) };
      // Its time ran out while it waited for earlier requests: not sent (Tally is not to blame).
      if (options.signal?.aborted) {
        throw new TallyError('Waited too long behind earlier requests to Tally. Nothing was sent; the next scan tries again.');
      }
      try {
        // The whole answer is read here, so the next request starts only after Tally is done.
        this.#sentAt.push(this.now());
        const response = await baseFetch(url, options);
        const body = await response.arrayBuffer();
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') this.#busy = true;
        throw error;
      }
    } finally {
      this.#lastEnd = this.now();
    }
  }
}

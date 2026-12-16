// Keeps a feature from piling work onto a busy Tally (Tally answers one request at a time,
// and a large request it is still working on is not stopped when the app stops waiting).
//
//  - One request at a time: the feature's next request waits until the last one is done.
//  - After a request timed out, Tally may still be working on it: before the next request a
//    light "is Tally running?" (GET) is sent first. Only when Tally answers it in time is the
//    real request sent; otherwise nothing is sent and the caller gets a TallyError (the scan
//    tries again later) - so requests never stack up inside Tally.
//  - A short pause between two requests gives Tally room for its own work.
import { TallyError } from './tallyApi.js';

export class TallyGuard {
  #chain = Promise.resolve();
  #busy = false; // the last request timed out: Tally may still be working on it
  #lastEnd = 0;

  constructor({ pingTimeoutMs = 8_000, gapMs = 100, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.pingTimeoutMs = pingTimeoutMs;
    this.gapMs = gapMs;
    this.now = now;
    this.sleep = sleep;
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
      // Its time ran out while it waited for earlier requests: not sent (Tally is not to blame).
      if (options.signal?.aborted) {
        throw new TallyError('Waited too long behind earlier requests to Tally. Nothing was sent; the next scan tries again.');
      }
      try {
        // The whole answer is read here, so the next request starts only after Tally is done.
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

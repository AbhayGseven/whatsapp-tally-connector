// Today's date from the internet, so a computer with a wrong date / year does not pick the
// wrong financial year. A plain HEAD request is sent to well-known sites and the "Date"
// header of the answer is read (every web server sends one); nothing about the user is sent.
// The difference to this computer's clock is kept, so now() needs no request.
// No internet: this computer's own date is used (source 'computer').

const URLS = ['https://www.google.com', 'https://www.cloudflare.com', 'https://www.microsoft.com'];
const MAX_AGE_MS = 6 * 60 * 60_000; // ask again after 6 hours
const RETRY_MS = 5 * 60_000; // after a failure, not before 5 minutes
const MIN_TIME = Date.UTC(2024, 0, 1);
const MAX_TIME = Date.UTC(2100, 0, 1);

export class NetClock {
  #fetch;
  #urls;
  #timeoutMs;
  #offsetMs = null; // internet time - computer time
  #checkedAt = 0; // computer time of the last successful check
  #failedAt = 0;
  #running = null;

  constructor({ fetch = globalThis.fetch, urls = URLS, timeoutMs = 5000 } = {}) {
    this.#fetch = fetch;
    this.#urls = urls;
    this.#timeoutMs = timeoutMs;
  }

  // The current date: the internet's when known, else this computer's.
  now() {
    return new Date(Date.now() + (this.#offsetMs ?? 0));
  }

  status() {
    return {
      source: this.#offsetMs === null ? 'computer' : 'internet',
      // How far this computer's clock is off (ms, + = behind), when the internet date is known.
      offsetMs: this.#offsetMs,
      checkedAt: this.#checkedAt ? new Date(this.#checkedAt).toISOString() : null,
    };
  }

  // Ask the internet for the date when the last answer is old (never throws).
  async refresh({ force = false } = {}) {
    const age = Date.now() - this.#checkedAt;
    if (!force && this.#offsetMs !== null && age >= 0 && age < MAX_AGE_MS) return this.status();
    if (!force && this.#failedAt && Date.now() - this.#failedAt < RETRY_MS && Date.now() >= this.#failedAt) return this.status();
    this.#running ??= this.#check().finally(() => {
      this.#running = null;
    });
    await this.#running;
    return this.status();
  }

  async #check() {
    for (const url of this.#urls) {
      const time = await this.#dateOf(url);
      if (time !== null) {
        this.#offsetMs = time - Date.now();
        this.#checkedAt = Date.now();
        this.#failedAt = 0;
        return;
      }
    }
    this.#failedAt = Date.now();
  }

  async #dateOf(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const sentAt = Date.now();
      const response = await this.#fetch(url, { method: 'HEAD', redirect: 'manual', cache: 'no-store', signal: controller.signal });
      const header = response?.headers?.get?.('date');
      const time = header ? Date.parse(header) : NaN;
      if (!Number.isFinite(time) || time < MIN_TIME || time > MAX_TIME) return null;
      // The header has whole seconds; half the round trip is added.
      return time + Math.round((Date.now() - sentAt) / 2);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

// This computer's own date only (tests, or when no internet check is wanted).
export const computerClock = {
  now: () => new Date(),
  status: () => ({ source: 'computer', offsetMs: null, checkedAt: null }),
  refresh: async () => computerClock.status(),
};

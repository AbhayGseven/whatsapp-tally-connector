// Single source of truth for the status shown in the UI. Services update it;
// the IPC layer pushes every change to the renderer.
import { EventEmitter } from 'node:events';

const MAX_ERRORS = 20;

class AppState extends EventEmitter {
  #state = {
    deviceUuid: null,
    // licenseService.view(): the feature pages open only while `usable`.
    license: { state: 'checking', usable: false },
    whatsapp: {
      status: 'disconnected',
      accounts: [],
    },
    tally: {
      status: 'not_configured',
      host: null,
      port: null,
      url: null,
      product: null,
      lastCheck: null,
      message: null,
      companies: [],
    },
    update: {
      status: 'disabled',
      version: null,
      lastCheck: null,
    },
    errors: [],
  };

  snapshot() {
    return structuredClone(this.#state);
  }

  update(section, patch) {
    const current = this.#state[section];
    if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
      this.#state[section] = { ...current, ...patch };
    } else {
      this.#state[section] = patch;
    }
    this.#emit();
  }

  set(key, value) {
    this.#state[key] = value;
    this.#emit();
  }

  // `message` must already be free of credentials, QR payloads and session keys.
  reportError(source, message) {
    this.#state.errors = [{ source, message, at: Date.now() }, ...this.#state.errors].slice(0, MAX_ERRORS);
    this.#emit();
  }

  clearErrors() {
    this.#state.errors = [];
    this.#emit();
  }

  #emit() {
    this.emit('change', this.snapshot());
  }
}

export const appState = new AppState();

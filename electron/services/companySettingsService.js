// 2.4 Settings: every connected company has its own OpenAI (ChatGPT) API key
// and AI model name (default DEFAULT_AI_MODEL). Upcoming AI features read both from here.
// AI features use the key of the company they work for, so each company uses
// (and pays for) its own OpenAI account.
//
// Keys are encrypted with the operating system (Electron safeStorage = Windows
// DPAPI, tied to this Windows user) and never sent back to the UI: the renderer
// only sees whether a key is saved and its last 4 characters.
import { deleteSetting, getCompany, getDb, getSetting, setSetting } from './database.js';

export class SettingsError extends Error {}

export const DEFAULT_AI_MODEL = 'gpt-6';
const OPENAI_URL = 'https://api.openai.com/v1';
const OPENAI_TIMEOUT_MS = 20_000;

const apiKeySetting = (companyId) => `company.${companyId}.openaiKey`;
const modelSetting = (companyId) => `company.${companyId}.aiModel`;

// OpenAI model ids: letters, digits, dot, dash, underscore, colon (fine-tunes), slash.
export const looksLikeModelName = (name) => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(name.trim());

export const looksLikeOpenAIKey = (key) => typeof key === 'string' && /^sk-[A-Za-z0-9_-]{20,}$/.test(key.trim());
const keyHint = (key) => `sk-…${key.slice(-4)}`;

function requireCompany(companyId) {
  const company = typeof companyId === 'string' ? getCompany(companyId) : null;
  if (!company) throw new SettingsError('Choose a connected company.');
  return company;
}

export class CompanySettingsService {
  #encrypt = null;
  #decrypt = null;
  #fetch = globalThis.fetch;

  // async encrypt(string) -> base64 string, async decrypt(base64) -> string.
  init({ encrypt, decrypt, fetch: fetchImpl } = {}) {
    this.#encrypt = encrypt;
    this.#decrypt = decrypt;
    if (fetchImpl) this.#fetch = fetchImpl;
  }

  async #apiKey(companyId) {
    const stored = getSetting(apiKeySetting(companyId));
    if (!stored?.cipher) return null;
    try {
      return await this.#decrypt(stored.cipher);
    } catch {
      return null; // e.g. data copied from another Windows user
    }
  }

  // What the settings page shows for one company. Never contains the key.
  async get(companyId) {
    requireCompany(companyId);
    const stored = getSetting(apiKeySetting(companyId));
    const readable = stored?.cipher ? (await this.#apiKey(companyId)) !== null : false;
    return {
      companyId,
      apiKey: {
        saved: readable,
        hint: readable ? stored.hint : null,
        savedAt: readable ? stored.savedAt ?? null : null,
        unreadable: Boolean(stored?.cipher) && !readable,
      },
      model: this.#modelInfo(companyId),
    };
  }

  #modelInfo(companyId) {
    const stored = getSetting(modelSetting(companyId));
    const name = looksLikeModelName(stored?.name) ? stored.name : null;
    return { name: name ?? DEFAULT_AI_MODEL, isDefault: !name, defaultName: DEFAULT_AI_MODEL, savedAt: name ? stored.savedAt ?? null : null };
  }

  // The model AI features should use for this company.
  getModel(companyId) {
    requireCompany(companyId);
    return this.#modelInfo(companyId).name;
  }

  // Empty name (or the default) = use the default model.
  async setModel(companyId, model) {
    requireCompany(companyId);
    const clean = typeof model === 'string' ? model.trim() : '';
    if (!clean || clean === DEFAULT_AI_MODEL) {
      deleteSetting(modelSetting(companyId));
    } else {
      if (!looksLikeModelName(clean)) throw new SettingsError('Enter a valid model name, for example gpt-6.');
      setSetting(modelSetting(companyId), { name: clean, savedAt: Date.now() });
    }
    return this.get(companyId);
  }

  // Checks that OpenAI has this model for the company's key (typed or saved). Uses no tokens.
  async testModel(companyId, model, typedKey) {
    const company = requireCompany(companyId);
    const name = typeof model === 'string' && model.trim() ? model.trim() : this.#modelInfo(companyId).name;
    if (!looksLikeModelName(name)) throw new SettingsError('Enter a valid model name, for example gpt-6.');
    const apiKey = typedKey ? String(typedKey).trim() : await this.#apiKey(companyId);
    if (!apiKey) throw new SettingsError(`Save an OpenAI API key for ${company.name} first, then test the model.`);
    const response = await this.#openai(apiKey, `/models/${encodeURIComponent(name)}`, { method: 'GET' });
    if (response.status === 404) throw new SettingsError(`OpenAI has no model "${name}" for this key. Check the model name.`);
    await this.#check(response);
    return { ok: true, model: name };
  }

  async setApiKey(companyId, apiKey) {
    requireCompany(companyId);
    const clean = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!looksLikeOpenAIKey(clean)) throw new SettingsError('That does not look like an OpenAI API key (it starts with "sk-").');
    if (!this.#encrypt) throw new SettingsError('Secure storage is not available on this computer.');
    setSetting(apiKeySetting(companyId), { cipher: await this.#encrypt(clean), hint: keyHint(clean), savedAt: Date.now() });
    return this.get(companyId);
  }

  async clearApiKey(companyId) {
    requireCompany(companyId);
    deleteSetting(apiKeySetting(companyId));
    return this.get(companyId);
  }

  // Checks the typed key (or the saved one) with OpenAI. Listing models uses no tokens.
  async testApiKey(companyId, typedKey) {
    requireCompany(companyId);
    const apiKey = typedKey ? String(typedKey).trim() : await this.#apiKey(companyId);
    if (!apiKey) throw new SettingsError('Enter or save an OpenAI API key first.');
    if (!looksLikeOpenAIKey(apiKey)) throw new SettingsError('That does not look like an OpenAI API key (it starts with "sk-").');
    await this.#check(await this.#openai(apiKey, '/models', { method: 'GET' }));
    return { ok: true };
  }

  // For AI features: ChatGPT with the company's own key.
  // messages: [{ role: 'system' | 'user' | 'assistant', content }]
  async chat(companyId, messages, { model, maxTokens = 500 } = {}) {
    const company = requireCompany(companyId);
    model ||= this.#modelInfo(companyId).name;
    const apiKey = await this.#apiKey(companyId);
    if (!apiKey) throw new SettingsError(`No OpenAI API key is saved for ${company.name}. Add it in Settings.`);
    const response = await this.#openai(apiKey, '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model, messages, max_tokens: maxTokens }),
    });
    await this.#check(response);
    const data = await response.json();
    return data?.choices?.[0]?.message?.content ?? '';
  }

  // For features that need a structured answer (Voucher with AI): JSON mode, the
  // company's model, a longer time limit. -> { text, usage, model }
  async chatJson(companyId, messages, { model, maxTokens = 6000, timeoutMs = 120_000 } = {}) {
    const company = requireCompany(companyId);
    model ||= this.#modelInfo(companyId).name;
    const apiKey = await this.#apiKey(companyId);
    if (!apiKey) throw new SettingsError(`No OpenAI API key is saved for ${company.name}. Add it in Settings.`);
    const response = await this.#openai(apiKey, '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model, messages, max_completion_tokens: maxTokens, response_format: { type: 'json_object' } }),
      timeoutMs,
    });
    await this.#check(response);
    const data = await response.json();
    return { text: data?.choices?.[0]?.message?.content ?? '', usage: data?.usage ?? null, model: data?.model ?? model };
  }

  // The API key and AI model of a removed company are KEPT: when the same company is
  // added again it gets its old ID back, so its settings come back too (like Voucher
  // Approval and Outstanding Reminders). Only settings of the old per-feature page go.
  pruneCompanies() {
    const rows = getDb().prepare("SELECT key FROM settings WHERE key LIKE 'feature.%'").all();
    for (const { key } of rows) deleteSetting(key);
  }

  async #openai(apiKey, path, { method, body, timeoutMs = OPENAI_TIMEOUT_MS }) {
    try {
      return await this.#fetch(`${OPENAI_URL}${path}`, {
        method,
        headers: { Authorization: `Bearer ${apiKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new SettingsError(timedOut ? 'OpenAI did not answer in time. Try again.' : 'Cannot reach OpenAI. Check the internet connection.');
    }
  }

  // OpenAI's error text is safe to show (it never echoes the full key).
  async #check(response) {
    if (response.ok) return;
    let detail = '';
    try {
      detail = (await response.json())?.error?.message ?? '';
    } catch {
      // not JSON
    }
    const messages = {
      401: 'OpenAI rejected this API key. Check it and try again.',
      403: 'This OpenAI key is not allowed to do this. Check the key permissions in your OpenAI account.',
      429: 'OpenAI rate limit or quota reached. Check billing in your OpenAI account.',
    };
    throw new SettingsError(messages[response.status] ?? `OpenAI returned an error (${response.status})${detail ? `: ${detail}` : '.'}`);
  }
}

export const companySettingsService = new CompanySettingsService();

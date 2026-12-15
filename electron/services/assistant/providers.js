// AI Assistant - the two AIs it can use, with the same small interface:
//
//   const chat = createChat(provider, { apiKey, model })
//   chat.start(system, history)          system: text, or { stable, live } (stable is cached);
//                                        history: [{ role: 'user' | 'assistant', text, images? }]
//                                        images (user turns): [{ mediaType: 'image/jpeg', data: base64 }] - a photo the person sent
//   const r = await chat.next(tools)     tools: [{ name, description, parameters (JSON schema) }]
//        -> { text, calls: [{ id, name, input }], usage: { input, output }, stop }
//   chat.addToolResults([{ id, content, isError }])   then next() again
//
// claude  Anthropic Messages API through the official SDK (@anthropic-ai/sdk), tool use.
// openai  OpenAI Responses API with tools (plain HTTPS, nothing stored at OpenAI).
//
// The assistant's own API key is used (saved on the AI Assistant screen), never the
// OpenAI key of Settings that the other features use.
import Anthropic from '@anthropic-ai/sdk';

export class AiError extends Error {}

const OPENAI_URL = 'https://api.openai.com/v1';
const AI_TIMEOUT_MS = 120_000;
const MAX_TOKENS = 16_000;

export const looksLikeClaudeKey = (key) => typeof key === 'string' && /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(key.trim());
export const looksLikeOpenAIKey = (key) => typeof key === 'string' && /^sk-(?!ant-)[A-Za-z0-9_-]{20,}$/.test(key.trim());
export const looksLikeModelName = (name) => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(name.trim());

// Current Claude models that take `output_config.effort` and the server-side refusal
// fallback. A model typed on the screen that is not listed gets a plain request.
const CLAUDE_CURRENT = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-haiku-5-5']);
const CLAUDE_FALLBACK = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1']);

// system: a string, or { stable, live } - the stable part stays the same between messages so the
// AI company can reuse it from its cache (cheaper, faster); the live part comes after it.
const systemText = (system) => (typeof system === 'string' ? system : [system?.stable, system?.live].filter(Boolean).join('\n\n'));

// Chat history -> alternating user / assistant turns that start with the user. A user turn keeps
// its photos (images); turns of the same role written one after the other are joined.
function turns(history) {
  const out = [];
  for (const h of history ?? []) {
    const text = String(h?.text ?? '').trim();
    if (!text || (h.role !== 'user' && h.role !== 'assistant')) continue;
    if (!out.length && h.role !== 'user') continue;
    const images = h.role === 'user' && Array.isArray(h.images) ? h.images.filter((i) => i?.data) : [];
    const last = out[out.length - 1];
    if (last && last.role === h.role) {
      last.text += `\n\n${text}`;
      if (images.length) last.images = [...(last.images ?? []), ...images];
    } else out.push({ role: h.role, text, ...(images.length ? { images } : {}) });
  }
  return out;
}

// One turn as the AI company wants it: plain text, or the photos + the text.
const claudeContent = (t) =>
  t.images?.length
    ? [...t.images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType || 'image/jpeg', data: i.data } })), { type: 'text', text: t.text }]
    : t.text;
const openaiContent = (t) =>
  t.images?.length
    ? [{ type: 'input_text', text: t.text }, ...t.images.map((i) => ({ type: 'input_image', image_url: `data:${i.mediaType || 'image/jpeg'};base64,${i.data}` }))]
    : t.text;

function claudeError(error) {
  if (error instanceof Anthropic.AuthenticationError) return new AiError('Claude rejected the API key. Check it on the AI Assistant screen.');
  if (error instanceof Anthropic.PermissionDeniedError) return new AiError('This Claude API key is not allowed to use this model.');
  if (error instanceof Anthropic.NotFoundError) return new AiError('Claude has no such model for this key. Check the model name.');
  if (error instanceof Anthropic.RateLimitError) return new AiError('Claude rate limit or credit limit reached. Try again later.');
  if (error instanceof Anthropic.BadRequestError) return new AiError(`Claude did not accept the request: ${error.message}`);
  if (error instanceof Anthropic.APIConnectionError) return new AiError('Cannot reach Claude. Check the internet connection.');
  if (error instanceof Anthropic.APIError) return new AiError(`Claude returned an error (${error.status ?? 'unknown'}).`);
  return new AiError(`Claude: ${error?.message ?? error}`);
}

class ClaudeChat {
  #client;
  #model;
  #system = [];
  #messages = [];

  constructor({ apiKey, model, client }) {
    this.#client = client ?? new Anthropic({ apiKey, timeout: AI_TIMEOUT_MS, maxRetries: 2 });
    this.#model = model;
  }

  start(system, history) {
    // Prompt caching: tools + the stable rules, and (below) everything up to the last message,
    // are read back from Claude's cache on the next call instead of being paid in full again.
    const parts = typeof system === 'string' ? { stable: system, live: '' } : system;
    this.#system = [
      { type: 'text', text: parts.stable, cache_control: { type: 'ephemeral' } },
      ...(parts.live ? [{ type: 'text', text: parts.live }] : []),
    ];
    this.#messages = turns(history).map((t) => ({ role: t.role, content: claudeContent(t) }));
  }

  // The messages with a cache mark on the last block (a copy: the stored messages stay as they are).
  #cachedMessages() {
    const messages = this.#messages.slice();
    const last = messages[messages.length - 1];
    if (!last) return messages;
    const blocks = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content.slice();
    const end = blocks.length - 1;
    if (end < 0) return messages;
    blocks[end] = { ...blocks[end], cache_control: { type: 'ephemeral' } };
    messages[messages.length - 1] = { ...last, content: blocks };
    return messages;
  }

  async next(tools) {
    const params = {
      model: this.#model,
      max_tokens: MAX_TOKENS,
      system: this.#system,
      messages: this.#cachedMessages(),
      tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
    };
    if (CLAUDE_CURRENT.has(this.#model)) params.output_config = { effort: 'medium' };
    let response;
    try {
      if (CLAUDE_FALLBACK.has(this.#model)) {
        // A request a safety classifier declines is answered by a fallback model.
        response = await this.#client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
      } else {
        response = await this.#client.messages.create(params);
      }
    } catch (error) {
      throw claudeError(error);
    }
    // The whole content goes back unchanged (thinking blocks included).
    this.#messages.push({ role: 'assistant', content: response.content });
    // input: every input token, cached ones included (cached: the part read from the cache, ~10% price).
    const u = response.usage ?? {};
    const cached = u.cache_read_input_tokens ?? 0;
    const usage = { input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cached, output: u.output_tokens ?? 0, cached };
    if (response.stop_reason === 'refusal') return { text: 'Sorry, I cannot help with that.', calls: [], usage, stop: 'refusal' };
    const text = response.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    // A reply cut off at max_tokens may hold a half-written tool call: never run it.
    const calls =
      response.stop_reason === 'tool_use' ? response.content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input ?? {} })) : [];
    return { text, calls, usage, stop: response.stop_reason };
  }

  addToolResults(results) {
    this.#messages.push({
      role: 'user',
      content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: String(r.content ?? ''), ...(r.isError ? { is_error: true } : {}) })),
    });
  }
}

// OpenAI Responses API (POST /v1/responses): tools work with every current model, reasoning
// models included (Chat Completions refuses tools with reasoning on newer models).
// store: false - nothing is kept at OpenAI; every call sends the whole conversation: the
// earlier output items (reasoning, tool calls, text) are sent back unchanged and in order.
class OpenAiChat {
  #apiKey;
  #model;
  #fetch;
  #instructions = '';
  #input = [];

  constructor({ apiKey, model, fetch: fetchImpl }) {
    this.#apiKey = apiKey;
    this.#model = model;
    this.#fetch = fetchImpl ?? globalThis.fetch;
  }

  start(system, history) {
    this.#instructions = systemText(system); // stable part first: OpenAI caches a repeated start by itself
    this.#input = turns(history).map((t) => ({ role: t.role, content: openaiContent(t) }));
  }

  async next(tools) {
    const body = {
      model: this.#model,
      instructions: this.#instructions,
      input: this.#input,
      // strict: false - optional fields stay optional (strict mode makes the AI fill every one).
      tools: tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false })),
      max_output_tokens: MAX_TOKENS,
      store: false,
    };
    const data = await openaiCall(this.#fetch, this.#apiKey, '/responses', { method: 'POST', body: JSON.stringify(body) });
    const output = Array.isArray(data?.output) ? data.output : [];
    this.#input.push(...output);
    const text = output
      .filter((o) => o.type === 'message')
      .flatMap((o) => (Array.isArray(o.content) ? o.content : []))
      .filter((c) => c.type === 'output_text')
      .map((c) => c.text ?? '')
      .join('')
      .trim();
    const calls = output
      .filter((o) => o.type === 'function_call')
      .map((c) => {
        let input = {};
        try {
          input = JSON.parse(c.arguments || '{}');
        } catch {
          input = { __invalid: true };
        }
        return { id: c.call_id, name: c.name, input };
      });
    const usage = { input: data?.usage?.input_tokens ?? 0, output: data?.usage?.output_tokens ?? 0, cached: data?.usage?.input_tokens_details?.cached_tokens ?? 0 };
    // Cut off (token limit / content filter): a half-written tool call is never run.
    const cut = data?.status === 'incomplete';
    return { text, calls: cut ? [] : calls, usage, stop: cut ? data?.incomplete_details?.reason ?? 'incomplete' : calls.length ? 'tool_use' : 'end_turn' };
  }

  addToolResults(results) {
    for (const r of results) this.#input.push({ type: 'function_call_output', call_id: r.id, output: `${r.isError ? 'ERROR: ' : ''}${String(r.content ?? '')}` });
  }
}

async function openaiCall(fetchImpl, apiKey, path, { method, body }) {
  let response;
  try {
    response = await fetchImpl(`${OPENAI_URL}${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body,
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw new AiError(timedOut ? 'ChatGPT did not answer in time. Try again.' : 'Cannot reach ChatGPT (OpenAI). Check the internet connection.');
  }
  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.json())?.error?.message ?? '';
    } catch {
      // not JSON
    }
    const messages = {
      401: 'OpenAI rejected this API key. Check it on the AI Assistant screen.',
      403: 'This OpenAI key is not allowed to do this.',
      404: 'OpenAI has no such model for this key. Check the model name.',
      429: 'OpenAI rate limit or quota reached. Check billing in your OpenAI account.',
    };
    throw new AiError(messages[response.status] ?? `OpenAI returned an error (${response.status})${detail ? `: ${detail}` : '.'}`);
  }
  return response.json();
}

// provider: 'claude' | 'openai'. options.client (Claude) / options.fetch (OpenAI) for tests.
export function createChat(provider, options) {
  if (provider === 'openai') return new OpenAiChat(options);
  return new ClaudeChat(options);
}

// Checks a key + model with the AI company. Uses no tokens (model lookup only).
export async function testKey(provider, { apiKey, model, fetch: fetchImpl }) {
  if (provider === 'openai') {
    await openaiCall(fetchImpl ?? globalThis.fetch, apiKey, `/models/${encodeURIComponent(model)}`, { method: 'GET' });
    return true;
  }
  try {
    await new Anthropic({ apiKey, timeout: 20_000, maxRetries: 1 }).models.retrieve(model);
  } catch (error) {
    throw claudeError(error);
  }
  return true;
}

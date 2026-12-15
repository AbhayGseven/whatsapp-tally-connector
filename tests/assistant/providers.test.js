// AI Assistant - the ChatGPT connection (OpenAI Responses API) with a fake fetch: no AI company is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AiError, createChat } from '../../electron/services/assistant/providers.js';

function fakeFetch(replies) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const r = replies.shift();
    return { ok: r.status === undefined, status: r.status ?? 200, json: async () => r.json };
  };
  return { fetch, calls };
}

const TOOLS = [{ name: 'get_outstanding', description: 'Outstanding', parameters: { type: 'object', properties: { party: { type: 'string' } }, required: [], additionalProperties: false } }];

test('ChatGPT: Responses API, a tool call, the result sent back with the earlier items, then the answer', async () => {
  const reasoning = { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'abc' };
  const call = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'get_outstanding', arguments: '{"party":"Sharma"}' };
  const { fetch, calls } = fakeFetch([
    { json: { status: 'completed', output: [reasoning, call], usage: { input_tokens: 120, output_tokens: 30 } } },
    { json: { status: 'completed', output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sharma ka ₹15,000 baaki hai.' }] }], usage: { input_tokens: 200, output_tokens: 15 } } },
  ]);
  const chat = createChat('openai', { apiKey: 'sk-test', model: 'gpt-6.1-sol', fetch });
  chat.start('You are the assistant.', [
    { role: 'assistant', text: 'skipped: a chat starts with the person' },
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: 'Namaste!' },
    { role: 'user', text: 'Sharma ka outstanding' },
  ]);

  const first = await chat.next(TOOLS);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test');
  const body = calls[0].body;
  assert.equal(body.model, 'gpt-6.1-sol');
  assert.equal(body.instructions, 'You are the assistant.');
  assert.equal(body.store, false);
  assert.equal(body.reasoning_effort, undefined, 'no reasoning_effort (that broke tools on Chat Completions)');
  assert.deepEqual(body.input, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Namaste!' },
    { role: 'user', content: 'Sharma ka outstanding' },
  ]);
  assert.deepEqual(body.tools, [{ type: 'function', name: 'get_outstanding', description: 'Outstanding', parameters: TOOLS[0].parameters, strict: false }]);
  assert.deepEqual(first, { text: '', calls: [{ id: 'call_1', name: 'get_outstanding', input: { party: 'Sharma' } }], usage: { input: 120, output: 30, cached: 0 }, stop: 'tool_use' });

  chat.addToolResults([{ id: 'call_1', content: '{"total":"₹15,000.00"}' }]);
  const second = await chat.next(TOOLS);
  assert.deepEqual(calls[1].body.input.slice(3), [reasoning, call, { type: 'function_call_output', call_id: 'call_1', output: '{"total":"₹15,000.00"}' }], 'earlier items unchanged, in order, then the result');
  assert.deepEqual(second, { text: 'Sharma ka ₹15,000 baaki hai.', calls: [], usage: { input: 200, output: 15, cached: 0 }, stop: 'end_turn' });
});

test('ChatGPT: a reply cut off by the token limit never runs its tool call; a failed tool is marked ERROR', async () => {
  const { fetch, calls } = fakeFetch([
    { json: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'function_call', call_id: 'c1', name: 'get_outstanding', arguments: '{"par' }] } },
    { json: { status: 'completed', output: [] } },
  ]);
  const chat = createChat('openai', { apiKey: 'sk-test', model: 'gpt-6', fetch });
  chat.start('S', [{ role: 'user', text: 'x' }]);
  const r = await chat.next(TOOLS);
  assert.deepEqual(r.calls, []);
  assert.equal(r.stop, 'max_output_tokens');
  chat.addToolResults([{ id: 'c9', content: 'No party', isError: true }]);
  await chat.next(TOOLS);
  assert.deepEqual(calls[1].body.input.at(-1), { type: 'function_call_output', call_id: 'c9', output: 'ERROR: No party' });
});

test('ChatGPT: an OpenAI error becomes a clear AiError', async () => {
  const { fetch } = fakeFetch([{ status: 400, json: { error: { message: 'Bad thing' } } }, { status: 401, json: {} }]);
  const chat = createChat('openai', { apiKey: 'sk-test', model: 'gpt-6', fetch });
  chat.start('S', [{ role: 'user', text: 'x' }]);
  await assert.rejects(chat.next(TOOLS), (e) => e instanceof AiError && /OpenAI returned an error \(400\): Bad thing/.test(e.message));
  await assert.rejects(chat.next(TOOLS), (e) => e instanceof AiError && /rejected this API key/.test(e.message));
});

test('Claude: stable rules and the conversation are marked for the prompt cache; stored messages stay unmarked', async () => {
  const sent = [];
  const replies = [
    { content: [{ type: 'tool_use', id: 'tu_1', name: 'get_outstanding', input: { party: 'Sharma' } }], stop_reason: 'tool_use', usage: { input_tokens: 50, cache_creation_input_tokens: 3000, cache_read_input_tokens: 0, output_tokens: 20 } },
    { content: [{ type: 'text', text: 'Sharma: ₹15,000' }], stop_reason: 'end_turn', usage: { input_tokens: 40, cache_creation_input_tokens: 100, cache_read_input_tokens: 3000, output_tokens: 10 } },
  ];
  const client = { messages: { create: async (p) => (sent.push(structuredClone(p)), replies.shift()) } };
  const chat = createChat('claude', { model: 'claude-test', client });
  chat.start({ stable: 'RULES', live: 'Today is 14-Dec-2026.' }, [{ role: 'user', text: 'Sharma ka baaki?' }]);
  const first = await chat.next(TOOLS);
  assert.deepEqual(sent[0].system, [{ type: 'text', text: 'RULES', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'Today is 14-Dec-2026.' }]);
  assert.deepEqual(sent[0].messages, [{ role: 'user', content: [{ type: 'text', text: 'Sharma ka baaki?', cache_control: { type: 'ephemeral' } }] }]);
  assert.deepEqual(first.usage, { input: 3050, output: 20, cached: 0 });
  chat.addToolResults([{ id: 'tu_1', content: '15000' }]);
  const second = await chat.next(TOOLS);
  const m = sent[1].messages;
  assert.equal(m.length, 3);
  assert.equal(m[0].content, 'Sharma ka baaki?'); // the earlier mark is gone: only the last block is marked
  assert.deepEqual(m[2].content, [{ type: 'tool_result', tool_use_id: 'tu_1', content: '15000', cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(second.usage, { input: 3140, output: 10, cached: 3000 });
  assert.equal(second.text, 'Sharma: ₹15,000');
});

test('a photo the person sent goes to Claude as an image block and to ChatGPT as input_image', async () => {
  const sent = [];
  const client = { messages: { create: async (x) => (sent.push(structuredClone(x)), { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} }) } };
  const history = [{ role: 'user', text: '[photo] voucher bana do', images: [{ mediaType: 'image/jpeg', data: 'QUJD' }] }];
  const claude = createChat('claude', { model: 'claude-test', client });
  claude.start('RULES', history);
  await claude.next(TOOLS);
  assert.deepEqual(sent[0].messages[0].content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
    { type: 'text', text: '[photo] voucher bana do', cache_control: { type: 'ephemeral' } },
  ]);

  const { fetch, calls } = fakeFetch([{ json: { status: 'completed', output: [], usage: {} } }]);
  const gpt = createChat('openai', { apiKey: 'sk-test', model: 'gpt-test', fetch });
  gpt.start('RULES', history);
  await gpt.next(TOOLS);
  assert.deepEqual(calls[0].body.input[0].content, [
    { type: 'input_text', text: '[photo] voucher bana do' },
    { type: 'input_image', image_url: 'data:image/jpeg;base64,QUJD' },
  ]);
});

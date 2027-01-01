import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubOpenRouter } from './openrouter.ts';

const scrub = {
  async text(value) { if (typeof value !== 'string') throw Error('Invalid text'); return value.replaceAll('secret', '[masked]'); },
  async identifier(value) { if (typeof value !== 'string' || value.includes('secret')) throw Error('Unsafe identifier'); return value; },
  async schema(value) { return { ...value, description: await this.text(value.description) }; },
  async args(value, name) { assert.equal(name, 'read'); return { ...value, path: await this.text(value.path) }; },
};

test('scrubs Pi chat completions across tool history and cache boundaries', async () => {
  const request = {
    model: 'anthropic/claude-sonnet-4', stream: true, stream_options: { include_usage: true }, max_tokens: 2048,
    reasoning: { effort: 'high' }, temperature: 0.5,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'system secret', cache_control: { type: 'ephemeral' } }] },
      { role: 'user', content: 'user secret' },
      { role: 'assistant', content: null, reasoning_details: [{ type: 'reasoning.summary', summary: 'think secret', index: 0 }], tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"secret","offset":1}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'result secret', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
      { role: 'assistant', content: 'reply secret', reasoning_content: 'thought secret' },
      { role: 'user', content: 'followup secret' },
    ],
    tools: [{ type: 'function', function: { name: 'read', description: 'read secret', parameters: { type: 'object', description: 'schema secret' }, strict: false }, cache_control: { type: 'ephemeral' } }],
  };
  const result = await scrubOpenRouter(request, scrub);
  assert.equal(result.messages[0].content[0].text, 'system [masked]');
  assert.equal(result.messages[1].content, 'user [masked]');
  assert.equal(result.messages[2].reasoning_details[0].summary, 'think [masked]');
  assert.equal(result.messages[2].tool_calls[0].function.arguments, '{"path":"[masked]","offset":1}');
  assert.equal(result.messages[3].content[0].text, 'result [masked]');
  assert.equal(result.messages[4].reasoning_content, 'thought [masked]');
  assert.equal(result.messages[5].content, 'followup [masked]');
  assert.equal(result.tools[0].function.parameters.description, 'schema [masked]');
  assert.equal(result.tools[0].function.description, 'read [masked]');
  assert.equal(request.messages[1].content, 'user secret');
  assert.deepEqual(result.messages[3].content[0].cache_control, { type: 'ephemeral', ttl: '1h' });
});

test('fails closed for opaque data, images and unrecognized options', async () => {
  const base = { model: 'openai/test', messages: [] };
  for (const patch of [
    { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'secret' } }] }] },
    { messages: [{ role: 'assistant', content: 'x', reasoning_details: [{ type: 'reasoning.encrypted', data: 'secret' }] }] },
    { messages: [{ role: 'assistant', content: 'x', reasoning_opaque: 'secret' }] },
    { messages: [{ role: 'user', content: 'x', name: 'secret' }] },
    { temperature: 'secret' }, { reasoning: { effort: 'high', secret: 'x' } }, { unknown: 'secret' },
    { tools: [{ type: 'function', function: { name: 'secret', parameters: {} } }] },
  ]) await assert.rejects(scrubOpenRouter({ ...base, ...patch }, scrub));
});

test('validates request controls and reasoning text', async () => {
  const input = { model: 'openai/gpt', messages: [{ role: 'assistant', content: 'answer secret', reasoning_text: 'secret' }], prompt_cache_key: 'session-1', prompt_cache_retention: '24h', provider: { only: ['openai'], allow_fallbacks: false }, tool_choice: 'auto' };
  const result = await scrubOpenRouter(input, scrub);
  assert.equal(result.messages[0].reasoning_text, '[masked]');
  assert.deepEqual(result.provider, input.provider);
  await assert.rejects(scrubOpenRouter({ ...input, prompt_cache_key: 'secret' }, scrub));
  await assert.rejects(scrubOpenRouter({ ...input, provider: { only: ['secret'] } }, scrub));
});

test('accepts model aliases and fails closed on signed replay', async () => {
  const base = { model: '~anthropic/claude-sonnet-4', messages: [{ role: 'user', content: 'secret' }], reasoning: { effort: 'high' } };
  assert.equal((await scrubOpenRouter(base, scrub)).messages[0].content, '[masked]');
  await assert.rejects(scrubOpenRouter({ ...base, messages: [{ role: 'assistant', content: 'x', reasoning_details: [{ type: 'reasoning.text', text: 'secret', signature: 'opaque' }] }] }, scrub));
  await assert.rejects(scrubOpenRouter({ ...base, temperature: 1000000 }, scrub));
});

test('hashes Pi session UUIDs for stable private cache keys', async () => {
  const key = '550e8400-e29b-41d4-a716-446655440000';
  const rejectingScrub = { ...scrub, async identifier() { throw Error('detector rejected identifier'); } };
  const request = { model: 'openai/gpt', messages: [], prompt_cache_key: key };
  const result = await scrubOpenRouter(request, rejectingScrub);
  assert.equal(result.prompt_cache_key, 'a3a9e1ed9732cab28868127be00f1ce921acaefdd5c3b23a6e9e0072bd9c1a34');
  assert.equal((await scrubOpenRouter(request, rejectingScrub)).prompt_cache_key, result.prompt_cache_key);
  await assert.rejects(scrubOpenRouter({ ...request, prompt_cache_key: `${key}secret` }, rejectingScrub));
  await assert.rejects(scrubOpenRouter({ ...request, prompt_cache_key: '550e8400-e29b-11d4-a716-446655440000' }, rejectingScrub));
});

test('preserves OpenAI call IDs in both call and tool result', async () => {
  const id = 'call_AbCdEf0123456789GhIjKlMn';
  const detector = { ...scrub, async identifier(value) { if (value !== 'read') throw Error('detector rejected identifier'); return value; } };
  const history = callId => [
    { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: 'read', arguments: '{"path":"secret"}' } }] },
    { role: 'tool', tool_call_id: callId, content: 'result secret' },
  ];
  const result = await scrubOpenRouter({ model: 'openai/gpt-4.1-mini', messages: history(id) }, detector);
  assert.equal(result.messages[0].tool_calls[0].id, id);
  assert.equal(result.messages[1].tool_call_id, id);
  assert.equal(result.messages[1].content, 'result [masked]');
  await assert.rejects(scrubOpenRouter({ model: 'openai/gpt-4.1-mini', messages: history(id + 'x') }, detector));
  await assert.rejects(scrubOpenRouter({ model: 'openai/gpt-4.1-mini', messages: [{ role: 'tool', tool_call_id: id + 'x', content: 'x' }] }, detector));
});

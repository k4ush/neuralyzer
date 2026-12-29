import test from 'node:test';
import assert from 'node:assert/strict';
import neuralyzer from './neuralyzer.ts';

function fixture(fetchImpl) {
  let handler;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  neuralyzer({ on(name, fn) { assert.equal(name, 'before_provider_request'); handler = fn; } });
  let aborted = false;
  return {
    run: payload => handler({ payload }, { signal: new AbortController().signal, abort() { aborted = true; } }),
    aborted: () => aborted,
    restore() { globalThis.fetch = originalFetch; },
  };
}

function fakeFetch(url, options) {
  assert.equal(url, 'http://127.0.0.1:8787/scrub');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
  const body = JSON.parse(options.body);
  assert.deepEqual(Object.keys(body), ['text']);
  assert.equal(typeof body.text, 'string');
  return Promise.resolve(new Response(JSON.stringify({ text: body.text.replaceAll('PRIVATE', '[redacted]') })));
}

async function withFixture(fetcher, run) {
  const f = fixture(fetcher);
  try { await run(f); } finally { f.restore(); }
}

test('sanitizes a streamed Pi chat request, tool schemas, calls and results', async () => {
  await withFixture(fakeFetch, async f => {
    const request = { model: 'synthetic', stream: true, stream_options: { include_usage: true }, prompt_cache_key: undefined, prompt_cache_retention: undefined, tools: [
      { type: 'function', function: { name: 'lookup', description: 'find PRIVATE', strict: false, parameters: { type: 'object', properties: { query: { type: 'string', description: 'enter PRIVATE' } }, required: ['query'], additionalProperties: false } } },
    ], messages: [
      { role: 'system', content: 'PRIVATE system' },
      { role: 'user', content: [{ type: 'text', text: 'PRIVATE user' }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"query":"PRIVATE arg","nested":["PRIVATE value",2]}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'PRIVATE result' },
    ] };
    const result = await f.run(request);
    assert.equal(result.messages[0].content, '[redacted] system');
    assert.equal(result.messages[1].content[0].text, '[redacted] user');
    assert.equal(result.messages[2].content, null);
    assert.deepEqual(JSON.parse(result.messages[2].tool_calls[0].function.arguments), { query: '[redacted] arg', nested: ['[redacted] value', 2] });
    assert.equal(result.messages[3].content, '[redacted] result');
    assert.deepEqual(result.tools[0].function.parameters, { type: 'object', properties: { query: { type: 'string', description: 'enter [redacted]' } }, required: ['query'], additionalProperties: false });
    assert.equal(result.tools[0].function.description, 'find [redacted]');
    assert.equal(request.messages[0].content, 'PRIVATE system');
    assert.equal(f.aborted(), false);
  });
});

test('sanitizes supported Anthropic and Responses text shapes', async () => {
  await withFixture(fakeFetch, async f => {
    assert.deepEqual(await f.run({ model: 'm', system: [{ type: 'text', text: 'PRIVATE' }], messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'id', content: 'PRIVATE', is_error: false }] }] }),
      { model: 'm', system: [{ type: 'text', text: '[redacted]' }], messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'id', content: '[redacted]', is_error: false }] }] });
    assert.deepEqual(await f.run({ model: 'm', instructions: 'PRIVATE', input: [{ role: 'user', content: [{ type: 'input_text', text: 'PRIVATE' }] }, { type: 'function_call_output', call_id: 'id', output: 'PRIVATE' }] }),
      { model: 'm', instructions: '[redacted]', input: [{ role: 'user', content: [{ type: 'input_text', text: '[redacted]' }] }, { type: 'function_call_output', call_id: 'id', output: '[redacted]' }] });
  });
});

test('rejects unsupported binary, malformed fields, unsafe identifiers and oversized text', async () => {
  const call = args => ({ model: 'm', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'id', type: 'function', function: { name: 'f', arguments: args } }] }] });
  const bad = [
    { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }] },
    { model: 'm', messages: [{ role: 'user', content: 'x'.repeat(32001) }] },
    { model: 'm', contents: [] }, { model: 'm', messages: [], stream_options: { include_usage: 'yes' } },
    { model: 'm', messages: [{ role: 'assistant', content: null }] },
    call('{"nested":{"account_number":123456789012}}'),
    call('not json'), call('[]'), call('{"PRIVATE key":"value"}'),
    { model: 'm', messages: [], tools: [{ type: 'function', function: { name: 'PRIVATE', parameters: {} } }] },
    { model: 'm', messages: [], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'PRIVATE' } } }] },
    { model: 'm', messages: [{ role: 'assistant', content: 'x', reasoning_details: [{ data: 'opaque' }] }] },
  ];
  for (const payload of bad) await withFixture(fakeFetch, async f => {
    assert.deepEqual(await f.run(payload), {}); assert.equal(f.aborted(), true);
  });
});

test('allows the exact text limit', async () => {
  await withFixture(fakeFetch, async f => {
    const result = await f.run({ model: 'm', messages: [{ role: 'user', content: 'x'.repeat(32000) }] });
    assert.equal(result.messages[0].content.length, 32000); assert.equal(f.aborted(), false);
  });
});

test('fails closed on network errors, HTTP errors, redirects and malformed responses', async () => {
  const cases = [
    () => { throw Error('network'); },
    () => Promise.resolve(new Response('', { status: 500 })),
    () => Promise.resolve({ ok: true, redirected: true }),
    () => Promise.resolve(new Response('not json')),
    () => Promise.resolve(new Response('{"text":3}')),
    () => Promise.resolve(new Response('{"text":"ok","extra":"x"}')),
    () => Promise.resolve(new Response(JSON.stringify({ text: 'x'.repeat(32001) }))),
  ];
  for (const fetcher of cases) await withFixture(fetcher, async f => {
    assert.deepEqual(await f.run({ model: 'm', messages: [{ role: 'user', content: 'x' }] }), {}); assert.equal(f.aborted(), true);
  });
});

test('returns a harmless replacement even if abort throws', async () => {
  let handler;
  neuralyzer({ on(_name, fn) { handler = fn; } });
  assert.deepEqual(await handler({ payload: { private: 'synthetic' } }, { abort() { throw Error('abort failed'); } }), {});
});

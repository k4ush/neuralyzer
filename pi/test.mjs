import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import neuralyzer from './neuralyzer.ts';

const ID = 'a'.repeat(64);
function fixture(fetchImpl) {
  const handlers = {};
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const originalFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `neuralyzer-absent-${randomUUID()}`);
  globalThis.fetch = fetchImpl;
  const entries = [], renderers = {};
  let failEntry = false, failBranch = false;
  neuralyzer({
    registerFlag() {}, registerCommand() {}, on(name, fn) { handlers[name] = fn; },
    registerEntryRenderer(type, render) { renderers[type] = render; },
    appendEntry(type, data) { if (failEntry) throw Error('stale session'); entries.push({ type, data }); },
  });
  let aborted = false;
  const notices = [];
  const branch = [];
  const ctx = {
    signal: new AbortController().signal, abort() { aborted = true; },
    sessionManager: { getBranch: () => { if (failBranch) throw Error('no branch'); return branch; } },
    ui: { notify(message) { notices.push(message); } },
  };
  return {
    notices, entries, renderers, branch,
    failEntries() { failEntry = true; },
    failBranch() { failBranch = true; },
    run: (payload, model) => handlers.before_provider_request({ payload }, { ...ctx, model }),
    end: message => handlers.message_end({ message }, ctx),
    shutdown: () => handlers.session_shutdown({}, ctx),
    aborted: () => aborted,
    restore() {
      globalThis.fetch = originalFetch;
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
      const marks = globalThis[Symbol.for('@pi-kaush/pi-neuralyzer/prompt-marks.v1')];
      if (marks) {
        marks.masked.clear();
        marks.expanded.clear();
        delete marks.layout;
      }
    },
  };
}

function fakeFetch(url, options) {
  assert.equal(options.redirect, 'error');
  if (url.endsWith('/sessions')) {
    if (options.method === 'DELETE') {
      assert.deepEqual(options.headers, { 'X-Neuralyzer-Session': ID });
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    assert.equal(options.method, 'POST');
    assert.equal(options.body, '{}');
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
    return Promise.resolve(Response.json({ session: ID }));
  }
  assert.ok(url === 'http://127.0.0.1:8787/scrub' || url === 'http://127.0.0.1:8787/restore');
  assert.equal(options.method, 'POST');
  assert.deepEqual(options.headers, { 'Content-Type': 'application/json', 'X-Neuralyzer-Session': ID });
  const body = JSON.parse(options.body);
  assert.deepEqual(Object.keys(body), ['text']);
  assert.equal(typeof body.text, 'string');
  if (url.endsWith('/scrub') && /\[[A-Z][A-Z_]*_[1-9][0-9]*\]/.test(body.text)) return Promise.resolve(new Response('', { status: 400 }));
  const text = url.endsWith('/scrub') ? body.text.replaceAll('PRIVATE', '[PERSON_1]') : body.text.replaceAll('[PERSON_1]', 'PRIVATE').replaceAll('[PERSON_2]', 'OTHER');
  return Promise.resolve(Response.json({ text }));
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
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"query":"PRIVATE arg","nested":["PRIVATE value",true]}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'PRIVATE result' },
    ] };
    const result = await f.run(request);
    assert.equal(result.messages[0].content, '[PERSON_1] system');
    assert.equal(result.messages[1].content[0].text, '[PERSON_1] user');
    assert.equal(result.messages[2].content, null);
    assert.deepEqual(JSON.parse(result.messages[2].tool_calls[0].function.arguments), { query: '[PERSON_1] arg', nested: ['[PERSON_1] value', true] });
    assert.equal(result.messages[3].content, '[PERSON_1] result');
    assert.deepEqual(result.tools[0].function.parameters, { type: 'object', properties: { query: { type: 'string', description: 'enter [PERSON_1]' } }, required: ['query'], additionalProperties: false });
    assert.equal(result.tools[0].function.description, 'find [PERSON_1]');
    assert.equal(request.messages[0].content, 'PRIVATE system');
    assert.equal(f.aborted(), false);
  });
});

test('sanitizes supported Anthropic and Responses text shapes', async () => {
  await withFixture(fakeFetch, async f => {
    assert.deepEqual(await f.run({ model: 'm', system: [{ type: 'text', text: 'PRIVATE' }], messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'id', content: 'PRIVATE', is_error: false }] }] }),
      { model: 'm', system: [{ type: 'text', text: '[PERSON_1]' }], messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'id', content: '[PERSON_1]', is_error: false }] }] });
    assert.deepEqual(await f.run({ model: 'm', instructions: 'PRIVATE', input: [{ role: 'user', content: [{ type: 'input_text', text: 'PRIVATE' }] }, { type: 'function_call_output', call_id: 'id', output: 'PRIVATE' }] }),
      { model: 'm', instructions: '[PERSON_1]', input: [{ role: 'user', content: [{ type: 'input_text', text: '[PERSON_1]' }] }, { type: 'function_call_output', call_id: 'id', output: '[PERSON_1]' }] });
  });
});
const claudeCode = { provider: 'claude-code', api: 'claude-code-stream-json-on-payload-v1', baseUrl: 'process://claude-code' };
const cache = { type: 'ephemeral', ttl: '1h' };
const effort = { effort: 'medium' };
const billing = 'x-anthropic-billing-header: cc_version=2.1.352.34c; cc_entrypoint=pi-agent;';

test('scrubs Claude Code native messages, tools and history without changing the transcript', async () => {
  const nativeToolId = 'toolu_01mAvFdrdn44jWkEbNpB5VJ7';
  const detectProtocolTokens = (url, options) => {
    if (url.endsWith('/scrub') && [nativeToolId, 'mcp__pi__read'].includes(JSON.parse(options.body).text)) {
      return Promise.resolve(Response.json({ text: '[TOKEN_1]' }));
    }
    return fakeFetch(url, options);
  };
  const payload = {
    model: 'claude-sonnet-4-6', max_tokens: 2048, stream: true,
    metadata: { user_id: JSON.stringify({ device_id: 'a'.repeat(64), account_uuid: '', session_id: '00000000-0000-0000-0000-000000000000', cc_entrypoint: 'pi-agent' }) },
    thinking: { type: 'adaptive', display: 'updates' },
    context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] }, output_config: effort,
    system: [{ type: 'text', text: billing }, { type: 'text', text: 'PRIVATE instructions', cache_control: cache }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Previous PRIVATE message' }] },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'plan', signature: 'YWJjZA==' },
        { type: 'tool_use', id: nativeToolId, name: 'mcp__pi__read', input: { term: 'PRIVATE' } },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: nativeToolId, content: [{ type: 'text', text: 'PRIVATE result' }] },
        { type: 'text', text: 'Email PRIVATE', cache_control: cache },
      ] },
      { role: 'system', output_config: effort, content: [{ type: 'text', text: 'PRIVATE reminder', cache_control: cache }] },
    ],
    tools: [{ name: 'mcp__pi__read', description: 'Find PRIVATE', input_schema: { type: 'object', properties: { term: { type: 'string', description: 'Search PRIVATE' } } }, cache_control: cache, defer_loading: true }],
  };
  await withFixture(detectProtocolTokens, async f => {
    f.branch.push({ id: 'latest', type: 'message', message: { role: 'user', content: 'Email PRIVATE' } });
    const original = structuredClone(payload);
    const masked = await f.run(payload, claudeCode);
    assert.deepEqual(masked, JSON.parse(JSON.stringify(original).replaceAll('PRIVATE', '[PERSON_1]')));
    assert.deepEqual(payload, original);
    assert.equal(f.aborted(), false);
    assert.deepEqual(f.entries, [{ type: 'neuralyzer-masked', data: { messageId: 'latest', masked: 'Email [PERSON_1]' } }]);
    const restored = await f.end({ role: 'assistant', content: [{ type: 'text', text: 'Hello [PERSON_1]' }] });
    assert.equal(restored.message.content[0].text, 'Hello PRIVATE');
  });
});
test('does not forward overridden metadata values from the CLI body', async () => {
  const metadata = '{"account_uuid":"PRIVATE","device_id":"' + 'a'.repeat(64) + '","account_uuid":"","session_id":"00000000-0000-0000-0000-000000000000","cc_entrypoint":"pi-agent"}';
  const body = { model: 'claude-sonnet-4-6', max_tokens: 2048, metadata: { user_id: metadata }, messages: [{ role: 'user', content: 'hello' }] };
  await withFixture(fakeFetch, async f => {
    const masked = await f.run(body, claudeCode);
    assert.equal(JSON.parse(masked.metadata.user_id).account_uuid, '');
    assert.doesNotMatch(masked.metadata.user_id, /PRIVATE/);
    assert.equal(f.aborted(), false);
  });
});


test('fails closed on unreviewed Claude Code fields and signed thinking that would need masking', async () => {
  const prompt = { role: 'user', content: 'Email PRIVATE' };
  const payload = { model: 'claude-sonnet-4-6', max_tokens: 2048, messages: [prompt] };
  const history = block => ({ ...payload, messages: [prompt, { role: 'assistant', content: [block] }] });
  const cases = [
    { ...payload, metadata: { user_id: 'PRIVATE' } },
    { ...payload, context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'PRIVATE' }] } },
    { ...payload, system: [{ type: 'text', text: `${billing} PRIVATE`, cache_control: { ...cache, ttl: 'PRIVATE' } }] },
    { ...payload, messages: [{ role: 'user', content: [{ type: 'image', source: { data: 'PRIVATE' } }] }] },
    history({ type: 'thinking', thinking: 'PRIVATE', signature: 'YWJjZA==' }),
    history({ type: 'redacted_thinking', data: 'opaque' }),
    history({ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { account_number: 123456789012 } }),
  ];
  for (const body of cases) await withFixture(fakeFetch, async f => {
    assert.deepEqual(await f.run(body, claudeCode), {});
    assert.equal(f.aborted(), true);
    assert.deepEqual(f.entries, []);
  });
});


test('tool schema field names pass even when the detector would mask them', async () => {
  // The detector remembers entities across a session and can later mask plain field names.
  const detector = (url, opts) => {
    if (url.endsWith('/scrub') && JSON.parse(opts.body).text === 'noMcp') return Promise.resolve(Response.json({ text: '[OCCUPATION_1]' }));
    return fakeFetch(url, opts);
  };
  await withFixture(detector, async f => {
    const codex = { provider: 'openai-codex', api: 'openai-codex-responses' };
    const parameters = { type: 'object', required: ['noMcp'], properties: { noMcp: { type: 'boolean' } } };
    const call = 'call_0123456789abcdef0123456789abcdef';
    const request = args => ({ model: 'gpt-6.3-astra', input: [
      { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'subagent', description: 'Run', parameters }] },
      { role: 'user', content: 'Email PRIVATE' },
      { type: 'function_call', call_id: call, name: 'subagent', arguments: JSON.stringify(args) },
      { type: 'function_call_output', call_id: call, output: 'done' },
    ] });
    const result = await f.run(request({ noMcp: true }), codex);
    assert.deepEqual(result.input[0].tools[0].parameters, parameters);
    assert.equal(result.input[2].arguments, '{"noMcp":true}');
    assert.equal(f.aborted(), false);
    // Argument keys the tools do not declare still go through the detector.
    assert.deepEqual(await f.run(request({ noMcp: true, PRIVATE: true }), codex), {});
    assert.equal(f.aborted(), true);
  });
});

test('a provider switch replays masked history, native tools and signed thinking safely', async () => {
  const tools = JSON.parse(readFileSync(new URL('../tests/pi-real/tools.json', import.meta.url), 'utf8'));
  assert.equal(tools.length, 12);
  const codex = { provider: 'openai-codex', api: 'openai-codex-responses' };
  const chat = { provider: 'openrouter', api: 'openai-completions' };
  const anthropic = { provider: 'openrouter', api: 'anthropic-messages' };
  const call = 'call_0123456789abcdef0123456789abcdef';
  const ids = [call, `${call.slice(0, 31)}_12edf9n1`, `${call}_fc_${'a'.repeat(23)}`];
  const detector = (url, opts) => {
    if (url.endsWith('/scrub') && ids.includes(JSON.parse(opts.body).text)) return Promise.resolve(Response.json({ text: '[TOKEN_1]' }));
    return fakeFetch(url, opts);
  };
  await withFixture(detector, async f => {
    const user = { role: 'user', content: 'Email PRIVATE' };
    f.branch.push({ type: 'message', id: 'p1', message: user });
    const result = await f.run({ model: 'gpt-6.3-astra', input: [
      { type: 'additional_tools', role: 'developer', tools: tools.map(t => ({ type: 'function', ...t })) }, user,
    ], include: ['reasoning.encrypted_content'], text: { verbosity: 'low' }, parallel_tool_calls: true }, codex);
    assert.equal(result.input[1].content, 'Email [PERSON_1]');
    assert.equal(result.input[0].tools.length, 12);
    const args = { path: 'PRIVATE', offset: 3 };
    const replay = await f.run({ model: 'openai/gpt-4.1-mini', tools: tools.map(t => ({ type: 'function', function: t })), messages: [
      user, { role: 'assistant', content: null, tool_calls: [{ id: ids[1], type: 'function', function: { name: 'read', arguments: JSON.stringify(args) } }] },
      { role: 'tool', tool_call_id: ids[1], content: 'PRIVATE result' },
    ] }, chat);
    assert.equal(replay.messages[2].content, '[PERSON_1] result');
    assert.equal(replay.messages[2].tool_call_id, ids[1]);
    const request = { model: 'anthropic/claude-sonnet-4.6', max_tokens: 4096,
      betas: ['mid-conversation-output-config-2026-07-01', 'thinking-binding-controls-2026-08-01'],
      thinking: { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
      tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters, eager_input_streaming: true })),
      messages: [user, { role: 'assistant', content: [
        { type: 'thinking', thinking: 'PRIVATE', signature: 'YWJjZA==.routing' },
        { type: 'tool_use', id: ids[2], name: 'read', input: args },
      ] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: ids[2], content: 'PRIVATE result' }] }],
    };
    const routed = await f.run(request, anthropic);
    assert.deepEqual(routed.messages[1].content, [{ type: 'tool_use', id: ids[2], name: 'read', input: { path: '[PERSON_1]', offset: 3 } }]);
    assert.equal(routed.messages[2].content[0].content, '[PERSON_1] result');
    assert.equal(routed.tools.length, 12);
    assert.equal(f.entries.length, 1);
    assert.equal(f.aborted(), false);
    assert.deepEqual(await f.run({ ...request, betas: ['PRIVATE'] }, anthropic), {});
    assert.equal(f.aborted(), true);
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

test('measures tool-call arguments in Unicode code points matching text limits', async () => {
  const call = args => ({ model: 'm', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'id', type: 'function', function: { name: 'f', arguments: args } }] }] });
  const accepted = [
    JSON.stringify({ text: `PRIVATE${'😀'.repeat(16000)}` }), // 16,018 code points, 32,018 UTF-16 units
    JSON.stringify({ t: `PRIVATE${'😀'.repeat(31985)}` }), // 32,000 code points, 63,985 UTF-16 units
    JSON.stringify({ t: `PRIVATE${'x'.repeat(31985)}` }), // 32,000 code points, 32,000 UTF-16 units
  ];
  for (const args of accepted) {
    assert.ok([...args].length <= 32000);
    await withFixture(fakeFetch, async f => {
      const result = await f.run(call(args));
      assert.equal(f.aborted(), false);
      assert.deepEqual(JSON.parse(result.messages[0].tool_calls[0].function.arguments), JSON.parse(args.replace('PRIVATE', '[PERSON_1]')));
    });
  }
  const rejected = [
    JSON.stringify({ t: '😀'.repeat(31993) }), // 32,001 code points
    JSON.stringify({ t: 'x'.repeat(31993) }), // 32,001 code points
    null,
    123,
    {},
    { toString: () => '{"t":"x"}' },
  ];
  for (const args of rejected) {
    if (typeof args === 'string') assert.equal([...args].length, 32001);
    const scrubbed = [];
    await withFixture((url, options) => {
      if (url.endsWith('/scrub')) scrubbed.push(JSON.parse(options.body).text);
      return fakeFetch(url, options);
    }, async f => {
      assert.deepEqual(await f.run(call(args)), {});
      assert.equal(f.aborted(), true);
      assert.deepEqual(scrubbed, ['id', 'f']);
    });
  }
});

test('passes exempted protocol fields through unscrubbed and rejects invalid values', async () => {
  const fields = ['model', 'prompt_cache_key', 'prompt_cache_retention', 'reasoning_effort'];
  await withFixture((url, options) => {
    if (url.endsWith('/scrub')) throw Error('unexpected scrub call');
    return fakeFetch(url, options);
  }, async f => {
    const values = Object.fromEntries(fields.map(key => [key, `PRIVATE-${key}`]));
    const result = await f.run({ ...values, messages: [] });
    for (const key of fields) assert.equal(result[key], values[key]);
    assert.equal(f.aborted(), false);
    const maxValues = Object.fromEntries(fields.map(key => [key, 'x'.repeat(200)]));
    const atLimit = await f.run({ ...maxValues, messages: [] });
    for (const key of fields) assert.equal(atLimit[key], maxValues[key]);
    assert.equal(f.aborted(), false);
  });
  for (const key of fields) {
    for (const bad of [42, 'x'.repeat(201)]) {
      await withFixture(fakeFetch, async f => {
        assert.deepEqual(await f.run({ model: 'm', messages: [], [key]: bad }), {});
        assert.equal(f.aborted(), true);
      });
    }
  }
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
  for (const fetcher of cases) for (const stage of ['session', 'scrub']) await withFixture((url, options) => {
    if ((stage === 'session') === url.endsWith('/sessions')) return fetcher(url, options);
    return fakeFetch(url, options);
  }, async f => {
    assert.deepEqual(await f.run({ model: 'm', messages: [{ role: 'user', content: 'x' }] }), {}); assert.equal(f.aborted(), true);
  });
});

test('returns a harmless replacement even if abort throws', async () => {
  const handlers = {};
  neuralyzer({ registerFlag() {}, registerCommand() {}, on(name, fn) { handlers[name] = fn; } });
  assert.deepEqual(await handlers.before_provider_request({ payload: {} }, { model: { baseUrl: 'http://127.0.0.1:8787/v1' }, abort() { throw Error('abort failed'); } }), {});
});

test('session is lazy, stable, private and deleted on shutdown; restores only assistant text', async () => {
  const calls = [];
  await withFixture((url, options) => { calls.push([url, options]); return fakeFetch(url, options); }, async f => {
    assert.equal(calls.length, 0);
    const payload = { model: 'm', messages: [{ role: 'user', content: 'PRIVATE' }] };
    const masked = await f.run(payload);
    assert.equal(masked.messages[0].content, '[PERSON_1]');
    const message = { role: 'assistant', content: [{ type: 'text', text: '[PERSON_1]' }, { type: 'toolCall', id: 'id', name: 'read', arguments: { path: '[PERSON_1]' } }] };
    const restored = await f.end(message);
    assert.equal(restored.message.content[0].text, 'PRIVATE');
    assert.equal(restored.message.content[1].arguments.path, '[PERSON_1]');
    assert.equal(await f.end({ role: 'user', content: '[PERSON_1]' }), undefined);
    const again = await f.run({ model: 'm', messages: [{ role: 'assistant', content: restored.message.content[0].text }] });
    assert.equal(again.messages[0].content, '[PERSON_1]');
    assert.equal(JSON.stringify(again).includes(ID), false);
    await f.shutdown(); await f.shutdown();
    assert.equal(calls.filter(([url, opts]) => url.endsWith('/sessions') && opts.method === 'POST').length, 1);
    assert.equal(calls.filter(([url, opts]) => url.endsWith('/sessions') && opts.method === 'DELETE').length, 1);
    assert.deepEqual(await f.run(payload), {});
  });
});

test('restore failures leave finalized message masked', async () => {
  for (const response of [new Response('', { status: 404 }), new Response('{"text":1}'), new Response('{"text":"x","extra":1}')]) {
    await withFixture((url, options) => url.endsWith('/restore') ? Promise.resolve(response) : fakeFetch(url, options), async f => {
      await f.run({ model: 'm', messages: [{ role: 'user', content: 'PRIVATE' }] });
      assert.equal(await f.end({ role: 'assistant', content: [{ type: 'text', text: '[PERSON_1]' }] }), undefined);
    });
  }
});

test('local provider aborts without double scrubbing', async () => {
  await withFixture(() => { throw Error('unexpected network'); }, async f => {
    assert.deepEqual(await f.run({ model: 'neuralyzer', messages: [] }, { baseUrl: 'http://127.0.0.1:8787/v1' }), {});
    assert.equal(f.aborted(), true);
  });
});

test('before_provider_request parses baseUrl with URL rules matching guard.mjs', async () => {
  const blocked = [
    'http://127.0.0.1:8787/v1',
    'http://localhost:8787/v1',
    'https://127.0.0.1:8787',
    'HTTP://LOCALHOST:8787/',
    'http://127.0.0.1:8787?x=1',
    'http://127.0.0.1:8787#frag',
    'http://user@127.0.0.1:8787/v1',
    'http://127.0.0.1:08787/v1',
    'http://localhost:08787/v1',
    'http://127.0.0.1.:8787/v1',
    'http://127.1:8787/v1',
    'http://2130706433:8787/v1',
    'ftp://example.com/v1',
    'not a url',
    '',
    'http://127.0.0.1:87870/v1',
  ];
  const allowed = [
    undefined,
    'https://api.openai.com/v1',
    'http://example.com:8787/v1',
    'http://localhost.example.com:8787/v1',
    'http://127.0.0.1.example.com:8787/v1',
    'http://127.0.0.1:8080/v1',
    'http://localhost:11434/v1',
    'http://localhost.:8787/v1',
    'http://[::1]:8787/v1',
  ];
  const payload = { model: 'm', messages: [{ role: 'user', content: 'PRIVATE' }] };
  for (const baseUrl of blocked) {
    let called = false;
    await withFixture(() => { called = true; throw Error('unexpected network'); }, async f => {
      assert.deepEqual(await f.run(payload, { baseUrl }), {}, JSON.stringify(baseUrl));
      assert.equal(f.aborted(), true, JSON.stringify(baseUrl));
      assert.equal(called, false, JSON.stringify(baseUrl));
    });
  }
  for (const baseUrl of allowed) await withFixture(fakeFetch, async f => {
    const model = baseUrl === undefined ? {} : { baseUrl };
    assert.equal((await f.run(payload, model)).messages[0].content, '[PERSON_1]', String(baseUrl));
    assert.equal(f.aborted(), false, String(baseUrl));
  });
});

test('expired session is not replaced and tool paths are scrubbed', async () => {
  let expired = false;
  let creates = 0;
  await withFixture((url, options) => {
    if (url.endsWith('/sessions') && options.method === 'POST') creates++;
    if (expired && url.endsWith('/scrub')) return Promise.resolve(new Response('', { status: 404 }));
    return fakeFetch(url, options);
  }, async f => {
    const payload = { model: 'm', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'id', type: 'function', function: { name: 'read', arguments: '{"path":"/tmp/PRIVATE.txt"}' } }] }] };
    const result = await f.run(payload);
    assert.equal(JSON.parse(result.messages[0].tool_calls[0].function.arguments).path, '/tmp/[PERSON_1].txt');
    expired = true;
    assert.deepEqual(await f.run(payload), {});
    assert.equal(f.aborted(), true);
    assert.match(f.notices[0], /new Pi session/);
    assert.equal(creates, 1);
  });
});

test('rejects malformed session handle and extra session fields', async () => {
  for (const body of [{ session: 'bad' }, { session: ID, extra: true }]) {
    await withFixture(() => Promise.resolve(Response.json(body)), async f => {
      assert.deepEqual(await f.run({ model: 'm', messages: [] }), {});
      assert.equal(f.aborted(), true);
    });
  }
});

test('replays issued aliases while scrubbing adjacent text and rejects unknown aliases', async () => {
  await withFixture(fakeFetch, async f => {
    await f.run({ model: 'm', messages: [{ role: 'user', content: 'PRIVATE' }] });
    const replay = await f.run({ model: 'm', messages: [
      { role: 'assistant', content: '[PERSON_1] PRIVATE', tool_calls: [{ id: 'id', type: 'function', function: { name: 'read', arguments: '{"path":"[PERSON_1] PRIVATE"}' } }] },
      { role: 'tool', tool_call_id: 'id', content: '[PERSON_1] PRIVATE' },
    ] });
    assert.equal(replay.messages[0].content, '[PERSON_1] [PERSON_1]');
    assert.equal(JSON.parse(replay.messages[0].tool_calls[0].function.arguments).path, '[PERSON_1] [PERSON_1]');
    assert.equal(replay.messages[1].content, '[PERSON_1] [PERSON_1]');
    assert.deepEqual(await f.run({ model: 'm', messages: [{ role: 'user', content: '[PERSON_2]' }] }), {});
  });
});

test('does not restore aliases absent from successful outgoing requests', async () => {
  await withFixture(fakeFetch, async f => {
    await f.run({ model: 'm', messages: [{ role: 'user', content: 'PRIVATE' }] });
    const result = await f.end({ role: 'assistant', content: [{ type: 'text', text: '[PERSON_1] [PERSON_2]' }] });
    assert.equal(result.message.content[0].text, 'PRIVATE [PERSON_2]');
  });
});

test('rejects numeric arguments and schema values other than protocol constraints', async () => {
  const call = value => ({ model: 'm', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'id', type: 'function', function: { name: 'f', arguments: JSON.stringify({ pin: value }) } }] }] });
  const schema = parameters => ({ model: 'm', messages: [], tools: [{ type: 'function', function: { name: 'f', parameters } }] });
  for (const payload of [call(123), call(0), call([1]), schema({ default: 123 }), schema({ enum: [123] }), schema({ examples: [123] }), schema({ properties: { minimum: 123 } })]) {
    await withFixture(fakeFetch, async f => assert.deepEqual(await f.run(payload), {}));
  }
  const valid = { type: 'object', properties: {
    paths: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 256 } },
    startLine: { type: 'integer', minimum: 0, maximum: 100001 },
  } };
  await withFixture(fakeFetch, async f => assert.deepEqual(await f.run(schema(valid)), schema(valid)));
  for (const invalid of [{ minLength: -1 }, { maxItems: 1.5 }, { minimum: 123456789012 }, { default: { minimum: 123 } }]) {
    await withFixture(fakeFetch, async f => assert.deepEqual(await f.run(schema(invalid)), {}));
  }
});

test('Claude accepts native tool controls, not arbitrary numeric data or unexpected fields', async () => {
  const call = (name, input) => ({ model: 'claude-opus-5-5', max_tokens: 4096, messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: `mcp__pi__${name}`, input }] },
  ] });
  await withFixture(fakeFetch, async f => {
    const read = call('read', { path: 'PRIVATE', offset: 5, limit: 100 });
    assert.deepEqual(await f.run(read, claudeCode), call('read', { path: '[PERSON_1]', offset: 5, limit: 100 }));
    const edit = call('edit', { files: [{ edits: [{ startLine: 100, deleteCount: 1 }] }] });
    assert.deepEqual(await f.run(edit, claudeCode), edit);
  });
  for (const bad of [call('read', { offset: 123456789012 }), call('other', { offset: 1 }), call('edit', { nested: { startLine: 1 } })]) {
    await withFixture(fakeFetch, async f => assert.deepEqual(await f.run(bad, claudeCode), {}));
  }
});

test('long system text is scrubbed in complete lines without losing aliases or the suffix', async () => {
  await withFixture(fakeFetch, async f => {
    const instructions = 'Line of text.\n'.repeat(2500) + 'Email PRIVATE';
    const body = { model: 'claude-opus-5-5', max_tokens: 4096, system: [{ type: 'text', text: instructions }], messages: [{role:'user', content:'hello'}] };
    const result = await f.run(body, claudeCode);
    assert.equal(result.system[0].text, instructions.replace('PRIVATE', '[PERSON_1]'));
  });
});

test('retries failed session creation', async () => {
  let creates = 0;
  await withFixture((url, options) => {
    if (url.endsWith('/sessions') && options.method === 'POST' && ++creates === 1) return Promise.resolve(new Response('', { status: 500 }));
    return fakeFetch(url, options);
  }, async f => {
    const payload = { model: 'm', messages: [{ role: 'user', content: 'PRIVATE' }] };
    assert.deepEqual(await f.run(payload), {});
    assert.equal((await f.run(payload)).messages[0].content, '[PERSON_1]');
    assert.equal(creates, 2);
  });
});

test('aliases generated during a failed request are not issued', async () => {
  await withFixture((url, options) => {
    if (url.endsWith('/scrub') && JSON.parse(options.body).text === 'OTHER') return Promise.resolve(Response.json({ text: '[PERSON_2]' }));
    return fakeFetch(url, options);
  }, async f => {
    const failed = { model: 'm', messages: [{ role: 'user', content: 'OTHER' }], tools: [{ type: 'function', function: { name: 'f', parameters: { default: 123 } } }] };
    assert.deepEqual(await f.run(failed), {});
    await f.run({ model: 'm', messages: [{ role: 'user', content: 'PRIVATE' }] });
    const result = await f.end({ role: 'assistant', content: [{ type: 'text', text: '[PERSON_2]' }] });
    assert.equal(result.message.content[0].text, '[PERSON_2]');
    assert.deepEqual(await f.run({ model: 'm', messages: [{ role: 'user', content: '[PERSON_2]' }] }), {});
  });
});

test('marks each masked prompt once with a quiet shield and no text', async () => {
  await withFixture(fakeFetch, async f => {
    const prompt = { role: 'user', content: 'Email PRIVATE' };
    await f.run({ model: 'm', messages: [prompt] });
    assert.deepEqual(f.entries, [{ type: 'neuralyzer-masked', data: { masked: 'Email [PERSON_1]' } }]);
    // Tool loop: the same prompt is resent with a tool result.
    await f.run({ model: 'm', messages: [prompt, { role: 'tool', tool_call_id: 'id', content: 'PRIVATE' }] });
    // A later prompt with nothing to mask.
    await f.run({ model: 'm', messages: [prompt, { role: 'user', content: 'thanks' }] });
    assert.equal(f.entries.length, 1);
    // The same words typed again as a new prompt get their own shield.
    await f.run({ model: 'm', messages: [prompt, { role: 'user', content: 'thanks' }, { role: 'user', content: [{ type: 'input_text', text: 'Email PRIVATE' }] }] });
    assert.equal(f.entries.length, 2);
    const theme = { fg: (color, text) => '<' + color + '>' + text + '</' + color + '>' };
    const entry = { data: { masked: 'Email [PERSON_1]' } };
    const collapsed = f.renderers['neuralyzer-masked'](entry, { expanded: false }, theme);
    assert.deepEqual(collapsed.render(80), [' <dim>🛡\uFE0E</dim>']);
    // A click opens the masked text; another closes it. Ctrl+O opens every mark.
    assert.deepEqual(collapsed.handleMouse({ type: 'click', button: 'left' }), { handled: true });
    assert.deepEqual(collapsed.render(80), [' <dim>🛡\uFE0E ⌁ sent as Email [PERSON_1]</dim>']);
    assert.equal(collapsed.handleMouse({ type: 'press', button: 'left' }), undefined);
    collapsed.handleMouse({ type: 'click', button: 'left' });
    assert.deepEqual(collapsed.render(80), [' <dim>🛡\uFE0E</dim>']);
    const wrapped = f.renderers['neuralyzer-masked'](entry, { expanded: true }, theme).render(26);
    assert.deepEqual(wrapped, [' <dim>🛡\uFE0E ⌁ sent as Email</dim>', ' <dim>            [PERSON_1]</dim>']);
  });
});

test('a tool-result-only turn and a failing entry never change the scrubbed request', async () => {
  await withFixture(fakeFetch, async f => {
    f.failEntries();
    const result = await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email PRIVATE' }] });
    assert.equal(result.messages[0].content, 'Email [PERSON_1]');
    assert.equal(f.aborted(), false);
  });
  await withFixture(fakeFetch, async f => {
    await f.run({ model: 'm', messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'id', content: 'PRIVATE' }] }] });
    assert.deepEqual(f.entries, []);
  });
});

test('shares masked prompts with a layout extension by the text Pi shows', async () => {
  const marks = globalThis[Symbol.for('@pi-kaush/pi-neuralyzer/prompt-marks.v1')];
  await withFixture(fakeFetch, async f => {
    f.branch.push({ id: 'u1', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Email ' }, { type: 'text', text: 'PRIVATE' }] } });
    await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email PRIVATE' }] });
    assert.deepEqual(f.entries.at(-1), { type: 'neuralyzer-masked', data: { messageId: 'u1', masked: 'Email [PERSON_1]' } });
    assert.equal(marks.version, 1);
    assert.equal(marks.masked.get('Email PRIVATE'), 'Email [PERSON_1]');
    // A layout that draws the mark itself hides the fallback line.
    marks.layout = 'synthetic-layout';
    try {
      assert.equal(f.renderers['neuralyzer-masked']({ data: {} }, { expanded: false }, { fg: (_c, t) => t }), undefined);
    } finally { delete marks.layout; }
  });
});

test('session_shutdown during in-flight session creation or scrub returns {} without recording marks', async t => {
  const marks = globalThis[Symbol.for('@pi-kaush/pi-neuralyzer/prompt-marks.v1')];
  for (const stage of ['session', 'scrub']) await t.test(stage, async () => {
    let markStarted, release, scrubCalls = 0;
    const started = new Promise(resolve => { markStarted = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    await withFixture(async (url, options) => {
      if (url.endsWith('/scrub')) scrubCalls++;
      if ((stage === 'session') === url.endsWith('/sessions') && options.method === 'POST') {
        markStarted();
        await gate;
      }
      return fakeFetch(url, options);
    }, async f => {
      const pending = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email PRIVATE' }] });
      await started;
      const closing = f.shutdown();
      release();
      const [result] = await Promise.all([pending, closing]);
      assert.deepEqual(result, {});
      assert.equal(f.aborted(), true);
      assert.deepEqual(f.entries, []);
      assert.equal(marks.masked.size, 0);
      if (stage === 'session') assert.equal(scrubCalls, 0);
    });
  });
});

test('stale prompt completion does not corrupt newer prompt marks or duplicate entries', async t => {
  const marks = globalThis[Symbol.for('@pi-kaush/pi-neuralyzer/prompt-marks.v1')];
  const deferred = () => { let resolve; return { promise: new Promise(r => { resolve = r; }), resolve }; };
  const scrubBoth = (text) => text.replaceAll('ALICE', '[PERSON_1]').replaceAll('BOB', '[PERSON_2]');

  await t.test('older masked prompt resolving after newer masked prompt', async () => {
    let scrubs = 0;
    const gate = deferred();
    await withFixture(async (url, options) => {
      if (url.endsWith('/sessions')) return fakeFetch(url, options);
      const body = JSON.parse(options.body);
      if (++scrubs === 1) await gate.promise;
      return Response.json({ text: scrubBoth(body.text) });
    }, async f => {
      f.branch.push({ id: 'u1', type: 'message', message: { role: 'user', content: 'Email ALICE' } });
      const p1 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }] });
      await new Promise(resolve => setImmediate(resolve));
      f.branch.push({ id: 'u2', type: 'message', message: { role: 'user', content: 'Email BOB' } });
      await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }, { role: 'user', content: 'Email BOB' }] });
      gate.resolve();
      await p1;
      assert.deepEqual([...marks.masked.entries()], [['Email BOB', 'Email [PERSON_2]']]);
      await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }, { role: 'user', content: 'Email BOB' }, { role: 'tool', tool_call_id: 't1', content: 'ok' }] });
      assert.deepEqual(f.entries, [
        { type: 'neuralyzer-masked', data: { messageId: 'u2', masked: 'Email [PERSON_2]' } },
      ]);
    });
  });

  await t.test('older masked prompt resolving after newer unmasked prompt', async () => {
    let scrubs = 0;
    const gate = deferred();
    await withFixture(async (url, options) => {
      if (url.endsWith('/sessions')) return fakeFetch(url, options);
      const body = JSON.parse(options.body);
      if (++scrubs === 1) await gate.promise;
      return Response.json({ text: scrubBoth(body.text) });
    }, async f => {
      f.branch.push({ id: 'u1', type: 'message', message: { role: 'user', content: 'Email ALICE' } });
      const p1 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }] });
      await new Promise(resolve => setImmediate(resolve));
      f.branch.push({ id: 'u2', type: 'message', message: { role: 'user', content: 'thanks' } });
      await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }, { role: 'user', content: 'thanks' }] });
      gate.resolve();
      await p1;
      assert.deepEqual(f.entries, []);
      assert.deepEqual([...marks.masked.entries()], []);
    });
  });

  await t.test('older masked prompt resolving after newer masked prompt on empty branch', async () => {
    let scrubs = 0;
    const gate = deferred();
    await withFixture(async (url, options) => {
      if (url.endsWith('/sessions')) return fakeFetch(url, options);
      const body = JSON.parse(options.body);
      if (++scrubs === 1) await gate.promise;
      return Response.json({ text: scrubBoth(body.text) });
    }, async f => {
      const p1 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }] });
      await new Promise(resolve => setImmediate(resolve));
      await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }, { role: 'user', content: 'Email BOB' }] });
      gate.resolve();
      await p1;
      await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }, { role: 'user', content: 'Email BOB' }, { role: 'tool', tool_call_id: 't1', content: 'ok' }] });
      assert.deepEqual(f.entries, [
        { type: 'neuralyzer-masked', data: { masked: 'Email [PERSON_2]' } },
      ]);
    });
  });

  await t.test('new prompt appended to branch while older scrub is pending', async () => {
    const gate = deferred();
    await withFixture(async (url, options) => {
      if (url.endsWith('/sessions')) return fakeFetch(url, options);
      const body = JSON.parse(options.body);
      await gate.promise;
      return Response.json({ text: scrubBoth(body.text) });
    }, async f => {
      f.branch.push({ id: 'u1', type: 'message', message: { role: 'user', content: 'Email ALICE' } });
      const p1 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }] });
      await new Promise(resolve => setImmediate(resolve));
      f.branch.push({ id: 'u2', type: 'message', message: { role: 'user', content: 'thanks' } });
      gate.resolve();
      await p1;
      assert.deepEqual(f.entries, []);
      assert.deepEqual([...marks.masked.entries()], []);
    });
  });

  await t.test('older masked prompt stalled during session creation resolves after newer prompt', async () => {
    const sessionGate = deferred();
    let releaseSession = false;
    await withFixture(async (url, options) => {
      if (url.endsWith('/sessions') && !releaseSession) {
        releaseSession = true;
        await sessionGate.promise;
      }
      if (url.endsWith('/sessions')) return fakeFetch(url, options);
      const body = JSON.parse(options.body);
      return Response.json({ text: scrubBoth(body.text) });
    }, async f => {
      f.branch.push({ id: 'u1', type: 'message', message: { role: 'user', content: 'Email ALICE' } });
      const p1 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }] });
      await new Promise(resolve => setImmediate(resolve));
      f.branch.push({ id: 'u2', type: 'message', message: { role: 'user', content: 'thanks' } });
      const p2 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }, { role: 'user', content: 'thanks' }] });
      sessionGate.resolve();
      await p2;
      await p1;
      assert.deepEqual(f.entries, []);
      assert.deepEqual([...marks.masked.entries()], []);
    });
  });

  // Adjacent outcomes that must stay identical.
  await t.test('overlapping requests for the same prompt emit one mark even if the second fails', async () => {
    let scrubs = 0;
    const g1 = deferred(), g2 = deferred();
    await withFixture(async (url, options) => {
      if (url.endsWith('/sessions')) return fakeFetch(url, options);
      const n = ++scrubs;
      const body = JSON.parse(options.body);
      if (n === 1) await g1.promise;
      if (n === 2) { await g2.promise; return new Response('', { status: 500 }); }
      return Response.json({ text: body.text.replaceAll('PRIVATE', '[PERSON_1]') });
    }, async f => {
      f.branch.push({ id: 'u1', type: 'message', message: { role: 'user', content: 'Email PRIVATE' } });
      const p1 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email PRIVATE' }] });
      const p2 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email PRIVATE' }] });
      await new Promise(resolve => setImmediate(resolve));
      g1.resolve();
      await p1;
      g2.resolve();
      assert.deepEqual(await p2, {});
      assert.deepEqual(f.entries, [{ type: 'neuralyzer-masked', data: { messageId: 'u1', masked: 'Email [PERSON_1]' } }]);
      assert.deepEqual([...marks.masked.entries()], [['Email PRIVATE', 'Email [PERSON_1]']]);
    });
  });

  await t.test('overlapping requests for the same prompt emit one mark across resolve orders', async () => {
    for (const order of ['first', 'second', 'both']) {
      let scrubs = 0;
      const g1 = deferred(), g2 = deferred();
      await withFixture(async (url, options) => {
        if (url.endsWith('/sessions')) return fakeFetch(url, options);
        const n = ++scrubs;
        const body = JSON.parse(options.body);
        if (n === 1) await g1.promise;
        if (n === 2) await g2.promise;
        return Response.json({ text: body.text.replaceAll('PRIVATE', '[PERSON_1]') });
      }, async f => {
        f.branch.push({ id: 'u1', type: 'message', message: { role: 'user', content: 'Email PRIVATE' } });
        const p1 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email PRIVATE' }] });
        const p2 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email PRIVATE' }] });
        await new Promise(resolve => setImmediate(resolve));
        if (order === 'first') { g1.resolve(); await p1; g2.resolve(); await p2; }
        else if (order === 'second') { g2.resolve(); await p2; g1.resolve(); await p1; }
        else { g1.resolve(); g2.resolve(); await Promise.all([p1, p2]); }
        assert.deepEqual(f.entries, [{ type: 'neuralyzer-masked', data: { messageId: 'u1', masked: 'Email [PERSON_1]' } }]);
      });
    }
  });

  await t.test('sequential branch switch with fewer user messages still marks the active prompt', async () => {
    await withFixture(async (url, options) => {
      if (url.endsWith('/sessions')) return fakeFetch(url, options);
      const body = JSON.parse(options.body);
      return Response.json({ text: scrubBoth(body.text) });
    }, async f => {
      f.branch.push(
        { id: 'u1', type: 'message', message: { role: 'user', content: 'Email ALICE' } },
        { id: 'u2', type: 'message', message: { role: 'user', content: 'Email BOB' } },
      );
      await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }, { role: 'user', content: 'Email BOB' }] });
      f.branch.length = 0;
      f.branch.push({ id: 'u3', type: 'message', message: { role: 'user', content: 'Email ALICE' } });
      await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email ALICE' }] });
      assert.deepEqual(f.entries, [
        { type: 'neuralyzer-masked', data: { messageId: 'u2', masked: 'Email [PERSON_2]' } },
        { type: 'neuralyzer-masked', data: { messageId: 'u3', masked: 'Email [PERSON_1]' } },
      ]);
      assert.equal(marks.masked.get('Email ALICE'), 'Email [PERSON_1]');
    });
  });

  await t.test('unavailable branch still records masked text without messageId', async () => {
    await withFixture(fakeFetch, async f => {
      f.failBranch();
      const result = await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email PRIVATE' }] });
      assert.equal(result.messages[0].content, 'Email [PERSON_1]');
      assert.deepEqual(f.entries, [{ type: 'neuralyzer-masked', data: { masked: 'Email [PERSON_1]' } }]);
      assert.equal(marks.masked.size, 0);
    });
  });
});

test('userText and lastPrompt ignore non-string block.text', async t => {
  const marks = globalThis[Symbol.for('@pi-kaush/pi-neuralyzer/prompt-marks.v1')];
  const deferred = () => { let resolve; return { promise: new Promise(r => { resolve = r; }), resolve }; };

  const userCases = [
    {
      name: 'missing text block without earlier prompt',
      branch: [{ id: 'u_bad', type: 'message', message: { role: 'user', content: [{ type: 'text' }] } }],
      expectedEntries: [{ type: 'neuralyzer-masked', data: { masked: 'Email [PERSON_1]' } }],
      expectedMarks: [],
    },
    {
      name: 'object text block falls back to earlier valid prompt',
      branch: [
        { id: 'u1', type: 'message', message: { role: 'user', content: 'Email PRIVATE' } },
        { id: 'u_bad', type: 'message', message: { role: 'user', content: [{ type: 'text', text: { nested: true } }] } },
      ],
      expectedEntries: [{ type: 'neuralyzer-masked', data: { messageId: 'u1', masked: 'Email [PERSON_1]' } }],
      expectedMarks: [['Email PRIVATE', 'Email [PERSON_1]']],
    },
    {
      name: 'mixed valid and malformed text blocks keep only string text',
      branch: [{ id: 'u_mix', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Email ' }, { type: 'text', text: 42 }, { type: 'text', text: 'PRIVATE' }] } }],
      expectedEntries: [{ type: 'neuralyzer-masked', data: { messageId: 'u_mix', masked: 'Email [PERSON_1]' } }],
      expectedMarks: [['Email PRIVATE', 'Email [PERSON_1]']],
    },
    {
      name: 'valid multi-block with non-text block preserves text',
      branch: [{ id: 'u_ok', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Email ' }, { type: 'image' }, { type: 'text', text: 'PRIVATE' }] } }],
      expectedEntries: [{ type: 'neuralyzer-masked', data: { messageId: 'u_ok', masked: 'Email [PERSON_1]' } }],
      expectedMarks: [['Email PRIVATE', 'Email [PERSON_1]']],
    },
  ];
  for (const c of userCases) await t.test(c.name, async () => {
    await withFixture(fakeFetch, async f => {
      f.branch.push(...c.branch);
      const result = await f.run({ model: 'm', messages: [{ role: 'user', content: 'Email PRIVATE' }] });
      assert.equal(result.messages[0].content, 'Email [PERSON_1]');
      assert.deepEqual(f.entries, c.expectedEntries);
      assert.deepEqual([...marks.masked.entries()], c.expectedMarks);
    });
  });

  for (const block of [{ type: 'text' }, { type: 'input_text' }, { type: 'text', text: {} }, { type: 'input_text', text: 42 }]) {
    await t.test(`malformed request ${JSON.stringify(block)} does not clobber concurrent latestPromptKey`, async () => {
      const gate = deferred();
      let scrubs = 0;
      await withFixture(async (url, options) => {
        if (url.endsWith('/sessions')) return fakeFetch(url, options);
        if (++scrubs === 1) await gate.promise;
        return fakeFetch(url, options);
      }, async f => {
        f.branch.push({ id: 'u1', type: 'message', message: { role: 'user', content: 'Email PRIVATE' } });
        const p1 = f.run({ model: 'm', messages: [{ role: 'user', content: 'Email PRIVATE' }] });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(await f.run({ model: 'm', messages: [{ role: 'user', content: [block] }] }), {});
        assert.equal(f.aborted(), true);
        gate.resolve();
        await p1;
        assert.deepEqual(f.entries, [{ type: 'neuralyzer-masked', data: { messageId: 'u1', masked: 'Email [PERSON_1]' } }]);
        assert.deepEqual([...marks.masked.entries()], [['Email PRIVATE', 'Email [PERSON_1]']]);
      });
    });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { guardV1 } from '@pi-kaush/pi-neuralyzer/guard';
import { createNeuralyzer } from './neuralyzer.ts';

// Stand in for a verified Pi host.
const neuralyzer = createNeuralyzer(async () => '1.12.0');

const model = Object.freeze({ provider: 'demo', id: 'test', api: 'openai-completions', baseUrl: 'https://example.invalid' });
const items = Object.freeze([
  Object.freeze({ id: 'first', text: 'PRIVATE one' }),
  Object.freeze({ id: 'second', text: 'PRIVATE two' }),
]);
const request = (overrides = {}) => ({ model, configured: 'demo/test', items, ...overrides });

function fixture(t, { registered = true, locked = false, install = true } = {}) {
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `neuralyzer-absent-${randomUUID()}`);
  const handlers = {}, commands = {}, calls = [];
  let selection, confirm = true, sessions = 0, scrub = text => Response.json({ text: text.replaceAll('PRIVATE', '[PERSON_1]') });
  globalThis.fetch = async (url, options = {}) => {
    url = String(url);
    calls.push({ url, options });
    if (url.endsWith('/health')) return Response.json({ ready: true });
    if (url.endsWith('/sessions') && options.method === 'POST') {
      return Response.json({ session: (++sessions).toString(16).padStart(64, '0') });
    }
    if (url.endsWith('/sessions') && options.method === 'DELETE') return new Response(null, { status: 204 });
    if (url.endsWith('/scrub')) return scrub(JSON.parse(options.body).text, options);
    throw Error(`Unexpected synthetic request: ${url}`);
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
  });
  const pi = {
    on(name, handler) { handlers[name] = handler; },
    registerFlag() {}, getFlag: () => locked,
    registerCommand(name, command) { commands[name] = command; },
    registerShortcut() {},
    getCommands() { return registered ? [{ source: 'extension', name: 'neuralyzer' }] : []; },
  };
  const ctx = {
    hasUI: true, mode: 'tui', isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'synthetic-session' },
    signal: new AbortController().signal, abort() {},
    ui: { setStatus() {}, notify() {}, select: async () => selection, confirm: async () => confirm },
  };
  if (install) neuralyzer(pi);
  return {
    pi, ctx, calls,
    start: (reason = 'startup') => handlers.session_start({ reason }, ctx),
    stop: (reason = 'quit') => handlers.session_shutdown({ reason }, ctx),
    end: message => handlers.message_end({ message }, ctx),
    async toggle(value) { selection = value; await commands.neuralyzer.handler('', ctx); },
    setScrub(fn) { scrub = fn; },
    install() { neuralyzer(pi); },
    get sessions() { return sessions; },
  };
}

async function enabled(t, options) {
  const f = fixture(t, options);
  await f.start();
  if (!options?.locked) await f.toggle('On');
  return f;
}

async function blocked(g, input = request()) {
  let sent = false;
  assert.deepEqual(await g.run(input, () => { sent = true; }), { status: 'blocked' });
  assert.equal(sent, false);
}

test('absent and off pass the original request unchanged', async t => {
  for (const absent of [true, false]) await t.test(absent ? 'absent' : 'off', async t => {
    const f = fixture(t, { registered: !absent, install: !absent });
    if (!absent) await f.start();
    const g = guardV1(f.pi, f.ctx);
    assert.equal(g.mode, absent ? 'absent' : 'off');
    let received;
    assert.deepEqual(await g.run(request(), value => { received = value; return 'ok'; }), { status: 'sent', value: 'ok' });
    assert.equal(received.model, model);
    assert.deepEqual(received.items, items);
    assert.equal(f.calls.length, 0);
  });
});

test('an unresolved lock flag or ambiguous command cannot be mistaken for absence', async t => {
  const f = fixture(t, { registered: false, install: false });
  const argv = process.argv;
  try {
    process.argv = ['node', 'synthetic', '--neuralyzer'];
    await blocked(guardV1(f.pi, f.ctx));
  } finally {
    process.argv = argv;
  }
  f.pi.getCommands = () => [{ source: 'extension', name: 'neuralyzer:1' }];
  await blocked(guardV1(f.pi, f.ctx));
});

test('a registered command without its owner is blocked', async t => {
  const f = fixture(t, { install: false });
  const g = guardV1(f.pi, f.ctx);
  assert.equal(g.mode, 'blocked');
  await blocked(g);
});

test('manual and locked modes scrub all fields with a fresh session per run', async t => {
  for (const locked of [false, true]) await t.test(locked ? 'locked' : 'manual', async t => {
    const f = await enabled(t, { locked });
    const g = guardV1(f.pi, f.ctx);
    assert.equal(g.mode, locked ? 'locked' : 'on');
    for (let i = 0; i < 2; i++) {
      let received;
      assert.deepEqual(await g.run(request(), input => { received = input; return i; }), { status: 'sent', value: i });
      assert.equal(received.model, model);
      assert.deepEqual(received.items, [{ id: 'first', text: '[PERSON_1] one' }, { id: 'second', text: '[PERSON_1] two' }]);
      assert.ok(received.signal instanceof AbortSignal);
    }
    assert.equal(f.sessions, 2);
    const sessionHeaders = f.calls.filter(call => call.url.endsWith('/scrub')).map(call => call.options.headers['X-Neuralyzer-Session']);
    assert.equal(new Set(sessionHeaders).size, 2);
  });
});

test('protected runs reject missing, mismatched and virtual destinations', async t => {
  const f = await enabled(t);
  const g = guardV1(f.pi, f.ctx);
  for (const input of [
    request({ model: undefined }),
    request({ model: { ...model, api: 'pi-virtual' } }),
    request({ configured: undefined }),
    request({ configured: 'other/model' }),
    request({ model: { ...model, baseUrl: 'http://127.0.0.1:8787/v1' } }),
    request({ model: { ...model, baseUrl: 'http://localhost:8787/v1' } }),
    request({ model: { ...model, baseUrl: 'file:///tmp/x' } }),
  ]) await blocked(g, input);
});

test('partial, malformed, failed and cancelled scrubs never send', async t => {
  for (const kind of ['partial', 'malformed', 'failure', 'cancel']) await t.test(kind, async t => {
    const f = await enabled(t);
    let count = 0;
    const controller = new AbortController();
    f.setScrub(text => {
      count++;
      if (kind === 'cancel') { controller.abort(); return Response.json({ text }); }
      if (kind === 'failure' && count === 2) throw Error('synthetic failure');
      if (kind === 'partial' && count === 2) return new Response('', { status: 500 });
      if (kind === 'malformed' && count === 2) return Response.json({ text: 42 });
      return Response.json({ text: text.replaceAll('PRIVATE', '[PERSON_1]') });
    });
    const g = guardV1(f.pi, f.ctx, controller.signal);
    await blocked(g);
  });
});

test('257 fields keep their order, empty lines and IDs without sending IDs for scrubbing', async t => {
  const f = await enabled(t);
  const lines = Array.from({ length: 257 }, (_, i) => ({ id: 'l' + i, text: i ? 'PRIVATE ' + i : '' }));
  const g = guardV1(f.pi, f.ctx);
  const result = await g.run(request({ items: lines }), ({ items }) => items);
  assert.equal(result.status, 'sent');
  assert.equal(result.value.length, 257);
  assert.deepEqual(result.value[0], { id: 'l0', text: '' });
  assert.deepEqual(result.value[256], { id: 'l256', text: '[PERSON_1] 256' });
  assert.deepEqual(JSON.parse(f.calls.find(call => call.url.endsWith('/scrub')).options.body), { text: 'PRIVATE 1' });
  await blocked(g, request({ items: [{ id: 'l0', text: 'x'.repeat(32_001) }] }));
});

test('duplicate opaque IDs block the whole run', async t => {
  const f = await enabled(t);
  const g = guardV1(f.pi, f.ctx);
  await blocked(g, request({ items: [items[0], items[0]] }));
});

test('empty, non-array, and malformed field items block the whole run', async t => {
  const f = await enabled(t);
  const g = guardV1(f.pi, f.ctx);
  const callsBefore = f.calls.length;
  for (const bad of [
    null,
    [],
    [{ id: 'a', text: 'x', extra: 1 }],
    [{ id: 'a/b', text: 'x' }],
    [{ id: 'a'.repeat(65), text: 'x' }],
    [{ id: 'a', text: 42 }],
  ]) await blocked(g, request({ items: bad }));
  assert.equal(f.calls.length, callsBefore);
});

test('reload revokes captured guards, including retries and in-flight work', async t => {
  const f = await enabled(t);
  const old = guardV1(f.pi, f.ctx);
  let release, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.setScrub(async text => { started(); await gate; return Response.json({ text: text.replaceAll('PRIVATE', '[PERSON_1]') }); });
  let sent = false;
  const pending = old.run(request(), () => { sent = true; });
  await waiting;
  await f.stop('reload');
  f.install();
  await f.start('reload');
  release();
  assert.deepEqual(await pending, { status: 'blocked' });
  assert.equal(sent, false);
  await blocked(old);
  const fresh = guardV1(f.pi, f.ctx);
  assert.equal(fresh.mode, 'on');
  assert.deepEqual(await fresh.run(request(), () => 'new'), { status: 'sent', value: 'new' });
});

test('a second client import shares ownership; duplicate owners fail closed', async t => {
  const f = await enabled(t);
  const { guardV1: copy } = await import('./guard.mjs?copy');
  const g = copy(f.pi, f.ctx);
  assert.equal(g.mode, 'on');
  assert.deepEqual(await g.run(request(), () => 'ok'), { status: 'sent', value: 'ok' });
  f.install();
  await f.start();
  const duplicate = guardV1(f.pi, f.ctx);
  assert.equal(duplicate.mode, 'blocked');
  await blocked(duplicate);
  await blocked(g);
});

test('owner conflict stays blocked even if one of the extensions toggles', async t => {
  const f = await enabled(t, { locked: false });
  f.install();
  await f.start();
  await f.toggle('On');
  await f.toggle('Off');
  assert.equal(guardV1(f.pi, f.ctx).mode, 'blocked');
});

test('revocation aborts an in-flight provider and prevents raw retries', async t => {
  const f = fixture(t);
  await f.start();
  const off = guardV1(f.pi, f.ctx);
  await f.toggle('On');
  assert.equal(off.isCurrent(), false);
  await blocked(off);
  const on = guardV1(f.pi, f.ctx);
  let active;
  const result = await on.run(request(), async ({ signal }) => {
    active = signal;
    await f.toggle('Off');
    return 'stale';
  });
  assert.equal(active.aborted, true);
  assert.deepEqual(result, { status: 'blocked' });
  await blocked(on);
  assert.equal(guardV1(f.pi, f.ctx).mode, 'off');
});

test('only the original off generation attests to direct new/fork shutdown', async t => {
  for (const reason of ['new', 'fork']) await t.test(reason, async t => {
    const f = fixture(t);
    await f.start();
    const first = guardV1(f.pi, f.ctx);
    assert.equal(first.endedOff(reason), false);
    await f.toggle('On');
    const active = guardV1(f.pi, f.ctx);
    await f.toggle('Off');
    const last = guardV1(f.pi, f.ctx);
    await f.stop(reason);
    assert.equal(first.endedOff(reason), false);
    assert.equal(active.endedOff(reason), false);
    assert.equal(last.endedOff(reason), true);
    assert.equal(last.endedOff(reason === 'new' ? 'fork' : 'new'), false);
    await blocked(last);
  });
});

test('session replacement and stale Pi contexts do not authorize dispatch', async t => {
  const f = await enabled(t);
  const g = guardV1(f.pi, f.ctx);
  f.ctx.sessionManager.getSessionId = () => 'replacement';
  assert.equal(g.isCurrent(), false);
  await blocked(g);
  await blocked(guardV1(f.pi, f.ctx));
  Object.defineProperty(f.ctx, 'sessionManager', { get() { throw Error('stale'); } });
  assert.equal(g.isCurrent(), false);
  await blocked(guardV1(f.pi, f.ctx));
});

test('separate managers with identical session IDs do not inherit protection or reload state', async t => {
  const f = await enabled(t);
  const other = fixture(t);
  await f.stop('reload');
  await other.start('reload');
  assert.equal(guardV1(other.pi, other.ctx).mode, 'off');
  f.install();
  await f.start('reload');
  assert.equal(guardV1(f.pi, f.ctx).mode, 'on');
});

test('destination mutation during scrub blocks before dispatch and drops the temporary map', async t => {
  const f = await enabled(t);
  const target = { ...model };
  f.setScrub(() => {
    target.baseUrl = 'https://changed.invalid';
    return Response.json({ text: 'masked' });
  });
  await blocked(guardV1(f.pi, f.ctx), request({ model: target }));
  assert.equal(f.calls.at(-1).options.method, 'DELETE');
});

test('guard never gives the chat hook an extension-only restore map', async t => {
  const f = await enabled(t);
  const g = guardV1(f.pi, f.ctx);
  const result = await g.run(request(), ({ items }) => items[0].text);
  assert.deepEqual(result, { status: 'sent', value: '[PERSON_1] one' });
  assert.equal(await f.end({ role: 'assistant', content: [{ type: 'text', text: '[PERSON_1]' }] }), undefined);
  assert.equal(f.calls.some(({ url }) => url.endsWith('/restore')), false);
});

test('a stream must be consumed within the attempt lease', async t => {
  const f = await enabled(t);
  const g = guardV1(f.pi, f.ctx);
  let lease;
  const result = await g.run(request(), ({ signal }) => {
    lease = signal;
    return (async function* () { yield 'synthetic'; })();
  });
  assert.deepEqual(result, { status: 'blocked' });
  assert.equal(lease.aborted, true);
});

test('unreachable service stays locked, blocked, and never falls back to raw', async t => {
  const f = fixture(t, { locked: true });
  globalThis.fetch = async () => { throw Error('synthetic outage'); };
  await f.start();
  const g = guardV1(f.pi, f.ctx);
  assert.equal(g.mode, 'locked');
  await blocked(g);
  await blocked(g);
});

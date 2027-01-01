import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { guardV1 } from '@pi-kaush/pi-neuralyzer/guard';
import { createNeuralyzer } from './neuralyzer.ts';

// Older or unknown Pi hosts: enabling or locking must never look protected.
const model = { provider: 'demo', id: 'test', api: 'openai-completions', baseUrl: 'https://example.invalid' };
const request = { model, configured: 'demo/test', items: [{ id: 'a', text: 'synthetic' }] };

function fixture(t, { version, locked }) {
  const previousDir = process.env.PI_CODING_AGENT_DIR, previousFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = join(tmpdir(), 'neuralyzer-absent-' + randomUUID());
  const calls = [], notices = [], statuses = [], handlers = {}, commands = {};
  globalThis.fetch = async url => { calls.push(String(url)); return Response.json({ ready: true }); };
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
  });
  let aborted = false, selection;
  const pi = {
    on(name, handler) { handlers[name] = handler; }, registerFlag() {}, getFlag: () => locked,
    registerCommand(name, command) { commands[name] = command; }, registerShortcut() {},
    getCommands: () => [{ source: 'extension', name: 'neuralyzer' }],
    events: { emit() {} },
  };
  const ctx = {
    hasUI: true, mode: 'tui', isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'synthetic-session' }, signal: new AbortController().signal,
    abort() { aborted = true; },
    ui: {
      setStatus(key, text) { statuses.push(text); }, notify(message) { notices.push(message); },
      select: async () => selection, confirm: async () => true,
      theme: { fg: (_color, text) => text },
    },
  };
  createNeuralyzer(async () => version)(pi);
  return {
    pi, ctx, calls, notices, statuses, aborted: () => aborted,
    start: () => handlers.session_start({ reason: 'startup' }, ctx),
    toggle: async value => { selection = value; await commands.neuralyzer.handler('', ctx); },
    send: () => handlers.before_provider_request({ payload: { model: 'm', messages: [{ role: 'user', content: 'synthetic' }] } }, ctx),
  };
}

for (const version of ['1.0.0', '1.11.9', undefined]) {
  const name = version ?? 'an unknown version';
  test(`--neuralyzer on Pi ${name} blocks every request and the guard`, async t => {
    const f = fixture(t, { version, locked: true });
    await f.start();
    assert.match(f.notices[0], /needs Pi 1\.12\.0 or later/);
    assert.match(f.statuses.at(-1), /^🛡️ Blocked · Locked$/);
    assert.deepEqual(await f.send(), {});
    assert.equal(f.aborted(), true);
    assert.deepEqual(f.calls, []);
    const g = guardV1(f.pi, f.ctx);
    assert.equal(g.mode, 'blocked');
    assert.deepEqual(await g.run(request, () => 'raw'), { status: 'blocked' });
  });

  test(`/neuralyzer on Pi ${name} refuses On and stays ordinary off`, async t => {
    const f = fixture(t, { version, locked: false });
    await f.start();
    await f.toggle('On');
    assert.match(f.notices.at(-1), /needs Pi 1\.12\.0 or later.*stays off/);
    assert.equal(await f.send(), undefined);
    assert.equal(guardV1(f.pi, f.ctx).mode, 'off');
    assert.deepEqual(f.calls, []);
  });
}

test('Pi 1.12.0 and later can enable Neuralyzer', async t => {
  for (const version of ['1.12.0', '2.0.0']) {
    const f = fixture(t, { version, locked: false });
    await f.start();
    await f.toggle('On');
    assert.equal(guardV1(f.pi, f.ctx).mode, 'on');
  }
});

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function lifecycleFixture(t, { locked, version }) {
  const previousDir = process.env.PI_CODING_AGENT_DIR, previousFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = join(tmpdir(), 'neuralyzer-absent-' + randomUUID());
  const calls = [], notices = [];
  let handlers = {};
  globalThis.fetch = async (url, options = {}) => {
    url = String(url);
    calls.push(url);
    if (url.endsWith('/health')) return Response.json({ ready: true });
    if (url.endsWith('/sessions') && options.method === 'POST') return Response.json({ session: '0'.repeat(64) });
    if (url.endsWith('/sessions') && options.method === 'DELETE') return new Response(null, { status: 204 });
    if (url.endsWith('/scrub')) return Response.json({ text: JSON.parse(options.body).text });
    throw Error(`Unexpected synthetic request: ${url}`);
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
  });
  const pi = {
    on(name, handler) { handlers[name] = handler; }, registerFlag() {}, getFlag: () => locked,
    registerCommand() {}, registerShortcut() {},
    getCommands: () => [{ source: 'extension', name: 'neuralyzer' }],
  };
  const ctx = {
    hasUI: true, mode: 'tui', isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'synthetic-session' }, signal: new AbortController().signal,
    abort() {},
    ui: { setStatus() {}, notify(message) { notices.push(message); }, select: async () => undefined, confirm: async () => true },
  };
  const pending = deferred();
  createNeuralyzer(() => pending.promise)(pi);
  return {
    pi, ctx, calls, notices, pending,
    start: (reason = 'startup') => handlers.session_start({ reason }, ctx),
    stop: (reason = 'quit') => handlers.session_shutdown({ reason }, ctx),
    installFresh(nextVersion = version) {
      handlers = {};
      createNeuralyzer(async () => nextVersion)(pi);
      return handlers.session_start({ reason: 'reload' }, ctx);
    },
  };
}

test('session_start resolving after session_shutdown publishes nothing and leaves reload intact', async t => {
  const cases = [
    { name: 'reload with unlocked supported host', reason: 'reload', locked: false, version: '1.12.0', mode: 'on', result: { status: 'sent', value: 'ok' } },
    { name: 'reload with locked unsupported old host', reason: 'reload', locked: true, version: '1.0.0', mode: 'locked', result: { status: 'sent', value: 'ok' } },
    { name: 'quit with unlocked supported host', reason: 'quit', locked: false, version: '1.12.0', mode: 'blocked', result: { status: 'blocked' }, calls: [] },
    { name: 'quit with locked supported host', reason: 'quit', locked: true, version: '1.12.0', mode: 'blocked', result: { status: 'blocked' }, calls: [] },
    { name: 'quit with locked unsupported host', reason: 'quit', locked: true, version: '1.0.0', mode: 'blocked', result: { status: 'blocked' }, calls: [] },
  ];
  for (const c of cases) await t.test(c.name, async t => {
    const f = lifecycleFixture(t, { locked: c.locked, version: c.version });
    const oldStart = f.start('startup');
    await f.stop(c.reason);
    if (c.reason === 'reload') await f.installFresh('1.12.0');
    const callsBefore = f.calls.length;
    f.pending.resolve(c.version);
    await oldStart;
    assert.equal(guardV1(f.pi, f.ctx).mode, c.mode);
    assert.deepEqual(f.notices, []);
    if (c.calls) assert.deepEqual(f.calls, c.calls);
    else assert.equal(f.calls.length, callsBefore);
    assert.deepEqual(await guardV1(f.pi, f.ctx).run(request, () => 'ok'), c.result);
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import neuralyzer from './neuralyzer.ts';

function fixture(t, { locked = false, shortcut, ready = true } = {}) {
  const local = resolve('.local');
  mkdirSync(local, { recursive: true });
  const agentDir = mkdtempSync(join(local, 'neuralyzer-test-'));
  if (shortcut) writeFileSync(join(agentDir, 'neuralyzer.json'), JSON.stringify({ shortcut }));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    globalThis.fetch = previousFetch;
    rmSync(agentDir, { recursive: true, force: true });
  });

  const handlers = {}, flags = {}, commands = {}, shortcuts = {}, statuses = [], calls = [];
  let selection, confirmation = false, confirms = 0, selects = 0, aborted = false;
  let fetchFailure = false;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (fetchFailure) throw new Error('synthetic network failure');
    if (String(url).endsWith('/health')) return Response.json({ ready });
    throw new Error('synthetic network failure');
  };
  const pi = {
    on(name, handler) { handlers[name] = handler; },
    registerFlag(name, options) { flags[name] = options; },
    getFlag(name) { return name === 'neuralyzer' && locked; },
    registerCommand(name, options) { commands[name] = options; },
    registerShortcut(key, options) { shortcuts[key] = options; },
  };
  const ctx = {
    hasUI: true, mode: 'tui', isIdle: () => true, hasPendingMessages: () => false,
    signal: new AbortController().signal,
    abort() { aborted = true; },
    ui: {
      theme: { bold: text => `<bold>${text}</bold>`, fg: (color, text) => `<${color}>${text}</${color}>` },
      setStatus(key, text) { statuses.push({ key, text }); },
      async select() { selects++; return selection; },
      async confirm() { confirms++; return confirmation; },
      notify() {},
    },
  };
  neuralyzer(pi);
  return {
    flags, commands, shortcuts, statuses, calls, ctx,
    start: () => handlers.session_start({}, ctx),
    stop: () => handlers.session_shutdown({}, ctx),
    command: () => commands.neuralyzer.handler('', ctx),
    request: () => handlers.before_provider_request({ payload: { model: 'm', messages: [{ role: 'user', content: 'synthetic' }] } }, ctx),
    choose(value) { selection = value; },
    confirm(value) { confirmation = value; },
    failFetch() { fetchFailure = true; },
    get confirms() { return confirms; },
    get selects() { return selects; },
    get aborted() { return aborted; },
  };
}

function status(f, state) {
  const last = f.statuses.at(-1);
  assert.equal(last?.key, 'priority:neuralyzer');
  assert.match(last.text, /neuralyzer/i);
  assert.match(last.text, new RegExp(state, 'i'));
}

test('starts on, checks health with GET, and has no default shortcut', async t => {
  const f = fixture(t);
  assert.equal(f.flags.neuralyzer.type, 'boolean');
  assert.deepEqual(Object.keys(f.shortcuts), []);
  await f.start();
  const health = f.calls.find(call => call.url.endsWith('/health'));
  assert.ok(health);
  assert.equal(health.options.method ?? 'GET', 'GET');
  status(f, 'on');
  f.failFetch();
  assert.deepEqual(await f.request(), {});
  assert.equal(f.aborted, true);
});

test('footer distinguishes active, blocked and unloaded states', async t => {
  const f = fixture(t);
  await f.start();
  assert.equal(f.statuses.at(-1).text, '🔒 Neuralyzer: On');
  f.failFetch();
  await f.request();
  assert.equal(f.statuses.at(-1).text, '⛔ Neuralyzer: Blocked');
  await f.stop();
  assert.equal(f.statuses.at(-1).text, undefined);
});

test('reports unavailable when health is not ready or fails', async t => {
  await t.test('not ready', async t => {
    const f = fixture(t, { ready: false });
    await f.start();
    status(f, 'unavailable');
  });
  await t.test('fetch fails', async t => {
    const f = fixture(t);
    f.failFetch();
    await f.start();
    status(f, 'unavailable');
  });
});

test('turning off requires confirmation, bypasses requests, and can be turned on again', async t => {
  const f = fixture(t);
  await f.start();
  f.choose('Off');
  await f.command();
  assert.equal(f.confirms, 1);
  status(f, 'on');
  f.confirm(true);
  await f.command();
  assert.equal(f.confirms, 2);
  status(f, 'off');
  assert.equal(f.statuses.at(-1).text, '<bold><error>🚨 Neuralyzer: OFF</error></bold>');
  f.failFetch();
  const callsBefore = f.calls.length;
  assert.equal(await f.request(), undefined);
  assert.equal(f.calls.length, callsBefore);
  assert.equal(f.aborted, false);
  f.choose('On');
  await f.command();
  assert.equal(f.confirms, 2);
  assert.deepEqual(await f.request(), {});
  assert.equal(f.aborted, true);
});

test('canceling the selection leaves Neuralyzer on', async t => {
  const f = fixture(t);
  await f.start();
  f.choose(undefined);
  await f.command();
  assert.equal(f.confirms, 0);
  status(f, 'on');
  f.failFetch();
  assert.deepEqual(await f.request(), {});
  assert.equal(f.aborted, true);
});

test('--neuralyzer locks protection on even if disabling is confirmed', async t => {
  const f = fixture(t, { locked: true });
  await f.start();
  status(f, 'locked');
  f.choose('Off');
  f.confirm(true);
  await f.command();
  status(f, 'locked');
  f.failFetch();
  assert.deepEqual(await f.request(), {});
  assert.equal(f.aborted, true);
});

test('/neuralyzer only opens in an idle TUI with no pending messages', async t => {
  for (const [name, override] of [
    ['no UI', { hasUI: false }],
    ['non-TUI', { mode: 'rpc' }],
    ['busy', { isIdle: () => false }],
    ['pending messages', { hasPendingMessages: () => true }],
  ]) await t.test(name, async t => {
    const f = fixture(t);
    await f.start();
    Object.assign(f.ctx, override);
    f.choose('Off');
    f.confirm(true);
    await f.command();
    assert.equal(f.selects, 0);
    assert.equal(f.confirms, 0);
    f.failFetch();
    assert.deepEqual(await f.request(), {});
    assert.equal(f.aborted, true);
  });
});

test('registers the optional shortcut from the isolated Pi agent directory', async t => {
  const f = fixture(t, { shortcut: 'ctrl+shift+y' });
  assert.deepEqual(Object.keys(f.shortcuts), ['ctrl+shift+y']);
});

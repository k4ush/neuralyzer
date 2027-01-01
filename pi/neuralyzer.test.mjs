import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { guardV1 } from '@pi-kaush/pi-neuralyzer/guard';
import { createNeuralyzer } from './neuralyzer.ts';

// Stand in for a verified Pi host.
const neuralyzer = createNeuralyzer(async () => '1.12.0');

function fixture(t, { locked = false, shortcut, config, ready = true, visibility, version = '1.12.0' } = {}) {
  const previousStatus = process.env.NEURALYZER_STATUS;
  if (visibility === undefined) delete process.env.NEURALYZER_STATUS;
  else process.env.NEURALYZER_STATUS = visibility;
  t.after(() => {
    if (previousStatus === undefined) delete process.env.NEURALYZER_STATUS;
    else process.env.NEURALYZER_STATUS = previousStatus;
  });
  const local = resolve('.local');
  mkdirSync(local, { recursive: true });
  const agentDir = mkdtempSync(join(local, 'neuralyzer-test-'));
  if (config !== undefined) writeFileSync(join(agentDir, 'neuralyzer.json'), config);
  else if (shortcut) writeFileSync(join(agentDir, 'neuralyzer.json'), JSON.stringify({ shortcut }));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    globalThis.fetch = previousFetch;
    const marks = globalThis[Symbol.for('@pi-kaush/pi-neuralyzer/prompt-marks.v1')];
    if (marks) {
      marks.masked.clear();
      marks.expanded.clear();
      delete marks.layout;
    }
    rmSync(agentDir, { recursive: true, force: true });
  });

  const handlers = {}, flags = {}, commands = {}, shortcuts = {}, statuses = [], events = [], statusCalls = [], calls = [], notices = [];
  let selection, confirmation = false, confirms = 0, selects = 0, aborted = false;
  let fetchFailure = false, onSelect, onConfirm;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (fetchFailure) throw new Error('synthetic network failure');
    if (String(url).endsWith('/health')) return Response.json({ ready });
    throw new Error('synthetic network failure');
  };
  const pi = {
    events: { emit(name, payload) { events.push({ name, payload }); statusCalls.push({ name, payload }); } },
    on(name, handler) { handlers[name] = handler; },
    registerFlag(name, options) { flags[name] = options; },
    getFlag(name) { return name === 'neuralyzer' && locked; },
    registerCommand(name, options) { commands[name] = options; },
    registerShortcut(key, options) { shortcuts[key] = options; },
  };
  const ctx = {
    hasUI: true, mode: 'tui', isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'synthetic-session' },
    signal: new AbortController().signal,
    abort() { aborted = true; },
    ui: {
      theme: { bold: text => `<bold>${text}</bold>`, fg: (color, text) => `<${color}>${text}</${color}>` },
      setStatus(key, text) { statuses.push({ key, text }); statusCalls.push({ key, text }); },
      async select() { selects++; await onSelect?.(); return selection; },
      async confirm() { confirms++; await onConfirm?.(); return confirmation; },
      notify(message) { notices.push(message); },
    },
  };
  (version === '1.12.0' ? neuralyzer : createNeuralyzer(async () => version))(pi);
  return {
    pi, flags, commands, shortcuts, statuses, events, statusCalls, calls, notices, ctx,
    start: (reason = 'startup') => handlers.session_start({ reason }, ctx),
    stop: (reason = 'quit') => handlers.session_shutdown({ reason }, ctx),
    reload: async () => {
      await handlers.session_shutdown({ reason: 'reload' }, ctx);
      neuralyzer(pi);
      await handlers.session_start({ reason: 'reload' }, ctx);
    },
    command: () => commands.neuralyzer.handler('', ctx),
    async selectModel(model) {
      const previousModel = ctx.model;
      ctx.model = model;
      await handlers.model_select({ model, previousModel, source: 'set' }, ctx);
    },
    beforeAgentStart: () => handlers.before_agent_start({ prompt: 'synthetic' }, ctx),
    beforeModelCall: () => handlers.context_with_system({ messages: [] }, ctx),
    request: () => handlers.before_provider_request({ payload: { model: 'm', messages: [{ role: 'user', content: 'synthetic' }] } }, ctx),
    choose(value) { selection = value; },
    confirm(value) { confirmation = value; },
    setLocked(value) { locked = value; },
    onSelect(fn) { onSelect = fn; },
    onConfirm(fn) { onConfirm = fn; },
    failFetch() { fetchFailure = true; },
    get confirms() { return confirms; },
    get selects() { return selects; },
    get aborted() { return aborted; },
  };
}

function status(f, state) {
  const last = f.statuses.at(-1);
  assert.equal(last?.key, 'priority:neuralyzer');
  assert.match(last.text, /^🛡️ /);
  assert.match(last.text, new RegExp(state, 'i'));
}

async function turnOn(f) {
  await f.start();
  f.choose('On');
  await f.command();
}

const claudeCode = { provider: 'claude-code', api: 'claude-code-stream-json' };

test('locked Claude Code sessions show Blocked and abort before starting a turn', async t => {
  const f = fixture(t, { locked: true });
  f.ctx.model = claudeCode;
  await f.start();
  status(f, 'Blocked');
  assert.equal(f.calls.length, 0);
  await f.beforeAgentStart();
  assert.equal(f.aborted, true);
  assert.match(f.notices.at(-1), /Claude Code.*switch/i);
});

test('switching to Claude Code blocks the next model call and switching away restores On', async t => {
  const f = fixture(t);
  await turnOn(f);
  await f.selectModel(claudeCode);
  status(f, 'Blocked');
  await f.beforeModelCall();
  assert.equal(f.aborted, true);
  await f.selectModel({ provider: 'openai-codex', api: 'openai-codex-responses' });
  status(f, 'On');
});

test('Claude Code sends normally while off, but turning Neuralyzer on blocks it', async t => {
  const f = fixture(t);
  f.ctx.model = claudeCode;
  await f.start();
  await f.beforeAgentStart();
  assert.equal(f.aborted, false);
  f.choose('On');
  await f.command();
  status(f, 'Blocked');
  assert.equal(f.calls.length, 0);
  await f.beforeAgentStart();
  assert.equal(f.aborted, true);
});

test('ordinary sessions start off without a footer or service request', async t => {
  const f = fixture(t);
  await f.start();
  assert.equal(f.statuses.at(-1)?.text, undefined);
  assert.equal(await f.request(), undefined);
  assert.equal(f.calls.length, 0);
  f.choose('On');
  await f.command();
  f.choose('Off');
  f.confirm(true);
  await f.command();
  assert.equal(f.statuses.at(-1)?.text, undefined);
});

test('a manual on setting survives extension reload within the session', async t => {
  const f = fixture(t);
  await turnOn(f);
  await f.reload();
  status(f, 'on');
  f.failFetch();
  assert.deepEqual(await f.request(), {});
  assert.equal(f.aborted, true);
});

test('none hides even failures without weakening locked mode', async t => {
  const f = fixture(t, { locked: true, ready: false, visibility: 'none' });
  await f.start();
  assert.deepEqual(await f.request(), {});
  assert.ok(f.aborted);
  assert.ok(f.statuses.every(status => status.text === undefined));
  assert.deepEqual(f.events, []);
});

test('all shows the disabled state', async t => {
  const f = fixture(t, { visibility: 'all' });
  await f.start();
  assert.equal(f.statuses.at(-1).text, '🛡️ <dim>Off</dim>');
});

test('footer emits narrow variants immediately after visible statuses', async t => {
  const f = fixture(t, { visibility: 'all' });
  await f.start();
  f.choose('On');
  await f.command();
  f.failFetch();
  await f.request();
  f.setLocked(true);
  await f.start();
  await f.request();
  await f.stop();

  const pairs = [
    ['Off', '🚫'], ['Checking', '…'], ['On', '✓'], ['Blocked', '⛔'],
    ['Checking · Locked', '…'], ['Unavailable · Locked', '⚠️'], ['Blocked · Locked', '⛔'],
  ];
  assert.deepEqual(f.statusCalls, [
    ...pairs.flatMap(([state, icon]) => {
      const text = `🛡️ <dim>${state}</dim>`;
      return [
        { key: 'priority:neuralyzer', text },
        { name: 'status:variants', payload: { key: 'priority:neuralyzer', text, variants: [`🛡️${icon}`] } },
      ];
    }),
    { key: 'priority:neuralyzer', text: undefined },
  ]);
});

test('locked On emits a lock variant', async t => {
  const f = fixture(t, { locked: true });
  await f.start();
  assert.deepEqual(f.events.at(-1), {
    name: 'status:variants',
    payload: { key: 'priority:neuralyzer', text: '🛡️ <dim>On · Locked</dim>', variants: ['🛡️🔒'] },
  });
});

test('turning on checks health with GET, with no default shortcut', async t => {
  const f = fixture(t);
  assert.deepEqual(Object.keys(f.shortcuts), []);
  await turnOn(f);
  const health = f.calls.find(call => call.url.endsWith('/health'));
  assert.ok(health);
  assert.equal(health.options.method ?? 'GET', 'GET');
  status(f, 'on');
});

test('footer distinguishes active, blocked and unloaded states', async t => {
  const f = fixture(t);
  await turnOn(f);
  assert.equal(f.statuses.at(-1).text, '🛡️ <dim>On</dim>');
  f.failFetch();
  await f.request();
  assert.equal(f.statuses.at(-1).text, '🛡️ <dim>Blocked</dim>');
  await f.stop();
  assert.equal(f.statuses.at(-1).text, undefined);
});

test('reports unavailable when health is not ready or fails', async t => {
  await t.test('not ready', async t => {
    const f = fixture(t, { locked: true, ready: false });
    await f.start();
    status(f, 'unavailable');
  });
  await t.test('fetch fails', async t => {
    const f = fixture(t, { locked: true });
    f.failFetch();
    await f.start();
    status(f, 'unavailable');
  });
});

test('turning off requires confirmation, bypasses requests, and can be turned on again', async t => {
  const f = fixture(t, { visibility: 'all' });
  await turnOn(f);
  f.choose('Off');
  await f.command();
  assert.equal(f.confirms, 1);
  status(f, 'on');
  f.confirm(true);
  await f.command();
  assert.equal(f.confirms, 2);
  assert.equal(f.statuses.at(-1).text, '🛡️ <dim>Off</dim>');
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
  await turnOn(f);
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
  assert.equal(f.statuses.at(-1).text, '🛡️ <dim>On · Locked</dim>');
  f.choose('Off');
  f.confirm(true);
  await f.command();
  status(f, 'locked');
  f.failFetch();
  assert.deepEqual(await f.request(), {});
  assert.equal(f.statuses.at(-1).text, '🛡️ <dim>Blocked · Locked</dim>');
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
    await turnOn(f);
    Object.assign(f.ctx, override);
    f.choose('Off');
    f.confirm(true);
    await f.command();
    assert.equal(f.selects, 1);
    assert.equal(f.confirms, 0);
    f.failFetch();
    assert.deepEqual(await f.request(), {});
    assert.equal(f.aborted, true);
  });
});

test('/neuralyzer aborts the change if Pi becomes busy or gets pending messages mid-dialog', async t => {
  const cases = [
    { name: 'busy during select (Off)', when: 'select', override: { isIdle: () => false }, startOn: true, selection: 'Off', confirms: 0, staysOn: true },
    { name: 'pending messages during select (On)', when: 'select', override: { hasPendingMessages: () => true }, startOn: false, selection: 'On', confirms: 0, staysOn: false },
    { name: 'busy during confirm (Off)', when: 'confirm', override: { isIdle: () => false }, startOn: true, selection: 'Off', confirms: 1, staysOn: true },
    { name: 'pending messages during confirm (Off)', when: 'confirm', override: { hasPendingMessages: () => true }, startOn: true, selection: 'Off', confirms: 1, staysOn: true },
  ];
  for (const c of cases) await t.test(c.name, async t => {
    const f = fixture(t);
    if (c.startOn) await turnOn(f);
    else await f.start();
    const healthBefore = f.calls.filter(call => call.url.endsWith('/health')).length;
    f.choose(c.selection);
    f.confirm(true);
    const becomeBusy = () => { Object.assign(f.ctx, c.override); };
    if (c.when === 'select') f.onSelect(becomeBusy);
    else f.onConfirm(becomeBusy);
    await f.command();
    assert.equal(f.confirms, c.confirms);
    assert.equal(f.calls.filter(call => call.url.endsWith('/health')).length, healthBefore);
    f.failFetch();
    if (c.staysOn) {
      status(f, 'on');
      assert.deepEqual(await f.request(), {});
      assert.equal(f.aborted, true);
    } else {
      assert.equal(f.statuses.at(-1)?.text, undefined);
      assert.equal(await f.request(), undefined);
      assert.equal(f.aborted, false);
    }
  });
});

test('registers the optional shortcut from the isolated Pi agent directory', async t => {
  const f = fixture(t, { shortcut: 'ctrl+shift+y' });
  assert.deepEqual(Object.keys(f.shortcuts), ['ctrl+shift+y']);
});

test('ignores malformed or invalid neuralyzer.json shortcut configs without crashing', async t => {
  for (const [name, config] of [
    ['malformed JSON', '{'],
    ['invalid shortcut', JSON.stringify({ shortcut: 'bad' })],
    ['duplicate modifier', JSON.stringify({ shortcut: 'ctrl+ctrl+y' })],
    ['non-string shortcut', JSON.stringify({ shortcut: 42 })],
  ]) await t.test(name, async t => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    t.after(() => { console.warn = originalWarn; });
    const f = fixture(t, { config });
    assert.deepEqual(Object.keys(f.shortcuts), []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /invalid shortcut configuration/i);
    await f.start();
    assert.equal(await f.request(), undefined);
  });
});

test('a resumed session restores which prompts went out masked', async t => {
  const f = fixture(t);
  f.ctx.sessionManager.getBranch = () => [
    { id: 'u1', type: 'message', message: { role: 'user', content: 'Resumed PRIVATE prompt' } },
    { id: 'e1', type: 'custom', customType: 'neuralyzer-masked', data: { messageId: 'u1', masked: 'Resumed [PERSON_1] prompt' } },
    { id: 'u2', type: 'message', message: { role: 'user', content: 'Unmasked prompt' } },
  ];
  await f.start('resume');
  const marks = globalThis[Symbol.for('@pi-kaush/pi-neuralyzer/prompt-marks.v1')];
  assert.equal(marks.masked.get('Resumed PRIVATE prompt'), 'Resumed [PERSON_1] prompt');
  assert.equal(marks.masked.has('Unmasked prompt'), false);
});

test('a resumed session ignores non-string block.text in userText', async t => {
  const f = fixture(t);
  f.ctx.sessionManager.getBranch = () => [
    { id: 'u_missing', type: 'message', message: { role: 'user', content: [{ type: 'text' }] } },
    { id: 'e_missing', type: 'custom', customType: 'neuralyzer-masked', data: { messageId: 'u_missing', masked: 'M1' } },
    { id: 'u_obj', type: 'message', message: { role: 'user', content: [{ type: 'text', text: {} }] } },
    { id: 'e_obj', type: 'custom', customType: 'neuralyzer-masked', data: { messageId: 'u_obj', masked: 'M2' } },
    { id: 'u_null', type: 'message', message: { role: 'user', content: [{ type: 'text', text: null }] } },
    { id: 'e_null', type: 'custom', customType: 'neuralyzer-masked', data: { messageId: 'u_null', masked: 'M3' } },
    { id: 'u_mixed', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Hi ' }, { type: 'text' }, { type: 'text', text: 'PRIVATE' }] } },
    { id: 'e_mixed', type: 'custom', customType: 'neuralyzer-masked', data: { messageId: 'u_mixed', masked: 'Hi [PERSON_1]' } },
    { id: 'u_ok', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Ok ' }, { type: 'image' }, { type: 'text', text: 'PRIVATE' }] } },
    { id: 'e_ok', type: 'custom', customType: 'neuralyzer-masked', data: { messageId: 'u_ok', masked: 'Ok [PERSON_1]' } },
    { id: 'u_input', type: 'message', message: { role: 'user', content: [{ type: 'input_text', text: 'Ignored' }] } },
    { id: 'e_input', type: 'custom', customType: 'neuralyzer-masked', data: { messageId: 'u_input', masked: 'M_IN' } },
  ];
  await f.start('resume');
  const marks = globalThis[Symbol.for('@pi-kaush/pi-neuralyzer/prompt-marks.v1')];
  assert.deepEqual([...marks.masked.entries()], [
    ['Hi PRIVATE', 'Hi [PERSON_1]'],
    ['Ok PRIVATE', 'Ok [PERSON_1]'],
  ]);
});

test('session_start clears prior prompt marks while preserving reference, version, layout, and new branch marks', async t => {
  const marks = globalThis[Symbol.for('@pi-kaush/pi-neuralyzer/prompt-marks.v1')];
  const cases = [
    {
      name: 'resume with shared unmasked text and new masked prompt',
      reason: 'resume',
      branch: () => [
        { id: 'u1', type: 'message', message: { role: 'user', content: 'Shared PRIVATE prompt' } },
        { id: 'u2', type: 'message', message: { role: 'user', content: 'Session B PRIVATE' } },
        { id: 'e2', type: 'custom', customType: 'neuralyzer-masked', data: { messageId: 'u2', masked: 'Session B [PERSON_1]' } },
        { id: 'u3', type: 'message', message: { role: 'user', content: 'Unmasked B prompt' } },
      ],
      expectedMasked: [['Session B PRIVATE', 'Session B [PERSON_1]']],
      absent: ['Shared PRIVATE prompt', 'Unmasked B prompt'],
    },
    {
      name: 'startup with empty branch',
      reason: 'startup',
      branch: () => [],
      expectedMasked: [],
      absent: ['Shared PRIVATE prompt'],
    },
    {
      name: 'new session when getBranch throws',
      reason: 'new',
      branch: () => { throw new Error('synthetic branch failure'); },
      expectedMasked: [],
      absent: ['Shared PRIVATE prompt'],
    },
  ];
  for (const c of cases) await t.test(c.name, async t => {
    marks.masked.clear();
    marks.expanded.clear();
    delete marks.layout;
    t.after(() => {
      marks.masked.clear();
      marks.expanded.clear();
      delete marks.layout;
    });
    const first = fixture(t);
    first.ctx.sessionManager.getBranch = () => [
      { id: 'a1', type: 'message', message: { role: 'user', content: 'Shared PRIVATE prompt' } },
      { id: 'ae1', type: 'custom', customType: 'neuralyzer-masked', data: { messageId: 'a1', masked: 'Shared [PERSON_1] prompt' } },
    ];
    await first.start('resume');
    marks.layout = 'synthetic-layout';
    marks.expanded.add('Shared PRIVATE prompt');

    const second = fixture(t);
    second.ctx.sessionManager.getBranch = c.branch;
    await second.start(c.reason);

    assert.equal(globalThis[Symbol.for('@pi-kaush/pi-neuralyzer/prompt-marks.v1')], marks);
    assert.equal(marks.version, 1);
    assert.equal(marks.layout, 'synthetic-layout');
    assert.deepEqual([...marks.masked.entries()], c.expectedMasked);
    assert.deepEqual([...marks.expanded.values()], []);
    for (const text of c.absent) assert.equal(marks.masked.has(text), false);
  });
});

test('/neuralyzer respects --neuralyzer set while its dialog is open', async t => {
  const cases = [
    { name: 'Off selected during select', when: 'select', selection: 'Off', version: '1.12.0', confirms: 0, mode: 'locked', status: '🛡️ <dim>On · Locked</dim>', healthCalls: 1, notices: [] },
    { name: 'Off confirmed during confirm', when: 'confirm', selection: 'Off', version: '1.12.0', confirms: 1, mode: 'locked', status: '🛡️ <dim>On · Locked</dim>', healthCalls: 1, notices: [] },
    { name: 'On selected on supported host', when: 'select', selection: 'On', version: '1.12.0', confirms: 0, mode: 'locked', status: '🛡️ <dim>On · Locked</dim>', healthCalls: 1, notices: [] },
    { name: 'On selected on unsupported host', when: 'select', selection: 'On', version: '1.0.0', confirms: 0, mode: 'blocked', status: '🛡️ <dim>Blocked · Locked</dim>', healthCalls: 0, notices: ['Neuralyzer needs Pi 1.12.0 or later (found 1.0.0). Requests are blocked for this run.'] },
  ];
  for (const c of cases) await t.test(c.name, async t => {
    const f = fixture(t, { locked: false, version: c.version });
    f.choose(c.selection);
    f.confirm(true);
    const lock = async () => { f.setLocked(true); await f.start(); };
    if (c.when === 'select') f.onSelect(lock);
    else f.onConfirm(lock);
    await f.command();
    assert.equal(f.confirms, c.confirms);
    assert.equal(guardV1(f.pi, f.ctx).mode, c.mode);
    assert.equal(f.statuses.at(-1)?.text, c.status);
    assert.equal(f.calls.filter(call => call.url.endsWith('/health')).length, c.healthCalls);
    assert.deepEqual(f.notices, c.notices);
    f.failFetch();
    assert.deepEqual(await f.request(), {});
    assert.equal(f.aborted, true);
  });
});

test('/neuralyzer preserves unsupported state if session_start resolves during Off confirm', async t => {
  const f = fixture(t, { locked: false, version: '1.0.0' });
  f.choose('Off');
  f.confirm(true);
  f.onConfirm(() => f.start());
  await f.command();
  assert.equal(f.confirms, 1);
  assert.equal(guardV1(f.pi, f.ctx).mode, 'off');
  assert.equal(f.statuses.at(-1)?.text, undefined);
  assert.deepEqual(f.notices, []);
  f.choose('On');
  await f.command();
  assert.equal(guardV1(f.pi, f.ctx).mode, 'off');
  assert.deepEqual(f.notices, ['Neuralyzer needs Pi 1.12.0 or later (found 1.0.0). Neuralyzer stays off.']);
  assert.equal(f.calls.filter(call => call.url.endsWith('/health')).length, 0);
  assert.equal(await f.request(), undefined);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('stale /health probe does not overwrite concurrent status changes or re-render Off', async t => {
  const cases = [
    {
      name: 'Blocked kept when passing /health fetch resolves late',
      expected: '🛡️ <dim>Blocked</dim>',
      run: async (f, d, jsonD, healthStarted) => {
        await f.start();
        f.choose('On');
        const pending = f.command();
        await healthStarted.promise;
        f.failFetch();
        await f.request();
        assert.equal(f.statuses.at(-1)?.text, '🛡️ <dim>Blocked</dim>');
        const before = f.statuses.length;
        d.resolve(Response.json({ ready: true }));
        await pending;
        return before;
      },
    },
    {
      name: 'Blocked kept when failing /health fetch rejects late',
      expected: '🛡️ <dim>Blocked</dim>',
      run: async (f, d, jsonD, healthStarted) => {
        await f.start();
        f.choose('On');
        const pending = f.command();
        await healthStarted.promise;
        f.failFetch();
        await f.request();
        assert.equal(f.statuses.at(-1)?.text, '🛡️ <dim>Blocked</dim>');
        const before = f.statuses.length;
        d.reject(new Error('late health failure'));
        await pending;
        return before;
      },
    },
    {
      name: 'Blocked kept when passing response.json() resolves late',
      expected: '🛡️ <dim>Blocked</dim>',
      run: async (f, d, jsonD, healthStarted, jsonStarted) => {
        await f.start();
        f.choose('On');
        const pending = f.command();
        await healthStarted.promise;
        d.resolve({ ok: true, redirected: false, json: () => { jsonStarted.resolve(); return jsonD.promise; } });
        await jsonStarted.promise;
        f.failFetch();
        await f.request();
        assert.equal(f.statuses.at(-1)?.text, '🛡️ <dim>Blocked</dim>');
        const before = f.statuses.length;
        jsonD.resolve({ ready: true });
        await pending;
        return before;
      },
    },
    {
      name: 'On from request kept when stale /health fetch rejects late',
      succeedRequests: true,
      expected: '🛡️ <dim>On</dim>',
      run: async (f, d, jsonD, healthStarted) => {
        await f.start();
        f.choose('On');
        const pending = f.command();
        await healthStarted.promise;
        await f.request();
        assert.equal(f.statuses.at(-1)?.text, '🛡️ <dim>On</dim>');
        const before = f.statuses.length;
        d.reject(new Error('late health failure'));
        await pending;
        return before;
      },
    },
    {
      name: 'reload -> Off -> On keeps newer On over stale failing /health',
      secondHealth: Response.json({ ready: true }),
      expected: '🛡️ <dim>On</dim>',
      run: async (f, d, jsonD, healthStarted) => {
        await f.start();
        f.choose('On');
        await f.command();
        // Reload starts an unlocked session_start check() that does not hold `choosing`.
        await f.stop('reload');
        neuralyzer(f.pi);
        const first = f.start('reload');
        await healthStarted.promise;
        f.choose('Off');
        f.confirm(true);
        await f.command();
        f.choose('On');
        await f.command();
        assert.equal(f.statuses.at(-1)?.text, '🛡️ <dim>On</dim>');
        const before = f.statuses.length;
        d.reject(new Error('stale failure'));
        await first;
        return before;
      },
    },
    {
      name: 'reload -> Off -> On keeps newer Unavailable over stale passing /health',
      secondHealth: Response.json({ ready: false }),
      expected: '🛡️ <dim>Unavailable</dim>',
      run: async (f, d, jsonD, healthStarted) => {
        await f.start();
        f.choose('On');
        await f.command();
        await f.stop('reload');
        neuralyzer(f.pi);
        const first = f.start('reload');
        await healthStarted.promise;
        f.choose('Off');
        f.confirm(true);
        await f.command();
        f.choose('On');
        await f.command();
        assert.equal(f.statuses.at(-1)?.text, '🛡️ <dim>Unavailable</dim>');
        const before = f.statuses.length;
        d.resolve(Response.json({ ready: true }));
        await first;
        return before;
      },
    },
    {
      name: 'reload -> Off stays hidden with no redundant setStatus call',
      expected: undefined,
      run: async (f, d, jsonD, healthStarted) => {
        await f.start();
        f.choose('On');
        await f.command();
        await f.stop('reload');
        neuralyzer(f.pi);
        const first = f.start('reload');
        await healthStarted.promise;
        f.choose('Off');
        f.confirm(true);
        await f.command();
        const before = f.statuses.length;
        d.resolve(Response.json({ ready: true }));
        await first;
        return before;
      },
    },
  ];
  for (const c of cases) await t.test(c.name, async t => {
    const f = fixture(t);
    const d = deferred();
    const jsonD = deferred();
    const healthStarted = deferred();
    const jsonStarted = deferred();
    let healthCount = 0;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const target = String(url);
      if (target.endsWith('/health')) {
        healthCount++;
        const staleIndex = c.name.startsWith('reload') ? 2 : 1;
        if (healthCount < staleIndex) return Response.json({ ready: true });
        if (healthCount === staleIndex) {
          healthStarted.resolve();
          return d.promise;
        }
        return c.secondHealth.clone();
      }
      if (c.succeedRequests && target.endsWith('/sessions')) {
        return Response.json({ session: 'a'.repeat(64) });
      }
      if (c.succeedRequests && target.endsWith('/scrub')) {
        return Response.json({ text: 'synthetic' });
      }
      return baseFetch(url, options);
    };
    const before = await c.run(f, d, jsonD, healthStarted, jsonStarted);
    assert.equal(f.statuses.at(-1)?.text, c.expected);
    assert.equal(f.statuses.length, before);
  });
});

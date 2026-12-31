// Run against a separately started local server: node --test tests/provider.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

const base = 'http://127.0.0.1:8787';
const model = 'neuralyzer';
const last = 'Email synthetic.person@example.test';
const chat = (messages, extra = {}) => ({ model, messages, ...extra });
const user = content => ({ role: 'user', content });

async function request(path, body, headers = {}, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(base + path, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  return { response, text: await response.text() };
}

async function scrub(text, session) {
  const result = await request('/scrub', { text }, sessionHeaders(session));
  assert.equal(result.response.status, 200);
  const output = JSON.parse(result.text);
  assert.equal(typeof output.text, 'string');
  return output.text;
}

function sessionHeaders(session) {
  return session === undefined ? {} : { 'X-Neuralyzer-Session': session };
}

function checkMasked(text, secret, label = 'EMAIL') {
  assert.match(text, new RegExp(`\\[${label}_[1-9][0-9]*\\]`));
  assert.ok(!text.includes(secret), 'response exposed synthetic input');
}

function rawPost(path, body, headers) {
  const payload = Buffer.from(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: 8787,
      path,
      method: 'POST',
      headers: { 'content-length': payload.length, ...headers },
      timeout: 120000,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(payload);
  });
}

async function rejected(body, headers = {}, path = '/v1/chat/completions') {
  const result = await request(path, body, headers);
  assert.ok(result.response.status >= 400 && result.response.status < 500,
    `expected client error, got ${result.response.status}`);
  assert.ok(!result.text.includes('synthetic-raw-echo-marker'), 'error exposed request content');
  assert.ok(!result.text.includes('synthetic-auth-marker'), 'error exposed authorization');
}

test('health and models need no credentials', async () => {
  const health = await request('/health');
  assert.equal(health.response.status, 200);
  assert.equal(JSON.parse(health.text).ready, true);
  const models = await request('/v1/models');
  assert.equal(models.response.status, 200);
  const list = JSON.parse(models.text);
  assert.equal(list.object, 'list');
  assert.ok(Array.isArray(list.data));
  assert.ok(list.data.some(entry => entry.id === model));
});

test('/scrub protects bank labels with spaces and hash delimiters', async () => {
  for (const label of ['account #', 'routing number', 'account']) {
    const masked = await scrub(label + ' 123456789');
    assert.doesNotMatch(masked, /123456789/);
  }
});

test('/scrub masks routing and account numbers', async () => {
  for (const [label, number] of [['routing number', '123456789'], ['account number', '123456789012']]) {
    const output = await scrub(`${label}: ${number}`);
    checkMasked(output, number, 'ACCOUNT');
  }
});

test('chat masks only the last user message and ignores history and tools', async () => {
  const expected = await scrub(last);
  checkMasked(expected, 'synthetic.person@example.test');
  const body = chat([
    { role: 'system', content: 'synthetic-system-marker' },
    user('synthetic-earlier-user-marker'),
    { role: 'assistant', content: 'synthetic-assistant-marker' },
    user(last),
  ], {
    tools: [{ type: 'function', function: { name: 'synthetic_tool', description: 'Never call this',
      parameters: { type: 'object', properties: {} } } }],
    tool_choice: 'auto',
  });
  const result = await request('/v1/chat/completions', body,
    { authorization: 'Bearer synthetic-auth-marker' });
  assert.equal(result.response.status, 200);
  const completion = JSON.parse(result.text);
  assert.equal(completion.object, 'chat.completion');
  assert.equal(completion.model, model);
  assert.equal(completion.choices.length, 1);
  assert.equal(completion.choices[0].message.role, 'assistant');
  assert.equal(completion.choices[0].message.content, expected);
  assert.equal(completion.choices[0].finish_reason, 'stop');
  assert.ok(!completion.choices[0].message.tool_calls?.length);
  for (const marker of ['synthetic-system-marker', 'synthetic-earlier-user-marker',
    'synthetic-assistant-marker', 'synthetic-auth-marker', 'synthetic.person@example.test']) {
    assert.ok(!result.text.includes(marker), 'response exposed ignored or unmasked input');
  }
});

test('text parts join with newlines', async () => {
  const parts = ['Email synthetic.person@example.test', 'account number: 123456789012'];
  const expected = await scrub(parts.join('\n'));
  checkMasked(expected, 'synthetic.person@example.test');
  checkMasked(expected, '123456789012', 'ACCOUNT');
  const result = await request('/v1/chat/completions', chat([
    user(parts.map(text => ({ type: 'text', text }))),
  ]));
  assert.equal(result.response.status, 200);
  const completion = JSON.parse(result.text);
  assert.equal(completion.choices[0].message.role, 'assistant');
  assert.equal(completion.choices[0].message.content, expected);
});

test('stream emits OpenAI SSE chunks and DONE', async () => {
  const expected = await scrub(last);
  const result = await request('/v1/chat/completions', chat([user(last)], { stream: true }));
  assert.equal(result.response.status, 200);
  assert.match(result.response.headers.get('content-type') ?? '', /^text\/event-stream\b/i);
  const events = result.text.replace(/\r\n/g, '\n').split('\n\n').filter(Boolean);
  const data = events.map(event => {
    const lines = event.split('\n');
    assert.ok(lines.every(line => line.startsWith('data:') || line.startsWith(':')));
    return lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
  }).filter(Boolean);
  assert.equal(data.at(-1), '[DONE]');
  assert.equal(data.filter(value => value === '[DONE]').length, 1);
  let content = '';
  let role;
  let finish;
  for (const value of data.slice(0, -1)) {
    const chunk = JSON.parse(value);
    assert.equal(chunk.object, 'chat.completion.chunk');
    assert.equal(chunk.model, model);
    assert.equal(chunk.choices.length, 1);
    const choice = chunk.choices[0];
    if (choice.delta.role !== undefined) role = choice.delta.role;
    if (choice.delta.content !== undefined) content += choice.delta.content;
    assert.ok(!choice.delta.tool_calls?.length);
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) finish = choice.finish_reason;
  }
  assert.equal(role, 'assistant');
  assert.equal(finish, 'stop');
  assert.equal(content, expected);
  assert.ok(!result.text.includes('synthetic.person@example.test'));
});

test('invalid requests are rejected without echoing input or credentials', async () => {
  const headers = { authorization: 'Bearer synthetic-auth-marker' };
  const marker = 'synthetic-raw-echo-marker';
  await rejected(chat([user([{ type: 'image_url', image_url: { url: `https://example.test/${marker}` } }])]), headers);
  await rejected(chat([user(marker)], { model: 'wrong-model' }), headers);
  await rejected(chat([{ role: 'system', content: marker }, { role: 'assistant', content: marker }]), headers);
  await rejected(chat([user(marker)]), { ...headers, origin: 'https://example.test' });
  await rejected(`{"model":"neuralyzer","messages":"${marker}"`, headers);
  await rejected(chat([user(marker)]), { ...headers, 'content-type': 'text/plain' });
  await rejected(chat([user(marker)]), { ...headers, 'content-encoding': 'gzip' });
  await rejected({ extra: marker }, headers, '/sessions');
  await rejected({}, { ...headers, ...sessionHeaders('a'.repeat(64)) }, '/sessions');
  await rejected('{"a":'.repeat(66) + JSON.stringify(marker) + '}'.repeat(66), headers);
  const badHost = await rawPost('/v1/chat/completions', JSON.stringify(chat([user(marker)])),
    { ...headers, host: 'evil.example', 'content-type': 'application/json' });
  assert.ok(badHost.status >= 400 && badHost.status < 500, `expected client error, got ${badHost.status}`);
  assert.ok(!badHost.text.includes(marker), 'error exposed request content');
  assert.ok(!badHost.text.includes('synthetic-auth-marker'), 'error exposed authorization');
});


async function createSession() {
  const result = await request('/sessions', {});
  assert.equal(result.response.status, 200);
  const { session } = JSON.parse(result.text);
  assert.match(session, /^[0-9a-f]{64}$/);
  return session;
}

async function removeSession(session) {
  return request('/sessions', undefined, sessionHeaders(session), 'DELETE');
}

async function restore(text, session) {
  return request('/restore', { text }, sessionHeaders(session));
}

test('sessions keep stable typed aliases, isolate maps, restore and delete', async () => {
  const first = await createSession();
  const second = await createSession();
  assert.notEqual(first, second);
  try {
    const email = 'synthetic.person@example.test';
    const other = 'synthetic.other@example.test';
    const firstMasked = await scrub(email, first);
    checkMasked(firstMasked, email);
    assert.equal(await scrub(email, first), firstMasked);
    const secondMasked = await scrub(other, first);
    checkMasked(secondMasked, other);
    assert.notEqual(firstMasked, secondMasked);

    const secondSessionMasked = await scrub(other, second);
    assert.equal(secondSessionMasked, firstMasked);
    const crossRestore = await restore(secondMasked, second);
    assert.equal(crossRestore.response.status, 200);
    assert.equal(JSON.parse(crossRestore.text).text, secondMasked);

    const account = 'account number: 123456789012';
    const maskedAccount = await scrub(account, first);
    checkMasked(maskedAccount, '123456789012', 'ACCOUNT');
    for (const [masked, original] of [[firstMasked, email], [secondMasked, other], [maskedAccount, account]]) {
      const result = await restore(masked, first);
      assert.equal(result.response.status, 200);
      assert.equal(JSON.parse(result.text).text, original);
    }
    const unknown = 'untouched [EMAIL_999999]';
    const untouched = await restore(unknown, first);
    assert.equal(untouched.response.status, 200);
    assert.equal(JSON.parse(untouched.text).text, unknown);

    const completion = await request('/v1/chat/completions', chat([user(email)]), sessionHeaders(first));
    assert.equal(completion.response.status, 200);
    assert.equal(JSON.parse(completion.text).choices[0].message.content, firstMasked);

    assert.equal((await removeSession(first)).response.status, 204);
    for (const [path, body] of [['/scrub', { text: email }], ['/restore', { text: firstMasked }],
      ['/v1/chat/completions', chat([user(email)])]]) {
      assert.equal((await request(path, body, sessionHeaders(first))).response.status, 404);
    }
    assert.equal((await removeSession(first)).response.status, 404);
    assert.equal(await scrub(other, second), secondSessionMasked);
  } finally {
    await removeSession(first);
    await removeSession(second);
  }
});

test('invalid session handles never fall back to ephemeral maps', async () => {
  for (const session of ['0'.repeat(64), 'not-a-session']) {
    const headers = sessionHeaders(session);
    for (const [path, body] of [['/scrub', { text: last }], ['/restore', { text: '[EMAIL_1]' }],
      ['/v1/chat/completions', chat([user(last)])]]) {
      assert.equal((await request(path, body, headers)).response.status, 404);
    }
    assert.equal((await removeSession(session)).response.status, 404);
  }
  const missing = await restore('[EMAIL_1]');
  assert.ok(missing.response.status >= 400 && missing.response.status < 500);
});

test('rejects malformed and oversized input', async () => {
  for (const [path, body] of [
    ['/sessions', '{'], ['/scrub', {}], ['/scrub', { text: 7 }],
    ['/scrub', { text: 'x'.repeat(32001) }],
    ['/scrub', { text: '😀'.repeat(32001) }],
    ['/scrub', { text: 'x'.repeat(400001) }],
    ['/v1/chat/completions', chat([])],
    ['/v1/chat/completions', chat([user(null)])],
  ]) {
    const result = await request(path, body);
    assert.ok(result.response.status >= 400 && result.response.status < 500,
      `${path}: expected client error, got ${result.response.status}`);
  }
});

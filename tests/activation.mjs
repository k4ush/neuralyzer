import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

const status = () => execFileSync('make', ['status'], {encoding: 'utf8'}).trim();
async function request(path, data, session) {
  const response = await fetch('http://127.0.0.1:8787/' + path, {
    method: data ? 'POST' : 'DELETE',
    headers: {'Content-Type': 'application/json', ...(session ? {'X-Neuralyzer-Session': session} : {})},
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(6000),
  });
  assert.ok(response.ok);
  return response.status === 204 ? null : response.json();
}

// Start with a newly registered service, and no other clients.
assert.equal(status(), 'waiting');
const {session} = await request('sessions', {});
const input = {text: 'Email demo@example.org'};
const masked = await request('scrub', input, session);
assert.equal(masked.text, 'Email [EMAIL_1]');
assert.match(status(), /running\nhealth: ok/);
console.log('Cold start passed');
await delay(32500);
assert.deepEqual(await request('restore', masked, session), input);
console.log('Retained open session');
await request('sessions', null, session);
await delay(33000);
assert.equal(status(), 'waiting');
console.log('Model released');
assert.deepEqual(await request('scrub', input), masked);
console.log('Reactivated');

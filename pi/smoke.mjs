// Run with make start in another terminal. No provider or Pi session involved.
import assert from 'node:assert/strict';
import neuralyzer from './neuralyzer.ts';

let handler;
neuralyzer({ on(name, fn) { assert.equal(name, 'before_provider_request'); handler = fn; } });
const payload = {
  model: 'gpt-4o', stream: true,
  messages: [{ role: 'user', content: '📝 Patient Sarah Johnson, MRN 4872910.' },
    { role: 'user', content: 'A short note. '.repeat(100) + 'Email jane@example.org' }],
  tools: Array.from({ length: 8 }, (_, i) => ({ type: 'function', function: {
    name: `lookup_${i}`, description: 'Find user@example.org',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
  } })),
};
const result = await handler({ payload }, { abort() {} });
assert.equal(result.tools?.length, 8);
assert.match(result.messages[0].content, /REDACTED/);
assert.doesNotMatch(JSON.stringify(result), /Sarah|Johnson|4872910|example\.org/);
console.log('Local MLX + Pi handler smoke test passed.');

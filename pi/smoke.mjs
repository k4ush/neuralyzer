// Run only against the local server with synthetic data; no provider is contacted.
import assert from 'node:assert/strict';
import neuralyzer from './neuralyzer.ts';

const handlers = {};
process.env.PI_CODING_AGENT_DIR = '.local/smoke-agent';
neuralyzer({ registerFlag() {}, registerCommand() {}, on(name, fn) { handlers[name] = fn; } });
let aborted = false;
const ctx = { signal: new AbortController().signal, abort() { aborted = true; } };
try {
  const original = 'Email jane@example.org';
  const payload = { model: 'synthetic', messages: [{ role: 'user', content: original }] };
  const masked = await handlers.before_provider_request({ payload }, ctx);
  assert.equal(aborted, false);
  assert.match(masked.messages[0].content, /\[EMAIL_\d+\]/);
  assert.doesNotMatch(masked.messages[0].content, /jane@example\.org/);
  const restored = await handlers.message_end({ message: { role: 'assistant', content: [{ type: 'text', text: masked.messages[0].content }] } }, ctx);
  assert.equal(restored.message.content[0].text, original);
  const resent = await handlers.before_provider_request({ payload: { model: 'synthetic', messages: [{ role: 'assistant', content: restored.message.content[0].text }] } }, ctx);
  assert.equal(resent.messages[0].content, masked.messages[0].content);
  const alias = masked.messages[0].content.match(/\[EMAIL_\d+\]/)[0];
  const toolTurn = await handlers.before_provider_request({ payload: { model: 'synthetic', messages: [
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ query: `${alias} jane@example.org` }) } }] },
    { role: 'tool', tool_call_id: 'call_1', content: `${alias} jane@example.org` },
  ] } }, ctx);
  assert.equal(JSON.parse(toolTurn.messages[0].tool_calls[0].function.arguments).query, `${alias} ${alias}`);
  assert.equal(toolTurn.messages[1].content, `${alias} ${alias}`);
  console.log('Local Pi adapter smoke test passed.');
} finally {
  await handlers.session_shutdown({}, ctx);
}

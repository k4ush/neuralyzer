import test from 'node:test';
import assert from 'node:assert/strict';
import { scrubCodex } from './codex.ts';

const redact = s => s.replaceAll('PRIVATE', '[redacted]');
const scrub = {
  text: async s => redact(s),
  identifier: async s => redact(s),
  schema: async s => JSON.parse(redact(JSON.stringify(s))),
  args: async (s, name) => ({ ...JSON.parse(redact(JSON.stringify(s))), routed: name }),
};
const base = { model: 'gpt-test', store: false, stream: true, input: [], text: { verbosity: 'low' }, include: ['reasoning.encrypted_content'], prompt_cache_key: 'cache', tool_choice: 'auto', parallel_tool_calls: true };

test('scrubs native first and later turns, instructions, tool definitions and calls', async () => {
  const payload = { ...base, input: [
    { role: 'developer', content: 'PRIVATE instruction' },
    { role: 'system', content: 'PRIVATE system' },
    { role: 'user', content: [{ type: 'input_text', text: 'PRIVATE question' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'PRIVATE answer', annotations: [] }], status: 'completed', id: 'msg_1', phase: 'commentary' },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', status: 'completed', arguments: '{"path":"PRIVATE.txt","offset":2}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'PRIVATE result' },
    { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_2', name: 'grammar', status: 'completed', input: 'PRIVATE code' },
    { type: 'custom_tool_call_output', call_id: 'call_2', output: [{ type: 'input_text', text: 'PRIVATE output' }] },
    { type: 'configuration_update', reasoning: { effort: 'high' } },
    { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'extra', description: 'PRIVATE description', parameters: { type: 'object' }, strict: null }] },
  ], tools: [
    { type: 'function', name: 'read', description: 'PRIVATE tool', parameters: { type: 'object', description: 'PRIVATE schema' }, strict: null },
    { type: 'custom', name: 'grammar', description: 'PRIVATE grammar', format: { type: 'grammar', syntax: 'lark', definition: 'start: "PRIVATE"' } },
  ], reasoning: { effort: 'medium', summary: 'auto' }, instructions: 'PRIVATE instructions' };
  const out = await scrubCodex(payload, scrub);
  assert.equal(JSON.stringify(out).includes('PRIVATE'), false);
  assert.equal(out.input[0].content, '[redacted] instruction');
  assert.equal(out.input[3].content[0].text, '[redacted] answer');
  assert.deepEqual(JSON.parse(out.input[4].arguments), { path: '[redacted].txt', offset: 2, routed: 'read' });
  assert.equal(out.input[5].call_id, out.input[4].call_id);
  assert.equal(out.tools[1].format.definition, 'start: "[redacted]"');
  assert.deepEqual(out.input[8], { type: 'configuration_update', reasoning: { effort: 'high' } });
  assert.equal(payload.input[0].content, 'PRIVATE instruction');
});

test('fails closed for opaque signed reasoning, images, unknown fields and invalid control values', async () => {
  const badInputs = [
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque', extra: 'PRIVATE' },
    { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' }] },
    { role: 'user', content: 'safe', extra: 'PRIVATE' },
    { type: 'configuration_update', reasoning: { effort: 'PRIVATE' } },
    { type: 'function_call', name: 'read', call_id: 'call_1', arguments: 'PRIVATE' },
  ];
  for (const input of badInputs) await assert.rejects(scrubCodex({ ...base, input: [input] }, scrub));
  for (const extra of [{ tool_choice: 'PRIVATE' }, { text: { verbosity: 'PRIVATE' } }, { max_output_tokens: 1.5 }, { temperature: Infinity }, { extra: 'PRIVATE' }]) {
    await assert.rejects(scrubCodex({ ...base, ...extra }, scrub));
  }
});


test('omits signed reasoning while preserving subsequent messages', async () => {
  const out = await scrubCodex({ ...base, input: [
    { role: 'user', content: [{ type: 'input_text', text: 'PRIVATE prompt' }] },
    { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'PRIVATE summary' }], encrypted_content: 'opaque', status: 'completed' },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{"path":"PRIVATE"}', status: 'completed' },
    { type: 'function_call_output', call_id: 'call_1', output: 'PRIVATE result' },
  ] }, scrub);
  assert.equal(out.input.length, 3);
  assert.equal(out.input[1].type, 'function_call');
  assert.equal(JSON.stringify(out).includes('opaque'), false);
  assert.equal(JSON.stringify(out).includes('PRIVATE'), false);
});

test('preserves protocol session UUIDs and checks other cache keys', async () => {
  const detector = { ...scrub, identifier: async value => {
    if (value === '550e8400-e29b-41d4-a716-446655440000' || value === 'PRIVATE') throw Error('Detector rejected identifier');
    return value;
  } };
  const out = await scrubCodex({ ...base, prompt_cache_key: '550e8400-e29b-41d4-a716-446655440000' }, detector);
  assert.equal(out.prompt_cache_key, '550e8400-e29b-41d4-a716-446655440000');
  await assert.rejects(scrubCodex({ ...base, prompt_cache_key: 'PRIVATE' }, detector));
  await assert.rejects(scrubCodex({ ...base, prompt_cache_key: 42 }, detector));
});

test('preserves provider wire IDs while checking non-protocol IDs', async () => {
  const fc = 'fc_' + 'a'.repeat(50), msg = 'msg_' + 'b'.repeat(50), ctc = 'ctc_' + 'c'.repeat(50);
  const call = 'call_' + 'Ab1234567890'.repeat(2);
  const detector = { ...scrub, identifier: async value => {
    if ([fc, msg, ctc, call, 'PRIVATE', 'fc_PRIVATE_DATA'].includes(value)) throw Error('Detector rejected identifier');
    return value;
  } };
  const input = [
    { type: 'message', role: 'assistant', content: 'answer', id: msg },
    { type: 'function_call', id: fc, call_id: call, name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: call, output: 'result' },
    { type: 'custom_tool_call', id: ctc, call_id: call, name: 'grammar', input: 'ok' },
    { type: 'reasoning', id: 'rs_' + 'd'.repeat(50), summary: [], encrypted_content: 'opaque' },
  ];
  const out = await scrubCodex({ ...base, input }, detector);
  assert.equal(out.input[0].id, msg);
  assert.equal(out.input[1].id, fc);
  assert.equal(out.input[1].call_id, call);
  assert.equal(out.input[2].call_id, call);
  assert.equal(out.input[3].id, ctc);
  await assert.rejects(scrubCodex({ ...base, prompt_cache_key: fc }, detector));
  await assert.rejects(scrubCodex({ ...base, input: [{ ...input[1], id: 'fc_PRIVATE_DATA' }] }, detector));
  assert.equal(out.input.length, 4);
  await assert.rejects(scrubCodex({ ...base, input: [{ ...input[1], id: 'PRIVATE' }] }, detector));
  await assert.rejects(scrubCodex({ ...base, input: [{ ...input[1], call_id: 'PRIVATE' }] }, detector));
});

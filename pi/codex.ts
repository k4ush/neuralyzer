import { isToolCallId, type Scrubber } from './scrubber.ts';

type Obj = Record<string, unknown>;

function obj(value: unknown, allowed: string[]): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw Error('Invalid Codex object');
  const result = value as Obj;
  if (Object.keys(result).some(key => !allowed.includes(key))) throw Error('Unsupported Codex field');
  return result;
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw Error('Invalid Codex array');
  return value;
}
function choice(value: unknown, choices: readonly unknown[]): unknown {
  if (!choices.includes(value)) throw Error('Invalid Codex value');
  return value;
}
function string(value: unknown): string {
  if (typeof value !== 'string') throw Error('Invalid Codex string');
  return value;
}
function number(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw Error('Invalid Codex number');
  return value;
}
// Restrict opaque protocol tokens to their own fields. Other IDs must pass
// the detector unchanged, even if they start with a familiar prefix.
const itemId = /^(?:(?:msg|fc|ctc)_[a-f0-9]{50}|(?:msg|fc)_[a-z0-9]{8}|msg_pi_\d+(?:_\d+)?)$/;
const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function wire(value: unknown, scrub: Scrubber, kind: 'call' | 'item' | 'session') {
  const id = string(value);
  const known = kind === 'call' ? isToolCallId(id) : (kind === 'item' ? itemId : sessionId).test(id);
  return known ? id : scrub.identifier(id);
}
async function optional(source: Obj, target: Obj, name: string, convert: (value: unknown) => unknown | Promise<unknown>) {
  if (source[name] !== undefined) target[name] = await convert(source[name]);
}

async function tool(value: unknown, scrub: Scrubber): Promise<Obj> {
  const t = obj(value, ['type', 'name', 'description', 'parameters', 'strict', 'format', 'defer_loading']);
  const result: Obj = { type: choice(t.type, ['function', 'custom']), name: await scrub.identifier(string(t.name)) };
  await optional(t, result, 'description', v => scrub.text(string(v)));
  await optional(t, result, 'defer_loading', v => choice(v, [true, false]));
  if (t.type === 'function') {
    if (t.format !== undefined) throw Error('Invalid function tool');
    result.parameters = await scrub.schema(t.parameters);
    await optional(t, result, 'strict', v => choice(v, [true, false, null]));
  } else {
    if (t.parameters !== undefined || t.strict !== undefined) throw Error('Invalid custom tool');
    const f = obj(t.format, ['type', 'syntax', 'definition']);
    result.format = { type: choice(f.type, ['grammar']), syntax: choice(f.syntax, ['lark', 'regex']), definition: await scrub.text(string(f.definition)) };
  }
  return result;
}

async function content(value: unknown, scrub: Scrubber): Promise<unknown> {
  if (typeof value === 'string') return scrub.text(value);
  return Promise.all(list(value).map(async part => {
    const p = obj(part, ['type', 'text', 'annotations']);
    choice(p.type, ['input_text', 'output_text']);
    const result: Obj = { type: p.type, text: await scrub.text(string(p.text)) };
    if (p.annotations !== undefined) {
      if (list(p.annotations).length !== 0 || p.type !== 'output_text') throw Error('Unsupported annotations');
      result.annotations = [];
    }
    return result;
  }));
}

async function item(value: unknown, scrub: Scrubber): Promise<Obj | null> {
  const candidate = obj(value, ['type', 'role', 'content', 'id', 'status', 'phase', 'call_id', 'name', 'namespace', 'arguments', 'input', 'output', 'reasoning', 'tools', 'summary', 'encrypted_content']);
  if (candidate.type === 'reasoning') {
    obj(value, ['type', 'id', 'summary', 'content', 'encrypted_content', 'status']);
    string(candidate.id);
    for (const part of list(candidate.summary)) { const p = obj(part, ['type', 'text']); choice(p.type, ['summary_text']); string(p.text); }
    if (candidate.content !== undefined) for (const part of list(candidate.content)) { const p = obj(part, ['type', 'text']); choice(p.type, ['reasoning_text']); string(p.text); }
    if (candidate.encrypted_content !== undefined && candidate.encrypted_content !== null) string(candidate.encrypted_content);
    if (candidate.status !== undefined) choice(candidate.status, ['completed', 'in_progress', 'incomplete']);
    // Pi omits thinking blocks without a signature. Opaque signed blocks cannot be scrubbed,
    // so omit the complete item rather than replaying a signature for modified history.
    return null;
  }
  const i = obj(value, ['type', 'role', 'content', 'id', 'status', 'phase', 'call_id', 'name', 'namespace', 'arguments', 'input', 'output', 'reasoning', 'tools']);
  const result: Obj = {};
  if (i.type === undefined || i.type === 'message') {
    choice(i.role, ['developer', 'system', 'user', 'assistant']);
    obj(value, ['type', 'role', 'content', 'id', 'status', 'phase']);
    if (i.type !== undefined) result.type = i.type;
    result.role = i.role;
    result.content = await content(i.content, scrub);
    await optional(i, result, 'id', v => wire(v, scrub, 'item'));
    await optional(i, result, 'status', v => choice(v, ['completed', 'in_progress', 'incomplete']));
    await optional(i, result, 'phase', v => choice(v, ['commentary', 'final_answer']));
  } else if (i.type === 'function_call' || i.type === 'custom_tool_call') {
    obj(value, ['type', 'id', 'call_id', 'name', 'namespace', 'status', 'arguments', 'input']);
    result.type = i.type;
    result.call_id = await wire(i.call_id, scrub, 'call');
    result.name = await scrub.identifier(string(i.name));
    await optional(i, result, 'id', v => wire(v, scrub, 'item'));
    await optional(i, result, 'namespace', v => scrub.identifier(string(v)));
    await optional(i, result, 'status', v => choice(v, ['completed', 'in_progress', 'incomplete']));
    if (i.type === 'function_call') {
      if (i.input !== undefined) throw Error('Invalid function call');
      let args: unknown;
      try { args = JSON.parse(string(i.arguments)); } catch { throw Error('Invalid function arguments'); }
      result.arguments = JSON.stringify(await scrub.args(args, string(i.name)));
    } else {
      if (i.arguments !== undefined) throw Error('Invalid custom call');
      result.input = await scrub.text(string(i.input));
    }
  } else if (i.type === 'function_call_output' || i.type === 'custom_tool_call_output') {
    obj(value, ['type', 'call_id', 'output']);
    result.type = i.type;
    result.call_id = await wire(i.call_id, scrub, 'call');
    result.output = await content(i.output, scrub);
  } else if (i.type === 'configuration_update') {
    obj(value, ['type', 'reasoning']);
    const r = obj(i.reasoning, ['effort']);
    result.type = i.type;
    result.reasoning = { effort: effort(r.effort) };
  } else if (i.type === 'additional_tools') {
    obj(value, ['type', 'role', 'tools']);
    result.type = i.type;
    result.role = choice(i.role, ['developer']);
    result.tools = await Promise.all(list(i.tools).map(t => tool(t, scrub)));
  } else {
    // Signed reasoning and other opaque or unknown items cannot be safely scrubbed.
    throw Error('Unsupported Codex input item');
  }
  return result;
}
function effort(value: unknown): unknown { return choice(value, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']); }

export async function scrubCodex(payload: unknown, scrub: Scrubber): Promise<Record<string, unknown>> {
  const p = obj(payload, ['model', 'store', 'stream', 'input', 'instructions', 'text', 'include', 'prompt_cache_key', 'tool_choice', 'parallel_tool_calls', 'max_output_tokens', 'temperature', 'service_tier', 'tools', 'reasoning']);
  const model = string(p.model);
  const result: Obj = { model: /^gpt-[a-z0-9.-]{1,100}$/.test(model) ? model : await scrub.identifier(model),
    input: (await Promise.all(list(p.input).map(i => item(i, scrub)))).filter(i => i !== null) };
  await optional(p, result, 'instructions', v => scrub.text(string(v)));
  await optional(p, result, 'prompt_cache_key', v => wire(v, scrub, 'session'));
  await optional(p, result, 'store', v => choice(v, [true, false]));
  await optional(p, result, 'stream', v => choice(v, [true, false]));
  await optional(p, result, 'parallel_tool_calls', v => choice(v, [true, false]));
  await optional(p, result, 'tool_choice', v => choice(v, ['auto', 'none', 'required']));
  await optional(p, result, 'service_tier', v => choice(v, ['auto', 'default', 'flex', 'priority']));
  await optional(p, result, 'temperature', v => number(v, 0, 2));
  await optional(p, result, 'max_output_tokens', v => { const n = number(v, 1, Number.MAX_SAFE_INTEGER); if (!Number.isInteger(n)) throw Error('Invalid token count'); return n; });
  await optional(p, result, 'include', v => list(v).map(x => choice(x, ['reasoning.encrypted_content'])));
  await optional(p, result, 'tools', v => Promise.all(list(v).map(t => tool(t, scrub))));
  await optional(p, result, 'text', v => { const t = obj(v, ['verbosity']); return { verbosity: choice(t.verbosity, ['low', 'medium', 'high']) }; });
  await optional(p, result, 'reasoning', v => { const r = obj(v, ['effort', 'summary']); const out: Obj = { effort: effort(r.effort) }; if (r.summary !== undefined) out.summary = choice(r.summary, ['auto', 'concise', 'detailed']); return out; });
  return result;
}

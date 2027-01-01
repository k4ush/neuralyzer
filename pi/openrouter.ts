import { createHash } from 'node:crypto';
import type { Scrubber } from './scrubber.ts';
import { isToolCallId, object, keys } from './scrubber.ts';

type Fields = Record<string, unknown>;

function cache(value: unknown): void {
  const item = object(value);
  keys(item, ['type', 'ttl']);
  if (item.type !== 'ephemeral' || (item.ttl !== undefined && item.ttl !== '5m' && item.ttl !== '1h')) throw Error('Unsupported cache control');
}

async function content(value: unknown, scrub: Scrubber): Promise<unknown> {
  if (typeof value === 'string') return scrub.text(value);
  if (!Array.isArray(value)) throw Error('Unsupported content');
  return Promise.all(value.map(async value => {
    const part = object(value);
    keys(part, ['type', 'text', 'cache_control']);
    if (part.type !== 'text') throw Error('Unsupported content block');
    if (part.cache_control !== undefined) cache(part.cache_control);
    return { ...part, text: await scrub.text(part.text) };
  }));
}

async function tool(value: unknown, scrub: Scrubber): Promise<Fields> {
  const entry = object(value);
  keys(entry, ['type', 'function', 'cache_control']);
  if (entry.type !== 'function') throw Error('Unsupported tool');
  if (entry.cache_control !== undefined) cache(entry.cache_control);
  const fn = object(entry.function);
  keys(fn, ['name', 'description', 'parameters', 'strict']);
  const name = await scrub.identifier(fn.name);
  if (fn.strict !== undefined && typeof fn.strict !== 'boolean') throw Error('Unsupported strict mode');
  const result: Fields = { ...fn, name };
  if (fn.description !== undefined) result.description = await scrub.text(fn.description);
  if (fn.parameters !== undefined) result.parameters = await scrub.schema(object(fn.parameters));
  return { ...entry, function: result };
}

// OpenAI-generated call IDs are opaque correlation tokens and must match the tool result.
async function callId(value: unknown, scrub: Scrubber): Promise<string> {
  if (typeof value === 'string' && isToolCallId(value)) return value;
  return scrub.identifier(value);
}

async function call(value: unknown, scrub: Scrubber): Promise<Fields> {
  const entry = object(value);
  keys(entry, ['id', 'type', 'function']);
  if (entry.type !== 'function') throw Error('Unsupported tool call');
  const id = await callId(entry.id, scrub);
  const fn = object(entry.function);
  keys(fn, ['name', 'arguments']);
  const name = await scrub.identifier(fn.name);
  if (typeof fn.arguments !== 'string') throw Error('Unsupported tool arguments');
  const args = object(JSON.parse(fn.arguments));
  return { ...entry, id, function: { name, arguments: JSON.stringify(await scrub.args(args, name)) } };
}

async function detail(value: unknown, scrub: Scrubber): Promise<Fields> {
  const item = object(value);
  keys(item, ['type', 'id', 'format', 'index', 'text', 'summary', 'signature']);
  if (item.type !== 'reasoning.text' && item.type !== 'reasoning.summary') throw Error('Unsupported reasoning detail');
  if (item.signature !== undefined && item.signature !== null) throw Error('Unsupported reasoning signature');
  if (item.id !== undefined && item.id !== null) await scrub.identifier(item.id);
  if (item.format !== undefined && !['unknown', 'openai-responses-v1', 'anthropic-claude-v1', 'google-gemini-v1', 'xai-responses-v1'].some(value => value === item.format)) throw Error('Unsupported reasoning format');
  if (item.index !== undefined && (!Number.isSafeInteger(item.index) || (item.index as number) < 0)) throw Error('Unsupported reasoning index');
  if (item.type === 'reasoning.text') {
    if (item.summary !== undefined) throw Error('Unsupported reasoning detail');
    return { ...item, text: await scrub.text(item.text) };
  }
  if (item.text !== undefined || item.signature !== undefined) throw Error('Unsupported reasoning detail');
  return { ...item, summary: await scrub.text(item.summary) };
}

async function message(value: unknown, scrub: Scrubber): Promise<Fields> {
  const msg = object(value);
  keys(msg, ['role', 'content', 'tool_call_id', 'name', 'tool_calls', 'reasoning', 'reasoning_content', 'reasoning_text', 'reasoning_details']);
  if (!['system', 'developer', 'user', 'assistant', 'tool'].some(value => value === msg.role)) throw Error('Unsupported role');
  const result = { ...msg };
  if (msg.content === null && msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) result.content = null;
  else result.content = await content(msg.content, scrub);
  if (msg.tool_call_id !== undefined) {
    if (msg.role !== 'tool') throw Error('Unsupported tool result');
    result.tool_call_id = await callId(msg.tool_call_id, scrub);
  } else if (msg.role === 'tool') throw Error('Missing tool call id');
  if (msg.name !== undefined) {
    if (msg.role !== 'tool') throw Error('Unsupported name');
    result.name = await scrub.identifier(msg.name);
  }
  if (msg.tool_calls !== undefined) {
    if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls) || !msg.tool_calls.length) throw Error('Unsupported tool calls');
    result.tool_calls = await Promise.all(msg.tool_calls.map(item => call(item, scrub)));
  }
  for (const key of ['reasoning', 'reasoning_content', 'reasoning_text']) if (msg[key] !== undefined) {
    if (msg.role !== 'assistant') throw Error('Unsupported reasoning');
    result[key] = await scrub.text(msg[key]);
  }
  if (msg.reasoning_details !== undefined) {
    if (msg.role !== 'assistant' || !Array.isArray(msg.reasoning_details)) throw Error('Unsupported reasoning details');
    result.reasoning_details = await Promise.all(msg.reasoning_details.map(item => detail(item, scrub)));
  }
  return result;
}

export async function scrubOpenRouter(payload: unknown, scrub: Scrubber): Promise<Fields> {
  const request = object(payload);
  keys(request, ['model', 'messages', 'stream', 'stream_options', 'store', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'top_k', 'min_p', 'frequency_penalty', 'presence_penalty', 'seed', 'tools', 'tool_choice', 'reasoning', 'reasoning_effort', 'prompt_cache_key', 'prompt_cache_retention', 'provider']);
  if (typeof request.model !== 'string' || !/^~?[A-Za-z0-9_.:/-]{1,199}$/.test(request.model)) throw Error('Unsupported model');
  if (!Array.isArray(request.messages)) throw Error('Unsupported messages');
  for (const key of ['stream', 'store']) if (request[key] !== undefined && typeof request[key] !== 'boolean') throw Error('Unsupported option');
  for (const [key, max] of [['max_tokens', 100_000_000], ['max_completion_tokens', 100_000_000], ['top_k', 100_000], ['seed', 2_147_483_647]] as const) {
    const value = request[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max)) throw Error('Unsupported option');
  }
  for (const [key, min, max] of [['temperature', 0, 2], ['top_p', 0, 1], ['min_p', 0, 1], ['frequency_penalty', -2, 2], ['presence_penalty', -2, 2]] as const) {
    const value = request[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)) throw Error('Unsupported option');
  }
  if (request.stream_options !== undefined) {
    const options = object(request.stream_options); keys(options, ['include_usage']);
    if (typeof options.include_usage !== 'boolean') throw Error('Unsupported stream options');
  }
  if (request.reasoning_effort !== undefined && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].some(value => value === request.reasoning_effort)) throw Error('Unsupported reasoning effort');
  if (request.reasoning !== undefined) {
    const reasoning = object(request.reasoning); keys(reasoning, ['effort']);
    if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].some(value => value === reasoning.effort)) throw Error('Unsupported reasoning');
  }
  if (request.tool_choice !== undefined && !['auto', 'none', 'required'].some(value => value === request.tool_choice)) throw Error('Unsupported tool choice');
  if (request.prompt_cache_retention !== undefined && request.prompt_cache_retention !== '24h') throw Error('Unsupported cache retention');
  const result: Fields = { ...request, messages: await Promise.all(request.messages.map(item => message(item, scrub))) };
  if (request.prompt_cache_key !== undefined) {
    const key = request.prompt_cache_key;
    // Pi's generated session UUID can trigger the detector; hash it instead of sending it unchanged.
    result.prompt_cache_key = typeof key === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)
      ? createHash('sha256').update(key).digest('hex')
      : await scrub.identifier(key);
  }
  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools)) throw Error('Unsupported tools');
    result.tools = await Promise.all(request.tools.map(item => tool(item, scrub)));
  }
  if (request.provider !== undefined) {
    const provider = object(request.provider); keys(provider, ['order', 'only', 'ignore', 'allow_fallbacks', 'require_parameters', 'data_collection', 'sort']);
    for (const key of ['order', 'only', 'ignore']) if (provider[key] !== undefined) {
      if (!Array.isArray(provider[key])) throw Error('Unsupported provider routing');
      await Promise.all(provider[key].map(item => scrub.identifier(item)));
    }
    for (const key of ['allow_fallbacks', 'require_parameters']) if (provider[key] !== undefined && typeof provider[key] !== 'boolean') throw Error('Unsupported provider routing');
    if (provider.data_collection !== undefined && !['allow', 'deny'].some(value => value === provider.data_collection)) throw Error('Unsupported provider routing');
    if (provider.sort !== undefined && !['price', 'throughput', 'latency'].some(value => value === provider.sort)) throw Error('Unsupported provider routing');
  }
  return result;
}

/** Opt in with `pi -e ./pi/neuralyzer.ts`. This is not a Pi sandbox. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type ObjectValue = Record<string, unknown>;
const INVALID = Object.freeze({});
const MAX_TEXT = 32_000;

function object(value: unknown): ObjectValue {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw Error("Unsupported object");
  return value as ObjectValue;
}

function keys(value: ObjectValue, allowed: string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw Error("Unsupported field");
}

// MLX runs on one worker. Queue distinct strings once per outgoing request.
const queues = new WeakMap<AbortSignal, { results: Map<string, Promise<string>>; tail?: Promise<string> }>();

function scrub(text: unknown, signal?: AbortSignal): Promise<string> {
  if (typeof text !== "string" || !signal) throw Error("Missing request scope");
  const queue = queues.get(signal);
  if (!queue) throw Error("Expired request");
  const existing = queue.results.get(text);
  if (existing) return existing;
  const result = queue.tail ? queue.tail.then(() => postText(text, signal)) : postText(text, signal);
  queue.results.set(text, result);
  queue.tail = result;
  return result;
}

async function postText(text: string, signal: AbortSignal): Promise<string> {
  if (typeof text !== "string" || text.length > MAX_TEXT) throw Error("Unsupported text");
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch("http://127.0.0.1:8787/scrub", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }), redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok || response.redirected) throw Error("Scrub failed");
  const result = object(await response.json());
  keys(result, ["text"]);
  if (typeof result.text !== "string" || result.text.length > MAX_TEXT) throw Error("Invalid scrub response");
  return result.text;
}

// Identifiers and schema constraints must not be changed: references and tool dispatch depend on them.
async function identifier(value: unknown, signal?: AbortSignal): Promise<string> {
  if (typeof value !== "string" || await scrub(value, signal) !== value) throw Error("Unsafe identifier");
  return value;
}

async function json(value: unknown, signal: AbortSignal | undefined, schema = false, depth = 0): Promise<unknown> {
  if (depth > 64) throw Error("JSON too deep");
  if (typeof value === "string") return schema ? identifier(value, signal) : scrub(value, signal);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (!schema && (!Number.isInteger(value) || Math.abs(value) >= 1000)) throw Error("Unsafe numeric argument");
    return value;
  }
  if (Array.isArray(value)) return Promise.all(value.map(item => json(item, signal, schema, depth + 1)));
  const source = object(value);
  const entries = await Promise.all(Object.entries(source).map(async ([key, item]) => {
    await identifier(key, signal);
    return [key, schema && typeof item === "string" && (key === "description" || key === "title") ? await scrub(item, signal) : await json(item, signal, schema, depth + 1)] as const;
  }));
  return Object.fromEntries(entries);
}

async function content(value: unknown, signal?: AbortSignal): Promise<unknown> {
  if (typeof value === "string") return scrub(value, signal);
  if (!Array.isArray(value)) throw Error("Unsupported content");
  return Promise.all(value.map(async entry => {
    const block = object(entry);
    if (block.type === "text" || block.type === "input_text" || block.type === "output_text") {
      keys(block, ["type", "text"]);
      return { ...block, text: await scrub(block.text, signal) };
    }
    if (block.type === "tool_result") {
      keys(block, ["type", "tool_use_id", "content", "is_error"]);
      await identifier(block.tool_use_id, signal);
      if (block.is_error !== undefined && typeof block.is_error !== "boolean") throw Error("Unsupported tool result");
      return { ...block, content: await content(block.content, signal) };
    }
    throw Error("Unsupported content block");
  }));
}

async function toolCall(value: unknown, signal?: AbortSignal): Promise<ObjectValue> {
  const call = object(value);
  keys(call, ["id", "type", "function"]);
  if (call.type !== "function") throw Error("Unsupported tool call");
  await identifier(call.id, signal);
  const fn = object(call.function);
  keys(fn, ["name", "arguments"]);
  await identifier(fn.name, signal);
  if (typeof fn.arguments !== "string" || fn.arguments.length > MAX_TEXT) throw Error("Unsupported arguments");
  const args = object(JSON.parse(fn.arguments));
  return { ...call, function: { ...fn, arguments: JSON.stringify(await json(args, signal)) } };
}

async function tool(value: unknown, signal?: AbortSignal): Promise<ObjectValue> {
  const entry = object(value);
  keys(entry, ["type", "function"]);
  if (entry.type !== "function") throw Error("Unsupported tool");
  const fn = object(entry.function);
  keys(fn, ["name", "description", "parameters", "strict"]);
  await identifier(fn.name, signal);
  if (fn.strict !== undefined && typeof fn.strict !== "boolean") throw Error("Unsupported strict mode");
  const result = { ...fn };
  if (fn.description !== undefined) result.description = await scrub(fn.description, signal);
  if (fn.parameters !== undefined) result.parameters = await json(object(fn.parameters), signal, true);
  return { ...entry, function: result };
}

async function message(value: unknown, signal?: AbortSignal): Promise<ObjectValue> {
  const msg = object(value);
  if (msg.type === "function_call_output") {
    keys(msg, ["type", "call_id", "output"]);
    await identifier(msg.call_id, signal);
    return { ...msg, output: await content(msg.output, signal) };
  }
  keys(msg, ["role", "content", "type", "tool_call_id", "name", "tool_calls", "reasoning_content", "reasoning"]);
  if (typeof msg.role !== "string" || !["system", "developer", "user", "assistant", "tool"].includes(msg.role)) throw Error("Unsupported role");
  if (msg.type !== undefined && msg.type !== "message") throw Error("Unsupported message");
  for (const key of ["tool_call_id", "name"]) if (msg[key] !== undefined) await identifier(msg[key], signal);
  const result = { ...msg };
  if (msg.content === null && msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) result.content = null;
  else result.content = await content(msg.content, signal);
  if (msg.tool_calls !== undefined) {
    if (msg.role !== "assistant" || !Array.isArray(msg.tool_calls) || !msg.tool_calls.length) throw Error("Unsupported tool calls");
    result.tool_calls = await Promise.all(msg.tool_calls.map(call => toolCall(call, signal)));
  }
  for (const key of ["reasoning_content", "reasoning"]) if (msg[key] !== undefined) result[key] = await scrub(msg[key], signal);
  return result;
}

async function sanitize(payload: unknown, signal?: AbortSignal): Promise<ObjectValue> {
  const request = object(payload);
  keys(request, ["model", "messages", "input", "system", "instructions", "max_tokens", "max_completion_tokens", "temperature", "top_p", "stream", "store", "stream_options", "tools", "tool_choice", "prompt_cache_key", "prompt_cache_retention", "reasoning_effort"]);
  await identifier(request.model, signal);
  for (const key of ["max_tokens", "max_completion_tokens", "temperature", "top_p"]) {
    if (request[key] !== undefined && (typeof request[key] !== "number" || !Number.isFinite(request[key]))) throw Error("Unsupported option");
  }
  for (const key of ["stream", "store"]) if (request[key] !== undefined && typeof request[key] !== "boolean") throw Error("Unsupported option");
  for (const key of ["prompt_cache_key", "prompt_cache_retention", "reasoning_effort"]) if (request[key] !== undefined) await identifier(request[key], signal);
  if (request.stream_options !== undefined) {
    const options = object(request.stream_options);
    keys(options, ["include_usage"]);
    if (typeof options.include_usage !== "boolean") throw Error("Unsupported stream options");
  }
  if (request.tool_choice !== undefined && (typeof request.tool_choice !== "string" || !["auto", "none", "required"].includes(request.tool_choice))) throw Error("Unsupported tool choice");
  if ((request.messages === undefined) === (request.input === undefined)) throw Error("Unsupported request");
  const field = request.messages === undefined ? "input" : "messages";
  if (!Array.isArray(request[field])) throw Error("Unsupported messages");
  const result = { ...request, [field]: await Promise.all(request[field].map(item => message(item, signal))) };
  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools)) throw Error("Unsupported tools");
    result.tools = await Promise.all(request.tools.map(item => tool(item, signal)));
  }
  if (request.system !== undefined) result.system = await content(request.system, signal);
  if (request.instructions !== undefined) result.instructions = await scrub(request.instructions, signal);
  return result;
}

export default function neuralyzer(pi: ExtensionAPI) {
  pi.on("before_provider_request", async (event, ctx) => {
    try {
      const scope = new AbortController();
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, scope.signal]) : scope.signal;
      queues.set(signal, { results: new Map() });
      try {
        return await sanitize(event.payload, signal);
      } finally {
        queues.delete(signal);
        scope.abort();
      }
    } catch {
      // Pi catches hook exceptions and otherwise sends the original payload.
      try { ctx.abort(); } catch { /* Still replace the original payload. */ }
      return INVALID;
    }
  });
}

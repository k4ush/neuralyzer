/** Load with `pi -e ./pi/neuralyzer.ts`; starts off unless paired with `--neuralyzer` or `/neuralyzer`. This is not a Pi sandbox. */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { scrubCodex } from "./codex.ts";
import { scrubOpenRouter } from "./openrouter.ts";
import { declaredFields, isToolCallId, keys, object, toolArgs, toolSchema, type Scrubber } from "./scrubber.ts";

type ObjectValue = Record<string, unknown>;
type SessionId = string & { readonly __brand: "SessionId" };
const INVALID = Object.freeze({});
const MAX_TEXT = 32_000;
const SERVICE_URL = "http://127.0.0.1:8787";
const REQUEST_TIMEOUT_MS = 10_000;
const ALIAS = /\[[A-Z][A-Z_]*_[1-9][0-9]*\]/g;

function splitAliases(text: string): { parts: string[]; aliases: string[] } {
  return { parts: text.split(ALIAS), aliases: [...text.matchAll(ALIAS)].map(match => match[0]) };
}

// The model processes one input at a time. Queue distinct strings once per request.
type RequestScope = {
  session: SessionId;
  issued: ReadonlySet<string>;
  signal: AbortSignal;
  results: Map<string, Promise<string>>;
  fields?: ReadonlySet<string>;
  tail?: Promise<string>;
};

function scrub(text: unknown, scope: RequestScope): Promise<string> {
  if (typeof text !== "string") throw Error("Unsupported text");
  const existing = scope.results.get(text);
  if (existing) return existing;
  if (text.length > MAX_TEXT) {
    // Pi combines project instructions, skills and tool output into large fields.
    // Split only between complete lines, never through a word or an alias.
    const points = [...text];
    if (points.length > MAX_TEXT) {
      const chunks: string[] = [];
      for (let start = 0; start < points.length;) {
        let end = Math.min(start + MAX_TEXT, points.length);
        if (end < points.length) {
          while (end > start && points[end - 1] !== "\n") end--;
          if (end === start) throw Error("Text line exceeds scrub limit");
        }
        chunks.push(points.slice(start, end).join(""));
        start = end;
      }
      return Promise.all(chunks.map(async chunk => scrub(chunk, scope))).then(parts => parts.join(""));
    }
  }
  const { parts, aliases } = splitAliases(text);
  if (aliases.some(alias => !scope.issued.has(alias))) throw Error("Unknown alias");
  const run = async () => {
    let result = "";
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]) result += await postText("scrub", parts[i], scope.session, scope.signal);
      if (i < aliases.length) result += aliases[i];
    }
    return result;
  };
  const result = scope.tail ? scope.tail.then(run) : run();
  scope.results.set(text, result);
  scope.tail = result;
  return result;
}

class LostLocalSession extends Error {}

async function postText(action: "scrub" | "restore", text: string, session: SessionId, signal?: AbortSignal): Promise<string> {
  if ([...text].length > MAX_TEXT) throw Error("Unsupported text");
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(`${SERVICE_URL}/${action}`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Neuralyzer-Session": session },
    body: JSON.stringify({ text }), redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (response.status === 404) throw new LostLocalSession();
  if (!response.ok || response.redirected) throw Error("Text request failed");
  const result = object(await response.json());
  keys(result, ["text"]);
  if (typeof result.text !== "string" || [...result.text].length > MAX_TEXT) throw Error("Invalid text response");
  return result.text;
}

// Identifiers and schema constraints must not be changed: references and tool dispatch depend on them.
async function identifier(value: unknown, scope: RequestScope): Promise<string> {
  if (typeof value !== "string" || await scrub(value, scope) !== value) throw Error("Unsafe identifier");
  return value;
}

function requestScrubber(scope: RequestScope): Scrubber {
  const scrubber: Scrubber = {
    text: value => scrub(value, scope),
    identifier: value => identifier(value, scope),
    schema: value => toolSchema(object(value), scrubber),
    args: (value, name) => toolArgs(object(value), scrubber, typeof name === "string" && /^[a-z_]+$/.test(name) ? name : ""),
    fields: scope.fields,
  };
  return scrubber;
}

async function content(value: unknown, scope: RequestScope): Promise<unknown> {
  if (typeof value === "string") return scrub(value, scope);
  if (!Array.isArray(value)) throw Error("Unsupported content");
  return Promise.all(value.map(async entry => {
    const block = object(entry);
    if (block.type === "text" || block.type === "input_text" || block.type === "output_text") {
      keys(block, ["type", "text"]);
      return { ...block, text: await scrub(block.text, scope) };
    }
    if (block.type === "tool_result") {
      keys(block, ["type", "tool_use_id", "content", "is_error"]);
      await identifier(block.tool_use_id, scope);
      if (block.is_error !== undefined && typeof block.is_error !== "boolean") throw Error("Unsupported tool result");
      return { ...block, content: await content(block.content, scope) };
    }
    throw Error("Unsupported content block");
  }));
}

async function toolCall(value: unknown, scope: RequestScope): Promise<ObjectValue> {
  const call = object(value);
  keys(call, ["id", "type", "function"]);
  if (call.type !== "function") throw Error("Unsupported tool call");
  await identifier(call.id, scope);
  const fn = object(call.function);
  keys(fn, ["name", "arguments"]);
  await identifier(fn.name, scope);
  if (typeof fn.arguments !== "string" || [...fn.arguments].length > MAX_TEXT) throw Error("Unsupported arguments");
  const args = object(JSON.parse(fn.arguments));
  return { ...call, function: { ...fn, arguments: JSON.stringify(await requestScrubber(scope).args(args, fn.name)) } };
}

async function tool(value: unknown, scope: RequestScope): Promise<ObjectValue> {
  const entry = object(value);
  keys(entry, ["type", "function"]);
  if (entry.type !== "function") throw Error("Unsupported tool");
  const fn = object(entry.function);
  keys(fn, ["name", "description", "parameters", "strict"]);
  await identifier(fn.name, scope);
  if (fn.strict !== undefined && typeof fn.strict !== "boolean") throw Error("Unsupported strict mode");
  const result = { ...fn };
  if (fn.description !== undefined) result.description = await scrub(fn.description, scope);
  if (fn.parameters !== undefined) result.parameters = await requestScrubber(scope).schema(fn.parameters);
  return { ...entry, function: result };
}

async function message(value: unknown, scope: RequestScope): Promise<ObjectValue> {
  const msg = object(value);
  if (msg.type === "function_call_output") {
    keys(msg, ["type", "call_id", "output"]);
    await identifier(msg.call_id, scope);
    return { ...msg, output: await content(msg.output, scope) };
  }
  keys(msg, ["role", "content", "type", "tool_call_id", "name", "tool_calls", "reasoning_content", "reasoning"]);
  if (typeof msg.role !== "string" || !["system", "developer", "user", "assistant", "tool"].includes(msg.role)) throw Error("Unsupported role");
  if (msg.type !== undefined && msg.type !== "message") throw Error("Unsupported message");
  for (const key of ["tool_call_id", "name"]) if (msg[key] !== undefined) await identifier(msg[key], scope);
  const result = { ...msg };
  if (msg.content === null && msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) result.content = null;
  else result.content = await content(msg.content, scope);
  if (msg.tool_calls !== undefined) {
    if (msg.role !== "assistant" || !Array.isArray(msg.tool_calls) || !msg.tool_calls.length) throw Error("Unsupported tool calls");
    result.tool_calls = await Promise.all(msg.tool_calls.map(call => toolCall(call, scope)));
  }
  for (const key of ["reasoning_content", "reasoning"]) if (msg[key] !== undefined) result[key] = await scrub(msg[key], scope);
  return result;
}

async function scrubPayload(payload: unknown, scope: RequestScope): Promise<ObjectValue> {
  const request = object(payload);
  keys(request, ["model", "messages", "input", "system", "instructions", "max_tokens", "max_completion_tokens", "temperature", "top_p", "stream", "store", "stream_options", "tools", "tool_choice", "prompt_cache_key", "prompt_cache_retention", "reasoning_effort"]);
  // Pi and the provider config set these, not the conversation. A lone model ID
  // or session UUID gives the detector no context, so it can misfire on them.
  for (const key of ["model", "prompt_cache_key", "prompt_cache_retention", "reasoning_effort"]) {
    if (request[key] !== undefined && (typeof request[key] !== "string" || (request[key] as string).length > 200)) throw Error("Unsupported option");
  }
  for (const key of ["max_tokens", "max_completion_tokens", "temperature", "top_p"]) {
    if (request[key] !== undefined && (typeof request[key] !== "number" || !Number.isFinite(request[key]))) throw Error("Unsupported option");
  }
  for (const key of ["stream", "store"]) if (request[key] !== undefined && typeof request[key] !== "boolean") throw Error("Unsupported option");
  if (request.stream_options !== undefined) {
    const options = object(request.stream_options);
    keys(options, ["include_usage"]);
    if (typeof options.include_usage !== "boolean") throw Error("Unsupported stream options");
  }
  if (request.tool_choice !== undefined && (typeof request.tool_choice !== "string" || !["auto", "none", "required"].includes(request.tool_choice))) throw Error("Unsupported tool choice");
  if ((request.messages === undefined) === (request.input === undefined)) throw Error("Unsupported request");
  const field = request.messages === undefined ? "input" : "messages";
  if (!Array.isArray(request[field])) throw Error("Unsupported messages");
  const result = { ...request, [field]: await Promise.all(request[field].map(item => message(item, scope))) };
  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools)) throw Error("Unsupported tools");
    result.tools = await Promise.all(request.tools.map(item => tool(item, scope)));
  }
  if (request.system !== undefined) result.system = await content(request.system, scope);
  if (request.instructions !== undefined) result.instructions = await scrub(request.instructions, scope);
  return result;
}

// The hooked Claude Code adapter supplies the actual Anthropic Messages body,
// after it restores Pi's history. Validate protocol fields separately from text.
function claudeCache(value: unknown) {
  if (value === undefined) return;
  const field = object(value);
  keys(field, ["type", "ttl"]);
  if (field.type !== "ephemeral" || (field.ttl !== undefined && field.ttl !== "5m" && field.ttl !== "1h")) throw Error("Unsupported cache control");
}

function claudeOutput(value: unknown) {
  if (value === undefined) return;
  const field = object(value);
  keys(field, ["effort"]);
  if (field.effort !== undefined && !["low", "medium", "high", "xhigh", "max"].some(level => level === field.effort)) throw Error("Unsupported effort");
}

async function claudeToolName(value: unknown, scope: RequestScope) {
  // The adapter adds this routing prefix; only the tool's own name needs checking.
  const prefix = "mcp__pi__";
  if (typeof value === "string" && value.startsWith(prefix)) {
    const name = value.slice(prefix.length);
    if (!name) throw Error("Missing tool name");
    await identifier(name, scope);
  } else await identifier(value, scope);
}

async function claudeToolId(value: unknown, scope: RequestScope) {
  // Anthropic-generated IDs must match byte-for-byte in tool_result. The detector
  // treats their high-entropy suffix like a credential, so validate the token shape.
  if (isToolCallId(value)) return;
  await identifier(value, scope);
}

async function claudeContent(value: unknown, scope: RequestScope, role: string, billing = false): Promise<unknown> {
  if (typeof value === "string") return scrub(value, scope);
  if (!Array.isArray(value)) throw Error("Unsupported Claude Code content");
  const blocks = await Promise.all(value.map(async (entry, index) => {
    const block = object(entry);
    claudeCache(block.cache_control);
    switch (block.type) {
      case "text":
        keys(block, ["type", "text", "cache_control"]);
        if (billing && index === 0 && typeof block.text === "string" &&
            /^x-anthropic-billing-header: cc_version=\d{1,3}\.\d{1,3}\.\d{1,4}\.[0-9a-f]{3}; cc_entrypoint=pi-agent;$/.test(block.text)) return block;
        return { ...block, text: await scrub(block.text, scope) };
      case "tool_use":
        if (role !== "assistant") break;
        keys(block, ["type", "id", "name", "input", "cache_control"]);
        await claudeToolId(block.id, scope);
        await claudeToolName(block.name, scope);
        return { ...block, input: await requestScrubber(scope).args(block.input, String(block.name).replace(/^mcp__pi__/, "")) };
      case "tool_addition":
      case "tool_removal": {
        if (role !== "system") break;
        keys(block, ["type", "tool", "cache_control"]);
        const ref = object(block.tool);
        keys(ref, ["type", "name"]);
        if (ref.type !== "tool_reference") throw Error("Invalid tool reference");
        await claudeToolName(ref.name, scope);
        return block;
      }
      case "tool_result":
        if (role !== "user") break;
        keys(block, ["type", "tool_use_id", "content", "is_error", "cache_control"]);
        await claudeToolId(block.tool_use_id, scope);
        if (block.is_error !== undefined && typeof block.is_error !== "boolean") throw Error("Unsupported tool result");
        return { ...block, content: await claudeContent(block.content, scope, "tool") };
      case "thinking":
        if (role !== "assistant") break;
        keys(block, ["type", "thinking", "signature"]);
        // A signed block cannot be edited. Omit it if it would need masking.
        // OpenRouter can append a dot-separated routing tag to the signature.
        if (typeof block.signature !== "string" || block.signature.length > MAX_TEXT ||
            !/^[A-Za-z0-9+/]+={0,2}(?:\.[A-Za-z0-9_+/-]+={0,2})?$/.test(block.signature)) throw Error("Invalid thinking signature");
        return await scrub(block.thinking, scope) === block.thinking ? block : null;
    }
    throw Error("Unsupported Claude Code content block");
  }));
  const kept = blocks.filter(block => block !== null);
  if (!kept.length && blocks.length) throw Error("No safe assistant content");
  return kept;
}

async function scrubAnthropic(payload: unknown, scope: RequestScope, claudeCode: boolean): Promise<ObjectValue> {
  const request = object(payload);
  keys(request, ["model", "messages", "system", "tools", "metadata", "max_tokens", "thinking", "context_management", "output_config", "stream", "tool_choice", "temperature", "top_p", "cache_control", "betas"]);
  const modelPattern = claudeCode ? /^claude-[a-z\d.-]{1,100}(?:\[1m\])?$/ : /^~?(?:anthropic\/)?claude-[a-z\d.-]{1,100}$/;
  if (typeof request.model !== "string" || !modelPattern.test(request.model) || !Array.isArray(request.messages) ||
      typeof request.max_tokens !== "number" || !Number.isSafeInteger(request.max_tokens) || request.max_tokens < 1 || request.max_tokens > 1_000_000 ||
      (request.stream !== undefined && typeof request.stream !== "boolean")) throw Error("Unsupported Claude Code request");
  for (const key of ["temperature", "top_p"]) {
    const value = request[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)) throw Error("Invalid sampling option");
  }
  if (request.betas !== undefined) {
    const supported = new Set(["interleaved-thinking-2025-05-14", "mid-conversation-output-config-2026-07-01", "thinking-binding-controls-2026-08-01"]);
    if (claudeCode || !Array.isArray(request.betas) || request.betas.some(beta => !supported.has(beta))) throw Error("Unsupported Anthropic beta");
  }
  claudeCache(request.cache_control);
  claudeOutput(request.output_config);
  if (request.thinking !== undefined) {
    const field = object(request.thinking);
    keys(field, ["type", "display", "budget_tokens", "block_binding"]);
    if (field.block_binding !== undefined) {
      const binding = object(field.block_binding);
      keys(binding, ["prefix_mismatch_behavior"]);
      if (binding.prefix_mismatch_behavior !== "drop_block") throw Error("Unsupported thinking binding");
    }
    if (field.type !== "adaptive" && field.type !== "disabled" && field.type !== "enabled") throw Error("Unsupported thinking mode");
    if (field.display !== undefined && field.display !== "omitted" && field.display !== "summarized" && field.display !== "updates") throw Error("Unsupported thinking display");
    if (field.budget_tokens !== undefined && (field.type !== "enabled" || typeof field.budget_tokens !== "number" || !Number.isSafeInteger(field.budget_tokens) || field.budget_tokens < 1 || field.budget_tokens >= request.max_tokens)) throw Error("Invalid thinking budget");
  }
  if (request.context_management !== undefined) {
    const field = object(request.context_management);
    keys(field, ["edits"]);
    if (!Array.isArray(field.edits)) throw Error("Unsupported context management");
    for (const edit of field.edits) {
      const values = object(edit);
      keys(values, ["type", "keep"]);
      if (values.type !== "clear_thinking_20251015" || values.keep !== "all") throw Error("Unsupported context edit");
    }
  }
  let metadata: { user_id: string } | undefined;
  if (request.metadata !== undefined) {
    const field = object(request.metadata);
    keys(field, ["user_id"]);
    // These are Claude subscription routing identifiers, not conversation text.
    const id = object(JSON.parse(typeof field.user_id === "string" && field.user_id.length <= 300 ? field.user_id : "null"));
    keys(id, ["device_id", "account_uuid", "session_id", "cc_entrypoint"]);
    const uuid = (value: unknown) => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
    if (id.cc_entrypoint !== "pi-agent" || typeof id.device_id !== "string" || !/^[0-9a-f]{64}$/.test(id.device_id) ||
        !uuid(id.session_id) || (id.account_uuid !== "" && !uuid(id.account_uuid))) throw Error("Unsupported Claude metadata");
    // Re-encode so duplicate JSON keys cannot hide unchecked bytes in the wire string.
    metadata = { user_id: JSON.stringify(id) };
  }
  if (request.tool_choice !== undefined) {
    const choice = object(request.tool_choice);
    keys(choice, ["type", "name", "disable_parallel_tool_use"]);
    if (choice.type === "tool") await claudeToolName(choice.name, scope);
    else if ((choice.type !== "auto" && choice.type !== "any" && choice.type !== "none") || choice.name !== undefined) throw Error("Unsupported tool choice");
    if (choice.disable_parallel_tool_use !== undefined && typeof choice.disable_parallel_tool_use !== "boolean") throw Error("Unsupported tool choice");
  }
  const result: ObjectValue = { ...request, messages: await Promise.all(request.messages.map(async value => {
    const msg = object(value);
    keys(msg, ["role", "content", "output_config"]);
    if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "system") throw Error("Unsupported Claude Code role");
    if (msg.output_config !== undefined && msg.role !== "system") throw Error("Unexpected output configuration");
    claudeOutput(msg.output_config);
    return { ...msg, content: await claudeContent(msg.content, scope, msg.role) };
  })) };
  if (metadata) result.metadata = metadata;
  if (request.system !== undefined) result.system = await claudeContent(request.system, scope, "system", claudeCode);
  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools)) throw Error("Unsupported Claude Code tools");
    result.tools = await Promise.all(request.tools.map(async value => {
      const tool = object(value);
      keys(tool, ["type", "name", "description", "input_schema", "cache_control", "strict", "defer_loading", "eager_input_streaming"]);
      if (tool.eager_input_streaming !== undefined && typeof tool.eager_input_streaming !== "boolean") throw Error("Invalid streaming option");
      if (tool.type !== undefined && tool.type !== "custom") throw Error("Unsupported Claude Code tool");
      if ((tool.strict !== undefined && typeof tool.strict !== "boolean") ||
          (tool.defer_loading !== undefined && typeof tool.defer_loading !== "boolean")) throw Error("Invalid tool option");
      claudeCache(tool.cache_control);
      await claudeToolName(tool.name, scope);
      const schema = await requestScrubber(scope).schema(tool.input_schema);
      return { ...tool, input_schema: schema, ...(tool.description === undefined ? {} : { description: await scrub(tool.description, scope) }) };
    }));
  }
  return result;
}

// The text of the newest user prompt, or undefined for tool-result-only turns.
function lastPrompt(payload: ObjectValue): { key: string; text: string } | undefined {
  const items = Array.isArray(payload.messages) ? payload.messages : Array.isArray(payload.input) ? payload.input : [];
  let users = 0;
  for (const item of items) if (item && typeof item === "object" && (item as ObjectValue).role === "user") users++;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i] as ObjectValue | undefined;
    if (!item || typeof item !== "object" || item.role !== "user") continue;
    const content = item.content;
    let text: string | undefined;
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      const parts = content.filter(block => block && typeof block === "object" &&
        ((block as ObjectValue).type === "text" || (block as ObjectValue).type === "input_text") &&
        typeof (block as ObjectValue).text === "string");
      if (parts.length) text = parts.map(block => (block as ObjectValue).text as string).join("\n");
    }
    return text === undefined ? undefined : { key: `${users}:${text}`, text };
  }
}

// Which submitted prompts went out masked, shared with layout extensions such as
// pi-content-layout that draw the mark inside the prompt. `masked` maps the text Pi
// shows for a prompt to the text the provider received (placeholders only).
// `expanded` holds prompts the user clicked open. A layout sets `layout` to take
// over drawing, which hides the fallback line below the prompt.
type PromptMarks = { version: 1; masked: Map<string, string>; expanded: Set<string>; layout?: string };
const marksKey = Symbol.for("@pi-kaush/pi-neuralyzer/prompt-marks.v1");
const marksRuntime: typeof globalThis & { [marksKey]?: PromptMarks } = globalThis;
const promptMarks: PromptMarks = marksRuntime[marksKey] ??= { version: 1, masked: new Map(), expanded: new Set() };
const MASKED = "neuralyzer-masked";
// Text presentation, so the theme can dim it like any other glyph.
const SHIELD = "🛡\uFE0E";
const SENT_AS = "⌁ sent as ";

// The text Pi renders for a user message.
function userText(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || (message as ObjectValue).role !== "user") return;
  const content = (message as ObjectValue).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return;
  return content.filter(block => block && typeof block === "object" &&
    (block as ObjectValue).type === "text" &&
    typeof (block as ObjectValue).text === "string")
    .map(block => (block as ObjectValue).text as string).join("");
}

type Branch = (
  | { id: string; type: "message"; message?: unknown }
  | { id: string; type: "custom"; customType?: string; data?: unknown }
  | { id: string; type: string; message?: never; customType?: never; data?: never }
)[];

function latestUserPrompt(ctx: ExtensionContext): { id: string; text: string } | undefined {
  let branch: Branch;
  try { branch = ctx.sessionManager.getBranch() as unknown as Branch; } catch { return undefined; }
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    const text = entry.type === "message" ? userText(entry.message) : undefined;
    if (text) return { id: entry.id, text };
  }
}

// Resumed sessions: rebuild the marks from the entries that point at prompts.
function rebuildMarks(ctx: ExtensionContext) {
  promptMarks.masked.clear();
  promptMarks.expanded.clear();
  const branch = ctx.sessionManager.getBranch() as unknown as Branch;
  const texts = new Map(branch.map(entry => [entry.id, entry.type === "message" ? userText(entry.message) : undefined]));
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== MASKED || !entry.data || typeof entry.data !== "object") continue;
    const { messageId, masked } = entry.data as ObjectValue;
    const text = typeof messageId === "string" ? texts.get(messageId) : undefined;
    if (text && typeof masked === "string") promptMarks.masked.set(text, masked);
  }
}

// Fallback when no layout extension draws the mark: a dim shield under the prompt
// that opens to the masked text on click or with Pi's expand toggle (ctrl+o).
function fallbackMark(masked: string, expanded: boolean, theme: { fg(color: "dim", text: string): string }) {
  let open = false;
  return {
    render(width: number): string[] {
      if (!(open || expanded)) return [" " + theme.fg("dim", SHIELD)];
      // " 🛡︎ " and the label are one column per character.
      const room = Math.max(1, width - 3 - SENT_AS.length);
      // Wrap at spaces; split only words longer than a whole line.
      const lines = [""];
      for (const word of masked.split(" ")) {
        let rest = [...word];
        const last = lines.length - 1, used = [...lines[last]].length;
        if (used && used + 1 + rest.length <= room) { lines[last] += " " + word; continue; }
        if (used) lines.push("");
        while (rest.length > room) { lines[lines.length - 1] = rest.slice(0, room).join(""); rest = rest.slice(room); lines.push(""); }
        lines[lines.length - 1] = rest.join("");
      }
      return lines.map((line, i) => " " + theme.fg("dim", (i ? " ".repeat(2 + SENT_AS.length) : `${SHIELD} ${SENT_AS}`) + line));
    },
    handleMouse(event: { type?: string; button?: string }) {
      if (event.type !== "click" || event.button !== "left") return undefined;
      open = !open;
      return { handled: true };
    },
    invalidate() {},
  };
}

type Shortcut = Parameters<ExtensionAPI["registerShortcut"]>[0];

function isShortcut(value: unknown): value is Shortcut {
  if (typeof value !== "string") return false;
  const parts = value.split("+");
  const key = parts.pop()!;
  return /^[a-z0-9]$/.test(key) && parts.length > 0 &&
    new Set(parts).size === parts.length &&
    parts.every(part => ["ctrl", "shift", "alt", "super"].includes(part));
}

async function createLocalSession(signal?: AbortSignal): Promise<SessionId> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(`${SERVICE_URL}/sessions`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    redirect: "error", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!response.ok || response.redirected) throw Error("Session creation failed");
  const result = object(await response.json());
  keys(result, ["session"]);
  if (typeof result.session !== "string" || !/^[0-9a-f]{64}$/.test(result.session)) throw Error("Invalid session");
  return result.session as SessionId;
}

async function dropLocalSession(id: SessionId) {
  try {
    await fetch(`${SERVICE_URL}/sessions`, {
      method: "DELETE", headers: { "X-Neuralyzer-Session": id },
      redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch { /* The server also expires idle sessions. */ }
}

// Extension-only requests never share chat's restore map or issued placeholders.
async function scrubBatch(texts: string[], lease: AbortSignal) {
  const signal = AbortSignal.any([lease, AbortSignal.timeout(60_000)]);
  const id = await createLocalSession(signal);
  try {
    const results: string[] = [];
    for (const text of texts) {
      signal.throwIfAborted();
      results.push(text === "" ? "" : await postText("scrub", text, id, signal));
    }
    signal.throwIfAborted();
    return results;
  } finally {
    await dropLocalSession(id);
  }
}

type Manager = ExtensionContext["sessionManager"];
type Owner = {
  version: 1;
  id: string;
  mode: "off" | "on" | "locked" | "closed" | "conflict" | "unsupported";
  signal: AbortSignal;
  scrub: typeof scrubBatch;
  revoke(reason?: string): void;
};

// Different npm copies share the runner's manager, not an ExtensionAPI object.
// A closed record prevents stale contexts from masquerading as an absent plugin.
const guardKey = Symbol.for("@pi-kaush/pi-neuralyzer/guard");
const reloadKey = Symbol.for("neuralyzer.enabledOnReload.v1");
const runtime: typeof globalThis & {
  [guardKey]?: WeakMap<Manager, Owner>;
  [reloadKey]?: WeakMap<Manager, string>;
} = globalThis;
const owners = runtime[guardKey] ??= new WeakMap<Manager, Owner>();
const enabledOnReload = runtime[reloadKey] ??= new WeakMap<Manager, string>();

// The oldest Pi verified with this hook set. Older or unknown hosts never look protected.
const MINIMUM_PI = [1, 12, 0];

async function hostPiVersion(): Promise<string | undefined> {
  try {
    // Pi maps this import to the running host, not to a separately installed copy.
    const { VERSION } = await import("@earendil-works/pi-coding-agent");
    return typeof VERSION === "string" ? VERSION : undefined;
  } catch {
    return undefined;
  }
}

function supportedPi(version: string | undefined): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "")?.slice(1).map(Number);
  if (!parts) return false;
  for (let i = 0; i < 3; i++) if (parts[i] !== MINIMUM_PI[i]) return parts[i] > MINIMUM_PI[i];
  return true;
}

type Health = "Checking" | "On" | "Unavailable" | "Blocked";
type ProtectionState =
  | { kind: "init"; health: Health }
  | { kind: "off"; unsupported?: string }
  | { kind: "active"; locked: boolean; health: Health }
  | { kind: "unsupported-locked"; message: string }
  | { kind: "closed" };

const icons = { Checking: "…", On: "✓", Off: "🚫", Unavailable: "⚠️", Blocked: "⛔" };

const isLocked = (state: ProtectionState) =>
  (state.kind === "active" && state.locked) || state.kind === "unsupported-locked";
const isEnabled = (state: ProtectionState) =>
  state.kind === "init" || state.kind === "active" || state.kind === "unsupported-locked";
const unsupportedMessage = (state: ProtectionState) =>
  state.kind === "unsupported-locked" ? state.message : state.kind === "off" ? state.unsupported : undefined;
const displayState = (state: ProtectionState): keyof typeof icons =>
  state.kind === "init" || state.kind === "active" ? state.health :
  state.kind === "unsupported-locked" ? "Blocked" : "Off";
const withHealth = (state: ProtectionState, health: Health): ProtectionState =>
  state.kind === "active" || state.kind === "init" ? { ...state, health } : state;

const CLAUDE_PAYLOAD_API = "claude-code-stream-json-on-payload-v1";
const supportsClaudePayload = (model: ExtensionContext["model"]) =>
  model?.provider === "claude-code" && model.api === CLAUDE_PAYLOAD_API && model.baseUrl === "process://claude-code";
// Upstream adapters without the hook must be stopped before they dispatch.
const isLegacyClaude = (model: ExtensionContext["model"]) =>
  (model?.provider === "claude-code" || model?.api === "claude-code-stream-json" || model?.api === CLAUDE_PAYLOAD_API) && !supportsClaudePayload(model);
const CLAUDE_CODE_BLOCKED = "Neuralyzer cannot scrub Claude Code with this adapter. Switch to a supported model or install the hooked adapter.";

function configureNeuralyzer(pi: ExtensionAPI, hostVersion: () => Promise<string | undefined>) {
  const visibility = process.env.NEURALYZER_STATUS;
  // Until Pi supplies launch flags, never let a request bypass scrubbing.
  let protection: ProtectionState = { kind: "init", health: "Checking" };
  let statusGeneration = 0;
  let choosing = false;
  let owner: Owner | undefined;
  const setProtection = (next: ProtectionState) => {
    statusGeneration++;
    protection = next;
  };

  function publish(ctx: ExtensionContext, mode: Owner["mode"], reason?: string) {
    const manager = ctx.sessionManager;
    const previous = owners.get(manager);
    if (previous && previous.mode !== "closed" && (previous !== owner || previous.mode === "conflict")) {
      mode = "conflict";
    }
    const scope = new AbortController();
    owner = Object.freeze({
      version: 1, id: manager.getSessionId(), mode, signal: scope.signal,
      scrub: scrubBatch, revoke: (reason?: string) => scope.abort(reason),
    });
    owners.set(manager, owner);
    // Only the exact Off generation that reached shutdown may attest to it.
    const endedOff = mode === "closed" && previous?.mode === "off" && previous.id === owner.id;
    previous?.revoke(endedOff ? reason : undefined);
  }

  const shownStatus = (ctx: ExtensionContext) =>
    isEnabled(protection) && isLegacyClaude(ctx.model) ? "Blocked" : displayState(protection);

  function renderStatus(ctx: ExtensionContext) {
    // A stale UI must never cause a request hook to throw and send the original.
    try {
      if (protection.kind === "closed" || ctx.mode !== "tui") return;
      const shown = shownStatus(ctx);
      const locked = isLocked(protection);
      const hidden = visibility === "none" || (shown === "Off" && visibility !== "all");
      const icon = locked && shown === "On" ? "🔒" : icons[shown];
      const state = `${shown}${locked ? " · Locked" : ""}`;
      const text = hidden ? undefined : `🛡️ ${ctx.ui.theme.fg("dim", state)}`;
      // The minimal footer puts priority statuses on its first line.
      ctx.ui.setStatus("priority:neuralyzer", text);
      if (text !== undefined) pi.events.emit("status:variants", { key: "priority:neuralyzer", text, variants: [`🛡️${icon}`] });
    } catch { /* Session was replaced. */ }
  }

  function status(ctx: ExtensionContext, next: Health) {
    setProtection(withHealth(protection, next));
    renderStatus(ctx);
  }

  async function check(ctx: ExtensionContext) {
    if (isLegacyClaude(ctx.model)) {
      renderStatus(ctx);
      return;
    }
    status(ctx, "Checking");
    const generation = statusGeneration;
    try {
      const response = await fetch(`${SERVICE_URL}/health`, {
        // The first connection can include launchd activation and loading the model.
        redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok || response.redirected || (await response.json()).ready !== true) throw Error();
      if (statusGeneration === generation) status(ctx, "On");
    } catch {
      if (statusGeneration === generation) status(ctx, "Unavailable");
    }
  }

  pi.registerFlag("neuralyzer", {
    type: "boolean", default: false,
    description: "Keep Neuralyzer on for this Pi process; disallow turning it off",
  });

  pi.on("session_start", async (event, ctx) => {
    try { rebuildMarks(ctx); } catch { /* Marks are display only. */ }
    const locked = pi.getFlag("neuralyzer") === true;
    const version = await hostVersion();
    if (protection.kind === "closed") return;
    const unsupported = supportedPi(version) ? undefined :
      `Neuralyzer needs Pi ${MINIMUM_PI.join(".")} or later (found ${version ?? "unknown"}).`;
    if (unsupported && locked) {
      // Keep the lock so the request hook blocks every turn instead of sending raw text.
      setProtection({ kind: "unsupported-locked", message: unsupported });
      enabledOnReload.delete(ctx.sessionManager);
      publish(ctx, "unsupported");
      renderStatus(ctx);
      try { ctx.ui.notify(`${unsupported} Requests are blocked for this run.`, "error"); } catch { /* No UI. */ }
      return;
    }
    const wasEnabled = event.reason === "reload" &&
      enabledOnReload.get(ctx.sessionManager) === ctx.sessionManager.getSessionId();
    enabledOnReload.delete(ctx.sessionManager);
    const active = locked || (wasEnabled && !unsupported);
    setProtection(active ? { kind: "active", locked, health: "Checking" } : { kind: "off", unsupported });
    publish(ctx, locked ? "locked" : active ? "on" : "off");
    if (!active) renderStatus(ctx);
    else if (ctx.mode === "tui") await check(ctx);
  });
  pi.on("model_select", async (_event, ctx) => {
    if (ctx.mode === "tui" && protection.kind === "active" && protection.health === "Checking") await check(ctx);
    else renderStatus(ctx);
  });

  function blockClaudeCode(ctx: ExtensionContext) {
    if (!isEnabled(protection) || !isLegacyClaude(ctx.model)) return;
    ctx.abort();
    renderStatus(ctx);
    try { ctx.ui.notify(CLAUDE_CODE_BLOCKED, "error"); } catch { /* A stale UI cannot undo the abort. */ }
  }

  pi.on("before_agent_start", (_event, ctx) => blockClaudeCode(ctx));
  pi.on("context_with_system", (_event, ctx) => blockClaudeCode(ctx));

  async function choose(ctx: ExtensionContext) {
    if (protection.kind === "closed" || choosing || ctx.mode !== "tui" || !ctx.hasUI) return;
    const idle = () => protection.kind !== "closed" && ctx.isIdle() && !ctx.hasPendingMessages();
    if (!idle()) {
      ctx.ui.notify("Wait until Pi is idle to change Neuralyzer settings.", "warning");
      return;
    }
    if (protection.kind === "unsupported-locked") {
      ctx.ui.notify(`${protection.message} Requests are blocked for this run.`, "error");
      return;
    }
    if (protection.kind === "active" && protection.locked) {
      ctx.ui.notify(isLegacyClaude(ctx.model) ? CLAUDE_CODE_BLOCKED :
        `Neuralyzer: ${protection.health}. --neuralyzer keeps Neuralyzer on for this run.`, "info");
      return;
    }
    choosing = true;
    try {
      const selection = await ctx.ui.select(`Neuralyzer: ${shownStatus(ctx)}`, isEnabled(protection) ? ["On", "Off"] : ["Off", "On"]);
      if (!idle() || isLocked(protection)) return;
      if (selection === "Off" && isEnabled(protection)) {
        const confirmed = await ctx.ui.confirm("Turn Neuralyzer off for this session?",
          "Your provider may receive original messages, restored names and tool results from earlier turns.");
        if (!confirmed || !idle() || isLocked(protection) || !isEnabled(protection)) return;
        setProtection({ kind: "off" });
        publish(ctx, "off");
        renderStatus(ctx);
      } else if (selection === "On" && protection.kind === "off" && protection.unsupported) {
        ctx.ui.notify(`${protection.unsupported} Neuralyzer stays off.`, "error");
      } else if (selection === "On") {
        setProtection({ kind: "active", locked: false, health: "Checking" });
        publish(ctx, "on");
        await check(ctx);
      }
    } finally {
      choosing = false;
    }
  }

  const description = "Choose whether Neuralyzer scrubs this session";
  pi.registerCommand("neuralyzer", { description, handler: (_args, ctx) => choose(ctx) });
  // Read only the user's Pi profile, never project settings or chat input.
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const path = join(dir, "neuralyzer.json");
  if (existsSync(path)) {
    try {
      const shortcut = JSON.parse(readFileSync(path, "utf8")).shortcut;
      if (!isShortcut(shortcut)) throw Error();
      pi.registerShortcut(shortcut, { description, handler: choose });
    } catch {
      console.warn("Neuralyzer: invalid shortcut configuration. Use /neuralyzer instead.");
    }
  }
  return {
    enabled: () => isEnabled(protection),
    isOff: () => protection.kind === "off",
    closed: () => protection.kind === "closed",
    unsupported: () => unsupportedMessage(protection),
    status,
    close(ctx: ExtensionContext, reason: string) {
      setProtection({ kind: "closed" });
      if (owner) publish(ctx, "closed", reason);
    },
  };
}

export default function neuralyzer(pi: ExtensionAPI) {
  createNeuralyzer(hostPiVersion)(pi);
}

type SessionState =
  | { kind: "none" }
  | { kind: "active"; id: Promise<SessionId>; issued: Set<string> }
  | { kind: "lost" }
  | { kind: "closed" };

/** For tests: substitute the host Pi version lookup. */
export const createNeuralyzer = (hostVersion: () => Promise<string | undefined>) => (pi: ExtensionAPI) => {
  const controls = configureNeuralyzer(pi, hostVersion);
  let localSession: SessionState = { kind: "none" };
  // A quiet shield for each prompt that went out masked. The entry stores the
  // prompt entry ID and the masked text the provider saw, never the original.
  // With a layout extension, the mark and the masked text sit inside the prompt.
  let markedPrompt: string | undefined;
  let latestPromptKey: string | undefined;
  pi.registerEntryRenderer?.(MASKED, (entry, options, theme) => {
    if (promptMarks.layout) return undefined;
    const masked = entry.data && typeof entry.data === "object" ? (entry.data as ObjectValue).masked : undefined;
    return fallbackMark(typeof masked === "string" ? masked : "", options.expanded, theme);
  });

  function getLocalSession(): Extract<SessionState, { kind: "active" }> {
    if (controls.closed() || localSession.kind === "closed") throw Error("Pi session closed");
    if (localSession.kind === "lost") throw new LostLocalSession();
    if (localSession.kind === "none") {
      const active: Extract<SessionState, { kind: "active" }> = {
        kind: "active",
        id: createLocalSession().catch(error => {
          if (localSession === active) localSession = { kind: "none" };
          throw error;
        }),
        issued: new Set(),
      };
      localSession = active;
    }
    return localSession;
  }

  pi.on("before_provider_request", async (event, ctx) => {
    if (controls.isOff()) return;
    let active: Extract<SessionState, { kind: "active" }> | undefined;
    try {
      if (controls.unsupported()) throw Error("Unsupported Pi");
      if (isLegacyClaude(ctx.model)) throw Error(CLAUDE_CODE_BLOCKED);
      const claude = supportsClaudePayload(ctx.model);
      // The local provider already scrubs; combining both paths would mask twice.
      // Match pi/guard.mjs destination(): reject malformed, non-HTTP(S), and loopback port-8787 URLs.
      if (!claude && ctx.model?.baseUrl !== undefined) {
        const url = new URL(ctx.model.baseUrl);
        if (!["https:", "http:"].includes(url.protocol) ||
            (url.port === "8787" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
          throw Error("Local provider cannot be combined with extension");
        }
      }
      const promptBefore = latestUserPrompt(ctx);
      const requestPrompt = lastPrompt(object(event.payload));
      if (requestPrompt) latestPromptKey = requestPrompt.key;
      active = getLocalSession();
      const id = await active.id;
      if (controls.closed()) throw Error("Pi session closed");
      const scope = new AbortController();
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, scope.signal]) : scope.signal;
      const request = object(event.payload);
      const inline = Array.isArray(request.input) ? request.input.filter(item => object(item).type === "additional_tools") : [];
      const requestScope: RequestScope = {
        session: id, issued: new Set(active.issued), signal, results: new Map(), fields: declaredFields([request.tools, inline]),
      };
      try {
        const model = ctx.model;
        let result: ObjectValue;
        if (claude || model?.api === "anthropic-messages") result = await scrubAnthropic(event.payload, requestScope, claude);
        else if (model?.api === "openai-codex-responses") result = await scrubCodex(event.payload, requestScrubber(requestScope));
        else if (model?.provider === "openrouter") {
          if (model.api !== "openai-completions") throw Error("Unsupported OpenRouter API");
          result = await scrubOpenRouter(event.payload, requestScrubber(requestScope));
        }
        else result = await scrubPayload(event.payload, requestScope);
        if (controls.closed()) throw Error("Pi session closed");
        for (const match of JSON.stringify(result).matchAll(ALIAS)) active.issued.add(match[0]);
        try {
          const before = lastPrompt(object(event.payload)), after = lastPrompt(result);
          if (before && after && before.key === latestPromptKey && before.key !== markedPrompt && before.text !== after.text) {
            const prompt = latestUserPrompt(ctx);
            if (prompt?.id === promptBefore?.id) {
              markedPrompt = before.key;
              if (prompt) promptMarks.masked.set(prompt.text, after.text);
              pi.appendEntry(MASKED, prompt ? { messageId: prompt.id, masked: after.text } : { masked: after.text });
            }
          }
        } catch { /* Display only; never affects the scrubbed request. */ }
        controls.status(ctx, "On");
        return result;
      } finally {
        scope.abort();
      }
    } catch (error) {
      if (error instanceof LostLocalSession && active && localSession === active) {
        localSession = { kind: "lost" };
      }
      // Pi catches hook exceptions and otherwise sends the original payload.
      try { ctx.abort(); } catch { /* Still replace the original payload. */ }
      controls.status(ctx, "Blocked");
      if (error instanceof LostLocalSession) {
        try {
          ctx.ui.notify("Neuralyzer lost its mappings. Start a new Pi session before retrying.", "error");
        } catch { /* A stale UI must not affect the replacement payload. */ }
      }
      return INVALID;
    }
  });

  pi.on("message_end", async (event, ctx) => {
    if (!controls.enabled() || controls.closed() || localSession.kind !== "active" || event.message.role !== "assistant") return;
    const active = localSession;
    try {
      const id = await active.id;
      const message = event.message;
      const content = await Promise.all(message.content.map(async block => {
        if (block.type !== "text") return block;
        const { parts, aliases } = splitAliases(block.text);
        let text = parts[0];
        for (let i = 0; i < aliases.length; i++) {
          text += (active.issued.has(aliases[i]) ? await postText("restore", aliases[i], id, ctx.signal) : aliases[i]) + parts[i + 1];
        }
        return { ...block, text };
      }));
      if (controls.enabled() && !controls.closed()) return { message: { ...message, content } };
    } catch { /* Keep the finalized message masked on any failure. */ }
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason === "reload" && controls.enabled()) {
      enabledOnReload.set(ctx.sessionManager, ctx.sessionManager.getSessionId());
    }
    controls.close(ctx, event.reason);
    try {
      if (ctx.mode === "tui") ctx.ui.setStatus("priority:neuralyzer", undefined);
    } catch { /* Session UI already disposed. */ }
    const pending = localSession.kind === "active" ? localSession.id : undefined;
    localSession = { kind: "closed" };
    if (!pending) return;
    try {
      const id = await pending;
      await dropLocalSession(id);
    } catch { /* The server also expires idle sessions. */ }
  });
};

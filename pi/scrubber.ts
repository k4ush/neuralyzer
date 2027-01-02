export type Scrubber = {
  text(value: unknown): Promise<string>;
  identifier(value: unknown): Promise<string>;
  schema(value: unknown): Promise<unknown>;
  args(value: unknown, toolName?: unknown): Promise<unknown>;
  // Property names declared by this request's tool schemas.
  fields?: ReadonlySet<string>;
};

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw Error("Unsupported object");
  return value as Record<string, unknown>;
}

export function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw Error("Unsupported field");
}

// Pi rewrites a Codex call_id|item_id pair on model switches. Chat Completions
// appends an eight-character hash; Anthropic truncates the joined ID at 64.
export function isToolCallId(value: unknown): boolean {
  return typeof value === "string" && (
    /^call_[A-Za-z0-9]{24}(?:_[a-z0-9]{8}|_(?:fc|ctc)_[a-f0-9]{30,31})?$/.test(value) ||
    /^call_[a-f0-9]{32}(?:_fc_[a-f0-9]{23}|_ctc_[a-f0-9]{22})?$/.test(value) ||
    /^call_[a-f0-9]{26}_[a-z0-9]{8}$/.test(value) ||
    /^toolu_[A-Za-z0-9_-]{20,40}$/.test(value)
  );
}

// Tool schemas come from installed extensions, not the conversation. The detector
// remembers entities across a session and can later mask ordinary field names
// such as `noMcp`, so field names are checked by shape instead.
const fieldName = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function declaredFields(tools: unknown): Set<string> {
  const fields = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 64 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    for (const [key, item] of Object.entries(value)) {
      if (key === "properties" && item !== null && typeof item === "object" && !Array.isArray(item)) {
        for (const name of Object.keys(item)) if (fieldName.test(name)) fields.add(name);
      }
      visit(item, depth + 1);
    }
  };
  visit(tools, 0);
  return fields;
}

// JSON Schema keywords are protocol, unlike property names and example values.
const limits = new Set(["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]);
const schemaMaps = new Set(["properties", "patternProperties", "definitions", "$defs", "dependentSchemas"]);
const schemaLists = new Set(["oneOf", "allOf", "anyOf", "prefixItems"]);
const subschemas = new Set(["items", "additionalProperties", "contains", "not", "if", "then", "else", "propertyNames"]);
const keywords = new Set([...limits, ...schemaMaps, ...schemaLists, ...subschemas, "type", "required", "enum", "const", "pattern", "format", "title", "description", "default", "examples", "$ref", "$schema"]);

export async function toolSchema(value: unknown, scrub: Scrubber, depth = 0): Promise<unknown> {
  if (depth > 64) throw Error("Schema too deep");
  if (typeof value === "boolean") return value;
  const entries = await Promise.all(Object.entries(object(value)).map(async ([key, item]) => {
    if (!keywords.has(key)) await scrub.identifier(key);
    if (limits.has(key)) {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || Math.abs(item) > 100_000_000 ||
          (item < 0 && !key.endsWith("imum"))) throw Error("Invalid schema constraint");
      return [key, item];
    }
    if (schemaMaps.has(key)) {
      const fields = await Promise.all(Object.entries(object(item)).map(async ([name, child]) =>
        [fieldName.test(name) ? name : await scrub.identifier(name), await toolSchema(child, scrub, depth + 1)]));
      return [key, Object.fromEntries(fields)];
    }
    if (schemaLists.has(key) || (key === "items" && Array.isArray(item))) {
      if (!Array.isArray(item)) throw Error("Invalid schema list");
      return [key, await Promise.all(item.map(child => toolSchema(child, scrub, depth + 1)))];
    }
    if (subschemas.has(key)) return [key, await toolSchema(item, scrub, depth + 1)];
    if (key === "required" && Array.isArray(item) && item.every(name => typeof name === "string" && fieldName.test(name))) return [key, item];
    if (key === "description" || key === "title") return [key, await scrub.text(item)];
    // Pi encodes the path control-character exclusion as a Unicode range.
    if (key === "pattern" && item === String.raw`^[^\u0000-\u001F\u007F]+$`) return [key, item];
    // Pi's fixed execution profile labels look like occupations to the detector.
    if (key === "enum" && JSON.stringify(item) === '["quick","default","coder","reviewer","thinker","deep-thinker"]') return [key, item];
    return [key, await constraint(item, scrub, depth + 1)];
  }));
  return Object.fromEntries(entries);
}

async function constraint(value: unknown, scrub: Scrubber, depth: number): Promise<unknown> {
  if (depth > 64) throw Error("Schema constraint too deep");
  if (typeof value === "string") return scrub.identifier(value);
  if (value === null || typeof value === "boolean") return value;
  if (Array.isArray(value)) return Promise.all(value.map(item => constraint(item, scrub, depth + 1)));
  const fields = await Promise.all(Object.entries(object(value)).map(async ([name, item]) =>
    [await scrub.identifier(name), await constraint(item, scrub, depth + 1)]));
  return Object.fromEntries(fields);
}

// Only Pi's well-defined control positions are numbers, never arbitrary tool data.
const controls = new Map<string, number>([
  ["read.offset", 10_000_000], ["read.limit", 1_000_000], ["bash.timeout", 86_400],
  ["edit.files[].edits[].startLine", 100_001], ["edit.files[].edits[].deleteCount", 100_000],
  ["ast_grep.limit", 100_000], ["ast_grep.context", 100_000], ["subagent.waitTimeoutMs", 86_400_000],
  ["schedule_wakeup.seconds", 2_147_483], ["verbatim_recall_history.limit", 50],
]);

export async function toolArgs(value: unknown, scrub: Scrubber, path: string, depth = 0): Promise<unknown> {
  if (depth > 64) throw Error("JSON too deep");
  if (typeof value === "string") return scrub.text(value);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    const max = controls.get(path);
    if (max === undefined || !Number.isSafeInteger(value) || value < 0 || value > max) throw Error("Unsafe numeric value");
    return value;
  }
  if (Array.isArray(value)) return Promise.all(value.map(item => toolArgs(item, scrub, `${path}[]`, depth + 1)));
  const fields = await Promise.all(Object.entries(object(value)).map(async ([key, item]) => {
    if (!scrub.fields?.has(key)) await scrub.identifier(key);
    const next = /^[A-Za-z_]+$/.test(key) ? `${path}.${key}` : "";
    return [key, await toolArgs(item, scrub, next, depth + 1)];
  }));
  return Object.fromEntries(fields);
}

// LLM Prompt rendering and output contracts. The output schema is a small, explicit JSON Schema subset so that
// every keyword a user writes is actually enforced; unsupported keywords are rejected, not ignored.
import { FrameworkError, isRecord } from "../../contracts/index.js";
import type { Json, PromptDefinition } from "../../contracts/index.js";

const schemaTypes = ["object", "array", "string", "number", "integer", "boolean", "null"];
const schemaKeywords = ["type", "properties", "required", "additionalProperties", "items", "enum", "minItems", "maxItems",
  "minimum", "maximum", "minLength", "maxLength", "description", "title"];

/** Why a schema is not a supported JSON Schema subset, or undefined when it is. */
export function schemaProblem(schema: unknown, path = "", depth = 0): string | undefined {
  const at = path || "the schema";
  if (depth > 16) return "it is nested too deeply";
  if (!isRecord(schema)) return `${at} must be an object`;
  for (const key of Object.keys(schema)) {
    if (!schemaKeywords.includes(key)) return `"${key}" at ${at} is not supported (supported: ${schemaKeywords.join(", ")})`;
  }
  const { type, properties, required, additionalProperties, items, enum: allowed } = schema;
  const types = Array.isArray(type) ? type : type === undefined ? [] : [type];
  if (types.some((item) => !schemaTypes.includes(String(item)))) return `type at ${at} must be one of ${schemaTypes.join(", ")}`;
  if (properties !== undefined) {
    if (!isRecord(properties)) return `properties at ${at} must be an object`;
    for (const [name, child] of Object.entries(properties)) {
      const problem = schemaProblem(child, `${path}/${name}`, depth + 1);
      if (problem) return problem;
    }
  }
  if (required !== undefined && (!Array.isArray(required) || required.some((item) => typeof item !== "string"))) {
    return `required at ${at} must be a list of property names`;
  }
  if (additionalProperties !== undefined && typeof additionalProperties !== "boolean") {
    return `additionalProperties at ${at} must be true or false`;
  }
  if (items !== undefined) {
    const problem = schemaProblem(items, `${path}/[]`, depth + 1);
    if (problem) return problem;
  }
  if (allowed !== undefined && (!Array.isArray(allowed) || allowed.length === 0)) return `enum at ${at} must be a non-empty list`;
  for (const key of ["minItems", "maxItems", "minLength", "maxLength"] as const) {
    const bound = schema[key];
    if (bound !== undefined && (typeof bound !== "number" || !Number.isSafeInteger(bound) || bound < 0)) {
      return `${key} at ${at} must be a non-negative whole number`;
    }
  }
  for (const key of ["minimum", "maximum"] as const) {
    if (schema[key] !== undefined && (typeof schema[key] !== "number" || !Number.isFinite(schema[key]))) {
      return `${key} at ${at} must be a number`;
    }
  }
  for (const key of ["description", "title"] as const) {
    if (schema[key] !== undefined && typeof schema[key] !== "string") return `${key} at ${at} must be text`;
  }
  return undefined;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

/** Check a value against a schema accepted by `schemaProblem`. Returns human-readable violations (at most 20). */
export function schemaViolations(schema: Json, value: unknown): string[] {
  const out: string[] = [];
  function visit(rule: Json, item: unknown, path: string) {
    if (out.length >= 20 || !isRecord(rule)) return;
    const where = path || "the output";
    const types = Array.isArray(rule.type) ? rule.type : rule.type === undefined ? [] : [rule.type];
    const actual = typeOf(item);
    if (types.length && !types.some((type) => type === actual || (type === "number" && actual === "integer"))) {
      out.push(`${where} should be ${types.join(" or ")} but is ${actual}`);
      return;
    }
    if (Array.isArray(rule.enum) && !rule.enum.some((option) => JSON.stringify(option) === JSON.stringify(item))) {
      out.push(`${where} should be one of ${rule.enum.map((option) => JSON.stringify(option)).join(", ")}`);
    }
    if (typeof item === "string") {
      if (typeof rule.minLength === "number" && [...item].length < rule.minLength) out.push(`${where} is too short`);
      if (typeof rule.maxLength === "number" && [...item].length > rule.maxLength) out.push(`${where} is too long`);
    }
    if (typeof item === "number") {
      if (typeof rule.minimum === "number" && item < rule.minimum) out.push(`${where} is below ${rule.minimum}`);
      if (typeof rule.maximum === "number" && item > rule.maximum) out.push(`${where} is above ${rule.maximum}`);
    }
    if (Array.isArray(item)) {
      if (typeof rule.minItems === "number" && item.length < rule.minItems) out.push(`${where} has fewer than ${rule.minItems} items`);
      if (typeof rule.maxItems === "number" && item.length > rule.maxItems) out.push(`${where} has more than ${rule.maxItems} items`);
      if (rule.items !== undefined) item.forEach((child, index) => visit(rule.items!, child, `${path}[${index}]`));
    }
    if (isRecord(item)) {
      const properties = isRecord(rule.properties) ? rule.properties : {};
      for (const name of Array.isArray(rule.required) ? rule.required : []) {
        if (typeof name === "string" && !Object.hasOwn(item, name)) out.push(`${path ? `${path}.` : ""}${name} is missing`);
      }
      for (const [name, child] of Object.entries(item)) {
        const childPath = `${path ? `${path}.` : ""}${name}`;
        if (Object.hasOwn(properties, name)) visit(properties[name]!, child, childPath);
        else if (rule.additionalProperties === false) out.push(`${childPath} is not allowed`);
      }
    }
  }
  visit(schema, value, "");
  return out;
}

/** Substitute declared variables. Missing required variables are a VALIDATION error, never silently blank. */
export function renderPrompt(prompt: PromptDefinition, values: unknown, operation: string): string {
  if (values !== undefined && !isRecord(values)) throw new FrameworkError("VALIDATION", operation, "Variables must be an object");
  const supplied = (values ?? {}) as Record<string, unknown>;
  for (const [name, value] of Object.entries(supplied)) {
    if (!prompt.variables.some((variable) => variable.name === name)) {
      throw new FrameworkError("VALIDATION", operation, `Prompt "${prompt.id}" has no variable "${name}"`);
    }
    if (typeof value !== "string" || value.length > 100_000) {
      throw new FrameworkError("VALIDATION", operation, `Variable "${name}" must be text of at most 100000 characters`);
    }
  }
  const resolved = new Map<string, string>();
  for (const variable of prompt.variables) {
    const value = supplied[variable.name] as string | undefined;
    if (value !== undefined && (value.trim() || !variable.required)) resolved.set(variable.name, value);
    else if (variable.default !== undefined) resolved.set(variable.name, variable.default);
    else if (variable.required) {
      throw new FrameworkError("VALIDATION", operation, `Prompt "${prompt.id}" needs a value for {{${variable.name}}}`);
    } else resolved.set(variable.name, "");
  }
  // Single pass: substituted values are never scanned for further placeholders.
  return prompt.content.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, name: string) => resolved.get(name) ?? "");
}

/**
 * Parse a model's JSON answer. Tolerates one surrounding Markdown code fence, which many models add, and nothing
 * else; anything that is still not JSON is reported as a contract failure.
 */
export function parseJsonOutput(text: string): { value?: Json; problem?: string } {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1]! : trimmed;
  if (!candidate) return { problem: "The model returned no text" };
  try { return { value: JSON.parse(candidate) as Json }; } catch {
    return { problem: "The model output is not valid JSON" };
  }
}

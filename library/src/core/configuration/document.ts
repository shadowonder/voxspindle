// Structural parsing of the project configuration document. Each parser pushes issues and returns a normalized
// copy. Reference, implementation and Director rules live in validation.ts.
import { FrameworkError, copyJson, directorModuleSlots, isIdentifier, isRecord, moduleSlots } from "../../contracts/index.js";
import type { AudioAsset, CharacterAttributeDefinition, ConfigurationDefaults, ConfigurationDocument, DirectorConfiguration, Json,
  LlmSettings, ModuleBinding, ModuleSlot, PromptDefinition, PromptOutput, PromptPurpose, PromptVariable,
  ServiceAuthentication, ServiceDefinition, ValidationIssue, VoiceIdentity, VoicePreset, VoicePresetV2,
  PresetDirectorPermissions, VoiceSource } from "../../contracts/index.js";
import { schemaProblem } from "./prompting.js";

export const configurationFormat = "voxspindle.configuration";
/** Current schema version. Versions 1 (M2) and 2 (M3) are read and migrated. */
/** The newest schema version this Library reads and writes; 4 is written only for Directing Instructions (M7). */
export const configurationVersion = 5;
/** The schema version a document needs: 4 only when it uses Directing Instructions, so older Libraries still open the rest. */
/** The lowest schema that holds the document: 5 with preset Director permissions, 4 with Directing Instructions, else 3. */
export const neededVersion = (director: DirectorConfiguration, presets: readonly VoicePreset[] = []): 3 | 4 | 5 =>
  presets.some((preset) => preset.director) ? 5 : director.instructions ? 4 : 3;
/** Largest embedded asset. */
export const maxAssetBytes = 32 * 1024 * 1024;
export const credentialRefPattern = /^[a-z][a-z0-9+.-]{0,31}:[A-Za-z0-9_./@-]{1,200}$/;
export const storedCredentialName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const headerPattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const variablePattern = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const placeholderPattern = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export class Issues {
  readonly list: ValidationIssue[] = [];
  error(path: string, code: string, message: string) { this.list.push({ severity: "error", path, code, message }); }
  warning(path: string, code: string, message: string) { this.list.push({ severity: "warning", path, code, message }); }
}

export function unknownFields(issues: Issues, path: string, value: Record<string, unknown>, known: readonly string[]) {
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) issues.error(`${path}/${key}`, "field.unknown", `Unknown field "${key}"`);
  }
}

export function text(issues: Issues, path: string, value: unknown, label: string, max: number,
  required: boolean): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string") { issues.error(path, "field.type", `${label} must be text`); return undefined; }
  if (required && !value.trim()) { issues.error(path, "field.required", `${label} is required`); return undefined; }
  if (value.length > max) { issues.error(path, "field.length", `${label} must be at most ${max} characters`); return undefined; }
  return value;
}

function optionalText(issues: Issues, path: string, value: unknown, label: string, max: number): string | undefined {
  const result = text(issues, path, value, label, max, false);
  if (result !== undefined && !result.trim()) issues.error(path, "field.required", `${label} is empty`);
  return result;
}

function identifier(issues: Issues, path: string, value: unknown, label: string): string | undefined {
  if (isIdentifier(value)) return value;
  issues.error(path, "field.identifier",
    `${label} must start with a letter or digit and use only letters, digits, ".", "_" or "-" (max 128)`);
  return undefined;
}

function optionalIdentifier(issues: Issues, path: string, value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : identifier(issues, path, value, label);
}

function boolean(issues: Issues, path: string, value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") issues.error(path, "field.type", `${label} must be true or false`);
  return value === true;
}

function jsonObject(issues: Issues, path: string, value: unknown, label: string): { [key: string]: Json } | undefined {
  if (value === undefined) return {};
  if (!isRecord(value)) { issues.error(path, "field.type", `${label} must be an object`); return undefined; }
  if (Object.keys(value).length > 64) { issues.error(path, "field.length", `${label} has too many entries`); return undefined; }
  try { return copyJson(value) as { [key: string]: Json }; } catch {
    issues.error(path, "field.type", `${label} must contain only JSON values`);
    return undefined;
  }
}

function list(issues: Issues, path: string, value: unknown, label: string, limit: number): unknown[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > limit) {
    issues.error(path, "field.type", `${label} must be a list of at most ${limit} entries`);
    return undefined;
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// Services and presets (M2)
// ---------------------------------------------------------------------------------------------

function authentication(issues: Issues, path: string, value: unknown): ServiceAuthentication | undefined {
  if (value === undefined) return { mode: "none" };
  if (!isRecord(value)) { issues.error(path, "field.type", "Authentication must be an object"); return undefined; }
  const ref = (): string | undefined => {
    if (typeof value.credentialRef === "string" && credentialRefPattern.test(value.credentialRef)) return value.credentialRef;
    issues.error(`${path}/credentialRef`, "credential.reference",
      "Credential reference must look like scheme:name, for example env:OPENAI_API_KEY. Never enter the secret itself.");
    return undefined;
  };
  switch (value.mode) {
    case "none":
      unknownFields(issues, path, value, ["mode"]);
      return { mode: "none" };
    case "bearer": {
      unknownFields(issues, path, value, ["mode", "credentialRef"]);
      const credentialRef = ref();
      return credentialRef ? { mode: "bearer", credentialRef } : undefined;
    }
    case "header": {
      unknownFields(issues, path, value, ["mode", "header", "credentialRef"]);
      const credentialRef = ref();
      if (typeof value.header !== "string" || !headerPattern.test(value.header) || value.header.length > 64) {
        issues.error(`${path}/header`, "field.type", "Header name must be a valid HTTP header name");
        return undefined;
      }
      return credentialRef ? { mode: "header", header: value.header, credentialRef } : undefined;
    }
    case "basic": {
      unknownFields(issues, path, value, ["mode", "username", "credentialRef"]);
      const credentialRef = ref();
      const username = text(issues, `${path}/username`, value.username, "User name", 256, true);
      if (username !== undefined && /[:\r\n]/.test(username)) {
        issues.error(`${path}/username`, "field.value", "User name must not contain a colon or line break");
        return undefined;
      }
      return credentialRef && username !== undefined ? { mode: "basic", username, credentialRef } : undefined;
    }
  }
  issues.error(`${path}/mode`, "field.value", "Authentication mode must be none, bearer, header or basic");
  return undefined;
}

const serviceFields = ["id", "name", "kind", "implementation", "endpoint", "model", "authentication", "timeoutMs", "parameters"];
export function parseService(issues: Issues, path: string, value: unknown): ServiceDefinition | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Service must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, serviceFields);
  const id = identifier(issues, `${path}/id`, value.id, "Service ID");
  const name = text(issues, `${path}/name`, value.name, "Service name", 200, true);
  if (value.kind !== "tts" && value.kind !== "llm") issues.error(`${path}/kind`, "field.value", "Service kind must be tts or llm");
  const implementation = identifier(issues, `${path}/implementation`, value.implementation, "Implementation");
  const endpoint = optionalText(issues, `${path}/endpoint`, value.endpoint, "Endpoint", 2048);
  const model = optionalText(issues, `${path}/model`, value.model, "Model", 256);
  const auth = authentication(issues, `${path}/authentication`, value.authentication);
  const timeoutMs = value.timeoutMs;
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1_000 || timeoutMs > 3_600_000)) {
    issues.error(`${path}/timeoutMs`, "field.value", "Timeout must be between 1000 and 3600000 milliseconds");
  }
  const parameters = jsonObject(issues, `${path}/parameters`, value.parameters, "Service parameters");
  if (issues.list.length !== count) return undefined;
  return {
    id: id!, name: name!, kind: value.kind as ServiceDefinition["kind"], implementation: implementation!,
    ...(endpoint !== undefined && { endpoint }), ...(model !== undefined && { model }),
    authentication: auth!, ...(typeof timeoutMs === "number" && { timeoutMs }), parameters: parameters!,
  };
}

/** Free-form descriptive attributes: text values keyed by name (presets and Voice Identities). */
export function parseDescriptive(issues: Issues, path: string, value: unknown): { [key: string]: string } {
  const attributes: { [key: string]: string } = {};
  if (value !== undefined && !isRecord(value)) {
    issues.error(path, "field.type", "Attributes must be an object of text values");
    return attributes;
  }
  const entries = Object.entries(value ?? {});
  if (entries.length > 32) issues.error(path, "field.length", "At most 32 attributes are allowed");
  for (const [key, item] of entries) {
    if (!key.trim() || key.length > 64) {
      issues.error(path, "field.value", "Attribute names must be 1–64 characters");
    } else if (typeof item !== "string" || item.length > 500) {
      issues.error(`${path}/${key}`, "field.type", `Attribute "${key}" must be text of at most 500 characters`);
    } else attributes[key] = item;
  }
  return attributes;
}

/** M3 (schema 1 and 2) preset, read for migration. */
const presetV2Fields = ["id", "name", "description", "serviceId", "model", "voice", "attributes", "prompt", "parameters"];
export function parsePresetV2(issues: Issues, path: string, value: unknown): VoicePresetV2 | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Preset must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, presetV2Fields);
  const id = identifier(issues, `${path}/id`, value.id, "Preset ID");
  const name = text(issues, `${path}/name`, value.name, "Preset name", 200, true);
  const description = text(issues, `${path}/description`, value.description ?? "", "Description", 4000, false);
  const serviceId = identifier(issues, `${path}/serviceId`, value.serviceId, "Service reference");
  const model = optionalText(issues, `${path}/model`, value.model, "Model", 256);
  const voice = text(issues, `${path}/voice`, value.voice, "Voice", 256, true);
  const prompt = text(issues, `${path}/prompt`, value.prompt ?? "", "Voice Prompt", 4000, false);
  const attributes = parseDescriptive(issues, `${path}/attributes`, value.attributes);
  const parameters = jsonObject(issues, `${path}/parameters`, value.parameters, "Generation parameters");
  if (issues.list.length !== count) return undefined;
  return {
    id: id!, name: name!, description: description ?? "", serviceId: serviceId!, ...(model !== undefined && { model }),
    voice: voice!, attributes, prompt: prompt ?? "", parameters: parameters!,
  };
}

const presetFields = ["id", "name", "description", "voiceId", "attributes", "prompt", "parameters", "director"];
export function parsePreset(issues: Issues, path: string, value: unknown): VoicePreset | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Preset must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, presetFields);
  const id = identifier(issues, `${path}/id`, value.id, "Preset ID");
  const name = text(issues, `${path}/name`, value.name, "Preset name", 200, true);
  const description = text(issues, `${path}/description`, value.description ?? "", "Description", 4000, false);
  const voiceId = identifier(issues, `${path}/voiceId`, value.voiceId, "Voice reference");
  const prompt = text(issues, `${path}/prompt`, value.prompt ?? "", "Voice Prompt", 4000, false);
  const attributes = parseDescriptive(issues, `${path}/attributes`, value.attributes);
  const parameters = jsonObject(issues, `${path}/parameters`, value.parameters, "Generation parameters");
  const director = presetPermissions(issues, `${path}/director`, value.director);
  if (issues.list.length !== count) return undefined;
  return { id: id!, name: name!, description: description ?? "", voiceId: voiceId!, attributes, prompt: prompt ?? "",
    parameters: parameters!, ...(director && { director }) };
}

/** Preset Director permissions: only `false` is kept; all-allowed (or absent, or `null`) is no field at all. */
function presetPermissions(issues: Issues, path: string, value: unknown): PresetDirectorPermissions | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) { issues.error(path, "field.type", "Director permissions must be { instructions?, speed? }"); return undefined; }
  unknownFields(issues, path, value, ["instructions", "speed"]);
  const out: PresetDirectorPermissions = {};
  for (const key of ["instructions", "speed"] as const) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "boolean") { issues.error(`${path}/${key}`, "field.type", `${key} must be true or false`); continue; }
    if (value[key] === false) out[key] = false;
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------------------------------------
// Voice Identities and audio assets (M4)
// ---------------------------------------------------------------------------------------------

export function parseSource(issues: Issues, path: string, value: unknown): VoiceSource | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Voice source must be an object"); return undefined; }
  if (value.type === "native") {
    unknownFields(issues, path, value, ["type", "speaker"]);
    const speaker = text(issues, `${path}/speaker`, value.speaker, "Speaker", 256, true);
    return speaker === undefined ? undefined : { type: "native", speaker: speaker.trim() };
  }
  if (value.type === "reference") {
    unknownFields(issues, path, value, ["type", "assetId", "transcript"]);
    const assetId = identifier(issues, `${path}/assetId`, value.assetId, "Reference audio asset");
    const transcript = text(issues, `${path}/transcript`, value.transcript ?? "", "Reference transcript", 4000, false);
    return assetId === undefined || transcript === undefined ? undefined : { type: "reference", assetId, transcript };
  }
  issues.error(`${path}/type`, "field.value", "Voice source type must be native or reference");
  return undefined;
}

const voiceFields = ["id", "name", "description", "serviceId", "model", "source", "attributes"];
export function parseVoice(issues: Issues, path: string, value: unknown): VoiceIdentity | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Voice must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, voiceFields);
  const id = identifier(issues, `${path}/id`, value.id, "Voice ID");
  const name = text(issues, `${path}/name`, value.name, "Voice name", 200, true);
  const description = text(issues, `${path}/description`, value.description ?? "", "Description", 4000, false);
  const serviceId = identifier(issues, `${path}/serviceId`, value.serviceId, "Service reference");
  const model = optionalText(issues, `${path}/model`, value.model, "Model", 256);
  const source = parseSource(issues, `${path}/source`, value.source);
  const attributes = parseDescriptive(issues, `${path}/attributes`, value.attributes);
  if (issues.list.length !== count) return undefined;
  return { id: id!, name: name!, description: description ?? "", serviceId: serviceId!, ...(model !== undefined && { model: model.trim() }),
    source: source!, attributes };
}

const digestPattern = /^[0-9a-f]{64}$/;
const assetFields = ["id", "name", "kind", "format", "mimeType", "bytes", "sha256", "audio"];
export function parseAsset(issues: Issues, path: string, value: unknown): AudioAsset | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Asset must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, assetFields);
  const id = identifier(issues, `${path}/id`, value.id, "Asset ID");
  const name = text(issues, `${path}/name`, value.name, "Asset name", 200, true);
  if (value.kind !== "audio" || value.format !== "wav" || value.mimeType !== "audio/wav") {
    issues.error(path, "asset.type", "Only WAV audio assets are supported (kind audio, format wav, mimeType audio/wav)");
  }
  const size = value.bytes;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > maxAssetBytes) {
    issues.error(`${path}/bytes`, "field.value", `Asset size must be between 1 byte and ${maxAssetBytes} bytes`);
  }
  if (typeof value.sha256 !== "string" || !digestPattern.test(value.sha256)) {
    issues.error(`${path}/sha256`, "field.value", "Asset digest must be a lowercase hex SHA-256");
  }
  const audio = value.audio;
  const whole = (item: unknown, min: number, max: number) => typeof item === "number" && Number.isSafeInteger(item) && item >= min && item <= max;
  if (!isRecord(audio) || !whole(audio.sampleRate, 1000, 384_000) || !whole(audio.channels, 1, 32) || !whole(audio.bitsPerSample, 8, 64) ||
      !whole(audio.frames, 0, Number.MAX_SAFE_INTEGER) || typeof audio.durationSeconds !== "number" || !(audio.durationSeconds >= 0)) {
    issues.error(`${path}/audio`, "field.value", "Asset audio facts must give sampleRate, channels, bitsPerSample, frames and durationSeconds");
  } else unknownFields(issues, `${path}/audio`, audio, ["sampleRate", "channels", "bitsPerSample", "frames", "durationSeconds"]);
  if (issues.list.length !== count) return undefined;
  const facts = audio as Record<string, number>;
  return { id: id!, name: name!, kind: "audio", format: "wav", mimeType: "audio/wav", bytes: size as number, sha256: value.sha256 as string,
    audio: { sampleRate: facts.sampleRate!, channels: facts.channels!, bitsPerSample: facts.bitsPerSample!, frames: facts.frames!,
      durationSeconds: facts.durationSeconds! } };
}

export function voiceSlug(value: string, taken: (id: string) => boolean): string {
  const base = value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "voice";
  let candidate = base;
  for (let index = 2; taken(candidate); index++) candidate = `${base}-${index}`;
  return candidate;
}

/**
 * Schema 1/2 → 3. Presets that share a service, preset model and exact speaker become one native Voice Identity.
 * Everything a preset defined is kept: its ID, name, description, attributes (on the preset), prompt and
 * parameters. Migrated identities carry no attributes (unknown). Effective speech settings do not change.
 */
export function migratePresets(presets: readonly VoicePresetV2[]): { voices: VoiceIdentity[]; presets: VoicePreset[] } {
  const voices: VoiceIdentity[] = [];
  const byKey = new Map<string, string>();
  const migrated = presets.map((preset) => {
    const key = JSON.stringify([preset.serviceId, preset.model ?? null, preset.voice]);
    let voiceId = byKey.get(key);
    if (!voiceId) {
      voiceId = voiceSlug(preset.voice, (id) => voices.some((voice) => voice.id === id));
      byKey.set(key, voiceId);
      voices.push({ id: voiceId, name: preset.voice, description: "", serviceId: preset.serviceId,
        ...(preset.model !== undefined && { model: preset.model }), source: { type: "native", speaker: preset.voice }, attributes: {} });
    }
    return { id: preset.id, name: preset.name, description: preset.description, voiceId, attributes: { ...preset.attributes },
      prompt: preset.prompt, parameters: preset.parameters };
  });
  return { voices, presets: migrated };
}

// ---------------------------------------------------------------------------------------------
// Character attribute definitions (M3)
// ---------------------------------------------------------------------------------------------

const attributeTypes = ["text", "number", "boolean", "select", "multiselect"] as const;
const attributeFields = ["id", "name", "description", "type", "options", "required", "default", "minimum", "maximum", "voiceAttribute"];
export function parseAttribute(issues: Issues, path: string, value: unknown): CharacterAttributeDefinition | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Character attribute must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, attributeFields);
  const id = identifier(issues, `${path}/id`, value.id, "Attribute ID");
  const name = text(issues, `${path}/name`, value.name, "Attribute name", 200, true);
  const description = text(issues, `${path}/description`, value.description ?? "", "Description", 2000, false);
  const type = attributeTypes.find((item) => item === value.type);
  if (!type) issues.error(`${path}/type`, "field.value", `Type must be one of ${attributeTypes.join(", ")}`);
  const selectable = type === "select" || type === "multiselect";
  const options: string[] = [];
  const rawOptions = list(issues, `${path}/options`, value.options, "Allowed values", 128);
  for (const option of rawOptions ?? []) {
    if (typeof option !== "string" || !option.trim() || option.length > 200) {
      issues.error(`${path}/options`, "field.value", "Allowed values must be non-empty text of at most 200 characters");
    } else if (options.includes(option)) {
      issues.error(`${path}/options`, "field.value", `Allowed value "${option}" is listed twice`);
    } else options.push(option);
  }
  if (type && selectable && options.length === 0) {
    issues.error(`${path}/options`, "field.required", "A selection attribute needs at least one allowed value");
  }
  if (type && !selectable && options.length) {
    issues.error(`${path}/options`, "field.value", `A ${type} attribute has no list of allowed values`);
  }
  const required = boolean(issues, `${path}/required`, value.required, "Required", false);
  const bound = (key: "minimum" | "maximum") => {
    const item = value[key];
    if (item === undefined) return undefined;
    if (type !== "number") { issues.error(`${path}/${key}`, "field.value", `Only number attributes have a ${key}`); return undefined; }
    if (typeof item !== "number" || !Number.isFinite(item)) { issues.error(`${path}/${key}`, "field.type", `The ${key} must be a number`); return undefined; }
    return item;
  };
  const minimum = bound("minimum");
  const maximum = bound("maximum");
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    issues.error(`${path}/minimum`, "field.value", "The minimum is larger than the maximum");
  }
  let defaultValue: Json | undefined;
  if (value.default !== undefined && type) {
    const fallback = value.default;
    const bad = (message: string) => issues.error(`${path}/default`, "field.value", `Default value ${message}`);
    if (type === "text") {
      if (typeof fallback !== "string" || fallback.length > 2000) bad("must be text of at most 2000 characters");
      else defaultValue = fallback;
    } else if (type === "number") {
      if (typeof fallback !== "number" || !Number.isFinite(fallback)) bad("must be a number");
      else if ((minimum !== undefined && fallback < minimum) || (maximum !== undefined && fallback > maximum)) bad("is outside the allowed range");
      else defaultValue = fallback;
    } else if (type === "boolean") {
      if (typeof fallback !== "boolean") bad("must be true or false");
      else defaultValue = fallback;
    } else if (type === "select") {
      if (typeof fallback !== "string" || !options.includes(fallback)) bad("must be one of the allowed values");
      else defaultValue = fallback;
    } else if (!Array.isArray(fallback) || fallback.some((item) => typeof item !== "string" || !options.includes(item)) ||
        new Set(fallback).size !== fallback.length) {
      bad("must be a list of distinct allowed values");
    } else defaultValue = [...fallback] as string[];
  }
  const voiceAttribute = optionalText(issues, `${path}/voiceAttribute`, value.voiceAttribute, "Voice attribute", 64);
  if (issues.list.length !== count) return undefined;
  return {
    id: id!, name: name!, description: description ?? "", type: type!, options, required,
    ...(defaultValue !== undefined && { default: defaultValue }),
    ...(minimum !== undefined && { minimum }), ...(maximum !== undefined && { maximum }),
    ...(voiceAttribute !== undefined && { voiceAttribute }),
  };
}

// ---------------------------------------------------------------------------------------------
// LLM settings, Director, modules and prompts (M3)
// ---------------------------------------------------------------------------------------------

export function parseSettings(issues: Issues, path: string, value: unknown): LlmSettings | undefined {
  if (value === undefined) return {};
  if (!isRecord(value)) { issues.error(path, "field.type", "Settings must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, ["temperature", "maxTokens", "topP", "reasoning"]);
  const { temperature, maxTokens, topP, reasoning } = value;
  if (reasoning !== undefined && !["none", "low", "medium", "high"].includes(String(reasoning))) {
    issues.error(`${path}/reasoning`, "field.value", "Reasoning must be none, low, medium or high");
  }
  if (temperature !== undefined && (typeof temperature !== "number" || !(temperature >= 0 && temperature <= 2))) {
    issues.error(`${path}/temperature`, "field.value", "Temperature must be a number between 0 and 2");
  }
  if (maxTokens !== undefined && (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) ||
      maxTokens < 1 || maxTokens > 1_000_000)) {
    issues.error(`${path}/maxTokens`, "field.value", "Maximum tokens must be a whole number between 1 and 1000000");
  }
  if (topP !== undefined && (typeof topP !== "number" || !(topP > 0 && topP <= 1))) {
    issues.error(`${path}/topP`, "field.value", "Top P must be a number greater than 0 and at most 1");
  }
  if (issues.list.length !== count) return undefined;
  return {
    ...(typeof temperature === "number" && { temperature }), ...(typeof maxTokens === "number" && { maxTokens }),
    ...(typeof topP === "number" && { topP }),
    ...(typeof reasoning === "string" && { reasoning: reasoning as NonNullable<LlmSettings["reasoning"]> }),
  };
}

export function parseDirector(issues: Issues, path: string, value: unknown): DirectorConfiguration | undefined {
  if (value === undefined) return { enabled: false, settings: {} };
  if (!isRecord(value)) { issues.error(path, "field.type", "Director must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, ["enabled", "serviceId", "model", "settings", "instructions"]);
  const enabled = boolean(issues, `${path}/enabled`, value.enabled, "Enabled", false);
  const serviceId = optionalIdentifier(issues, `${path}/serviceId`, value.serviceId, "Director service");
  const model = optionalText(issues, `${path}/model`, value.model, "Model", 256);
  const settings = parseSettings(issues, `${path}/settings`, value.settings);
  const instructions = value.instructions === undefined ? undefined
    : text(issues, `${path}/instructions`, value.instructions, "Directing Instructions", 8000, false);
  if (issues.list.length !== count) return undefined;
  return { enabled, ...(serviceId !== undefined && { serviceId }), ...(model !== undefined && { model }), settings: settings!,
    ...(instructions && { instructions }) };
}

export function parseModule(issues: Issues, path: string, value: unknown): ModuleBinding | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Module configuration must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, ["implementation", "version", "parameters", "serviceId", "promptId"]);
  const implementation = identifier(issues, `${path}/implementation`, value.implementation, "Implementation");
  const version = text(issues, `${path}/version`, value.version, "Implementation version", 32, true);
  const parameters = jsonObject(issues, `${path}/parameters`, value.parameters, "Module parameters");
  const serviceId = optionalIdentifier(issues, `${path}/serviceId`, value.serviceId, "Service reference");
  const promptId = optionalIdentifier(issues, `${path}/promptId`, value.promptId, "Prompt reference");
  if (issues.list.length !== count) return undefined;
  return { implementation: implementation!, version: version!, parameters: parameters!,
    ...(serviceId !== undefined && { serviceId }), ...(promptId !== undefined && { promptId }) };
}

function parseModules(issues: Issues, value: unknown): ConfigurationDocument["modules"] {
  const modules: ConfigurationDocument["modules"] = {};
  if (value === undefined) return modules;
  if (!isRecord(value)) { issues.error("modules", "field.type", "Modules must be an object keyed by module"); return modules; }
  for (const [slot, binding] of Object.entries(value)) {
    if (!moduleSlots.includes(slot as ModuleSlot)) {
      issues.error(`modules/${slot}`, "module.slot", `Unknown module "${slot}". Known modules: ${moduleSlots.join(", ")}`);
      continue;
    }
    const parsed = parseModule(issues, `modules/${slot}`, binding);
    if (parsed) modules[slot as ModuleSlot] = parsed;
  }
  return modules;
}

const purposes: readonly PromptPurpose[] = ["general", ...directorModuleSlots];
const promptFields = ["id", "name", "description", "purpose", "content", "variables", "output", "settings"];
export function parsePrompt(issues: Issues, path: string, value: unknown): PromptDefinition | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Prompt must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, promptFields);
  const id = identifier(issues, `${path}/id`, value.id, "Prompt ID");
  const name = text(issues, `${path}/name`, value.name, "Prompt name", 200, true);
  const description = text(issues, `${path}/description`, value.description ?? "", "Description", 4000, false);
  const purpose = purposes.find((item) => item === (value.purpose ?? "general"));
  if (!purpose) issues.error(`${path}/purpose`, "field.value", `Purpose must be one of ${purposes.join(", ")}`);
  const content = text(issues, `${path}/content`, value.content, "Prompt content", 32_000, true);
  const variables: PromptVariable[] = [];
  for (const [index, item] of (list(issues, `${path}/variables`, value.variables, "Variables", 32) ?? []).entries()) {
    const at = `${path}/variables/${index}`;
    if (!isRecord(item)) { issues.error(at, "field.type", "Variable must be an object"); continue; }
    unknownFields(issues, at, item, ["name", "description", "required", "default"]);
    if (typeof item.name !== "string" || !variablePattern.test(item.name)) {
      issues.error(`${at}/name`, "field.identifier", "Variable names start with a letter or _ and use letters, digits or _");
      continue;
    }
    if (variables.some((variable) => variable.name === item.name)) {
      issues.error(`${at}/name`, "field.value", `Variable "${item.name}" is declared twice`);
      continue;
    }
    const variableDescription = text(issues, `${at}/description`, item.description ?? "", "Variable description", 500, false);
    const required = boolean(issues, `${at}/required`, item.required, "Required", true);
    const fallback = text(issues, `${at}/default`, item.default, "Default value", 4000, false);
    variables.push({ name: item.name, description: variableDescription ?? "", required,
      ...(fallback !== undefined && { default: fallback }) });
  }
  if (content !== undefined) {
    for (const match of content.matchAll(placeholderPattern)) {
      if (!variables.some((variable) => variable.name === match[1])) {
        issues.error(`${path}/content`, "prompt.variable.undeclared",
          `The prompt uses {{${match[1]}}}, which is not a declared variable`);
      }
    }
  }
  let output: PromptOutput | undefined = { format: "text" };
  if (value.output !== undefined) {
    const raw = value.output;
    if (!isRecord(raw) || (raw.format !== "text" && raw.format !== "json")) {
      issues.error(`${path}/output`, "field.value", "Output must be { format: \"text\" } or { format: \"json\", schema? }");
      output = undefined;
    } else if (raw.format === "text") {
      unknownFields(issues, `${path}/output`, raw, ["format"]);
    } else {
      unknownFields(issues, `${path}/output`, raw, ["format", "schema"]);
      if (raw.schema === undefined) output = { format: "json" };
      else {
        const problem = schemaProblem(raw.schema);
        if (problem) { issues.error(`${path}/output/schema`, "prompt.schema", `Output schema: ${problem}`); output = undefined; }
        else output = { format: "json", schema: copyJson(raw.schema) };
      }
    }
  }
  const settings = parseSettings(issues, `${path}/settings`, value.settings);
  if (issues.list.length !== count) return undefined;
  return { id: id!, name: name!, description: description ?? "", purpose: purpose!, content: content!, variables,
    output: output!, settings: settings! };
}

function parseDefaults(issues: Issues, value: unknown): ConfigurationDefaults {
  if (value === undefined) return {};
  if (!isRecord(value)) { issues.error("defaults", "field.type", "Defaults must be an object"); return {}; }
  unknownFields(issues, "defaults", value, ["ttsServiceId"]);
  const ttsServiceId = optionalIdentifier(issues, "defaults/ttsServiceId", value.ttsServiceId, "Default TTS service");
  return ttsServiceId !== undefined ? { ttsServiceId } : {};
}

function duplicates(issues: Issues, path: string, items: readonly { id: string }[], label: string) {
  const seen = new Set<string>();
  for (const { id } of items) {
    if (seen.has(id)) issues.error(`${path}/${id}`, "id.duplicate", `${label} ID "${id}" is used more than once`);
    seen.add(id);
  }
}

function entities<T>(issues: Issues, document: Record<string, unknown>, field: string, limit: number,
  parse: (issues: Issues, path: string, value: unknown) => T | undefined): T[] {
  const result: T[] = [];
  const items = list(issues, field, document[field], field, limit) ?? [];
  items.forEach((item, index) => {
    const parsed = parse(issues, `${field}/${isRecord(item) && isIdentifier(item.id) ? item.id : index}`, item);
    if (parsed) result.push(parsed);
  });
  return result;
}

export interface ParsedDocument {
  document: ConfigurationDocument;
  /** Set when the input was an older schema that was migrated in memory. */
  migratedFrom?: number;
}

/** Parse a serialized document of any supported version. Fails closed on structure and version. */
export function parseDocument(value: unknown, operation = "configuration.open"): ParsedDocument {
  if (!isRecord(value) || value.format !== configurationFormat) {
    throw new FrameworkError("VALIDATION", operation, "This file is not a VoxSpindle project configuration");
  }
  const version = value.version;
  if (version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5) {
    throw new FrameworkError("VERSION", operation, typeof version === "number" && Number.isSafeInteger(version)
      ? `Configuration schema version ${version} is not supported (this Library reads versions 1 to ${configurationVersion})`
      : "Configuration schema version is missing or invalid");
  }
  const issues = new Issues();
  const v2 = ["format", "version", "metadata", "defaults", "services", "presets", "characterAttributes", "modules", "director", "prompts"];
  unknownFields(issues, "", value, version === 1 ? ["format", "version", "metadata", "services", "presets"]
    : version === 2 ? v2 : [...v2, "voices", "assets"]);
  if (version < 4 && isRecord(value.director) && value.director.instructions !== undefined) {
    issues.error("director/instructions", "field.unknown", "Directing Instructions need configuration schema version 4");
  }
  const metadata = isRecord(value.metadata) ? value.metadata : {};
  if (value.metadata !== undefined && !isRecord(value.metadata)) issues.error("metadata", "field.type", "Metadata must be an object");
  unknownFields(issues, "metadata", metadata, ["name", "description"]);
  const name = text(issues, "metadata/name", metadata.name ?? "", "Configuration name", 200, false);
  const description = text(issues, "metadata/description", metadata.description ?? "", "Configuration description", 4000, false);
  const services = entities(issues, value, "services", 256, parseService);
  const legacy = version >= 3 ? undefined : entities(issues, value, "presets", 1024, parsePresetV2);
  const presets = legacy ? [] : entities(issues, value, "presets", 1024, parsePreset);
  if (version < 5) presets.forEach((preset, index) => { if (preset.director) issues.error(`presets/${index}/director`, "field.unknown", "Preset Director permissions need configuration schema version 5"); });
  const voices = legacy ? [] : entities(issues, value, "voices", 1024, parseVoice);
  const assets = legacy ? [] : entities(issues, value, "assets", 256, parseAsset);
  const characterAttributes = entities(issues, value, "characterAttributes", 256, parseAttribute);
  const prompts = entities(issues, value, "prompts", 256, parsePrompt);
  const modules = parseModules(issues, value.modules);
  const director = parseDirector(issues, "director", value.director);
  const defaults = parseDefaults(issues, value.defaults);
  duplicates(issues, "services", services, "Service");
  duplicates(issues, "presets", legacy ?? presets, "Preset");
  duplicates(issues, "voices", voices, "Voice");
  duplicates(issues, "assets", assets, "Asset");
  duplicates(issues, "characterAttributes", characterAttributes, "Character attribute");
  duplicates(issues, "prompts", prompts, "Prompt");
  if (issues.list.length) {
    throw new FrameworkError("VALIDATION", operation, `The configuration is invalid: ${issues.list[0]!.message}`,
      { issues: issues.list });
  }
  const migrated = legacy ? migratePresets(legacy) : { voices, presets };
  return {
    document: { format: configurationFormat, version: neededVersion(director!, migrated.presets),
      metadata: { name: name ?? "", description: description ?? "" }, defaults, services, voices: migrated.voices,
      presets: migrated.presets, assets, characterAttributes, modules, director: director!,
      // Retired Prompt Templates (M10) are kept exactly as read until an explicit migration removes them.
      ...(prompts.length && { prompts }) },
    ...(version < 3 && { migratedFrom: version }),
  };
}

export function emptyDocument(name: unknown, description: unknown): ConfigurationDocument {
  return parseDocument({ format: configurationFormat, version: 3,
    metadata: { name: name ?? "", description: description ?? "" } }, "configuration.create").document;
}

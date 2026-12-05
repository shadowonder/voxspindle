// The workspace state document (`workspace.json`, version 1): structural parsing that fails closed, and character
// attribute values checked against the configuration's Character Attribute Definitions.
import { FrameworkError, copyJson, isIdentifier, isRecord } from "../../contracts/index.js";
import type { Character, CharacterAttributeDefinition, CharacterAttributeValue, ConfigurationReference, GenerationRecord, Json,
  ValidationIssue, VoiceAssignment } from "../../contracts/index.js";
import { Issues, text, unknownFields } from "../configuration/document.js";

export const workspaceFormat = "voxspindle.workspace";
export const workspaceVersion = 1;
export const maxWorkspaceBytes = 16 * 1024 * 1024;
export const maxCharacters = 10_000;
export const maxGenerations = 100_000;
const maxText = 100_000;

export interface WorkspaceDocument {
  format: typeof workspaceFormat;
  version: typeof workspaceVersion;
  id: string;
  metadata: { name: string; description: string; createdAt: string; updatedAt: string };
  configuration?: ConfigurationReference & { usedAt: string };
  characters: Character[];
  generations: GenerationRecord[];
}

/** Generated audio lives in `audio/`, named by the generation ID; nothing else is ever an artifact path. */
export const artifactPattern = /^audio\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}\.[a-z0-9]{1,8}$/;
const timestamp = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));

function identifier(issues: Issues, path: string, value: unknown, label: string): string | undefined {
  if (isIdentifier(value)) return value;
  issues.error(path, "field.identifier", `${label} must start with a letter or digit and use only letters, digits, ".", "_" or "-" (max 128)`);
  return undefined;
}
function time(issues: Issues, path: string, value: unknown): string | undefined {
  if (timestamp(value)) return value;
  issues.error(path, "field.type", "Expected an ISO timestamp");
  return undefined;
}
function textList(issues: Issues, path: string, value: unknown, label: string, limit: number, max: number): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > limit) {
    issues.error(path, "field.type", `${label} must be a list of at most ${limit} entries`);
    return undefined;
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim() || item.length > max) {
      issues.error(path, "field.value", `${label} must be non-empty text of at most ${max} characters`);
      return undefined;
    }
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

/** Structural shape of a stored or submitted value (its meaning is checked against the definitions separately). */
export function attributeValue(value: unknown): value is CharacterAttributeValue {
  return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) && value.length <= 128 && value.every((item) => typeof item === "string"));
}

export function parseAssignment(issues: Issues, path: string, value: unknown): VoiceAssignment | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Voice assignment must be an object"); return undefined; }
  if (value.type === "voice" && Object.keys(value).length === 2) {
    const voiceId = identifier(issues, `${path}/voiceId`, value.voiceId, "Voice ID");
    return voiceId ? { type: "voice", voiceId } : undefined;
  }
  if (value.type === "preset" && Object.keys(value).length === 2) {
    const presetId = identifier(issues, `${path}/presetId`, value.presetId, "Preset ID");
    return presetId ? { type: "preset", presetId } : undefined;
  }
  issues.error(path, "field.value", 'Voice assignment must be { type: "voice", voiceId } or { type: "preset", presetId }');
  return undefined;
}

export function parseCharacter(issues: Issues, path: string, value: unknown): Character | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Character must be an object"); return undefined; }
  const count = issues.list.length;
  unknownFields(issues, path, value, ["id", "name", "description", "aliases", "attributes", "voice", "createdAt", "updatedAt"]);
  const id = identifier(issues, `${path}/id`, value.id, "Character ID");
  const name = text(issues, `${path}/name`, value.name, "Character name", 200, true);
  const description = text(issues, `${path}/description`, value.description ?? "", "Description", 4000, false);
  const aliases = textList(issues, `${path}/aliases`, value.aliases, "Aliases", 64, 200);
  const attributes: Character["attributes"] = {};
  if (value.attributes !== undefined && (!isRecord(value.attributes) || Object.keys(value.attributes).length > 256)) {
    issues.error(`${path}/attributes`, "field.type", "Attributes must be an object of at most 256 values");
  } else {
    for (const [key, item] of Object.entries((value.attributes ?? {}) as Record<string, unknown>)) {
      if (!isIdentifier(key)) issues.error(`${path}/attributes`, "field.identifier", `"${key}" is not an attribute ID`);
      else if (!attributeValue(item)) issues.error(`${path}/attributes/${key}`, "field.type", "Expected text, a number, true/false or a list of text");
      else attributes[key] = Array.isArray(item) ? [...item] : item;
    }
  }
  const voice = value.voice === undefined ? undefined : parseAssignment(issues, `${path}/voice`, value.voice);
  const createdAt = time(issues, `${path}/createdAt`, value.createdAt);
  const updatedAt = time(issues, `${path}/updatedAt`, value.updatedAt);
  if (issues.list.length > count) return undefined;
  return { id: id!, name: name!, description: description ?? "", aliases: aliases!, attributes, ...(voice && { voice }),
    createdAt: createdAt!, updatedAt: updatedAt! };
}

function parseRecord(issues: Issues, path: string, value: unknown): GenerationRecord | undefined {
  if (!isRecord(value)) { issues.error(path, "field.type", "Generation record must be an object"); return undefined; }
  const count = issues.list.length;
  const id = identifier(issues, `${path}/id`, value.id, "Generation ID");
  const characterId = identifier(issues, `${path}/characterId`, value.characterId, "Character ID");
  const strings = ["characterName", "voiceId", "serviceId", "implementation", "model", "voice", "prompt", "text"] as const;
  for (const key of strings) {
    if (typeof value[key] !== "string" || (value[key] as string).length > maxText) issues.error(`${path}/${key}`, "field.type", `${key} must be text`);
  }
  if (value.presetId !== undefined && !isIdentifier(value.presetId)) issues.error(`${path}/presetId`, "field.identifier", "Invalid preset ID");
  if (value.source !== "native" && value.source !== "reference") issues.error(`${path}/source`, "field.value", "Unknown voice source");
  const assignment = parseAssignment(issues, `${path}/assignment`, value.assignment);
  if (!isRecord(value.parameters)) issues.error(`${path}/parameters`, "field.type", "Parameters must be an object");
  if (value.reference !== undefined && (!isRecord(value.reference) || typeof value.reference.sha256 !== "string")) {
    issues.error(`${path}/reference`, "field.type", "Invalid reference facts");
  }
  const createdAt = time(issues, `${path}/createdAt`, value.createdAt);
  if (typeof value.elapsedMs !== "number" || !Number.isFinite(value.elapsedMs)) issues.error(`${path}/elapsedMs`, "field.type", "Expected a number");
  const audio = value.audio;
  if (!isRecord(audio) || typeof audio.path !== "string" || !artifactPattern.test(audio.path) || typeof audio.format !== "string" ||
      typeof audio.mimeType !== "string" || typeof audio.bytes !== "number") {
    issues.error(`${path}/audio`, "field.value", "Audio must name a file in the workspace's audio folder");
  }
  if (issues.list.length > count) return undefined;
  return { ...(copyJson(value as unknown as Json) as unknown as GenerationRecord), id: id!, characterId: characterId!,
    assignment: assignment!, createdAt: createdAt! };
}

function parseReference(issues: Issues, path: string, value: unknown): (ConfigurationReference & { usedAt: string }) | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.name !== "string" || value.name.length > 200 || typeof value.schemaVersion !== "number" ||
      (value.fileName !== undefined && (typeof value.fileName !== "string" || value.fileName.length > 255)) || !timestamp(value.usedAt)) {
    issues.error(path, "field.type", "Invalid configuration reference");
    return undefined;
  }
  return { name: value.name, ...(value.fileName !== undefined && { fileName: value.fileName as string }),
    schemaVersion: value.schemaVersion, usedAt: value.usedAt as string };
}

/** Parse a whole state document. Fails closed: `VERSION` for another format or version, `VALIDATION` for damage. */
export function parseWorkspaceDocument(operation: string, value: unknown, label: string): WorkspaceDocument {
  if (!isRecord(value) || value.format !== workspaceFormat) {
    throw new FrameworkError("VERSION", operation, `${label} is not a VoxSpindle workspace state file`);
  }
  if (value.version !== workspaceVersion) {
    throw new FrameworkError("VERSION", operation, `${label} has workspace version ${String(value.version)}; this Library reads version ${workspaceVersion}`);
  }
  const issues = new Issues();
  unknownFields(issues, "", value, ["format", "version", "id", "metadata", "configuration", "characters", "generations"]);
  if (typeof value.id !== "string" || !/^[0-9a-f-]{36}$/.test(value.id)) issues.error("id", "field.identifier", "Invalid workspace ID");
  const metadata = isRecord(value.metadata) ? value.metadata : {};
  if (!isRecord(value.metadata)) issues.error("metadata", "field.type", "Metadata must be an object");
  const name = text(issues, "metadata/name", metadata.name ?? "", "Workspace name", 200, false);
  const description = text(issues, "metadata/description", metadata.description ?? "", "Description", 4000, false);
  const createdAt = time(issues, "metadata/createdAt", metadata.createdAt);
  const updatedAt = time(issues, "metadata/updatedAt", metadata.updatedAt);
  const configuration = parseReference(issues, "configuration", value.configuration);
  const characters: Character[] = [];
  const generations: GenerationRecord[] = [];
  if (!Array.isArray(value.characters) || value.characters.length > maxCharacters) issues.error("characters", "field.type", "Characters must be a list");
  else value.characters.forEach((item, index) => {
    const character = parseCharacter(issues, `characters/${index}`, item);
    if (character && characters.some((other) => other.id === character.id)) issues.error(`characters/${index}/id`, "field.duplicate", `Character "${character.id}" is listed twice`);
    else if (character) characters.push(character);
  });
  if (!Array.isArray(value.generations) || value.generations.length > maxGenerations) issues.error("generations", "field.type", "Generations must be a list");
  else value.generations.forEach((item, index) => {
    const record = parseRecord(issues, `generations/${index}`, item);
    if (record && generations.some((other) => other.id === record.id || other.audio.path === record.audio.path)) {
      issues.error(`generations/${index}/id`, "field.duplicate", `Generation "${record.id}" is listed twice`);
    } else if (record) generations.push(record);
  });
  if (issues.list.length) {
    throw new FrameworkError("VALIDATION", operation, `${label} is damaged: ${issues.list[0]!.path ? `${issues.list[0]!.path}: ` : ""}${issues.list[0]!.message}`,
      { issues: issues.list });
  }
  return { format: workspaceFormat, version: workspaceVersion, id: value.id as string,
    metadata: { name: name ?? "", description: description ?? "", createdAt: createdAt!, updatedAt: updatedAt! },
    ...(configuration && { configuration }), characters, generations };
}

// ---------------------------------------------------------------------------------------------------------------
// Character attribute values against the configuration's definitions
// ---------------------------------------------------------------------------------------------------------------

/** Why `value` does not fit `definition`, or undefined when it does. */
export function attributeProblem(definition: CharacterAttributeDefinition, value: CharacterAttributeValue): string | undefined {
  switch (definition.type) {
    case "text":
      return typeof value !== "string" ? "must be text" : value.length > 2000 ? "must be at most 2000 characters" : undefined;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return "must be a number";
      if (definition.minimum !== undefined && value < definition.minimum) return `must be at least ${definition.minimum}`;
      if (definition.maximum !== undefined && value > definition.maximum) return `must be at most ${definition.maximum}`;
      return undefined;
    case "boolean":
      return typeof value !== "boolean" ? "must be true or false" : undefined;
    case "select":
      return typeof value !== "string" || !definition.options.includes(value) ? `must be one of ${definition.options.join(", ")}` : undefined;
    case "multiselect":
      if (!Array.isArray(value)) return `must be a list of ${definition.options.join(", ")}`;
      if (new Set(value).size !== value.length) return "lists a value twice";
      return value.find((item) => !definition.options.includes(item)) !== undefined ? `may only contain ${definition.options.join(", ")}` : undefined;
    default:
      return "has an unknown type";
  }
}

const empty = (value: CharacterAttributeValue | undefined) => value === undefined || value === "" || (Array.isArray(value) && value.length === 0);

/**
 * Issues of a set of attribute values. `stored` values whose definition disappeared are warnings (kept until removed);
 * submitted ones (`stored: false`) are errors. Missing required values are errors that do not block storing.
 */
export function attributeIssues(definitions: readonly CharacterAttributeDefinition[], values: Character["attributes"], path: string,
  stored: boolean): ValidationIssue[] {
  const issues = new Issues();
  for (const [id, value] of Object.entries(values)) {
    const definition = definitions.find((item) => item.id === id);
    if (!definition) {
      if (stored) issues.warning(`${path}/${id}`, "attribute.undefined", `"${id}" is not a character attribute of this configuration; the value is kept until it is removed`);
      else issues.error(`${path}/${id}`, "attribute.unknown", `"${id}" is not a character attribute of this configuration`);
      continue;
    }
    const problem = attributeProblem(definition, value);
    if (problem) issues.error(`${path}/${id}`, "attribute.invalid", `${definition.name} ${problem}`);
  }
  for (const definition of definitions) {
    if (definition.required && empty(values[definition.id]) && empty(definition.default as CharacterAttributeValue | undefined)) {
      issues.error(`${path}/${definition.id}`, "attribute.required", `${definition.name} is required`);
    }
  }
  return issues.list;
}

/** Stored values plus the definitions' defaults for values never set. */
export function effectiveAttributes(definitions: readonly CharacterAttributeDefinition[], values: Character["attributes"]): Character["attributes"] {
  const result: Character["attributes"] = {};
  for (const definition of definitions) {
    const value = values[definition.id] ?? (definition.default as CharacterAttributeValue | undefined);
    if (value !== undefined) result[definition.id] = Array.isArray(value) ? [...value] : value;
  }
  for (const [id, value] of Object.entries(values)) if (!(id in result)) result[id] = Array.isArray(value) ? [...value] : value;
  return result;
}

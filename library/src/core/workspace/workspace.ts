// M5 workspace runtime: a caller-selected directory with `workspace.json` (characters, voice assignments, generation
// records) and saved audio under `audio/`. It reads the supplied project configuration live and never changes it.
import { lstat, mkdir, realpath, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, join, resolve, sep } from "node:path";
import { FrameworkError, isIdentifier, isRecord } from "../../contracts/index.js";
import type { Character, CharacterAttributeValue, CharacterChanges, CharacterFilter, CharacterInput, CharacterResolution,
  CharacterSpeech, CharacterSpeechRequest, ConfigurationReference, GenerationRecord, ReadinessIssue, SpeechReadiness,
  ValidationIssue, VoiceAssignment, VoiceAssignmentInput, WorkspaceInfo, WorkspaceMetadata, WorkspaceValidation,
  CacheMode, CacheStats, CharacterLongSpeech, DirectorRun, LongSpeechOptions, RunSummary,
  DirectorContext, ExecuteRequest, ImportConflict, ImportRequest, ImportResult, Json, PlanValidation, Script, ScriptSummary,
  SpeechPlan, SegmentationMode, SpeechBatchItem, SpeechIdentity, SpeechItemResult, SpeechLookup, SpeechOperation, SpeechOperationOptions,
  SpeechStore, SpeechStream, SpeechStreamRequest, SpeechTarget, SuppliedSegment, ScriptStream, ScriptStreamOptions, SpeechSourceSnapshot } from "../../contracts/index.js";
import { Issues, text } from "../configuration/document.js";
import { ProjectConfiguration } from "../configuration/project.js";
import { digestOf, filePath, readBounded, writeAtomic } from "../storage/file.js";
import { artifactPattern, attributeIssues, attributeValue, effectiveAttributes, maxCharacters, maxGenerations, maxWorkspaceBytes,
  parseWorkspaceDocument, workspaceFormat, workspaceVersion } from "./document.js";
import type { WorkspaceDocument } from "./document.js";
import { Director } from "../director/director.js";
import { MemorySpeechCache, RunStore, SpeechCache, transientRuns } from "../director/store.js";
import type { RunStorage, SpeechCacheStorage } from "../director/store.js";
import { longSpeech } from "../director/synthesis.js";
import { resolveModule } from "../director/modules.js";
import { allIssues, checkPlan, derive, segmentVoice, targetOf as planTarget } from "../director/plan.js";
import { deepFreeze, optionKeys, plannedStream, resolveOptions, speechOperations } from "../speech/operation.js";
import type { PlannedUnit } from "../speech/operation.js";
import { exactRange, mapThrough, pauseAfter, speechUnits, spokenPieces } from "../speech/segments.js";
import { StreamRun } from "../speech/script-run.js";
import { publicStore } from "../speech/stores.js";
import { checkScript, updateScript } from "../script/document.js";
import { compileScript, effectivePacing, joinPauses, segmentsIn } from "../script/compile.js";
import { ContextStore, MemoryContext, ScriptStore, contextContent, contextText } from "../script/store.js";
import type { ContextStorage } from "../script/store.js";

export const stateFile = "workspace.json";
const audioFolder = "audio";
const maxAudioBytes = 512 * 1024 * 1024;
const isErrno = (cause: unknown, code: string) => cause instanceof Error && "code" in cause && cause.code === code;
const copy = <T>(value: T): T => structuredClone(value);
const now = () => new Date().toISOString();

function slug(name: string, taken: (id: string) => boolean): string {
  const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "character";
  let candidate = base;
  for (let index = 2; taken(candidate); index++) candidate = `${base}-${index}`;
  return candidate;
}

function reject(operation: string, issues: ValidationIssue[]): never {
  const first = issues[0]!;
  throw new FrameworkError("VALIDATION", operation, first.message, { issues });
}

function cacheBounds(operation: string, value: unknown): { maxBytes?: number; maxEntries?: number } {
  if (value === undefined) return {};
  if (!isRecord(value) || Object.keys(value).some((key) => !["maxBytes", "maxEntries"].includes(key)) ||
      Object.values(value).some((item) => typeof item !== "number" || !Number.isSafeInteger(item) || item < 0)) {
    throw new FrameworkError("VALIDATION", operation, "cache must be { maxBytes?, maxEntries? } with whole numbers");
  }
  return value as { maxBytes?: number; maxEntries?: number };
}

/** The context the workspace runs in: whether the Library context is still open. */
export interface WorkspaceHost { ready(): boolean }

function referenceOf(configuration: ProjectConfiguration): ConfigurationReference {
  const path = configuration.path;
  return { name: configuration.metadata.name, ...(path && { fileName: basename(path) }), schemaVersion: configuration.schemaVersion };
}

function optionalConfiguration(operation: string, value: unknown): ProjectConfiguration | undefined {
  return value === undefined ? undefined : checkConfiguration(operation, value);
}
function checkConfiguration(operation: string, value: unknown): ProjectConfiguration {
  if (!(value instanceof ProjectConfiguration)) {
    throw new FrameworkError("VALIDATION", operation, "Pass the opened project configuration as { configuration }");
  }
  if (value.closed) throw new FrameworkError("CLOSED", operation, "The configuration was closed");
  return value;
}

/** Canonical directory path; the directory must exist. */
async function directoryOf(operation: string, path: unknown): Promise<string> {
  const target = filePath(operation, path);
  try {
    const real = await realpath(target);
    if (!(await lstat(real)).isDirectory()) throw new FrameworkError("VALIDATION", operation, `${basename(target)} is not a folder`);
    return real;
  } catch (cause) {
    if (cause instanceof FrameworkError) throw cause;
    if (isErrno(cause, "ENOENT")) throw new FrameworkError("VALIDATION", operation, `The folder ${basename(target)} does not exist`, { cause });
    throw new FrameworkError("IO", operation, `Cannot access the folder ${basename(target)}`, { cause });
  }
}

/** Read and parse `workspace.json`, failing closed. */
async function readState(operation: string, directory: string): Promise<{ document: WorkspaceDocument; digest: string }> {
  const path = join(directory, stateFile);
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new FrameworkError("VALIDATION", operation, `${stateFile} must be a regular file`);
  } catch (cause) {
    if (cause instanceof FrameworkError) throw cause;
    if (isErrno(cause, "ENOENT")) {
      throw new FrameworkError("VALIDATION", operation, `${basename(directory)} is not a VoxSpindle workspace (it has no ${stateFile})`, { cause });
    }
    throw new FrameworkError("IO", operation, `Cannot read ${stateFile}`, { cause });
  }
  const bytes = await readBounded(operation, path, maxWorkspaceBytes);
  if (!bytes) throw new FrameworkError("VALIDATION", operation, `${basename(directory)} is not a VoxSpindle workspace (it has no ${stateFile})`);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch (cause) {
    throw new FrameworkError("VALIDATION", operation, `${stateFile} is damaged: it is not valid JSON. It was left unchanged.`, { cause });
  }
  return { document: parseWorkspaceDocument(operation, value, stateFile), digest: digestOf(bytes) };
}

const encode = (document: WorkspaceDocument) => new TextEncoder().encode(`${JSON.stringify(document, null, 2)}\n`);

function infoOf(directory: string | undefined, document: WorkspaceDocument): WorkspaceInfo {
  return { directory: directory ?? "", ...(directory === undefined && { transient: true }), id: document.id, version: document.version, ...document.metadata,
    ...(document.configuration && { configuration: { ...document.configuration } }),
    counts: { characters: document.characters.length, generations: document.generations.length } };
}

/** Format, metadata and counts of a workspace, without a configuration. */
export async function inspectWorkspace(path: unknown): Promise<WorkspaceInfo> {
  const operation = "workspaces.inspect";
  const directory = await directoryOf(operation, path);
  return infoOf(directory, (await readState(operation, directory)).document);
}

/** Stable comparison of two characters' identity and Casting (for first-save conflicts). */
const sameCharacter = (a: Character, b: Character) => {
  const view = (item: Character) => JSON.stringify([item.name, item.description, [...item.aliases].sort(),
    Object.entries(item.attributes).sort(([x], [y]) => x.localeCompare(y)), item.voice ?? null]);
  return view(a) === view(b);
};

export class Workspace {
  readonly #directory: string | undefined;
  #configuration: ProjectConfiguration | undefined;
  readonly #host: WorkspaceHost;
  readonly #recorded: (ConfigurationReference & { usedAt: string }) | undefined;
  #document: WorkspaceDocument;
  #digest: string;
  #closed = false;
  #queue: Promise<unknown> = Promise.resolve();
  /** Results this workspace generated (saveable once) and those already saved. */
  readonly #generated = new WeakSet<object>();
  readonly #saved = new WeakSet<object>();

  readonly #lifetime = new AbortController();
  readonly #runs: RunStorage;
  readonly #cache: SpeechCacheStorage;
  readonly #scripts: ScriptStore | undefined;
  readonly #context: ContextStorage;
  /**
   * Director runtime (M6): plan text into a Speech Plan with the configuration's modules, validate, revise, apply
   * proposals to characters explicitly, execute, regenerate and speak end to end. See `Director`.
   */
  readonly director: Director;

  private constructor(directory: string | undefined, configuration: ProjectConfiguration | undefined, host: WorkspaceHost,
    document: WorkspaceDocument, digest: string, cache: { maxBytes?: number; maxEntries?: number } = {}) {
    this.#directory = directory;
    this.#configuration = configuration;
    this.#host = host;
    this.#document = document;
    this.#digest = digest;
    this.#recorded = document.configuration && { ...document.configuration };
    const open = () => !this.#lifetime.signal.aborted;
    if (directory !== undefined) {
      this.#runs = new RunStore(directory, open);
      this.#cache = new SpeechCache(directory, cache, open);
      this.#scripts = new ScriptStore(directory, open);
      this.#context = new ContextStore(directory, open);
    } else {
      // Transient (PRJ-008): memory only, released on close; nothing is written to disk.
      this.#runs = transientRuns();
      this.#cache = new MemorySpeechCache(cache, open);
      this.#scripts = undefined;
      this.#context = new MemoryContext();
    }
    this.cache = publicStore("workspace", this.#cache, (operation) => this.#assertOpen(operation.replace("speech.store", "workspace.cache")),
      directory !== undefined ? join(directory, "cache", "speech") : undefined);
    this.director = new Director({
      get id() { return document.id; },
      context: async () => contextText(await this.#context.get()),
      configuration: (operation: string) => this.#config(operation),
      characters: () => this.characters.list(),
      checkAttributes: (values) => this.characters.checkAttributes(values),
      create: (input) => this.characters.create(input),
      enrich: (id, changes, voice) => this.#enrich(id, changes, voice),
      runs: this.#runs,
      cache: this.#cache,
      lifetime: this.#lifetime.signal,
    });
  }

  /** Create a workspace in `path` (made if its parent exists). Refuses a folder that already holds one. */
  static async create(path: unknown, options: unknown, host: WorkspaceHost): Promise<Workspace> {
    const operation = "workspaces.create";
    if (!isRecord(options)) throw new FrameworkError("VALIDATION", operation, "Pass { configuration?, name?, description? }");
    const configuration = optionalConfiguration(operation, options.configuration);
    const issues = new Issues();
    const name = text(issues, "name", options.name ?? "", "Workspace name", 200, false);
    const description = text(issues, "description", options.description ?? "", "Description", 4000, false);
    if (issues.list.length) reject(operation, issues.list);
    const target = filePath(operation, path);
    try { await mkdir(target); } catch (cause) {
      if (isErrno(cause, "ENOENT")) throw new FrameworkError("VALIDATION", operation, `The parent folder of ${basename(target)} does not exist`, { cause });
      if (!isErrno(cause, "EEXIST")) throw new FrameworkError("IO", operation, `Cannot create the folder ${basename(target)}`, { cause });
    }
    const directory = await directoryOf(operation, target);
    const at = now();
    const document: WorkspaceDocument = { format: workspaceFormat, version: workspaceVersion, id: randomUUID(),
      metadata: { name: name || basename(directory), description: description ?? "", createdAt: at, updatedAt: at },
      ...(configuration && { configuration: { ...referenceOf(configuration), usedAt: at } }), characters: [], generations: [] };
    const bytes = encode(document);
    try { await writeAtomic(operation, join(directory, stateFile), bytes, "absent", maxWorkspaceBytes); } catch (cause) {
      if (cause instanceof FrameworkError && cause.code === "CONFLICT") {
        throw new FrameworkError("CONFLICT", operation, `${basename(directory)} already contains a workspace; open it instead`, { cause });
      }
      throw cause;
    }
    return new Workspace(directory, configuration, host, document, digestOf(bytes), cacheBounds(operation, options.cache));
  }

  /** Open an existing workspace with the supplied configuration. Never writes. */
  static async open(path: unknown, options: unknown, host: WorkspaceHost): Promise<Workspace> {
    const operation = "workspaces.open";
    if (!isRecord(options)) throw new FrameworkError("VALIDATION", operation, "Pass { configuration? }");
    const configuration = optionalConfiguration(operation, options.configuration);
    const directory = await directoryOf(operation, path);
    const bounds = cacheBounds(operation, options.cache);
    const { document, digest } = await readState(operation, directory);
    return new Workspace(directory, configuration, host, document, digest, bounds);
  }

  /**
   * A transient workspace (M7, D-02): Characters, Casting, Director Context, Director and Script execution in memory.
   * No directory is created or written; everything is released on close. Persist with `import` into a Workspace.
   */
  static transient(options: unknown, host: WorkspaceHost): Workspace {
    const operation = "workspaces.transient";
    if (!isRecord(options)) throw new FrameworkError("VALIDATION", operation, "Pass { configuration?, name? }");
    const configuration = optionalConfiguration(operation, options.configuration);
    const issues = new Issues();
    const name = text(issues, "name", options.name ?? "", "Workspace name", 200, false);
    if (issues.list.length) reject(operation, issues.list);
    const at = now();
    const document: WorkspaceDocument = { format: workspaceFormat, version: workspaceVersion, id: randomUUID(),
      metadata: { name: name || "Untitled", description: "", createdAt: at, updatedAt: at }, characters: [], generations: [] };
    return new Workspace(undefined, configuration, host, document, "", cacheBounds(operation, options.cache));
  }

  /** The workspace folder; undefined for a transient workspace. */
  get directory(): string | undefined { return this.#directory; }
  /** True for a transient (memory-only) workspace. */
  get transient(): boolean { return this.#directory === undefined; }
  get id(): string { return this.#document.id; }
  get metadata(): WorkspaceMetadata { return { ...this.#document.metadata }; }
  /** The configuration in use, read live: later edits to it apply to the next operation. Never modified here. */
  get configuration(): ProjectConfiguration | undefined { return this.#configuration; }
  get closed(): boolean { return this.#closed; }
  /** The configuration recorded in the file (the last one used for a write) and the one in use now. */
  get association(): { recorded?: ConfigurationReference & { usedAt: string }; current?: ConfigurationReference; changed: boolean } {
    const current = this.#configuration && referenceOf(this.#configuration);
    const recorded = this.#recorded;
    return { ...(recorded && { recorded: { ...recorded } }), ...(current && { current }),
      changed: !!recorded && !!current && (recorded.name !== current.name || recorded.fileName !== current.fileName) };
  }

  /**
   * Use another opened configuration from now on (M7), for example the one chosen when generation is first needed. The
   * workspace never edits it; a persisted workspace records it with its next write, as when reopened with it.
   */
  useConfiguration(configuration: ProjectConfiguration): void {
    const operation = "workspace.useConfiguration";
    this.#assertOpen(operation);
    this.#configuration = checkConfiguration(operation, configuration);
  }
  info(): WorkspaceInfo { return infoOf(this.#directory, this.#document); }

  #assertOpen(operation: string) {
    if (this.#closed) throw new FrameworkError("CLOSED", operation, "This workspace was closed");
    if (!this.#host.ready()) throw new FrameworkError("CLOSED", operation, "The Library context is closed");
  }
  #config(operation: string): ProjectConfiguration {
    this.#assertOpen(operation);
    if (!this.#configuration) {
      throw new FrameworkError("VALIDATION", operation, "This needs a configuration: open the workspace with { configuration } " +
        "or call useConfiguration(configuration)");
    }
    if (this.#configuration.closed) throw new FrameworkError("CLOSED", operation, "The workspace's configuration was closed");
    return this.#configuration;
  }

  /** Run writes one at a time, in call order. */
  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }

  /** Apply a change to a copy, publish it atomically (stale-write checked), then adopt it. */
  #commit(operation: string, change: (draft: WorkspaceDocument) => void | false): Promise<void> {
    return this.#serial(async () => {
      this.#assertOpen(operation);
      const draft = copy(this.#document);
      if (change(draft) === false) return;
      await this.#publish(operation, draft);
    });
  }

  /** Publish a changed document (inside a serialized task) and adopt it. */
  async #publish(operation: string, draft: WorkspaceDocument): Promise<void> {
    {
      const at = now();
      draft.metadata.updatedAt = at;
      if (this.#configuration && !this.#configuration.closed) draft.configuration = { ...referenceOf(this.#configuration), usedAt: at };
      const bytes = encode(draft);
      if (bytes.length > maxWorkspaceBytes) throw new FrameworkError("VALIDATION", operation, "The workspace state would exceed 16 MiB");
      if (this.#directory === undefined) { this.#document = draft; return; }
      const path = join(this.#directory, stateFile);
      const info = await lstat(path).catch(() => undefined);
      if (info && (info.isSymbolicLink() || !info.isFile())) throw new FrameworkError("VALIDATION", operation, `${stateFile} must be a regular file`);
      try { await writeAtomic(operation, path, bytes, this.#digest, maxWorkspaceBytes); } catch (cause) {
        if (cause instanceof FrameworkError && cause.code === "CONFLICT") {
          throw new FrameworkError("CONFLICT", operation, `${stateFile} was changed by another program or workspace object; ` +
            "reopen the workspace to continue", { cause });
        }
        throw cause;
      }
      this.#document = draft;
      this.#digest = digestOf(bytes);
    }
  }

  async updateMetadata(changes: { name?: string; description?: string }): Promise<WorkspaceMetadata> {
    const operation = "workspace.updateMetadata";
    if (!isRecord(changes)) throw new FrameworkError("VALIDATION", operation, "Pass { name?, description? }");
    const issues = new Issues();
    const name = changes.name === undefined ? undefined : text(issues, "name", changes.name, "Workspace name", 200, true);
    const description = changes.description === undefined ? undefined : text(issues, "description", changes.description, "Description", 4000, false);
    if (issues.list.length) reject(operation, issues.list);
    await this.#commit(operation, (draft) => {
      if (name !== undefined) draft.metadata.name = name;
      if (description !== undefined) draft.metadata.description = description;
    });
    return this.metadata;
  }

  /** Characters' attribute values and assignments against the configuration in use, and a changed configuration. */
  validate(): WorkspaceValidation {
    const operation = "workspace.validate";
    const configuration = this.#config(operation);
    const issues: ValidationIssue[] = [];
    const association = this.association;
    if (association.changed) {
      issues.push({ severity: "warning", path: "configuration", code: "configuration.changed", message: "This workspace was last used with " +
        `"${association.recorded!.name}"${association.recorded!.fileName ? ` (${association.recorded!.fileName})` : ""}; it is now open with ` +
        `"${association.current!.name}"${association.current!.fileName ? ` (${association.current!.fileName})` : ""}. Check the issues below.` });
    }
    for (const character of this.#document.characters) issues.push(...this.#characterIssues(configuration, character));
    return { valid: !issues.some((issue) => issue.severity === "error"), issues };
  }

  #characterIssues(configuration: ProjectConfiguration, character: Character): ValidationIssue[] {
    const path = `characters/${character.id}`;
    const issues = attributeIssues(configuration.attributes.list(), character.attributes, `${path}/attributes`, true);
    if (character.voice) issues.push(...this.#assignmentIssues(configuration, character.voice, `${path}/voice`));
    return issues;
  }

  #assignmentIssues(configuration: ProjectConfiguration, assignment: VoiceAssignment, path: string): ValidationIssue[] {
    if (assignment.type === "voice") {
      return configuration.voices.get(assignment.voiceId) ? [] : [{ severity: "error", path, code: "assignment.voice.missing",
        message: `The assigned voice "${assignment.voiceId}" does not exist in this configuration; assign another voice or restore it` }];
    }
    const preset = configuration.presets.get(assignment.presetId);
    if (!preset) {
      return [{ severity: "error", path, code: "assignment.preset.missing",
        message: `The assigned preset "${assignment.presetId}" does not exist in this configuration; assign another voice or restore it` }];
    }
    return configuration.voices.get(preset.voiceId) ? [] : [{ severity: "error", path, code: "assignment.voice.missing",
      message: `The assigned preset "${preset.id}" speaks with voice "${preset.voiceId}", which does not exist in this configuration` }];
  }

  #assignment(operation: string, configuration: ProjectConfiguration, input: unknown): VoiceAssignment | undefined {
    if (input === null || input === undefined) return undefined;
    if (!isRecord(input) || Object.keys(input).length !== 1 || !(("voiceId" in input) || ("presetId" in input))) {
      throw new FrameworkError("VALIDATION", operation, "Assign { voiceId } or { presetId }, or null for none");
    }
    const assignment: VoiceAssignment = "voiceId" in input ? { type: "voice", voiceId: String(input.voiceId) }
      : { type: "preset", presetId: String((input as { presetId: unknown }).presetId) };
    const issues = this.#assignmentIssues(configuration, assignment, "voice");
    if (issues.length) reject(operation, issues);
    return assignment;
  }

  #attributes(operation: string, configuration: ProjectConfiguration, values: unknown, allowNull: boolean): Record<string, CharacterAttributeValue | null> {
    if (values === undefined) return {};
    if (!isRecord(values)) throw new FrameworkError("VALIDATION", operation, "Attributes must be an object of values by attribute ID");
    const submitted: Record<string, CharacterAttributeValue> = {};
    const removed: Record<string, null> = {};
    for (const [key, value] of Object.entries(values)) {
      if (value === null && allowNull) { removed[key] = null; continue; }
      if (!attributeValue(value)) {
        throw new FrameworkError("VALIDATION", operation, `Attribute "${key}" must be text, a number, true/false or a list of text`);
      }
      submitted[key] = value;
    }
    // Unknown IDs and values of the wrong kind are refused; a missing required value is only reported (see validate).
    const problems = attributeIssues(configuration.attributes.list(), submitted, "attributes", false)
      .filter((issue) => issue.code !== "attribute.required");
    if (problems.length) reject(operation, problems);
    return { ...submitted, ...removed };
  }

  /** Apply a selected proposal against the latest state inside the write queue. */
  async #enrich(id: string, changes: CharacterChanges, voiceInput?: VoiceAssignmentInput) {
    const operation = "director.apply";
    let updated = false;
    let assigned = false;
    await this.#commit(operation, (draft) => {
      const configuration = this.#config(operation);
      const character = draft.characters[this.#characterIndex(operation, id, draft)]!;
      const issues = new Issues();
      const description = character.description || changes.description === undefined
        ? undefined : text(issues, "description", changes.description, "Description", 4000, false);
      const aliases = changes.aliases === undefined ? [] : this.#aliases(issues, changes.aliases) ?? [];
      const merged = this.#aliases(issues, [...new Set([...character.aliases, ...aliases])]) ?? [];
      if (issues.list.length) reject(operation, issues.list);
      const candidates = isRecord(changes.attributes) ? Object.fromEntries(
        Object.entries(changes.attributes).filter(([key]) => !Object.hasOwn(character.attributes, key))) : changes.attributes;
      const attributes = this.#attributes(operation, configuration, candidates, false) as Character["attributes"];
      const voice = character.voice ? undefined : this.#assignment(operation, configuration, voiceInput);
      updated = !!description || merged.length > character.aliases.length || Object.keys(attributes).length > 0;
      assigned = !!voice;
      if (!updated && !assigned) return false;
      if (description) character.description = description;
      character.aliases = merged;
      Object.assign(character.attributes, attributes);
      if (voice) character.voice = voice;
      character.updatedAt = now();
    });
    return { updated, assigned };
  }

  readonly characters = Object.freeze({
    /** Every character, or those whose name or an alias equals `name` (case-insensitive). Matches are never narrowed. */
    list: (filter: CharacterFilter = {}): Character[] => {
      this.#assertOpen("workspace.characters.list");
      if (!isRecord(filter) || (filter.name !== undefined && typeof filter.name !== "string")) {
        throw new FrameworkError("VALIDATION", "workspace.characters.list", "Expected { name? }");
      }
      const wanted = filter.name?.trim().toLowerCase();
      return copy(this.#document.characters.filter((character) => wanted === undefined ||
        [character.name, ...character.aliases].some((value) => value.trim().toLowerCase() === wanted)));
    },
    get: (id: string): Character | undefined => {
      this.#assertOpen("workspace.characters.get");
      const found = this.#document.characters.find((item) => item.id === id);
      return found && copy(found);
    },
    create: async (input: CharacterInput): Promise<Character> => {
      const operation = "workspace.characters.create";
      const configuration = this.#config(operation);
      if (!isRecord(input)) throw new FrameworkError("VALIDATION", operation, "Character must be an object");
      const issues = new Issues();
      const name = text(issues, "name", input.name, "Character name", 200, true);
      const description = text(issues, "description", input.description ?? "", "Description", 4000, false);
      const aliases = this.#aliases(issues, input.aliases);
      if (input.id !== undefined && !isIdentifier(input.id)) {
        issues.error("id", "field.identifier", 'Character ID must start with a letter or digit and use only letters, digits, ".", "_" or "-"');
      }
      if (issues.list.length) reject(operation, issues.list);
      const taken = (id: string) => this.#document.characters.some((item) => item.id === id);
      const id = input.id ?? slug(name!, taken);
      if (taken(id)) throw new FrameworkError("CONFLICT", operation, `Character "${id}" already exists`);
      if (this.#document.characters.length >= maxCharacters) throw new FrameworkError("VALIDATION", operation, "Too many characters");
      const attributes = this.#attributes(operation, configuration, input.attributes, false) as Character["attributes"];
      const voice = this.#assignment(operation, configuration, input.voice);
      const at = now();
      const character: Character = { id, name: name!, description: description ?? "", aliases: aliases!, attributes, ...(voice && { voice }),
        createdAt: at, updatedAt: at };
      await this.#commit(operation, (draft) => {
        if (draft.characters.some((item) => item.id === id)) throw new FrameworkError("CONFLICT", operation, `Character "${id}" already exists`);
        draft.characters.push(character);
      });
      return copy(character);
    },
    update: async (id: string, changes: CharacterChanges): Promise<Character> => {
      const operation = "workspace.characters.update";
      const configuration = this.#config(operation);
      this.#characterIndex(operation, id);
      if (!isRecord(changes)) throw new FrameworkError("VALIDATION", operation, "Changes must be an object");
      const known = ["name", "description", "aliases", "attributes", "voice"];
      const unknown = Object.keys(changes).find((key) => !known.includes(key));
      if (unknown) throw new FrameworkError("VALIDATION", operation, `"${unknown}" cannot be changed`);
      const issues = new Issues();
      const name = changes.name === undefined ? undefined : text(issues, "name", changes.name, "Character name", 200, true);
      const description = changes.description === undefined ? undefined : text(issues, "description", changes.description, "Description", 4000, false);
      const aliases = changes.aliases === undefined ? undefined : this.#aliases(issues, changes.aliases);
      if (issues.list.length) reject(operation, issues.list);
      const attributes = this.#attributes(operation, configuration, changes.attributes, true);
      const voice = "voice" in changes ? this.#assignment(operation, configuration, changes.voice) : undefined;
      let result!: Character;
      await this.#commit(operation, (draft) => {
        const character = draft.characters[this.#characterIndex(operation, id, draft)]!;
        if (name !== undefined) character.name = name;
        if (description !== undefined) character.description = description;
        if (aliases !== undefined) character.aliases = aliases;
        for (const [key, value] of Object.entries(attributes)) {
          if (value === null) delete character.attributes[key];
          else character.attributes[key] = value;
        }
        if ("voice" in changes) {
          if (voice) character.voice = voice;
          else delete character.voice;
        }
        character.updatedAt = now();
        result = copy(character);
      });
      return result;
    },
    /** Remove a character. Saved generation records and their audio stay (they keep the character's name). */
    delete: async (id: string): Promise<void> => {
      const operation = "workspace.characters.delete";
      this.#characterIndex(operation, id);
      await this.#commit(operation, (draft) => { draft.characters.splice(this.#characterIndex(operation, id, draft), 1); });
    },
    /** Assign a Voice Identity or a Voice Preset (by reference), or clear the assignment with `null`. */
    assign: (id: string, assignment: VoiceAssignmentInput | null): Promise<Character> =>
      this.characters.update(id, { voice: assignment }),
    /** Issues of one character, or of all, against the configuration in use. */
    validate: (id?: string): ValidationIssue[] => {
      const operation = "workspace.characters.validate";
      const configuration = this.#config(operation);
      const characters = id === undefined ? this.#document.characters : [this.#document.characters[this.#characterIndex(operation, id)]!];
      return characters.flatMap((character) => this.#characterIssues(configuration, character));
    },
    /** Issues of a candidate set of attribute values (for example a form), without storing anything. */
    checkAttributes: (values: { [definitionId: string]: CharacterAttributeValue }): ValidationIssue[] => {
      const operation = "workspace.characters.checkAttributes";
      const configuration = this.#config(operation);
      if (!isRecord(values)) throw new FrameworkError("VALIDATION", operation, "Expected attribute values by attribute ID");
      const issues: ValidationIssue[] = [];
      const valid: Character["attributes"] = {};
      for (const [key, value] of Object.entries(values)) {
        if (attributeValue(value)) valid[key] = value;
        else issues.push({ severity: "error", path: `attributes/${key}`, code: "attribute.invalid", message: `${key} must be text, a number, true/false or a list of text` });
      }
      return [...issues, ...attributeIssues(configuration.attributes.list(), valid, "attributes", false)];
    },
    /** The character with its own, its voice's and its preset's attributes apart, and its assignment resolved. */
    resolve: (id: string): CharacterResolution => {
      const operation = "workspace.characters.resolve";
      const configuration = this.#config(operation);
      const character = copy(this.#document.characters[this.#characterIndex(operation, id)]!);
      const definitions = configuration.attributes.list();
      const effective = effectiveAttributes(definitions, character.attributes);
      const mappings = definitions.filter((item) => item.voiceAttribute).map((item) => ({ attributeId: item.id,
        voiceAttribute: item.voiceAttribute!, ...(effective[item.id] !== undefined && { value: effective[item.id] }) }));
      const result: CharacterResolution = { character, attributes: { character: effective }, mappings };
      if (character.voice) {
        const assignment = character.voice;
        const preset = assignment.type === "preset" ? configuration.presets.get(assignment.presetId) : undefined;
        const voiceId = assignment.type === "voice" ? assignment.voiceId : preset?.voiceId;
        const voice = voiceId ? configuration.voices.get(voiceId) : undefined;
        const issues = this.#assignmentIssues(configuration, assignment, `characters/${id}/voice`);
        result.assignment = { type: assignment.type, id: assignment.type === "voice" ? assignment.voiceId : assignment.presetId,
          resolved: issues.length === 0, ...(voiceId && { voiceId }), ...(voice && { voice }), ...(preset && { preset }), issues };
        if (voice) result.attributes.voice = { ...voice.attributes };
        if (preset) result.attributes.preset = { ...preset.attributes };
      }
      return result;
    },
  });

  #aliases(issues: Issues, value: unknown): string[] | undefined {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 64 || value.some((item) => typeof item !== "string" || !item.trim() || item.length > 200)) {
      issues.error("aliases", "field.value", "Aliases must be a list of at most 64 non-empty names of at most 200 characters");
      return undefined;
    }
    return [...new Set(value.map((item: string) => item.trim()))];
  }

  #characterIndex(operation: string, id: string, document = this.#document): number {
    this.#assertOpen(operation);
    const index = document.characters.findIndex((item) => item.id === id);
    if (index < 0) throw new FrameworkError("VALIDATION", operation, `Character "${String(id)}" does not exist`);
    return index;
  }

  /** The configuration speech target of a character, or the readiness issues that prevent one. */
  #target(operation: string, characterId: unknown): { character?: Character; target?: { voiceId: string } | { presetId: string };
    issues: ReadinessIssue[] } {
    const configuration = this.#config(operation);
    const character = this.#document.characters.find((item) => item.id === characterId);
    if (!character) {
      return { issues: [{ code: "character.missing", kind: "missing", field: "character", message: `Character "${String(characterId)}" does not exist in this workspace` }] };
    }
    if (!character.voice) {
      return { character, issues: [{ code: "voice.unassigned", kind: "missing", field: "voice",
        message: `${character.name} has no voice yet; assign a voice or a preset` }] };
    }
    const problems = this.#assignmentIssues(configuration, character.voice, "voice");
    if (problems.length) {
      return { character, issues: problems.map((issue) => ({ code: issue.code, kind: "missing" as const, field: "voice", message: issue.message })) };
    }
    return { character, issues: [],
      target: character.voice.type === "voice" ? { voiceId: character.voice.voiceId } : { presetId: character.voice.presetId } };
  }

  readonly speech = Object.freeze({
    /** Whether the character can speak now, and why not: its assignment, then the configuration's own readiness. No network. */
    check: (request: { characterId: string }): SpeechReadiness => {
      const operation = "workspace.speech.check";
      if (!isRecord(request)) throw new FrameworkError("VALIDATION", operation, "Expected { characterId }");
      const { target, issues } = this.#target(operation, request.characterId);
      return target ? this.#config(operation).speech.check(target) : { ready: false, issues };
    },
    /**
     * Speech for one character with its assigned voice or preset, through the configuration's speech path (one
     * request, no retry, no fallback). Nothing is written unless `save` is set.
     */
    generate: async (request: CharacterSpeechRequest): Promise<CharacterSpeech> => {
      const operation = "workspace.speech.generate";
      if (!isRecord(request) || typeof request.text !== "string") throw new FrameworkError("VALIDATION", operation, "Expected { characterId, text }");
      const { character, target, issues } = this.#target(operation, request.characterId);
      if (!target) {
        throw new FrameworkError("VALIDATION", operation, issues[0]!.message, { issues: issues.map((issue) => ({ severity: "error" as const,
          path: issue.field, code: issue.code, message: issue.message })) });
      }
      const audio = await this.#config(operation).speech.generate({ ...target, text: request.text,
        ...(request.signal !== undefined && { signal: request.signal }), ...(request.priority !== undefined && { priority: request.priority }) });
      this.#assertOpen(operation);
      const result: CharacterSpeech = Object.freeze({ ...audio, characterId: character!.id, characterName: character!.name,
        assignment: copy(character!.voice!), text: request.text });
      this.#generated.add(result);
      if (request.save !== true) return result;
      const record = await this.generations.save(result);
      return Object.freeze({ ...result, record });
    },
    /**
     * Long single-voice speech for a character (M6): technical segmentation, one request per chunk with the
     * workspace's speech cache (`cache`: use, refresh or bypass), then assembly. No Director or LLM. Nothing is written
     * unless `save` is set; the result can also be saved later with `generations.save`.
     */
    generateLong: async (request: { characterId: string; text: string; cache?: CacheMode; save?: boolean } & LongSpeechOptions): Promise<CharacterLongSpeech> => {
      const operation = "workspace.speech.generateLong";
      if (!isRecord(request) || typeof request.text !== "string") throw new FrameworkError("VALIDATION", operation, "Expected { characterId, text }");
      const { character, target, issues } = this.#target(operation, request.characterId);
      if (!target) {
        throw new FrameworkError("VALIDATION", operation, issues[0]!.message, { issues: issues.map((issue) => ({ severity: "error" as const,
          path: issue.field, code: issue.code, message: issue.message })) });
      }
      const mode = request.cache === "bypass" || request.cache === "refresh" ? request.cache : "use";
      const { characterId: _id, cache: _cache, save, ...rest } = request;
      const long = await longSpeech(this.#config(operation), { ...rest, ...target }, mode === "bypass" ? undefined : this.#cache, mode);
      this.#assertOpen(operation);
      const result: CharacterLongSpeech = Object.freeze({ ...long, characterId: character!.id, characterName: character!.name,
        assignment: copy(character!.voice!), text: request.text, textLength: [...request.text].length,
        audio: { sampleRate: long.sampleRate, channels: long.channels, durationSeconds: long.durationSeconds } });
      this.#generated.add(result);
      if (save !== true) return result;
      const record = await this.generations.save(result);
      return Object.freeze({ ...result, record });
    },
    /**
     * (038) Incremental speech of a Character (`characterId`) or any target, through the context's scheduler, with this
     * workspace's cache as the default store. See `configuration.speech.stream`.
     */
    stream: (request: (SpeechStreamRequest | (Omit<SpeechStreamRequest, "presetId" | "voiceId" | "voice"> & { characterId: string }))): SpeechStream =>
      this.#speechOperations("workspace.speech.stream").stream(this.#bound(request) as SpeechStreamRequest, "workspace.speech.stream"),
    /** (038) A batch whose items may name Characters (`characterId`); this workspace's cache is the default store. */
    batch: (items: readonly SpeechBatchItem[], options: SpeechOperationOptions = {}): SpeechOperation<SpeechItemResult> =>
      this.#speechOperations("workspace.speech.batch").batch(items, this.#bound(options) as Record<string, unknown>),
    /** (038) Pre-generation into this workspace's cache (or another `store`); items may name Characters. */
    pregenerate: (items: readonly SpeechBatchItem[], options: SpeechOperationOptions = {}): SpeechOperation<SpeechItemResult> =>
      this.#speechOperations("workspace.speech.pregenerate").pregenerate(items, this.#bound(options) as Record<string, unknown>),
    /** (038) The cache identity of a text for a Character or target. */
    identity: (request: (SpeechTarget | { characterId: string }) & { text: string }): SpeechIdentity =>
      this.#speechOperations("workspace.speech.identity").identity(request as SpeechTarget & { text: string }),
    /** (038) Whether every unit of a text is in this workspace's cache (or `store`). */
    lookup: (request: (SpeechTarget | { characterId: string }) & { text: string | readonly SuppliedSegment[]; store?: SpeechStore;
      segmentation?: SegmentationMode; maxCharacters?: number; minCharacters?: number }): Promise<SpeechLookup> =>
      this.#speechOperations("workspace.speech.lookup").lookup(request as never),
  });

  /** Operations of the configuration with Characters, this workspace's cache and its lifetime. */
  #speechOperations(operation: string) {
    this.#assertOpen(operation);
    return speechOperations(this.#config(operation), { defaultStore: () => this.#cache, assertOpen: (name) => this.#assertOpen(name),
      resolveCharacter: (characterId) => {
        const { target, issues } = this.#target(operation, characterId);
        return target ? { target } : { error: new FrameworkError("VALIDATION", operation, issues[0]!.message, { issues: issues.map((issue) => ({
          severity: "error" as const, path: issue.field, code: issue.code, message: issue.message })) }) };
      } });
  }
  /** Options whose signal also ends with this workspace. */
  #bound<T extends object>(options: T): T {
    if (!isRecord(options)) return options;
    const signal = (options as { signal?: unknown }).signal;
    return { ...options, signal: signal instanceof AbortSignal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal };
  }

  /** Saved Director runs (M6) under `runs/<id>/`: listed newest first; damaged runs are listed with their problem and kept. */
  readonly runs = Object.freeze({
    /** Transfer an in-memory preview from a transient runtime without synthesizing it again.
     * Scripts/Casting/Context are imported separately with explicit conflict decisions. The run keeps its
     * original execution attribution; only its workspace binding and run identity change. */
    import: async (source: Workspace, run: DirectorRun): Promise<DirectorRun> => {
      const operation = "workspace.runs.import";
      this.#assertOpen(operation);
      if (!(source instanceof Workspace)) throw new FrameworkError("VALIDATION", operation, "Expected the source transient Workspace");
      source.#assertOpen(operation);
      if (this.transient || !source.transient || run?.plan?.workspaceId !== source.id || run.saved) {
        throw new FrameworkError("VALIDATION", operation, "Import an unsaved run from its live transient workspace into a persistent workspace");
      }
      const next = structuredClone(run);
      // A new identity prevents collision with a previously transferred preview.
      next.id = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15) + "-" + randomUUID().slice(0, 8);
      for (const segment of next.segments) {
        if (segment.audio && !segment.audio.bytes) throw new FrameworkError("VALIDATION", operation, "Transferred preview audio must still be in memory");
        if (segment.audio) delete segment.audio.path;
      }
      if (next.output && !next.output.bytes) throw new FrameworkError("VALIDATION", operation, "Transferred preview output must still be in memory");
      if (next.output) delete next.output.path;
      next.plan.workspaceId = this.id;
      return this.director.save(next);
    },
    /** Saved runs, newest first; `scriptId` (M7) keeps those that executed one Script. */
    list: async (filter: { scriptId?: string } = {}): Promise<RunSummary[]> => {
      this.#assertOpen("workspace.runs.list");
      if (!isRecord(filter)) throw new FrameworkError("VALIDATION", "workspace.runs.list", "Expected { scriptId? }");
      const runs = await this.#runs.list();
      return filter.scriptId === undefined ? runs : runs.filter((run) => run.script?.id === filter.scriptId);
    },
    get: async (id: string): Promise<DirectorRun> => { this.#assertOpen("workspace.runs.get"); return this.#runs.read(id); },
    /** Save an in-memory run (audio and record); saving a saved run updates it. */
    save: (run: DirectorRun, options: { name?: string } = {}): Promise<DirectorRun> => this.director.save(run, options),
    /** Audio of a saved run: the assembled output, or one segment's audio. */
    audio: async (id: string, segmentId?: string): Promise<{ bytes: Uint8Array; format: string; mimeType: string }> => {
      const operation = "workspace.runs.audio";
      this.#assertOpen(operation);
      const run = await this.#runs.read(id);
      const audio = segmentId === undefined ? run.output : run.segments.find((segment) => segment.id === segmentId)?.audio;
      if (!audio?.path) {
        throw new FrameworkError("VALIDATION", operation, segmentId === undefined ? `Run "${id}" has no assembled output` : `Segment "${segmentId}" of run "${id}" has no audio`);
      }
      return { bytes: await this.#runs.audio(run, audio.path), format: audio.format, mimeType: audio.mimeType };
    },
    /** Absolute path of a saved run's output or segment audio. */
    audioPath: async (id: string, segmentId?: string): Promise<string> => {
      const operation = "workspace.runs.audioPath";
      this.#assertOpen(operation);
      const run = await this.#runs.read(id);
      const audio = segmentId === undefined ? run.output : run.segments.find((segment) => segment.id === segmentId)?.audio;
      if (!audio?.path) throw new FrameworkError("VALIDATION", operation, "No saved audio");
      return this.#runs.absolute(run, audio.path);
    },
    /** Remove a saved run: its record and the audio files it names (other files in its folder are kept). */
    delete: async (id: string): Promise<void> => {
      this.#assertOpen("workspace.runs.delete");
      await this.#runs.delete(await this.#runs.read(id));
    },
  });

  /**
   * The workspace's speech cache (M6) under `cache/speech/` (memory in a transient workspace): bounded, validated before
   * reuse, never shared with other workspaces unless passed explicitly. Since 038 it is a speech store: `has`, `get`,
   * `put`, `delete`, and usable as `store` of any configuration's stream, batch or pre-generation.
   */
  readonly cache: SpeechStore;

  #recordIndex(operation: string, id: string, document = this.#document): number {
    this.#assertOpen(operation);
    const index = document.generations.findIndex((item) => item.id === id);
    if (index < 0) throw new FrameworkError("VALIDATION", operation, `Generation "${String(id)}" does not exist`);
    return index;
  }
  /** Absolute path of a record's artifact, confined to this workspace's audio folder. */
  #artifact(operation: string, record: GenerationRecord): string {
    const directory = this.#directory ?? "";
    const path = resolve(directory, record.audio.path);
    if (!this.#directory || !artifactPattern.test(record.audio.path) || !path.startsWith(join(directory, audioFolder) + sep)) {
      throw new FrameworkError("VALIDATION", operation, `Generation "${record.id}" names an invalid audio path`);
    }
    return path;
  }
  async #audioFolder(operation: string): Promise<string> {
    const folder = join(this.#directory ?? "", audioFolder);
    try {
      const info = await lstat(folder);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new FrameworkError("VALIDATION", operation, `${audioFolder} in the workspace must be a folder`);
    } catch (cause) {
      if (cause instanceof FrameworkError) throw cause;
      if (!isErrno(cause, "ENOENT")) throw new FrameworkError("IO", operation, `Cannot access the ${audioFolder} folder`, { cause });
      try { await mkdir(folder); } catch (inner) {
        if (!isErrno(inner, "EEXIST")) throw new FrameworkError("IO", operation, `Cannot create the ${audioFolder} folder`, { cause: inner });
      }
    }
    return folder;
  }

  readonly generations = Object.freeze({
    /** Saved generations, newest first, optionally of one character. */
    list: (filter: { characterId?: string } = {}): GenerationRecord[] => {
      this.#assertOpen("workspace.generations.list");
      if (!isRecord(filter)) throw new FrameworkError("VALIDATION", "workspace.generations.list", "Expected { characterId? }");
      return copy(this.#document.generations.filter((item) => filter.characterId === undefined || item.characterId === filter.characterId)
        .reverse());
    },
    get: (id: string): GenerationRecord | undefined => {
      this.#assertOpen("workspace.generations.get");
      const found = this.#document.generations.find((item) => item.id === id);
      return found && copy(found);
    },
    /**
     * Save a result of this workspace's `speech.generate` or `speech.generateLong`: its audio as `audio/<id>.<format>`,
     * then its record. A result is saved at most once. If recording fails, the new audio file is removed again.
     */
    save: (speech: CharacterSpeech | CharacterLongSpeech): Promise<GenerationRecord> => {
      const operation = "workspace.generations.save";
      if (!isRecord(speech) || !this.#generated.has(speech)) {
        return Promise.reject(new FrameworkError("VALIDATION", operation, "Only a result of this workspace's speech.generate can be saved here"));
      }
      if (this.#directory === undefined) {
        return Promise.reject(new FrameworkError("VALIDATION", operation, "This is a transient workspace: persist the work into a Workspace to save audio"));
      }
      return this.#serial(async () => {
        this.#assertOpen(operation);
        if (this.#saved.has(speech)) throw new FrameworkError("CONFLICT", operation, "This result was already saved");
        if (this.#document.generations.length >= maxGenerations) throw new FrameworkError("VALIDATION", operation, "Too many saved generations");
        const settings = speech.settings;
        const extension = /^[a-z0-9]{1,8}$/.test(speech.format) ? speech.format : "bin";
        const id = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-")}-${randomUUID().slice(0, 8)}`;
        const relative = `${audioFolder}/${id}.${extension}`;
        const facts = speech.audio;
        const record: GenerationRecord = { id, characterId: speech.characterId, characterName: speech.characterName,
          assignment: copy(speech.assignment), voiceId: settings.voiceId ?? "", ...(settings.presetId && { presetId: settings.presetId }),
          serviceId: settings.serviceId, implementation: settings.implementation, model: settings.model, source: settings.source,
          voice: settings.voice, ...(settings.reference && { reference: { ...(settings.reference.assetId && { assetId: settings.reference.assetId }),
            sha256: settings.reference.sha256, durationSeconds: settings.reference.durationSeconds } }),
          prompt: settings.instructions, parameters: copy(settings.parameters), text: speech.text, createdAt: now(),
          elapsedMs: speech.elapsedMs, audio: { path: relative, format: speech.format, mimeType: speech.mimeType, bytes: speech.bytes.length,
            ...(facts?.durationSeconds !== undefined && { durationSeconds: facts.durationSeconds }),
            ...(facts?.sampleRate !== undefined && { sampleRate: facts.sampleRate }), ...(facts?.channels !== undefined && { channels: facts.channels }) } };
        const target = this.#artifact(operation, record);
        await this.#audioFolder(operation);
        await writeAtomic(operation, target, speech.bytes, "absent", maxAudioBytes);
        try {
          const draft = copy(this.#document);
          draft.generations.push(record);
          await this.#publish(operation, draft);
        } catch (cause) {
          await unlink(target).catch(() => {});
          throw cause;
        }
        this.#saved.add(speech);
        return copy(record);
      });
    },
    /** The saved audio of a generation. `VALIDATION` when its file is missing. */
    audio: async (id: string): Promise<{ bytes: Uint8Array; format: string; mimeType: string }> => {
      const operation = "workspace.generations.audio";
      const record = this.#document.generations[this.#recordIndex(operation, id)]!;
      const path = this.#artifact(operation, record);
      const info = await lstat(path).catch(() => undefined);
      if (info?.isSymbolicLink()) throw new FrameworkError("VALIDATION", operation, `The audio of "${id}" must be a regular file`);
      const bytes = await readBounded(operation, path, maxAudioBytes);
      if (!bytes) throw new FrameworkError("VALIDATION", operation, `The audio file of "${id}" (${record.audio.path}) is missing`);
      return { bytes, format: record.audio.format, mimeType: record.audio.mimeType };
    },
    /** Absolute path of a generation's audio file (it may be missing; see `verify`). */
    audioPath: (id: string): string => {
      const operation = "workspace.generations.audioPath";
      return this.#artifact(operation, this.#document.generations[this.#recordIndex(operation, id)]!);
    },
    /** Remove a record and its own audio file. */
    delete: async (id: string): Promise<void> => {
      const operation = "workspace.generations.delete";
      const record = this.#document.generations[this.#recordIndex(operation, id)]!;
      const path = this.#artifact(operation, record);
      await this.#commit(operation, (draft) => { draft.generations.splice(this.#recordIndex(operation, id, draft), 1); });
      const info = await lstat(path).catch(() => undefined);
      if (info?.isFile()) await unlink(path).catch(() => {});
    },
    /** Records whose audio file is missing or has another size. */
    verify: async (): Promise<{ missing: string[] }> => {
      const operation = "workspace.generations.verify";
      this.#assertOpen(operation);
      const missing: string[] = [];
      for (const record of this.#document.generations) {
        const info = await lstat(this.#artifact(operation, record)).catch(() => undefined);
        if (!info?.isFile() || info.size !== record.audio.bytes) missing.push(record.id);
      }
      return { missing };
    },
  });


  // -------------------------------------------------------------------------------------------
  // Scripts (M7)
  // -------------------------------------------------------------------------------------------

  #scriptStore(operation: string): ScriptStore {
    this.#assertOpen(operation);
    if (!this.#scripts) {
      throw new FrameworkError("VALIDATION", operation, "This is a transient workspace: keep the Script value yourself, and persist it into a " +
        "Workspace with import");
    }
    return this.#scripts;
  }
  #compile(operation: string, script: unknown): SpeechPlan {
    const configuration = this.#config(operation);
    return compileScript(checkScript(script, operation), { workspaceId: this.id, configuration, characters: this.characters.list(),
      audioParameters: resolveModule(configuration, "audioProcessing")!.parameters });
  }

  /**
   * Scripts (M7): editable composition documents. Persisted under `scripts/<id>.json` (not in a transient workspace).
   * Compiling and executing need the configuration; creating, editing and saving do not.
   */
  readonly scripts = Object.freeze({
    /** Persisted Scripts, most recently updated first (damaged files listed with their problem). */
    list: async (): Promise<ScriptSummary[]> => this.#scriptStore("workspace.scripts.list").list(),
    get: async (id: string): Promise<Script> => this.#scriptStore("workspace.scripts.get").get(id),
    /** Create or update a persisted Script. A stale revision or another Script with the same ID is a `CONFLICT` unless `overwrite`. */
    save: async (script: Script, options: { overwrite?: boolean } = {}): Promise<Script> =>
      this.#scriptStore("workspace.scripts.save").save(script, options),
    rename: async (id: string, name: string): Promise<Script> => {
      const store = this.#scriptStore("workspace.scripts.rename");
      return store.save(updateScript(await store.get(id), { name }));
    },
    /** Remove a persisted Script. Saved runs keep their own copy of what they executed. */
    delete: async (id: string): Promise<void> => this.#scriptStore("workspace.scripts.delete").delete(id),
    /** The Script compiled into a Speech Plan (version 2): per-range targets, Casting and default narration resolved. No LLM. */
    plan: (script: Script): SpeechPlan => this.#compile("workspace.scripts.plan", script),
    /** Readiness of a Script against the configuration and Characters, without any network request. */
    check: (script: Script): PlanValidation => {
      const operation = "workspace.scripts.check";
      try {
        const plan = this.#compile(operation, script);
        return { ready: plan.ready, issues: allIssues(plan) };
      } catch (cause) {
        if (!(cause instanceof FrameworkError) || cause.code !== "VALIDATION" || cause.operation !== "scripts.plan") throw cause;
        return { ready: false, issues: [{ severity: "error", code: "script.nothing", message: cause.message, stage: "validation" }] };
      }
    },
    /**
     * Execute a Script (whole, or the spoken segments overlapping `range`) through the one execution path: compile, then
     * the Director's execution (technical segmentation, speech cache, progress, cancellation, assembly). No LLM.
     */
    execute: async (script: Script, request: Omit<ExecuteRequest, "plan" | "run"> = {}): Promise<DirectorRun> => {
      const operation = "workspace.scripts.execute";
      if (!isRecord(request)) throw new FrameworkError("VALIDATION", operation, "Expected execution options");
      const plan = this.#compile(operation, script);
      return this.director.execute({ ...request, plan, name: typeof request.name === "string" && request.name.trim() ? request.name : plan.script!.name });
    },
    /**
     * (038) Incremental playback of a Script: compiled like `execute` (no LLM), each spoken part divided into units
     * (sentences by default) and delivered as it completes, in Script order by default, with the pause after each unit
     * (paragraph, speaker, sentence, technical or explicit override). Default store: this workspace's cache.
     * (040) Every unit carries its exact Script source ranges (`source`) and the operation its source snapshot and plan
     * (`manifest`); with `run` the stream also builds a Director run (`ScriptStream.run`) that can be replayed, saved
     * and resumed without generating its audio again.
     */
    stream: (script: Script, request: ScriptStreamOptions = {}): ScriptStream => {
      const operation = "workspace.scripts.stream";
      if (!isRecord(request)) throw new FrameworkError("VALIDATION", operation, "Expected stream options");
      const { range, run: runOption, ...rest } = request;
      const extra = Object.keys(rest).find((key) => !optionKeys.includes(key));
      if (extra) throw new FrameworkError("VALIDATION", operation, `"${extra}" is not an option of ${operation}`);
      if (runOption !== undefined && typeof runOption !== "boolean" && (!isRecord(runOption) ||
          Object.keys(runOption).some((key) => key !== "save" && key !== "name") ||
          (runOption.save !== undefined && typeof runOption.save !== "boolean") || (runOption.name !== undefined && typeof runOption.name !== "string"))) {
        throw new FrameworkError("VALIDATION", operation, "run must be true, false or { save?, name? }");
      }
      const save = isRecord(runOption) && runOption.save === true;
      if (save && this.transient) {
        throw new FrameworkError("VALIDATION", operation, "This is a transient workspace: runs stay in memory. Use run: true and import the run " +
          "into a Workspace to save it");
      }
      const configuration = this.#config(operation);
      const options = resolveOptions(operation, configuration, this.#bound(rest) as Record<string, unknown>, { priority: "normal",
        fallbackStore: () => this.#cache });
      const plan = this.#compile(operation, script);
      const checked = derive(configuration, this.characters.list(), checkPlan(plan), "check");
      const wanted = range !== undefined ? new Set(segmentsIn(plan, range, operation)) : undefined;
      const spoken = checked.segments.filter((segment) => !segment.omitted && (!wanted || wanted.has(segment.id)));
      const ids = new Set(spoken.map((segment) => segment.id));
      const blocking = allIssues(checked).filter((issue) => issue.severity === "error" && (issue.segmentId ? ids.has(issue.segmentId)
        : issue.character ? spoken.some((segment) => segment.character === issue.character) : true));
      if (blocking.length) {
        throw new FrameworkError("VALIDATION", operation, `The plan is not ready: ${blocking[0]!.message}`, { issues: blocking.map((issue) => ({
          severity: issue.severity, path: issue.segmentId ? `segments/${issue.segmentId}` : "plan", code: issue.code, message: issue.message })) });
      }
      const pacing = effectivePacing({ ...plan.pacing, ...options.pacing }, resolveModule(configuration, "audioProcessing")!.parameters);
      const joins = joinPauses(checked, spoken, pacing);
      const people = new Map(checked.characters.map((item) => [item.ref, item]));
      const text = plan.source.text;
      const source: SpeechSourceSnapshot = Object.freeze({ kind: "script" as const, text, sha256: plan.source.sha256,
        ...(plan.script && { script: Object.freeze({ ...plan.script }) }) });
      // A run is assembled with the pacing the stream plays, which is the plan's unless the stream overrides it.
      const builder = runOption ? new StreamRun(configuration, this.#runs, checkPlan(options.pacing ? { ...plan, pacing } : plan), checked, pacing,
        { save, name: isRecord(runOption) && typeof runOption.name === "string" ? runOption.name : undefined }) : undefined;
      const stream = plannedStream(configuration, operation, options, async (signal) => {
        const units: PlannedUnit[] = [];
        for (const [index, segment] of spoken.entries()) {
          const voice = segmentVoice(checked, segment, people)!;
          const target = planTarget(voice, segment.delivery);
          const characterId = segment.character ? people.get(segment.character)?.characterId : undefined;
          const pieces = await speechUnits(configuration, segment.text, { operation, mode: options.segmentation, maxCharacters: options.maxCharacters,
            minCharacters: options.minCharacters, serviceId: segment.settings?.serviceId, signal });
          // Units are ranges of the segment's speech text; the speech text is made of Script pieces (quotes and spaces left out).
          const spokenIn = spokenPieces(text, segment.start, segment.end, segment.text);
          if (!spokenIn) throw new FrameworkError("VALIDATION", operation, `Cannot map Script segment ${segment.id} to its source`);
          for (const [at, piece] of pieces.entries()) {
            const last = at === pieces.length - 1;
            const exact = piece.start !== undefined ? exactRange(segment.text, piece.start, piece.end!, piece.text) : undefined;
            const mapping = exact ? mapThrough(spokenIn, exact.start, exact.end) : undefined;
            if (!mapping) throw new FrameworkError("VALIDATION", operation, `Cannot map speech unit in Script segment ${segment.id} to its source`);
            units.push({ text: piece.text, ...(piece.start !== undefined && { start: piece.start, end: piece.end! }), sourceRange: deepFreeze(mapping),
              target, segmentId: segment.id, ...(characterId && { characterId }),
              pause: last ? joins[index] ?? { ms: 0, rule: "end" } : pauseAfter(piece.after, pacing) });
          }
          builder?.expect(segment.id, pieces.length);
        }
        await builder?.start();
        return { units, source, plan: deepFreeze(structuredClone(checked)) };
      }, builder ? { onSettled: (segment) => builder.settled(segment), finish: (outcome) => builder.finish(outcome) } : {}) as ScriptStream;
      stream.run = () => builder ? builder.result : Promise.reject(new FrameworkError("VALIDATION", operation,
        "This stream builds no run: pass run: true (in memory) or run: { save: true }"));
      return stream;
    },
  });

  /** Director Context (M7): one bounded document about the work, read, updated and cleared independently of the Director. */
  readonly context = Object.freeze({
    get: async (): Promise<DirectorContext | undefined> => { this.#assertOpen("workspace.context.get"); return this.#context.get(); },
    /** Replace the context with text or JSON (at most 32 KiB). Characters and Casting are never changed by it. */
    update: async (content: string | Json): Promise<DirectorContext> => {
      const operation = "workspace.context.update";
      this.#assertOpen(operation);
      const valid = contextContent(operation, content);
      return this.#context.set(valid.content, valid.bytes);
    },
    clear: async (): Promise<{ cleared: boolean }> => {
      this.#assertOpen("workspace.context.clear");
      return { cleared: await this.#context.clear() };
    },
  });

  // -------------------------------------------------------------------------------------------
  // First save (M7, PRJ-009, D-10)
  // -------------------------------------------------------------------------------------------

  /** The conflicts `import` would report, without writing anything. */
  async checkImport(source: Workspace, request: ImportRequest = {}): Promise<{ conflicts: ImportConflict[] }> {
    const { conflicts } = await this.#importPlan("workspace.checkImport", source, request);
    return { conflicts };
  }

  /**
   * Persist work from another workspace (typically a transient one) into this one: the given Scripts, the Characters with
   * their Casting, and the Director Context. Every conflict needs an explicit decision; any undecided conflict refuses the
   * whole import before anything is written (`CONFLICT`, with the conflicts as issues). The source is never changed, so
   * a refused, failed or abandoned import leaves the draft intact.
   */
  async import(source: Workspace, request: ImportRequest = {}): Promise<ImportResult> {
    const operation = "workspace.import";
    const plan = await this.#importPlan(operation, source, request);
    if (plan.conflicts.length) {
      throw new FrameworkError("CONFLICT", operation, `${plan.conflicts.length} conflict(s) need a decision: ${plan.conflicts[0]!.message}`,
        { issues: plan.conflicts.map((item) => ({ severity: "error" as const, path: `${item.kind}${item.id ? `/${item.id}` : ""}`, code: item.code, message: item.message })) });
    }
    const result: ImportResult = { scripts: [], characters: plan.mapping, created: [], replaced: [], context: "none", skipped: plan.skipped };
    if (plan.characters.length) {
      await this.#commit(operation, (draft) => {
        for (const { character, replace } of plan.characters) {
          const index = draft.characters.findIndex((item) => item.id === character.id);
          if (replace && index >= 0) draft.characters[index] = { ...copy(character), createdAt: draft.characters[index]!.createdAt, updatedAt: now() };
          else if (index < 0) draft.characters.push(copy(character));
          else throw new FrameworkError("CONFLICT", operation, `Character "${character.id}" was added meanwhile; check the import again`);
        }
        if (draft.characters.length > maxCharacters) throw new FrameworkError("VALIDATION", operation, "Too many characters");
      });
      for (const { character, replace } of plan.characters) (replace ? result.replaced : result.created).push(character.id);
    }
    if (plan.context) {
      const value = contextContent(operation, plan.context.content);
      await this.#context.set(value.content, value.bytes);
      result.context = plan.context.result;
    } else if (plan.contextKept) result.context = "kept";
    for (const { script, overwrite } of plan.scripts) result.scripts.push(await this.#scriptStore(operation).save(script, { overwrite }));
    return result;
  }

  async #importPlan(operation: string, source: Workspace, request: ImportRequest) {
    this.#assertOpen(operation);
    if (!(source instanceof Workspace) || source === this) throw new FrameworkError("VALIDATION", operation, "Import from another open workspace");
    if (!isRecord(request)) throw new FrameworkError("VALIDATION", operation, "Expected { scripts?, characters?, context?, decisions? }");
    const decisions = isRecord(request.decisions) ? request.decisions : {};
    const conflicts: ImportConflict[] = [];
    const skipped: ImportResult["skipped"] = [];
    const sourceCharacters = source.characters.list();
    const wanted = request.characters === undefined ? sourceCharacters.map((item) => item.id) : request.characters;
    if (!Array.isArray(wanted) || wanted.some((id) => !sourceCharacters.some((item) => item.id === id))) {
      throw new FrameworkError("VALIDATION", operation, "characters must list Character IDs of the source workspace");
    }
    const existing = this.characters.list();
    const taken = new Set(existing.map((item) => item.id));
    const mapping: { [id: string]: string } = {};
    const characters: { character: Character; replace: boolean }[] = [];
    const lower = (value: string) => value.trim().toLowerCase();
    for (const id of wanted) {
      const character = sourceCharacters.find((item) => item.id === id)!;
      const decision = isRecord(decisions.characters) ? (decisions.characters as Record<string, unknown>)[id] : undefined;
      const same = existing.find((item) => item.id === id);
      const names = new Set([character.name, ...character.aliases].map(lower));
      const matches = existing.filter((item) => item.id !== id && [item.name, ...item.aliases].some((name) => names.has(lower(name)))).map((item) => item.id);
      if (isRecord(decision) && typeof decision.use === "string") {
        if (!taken.has(decision.use)) throw new FrameworkError("VALIDATION", operation, `Character "${decision.use}" is not in this workspace`);
        mapping[id] = decision.use;
        continue;
      }
      if (decision !== undefined && decision !== "copy" && decision !== "replace") {
        throw new FrameworkError("VALIDATION", operation, `The decision for Character "${id}" is "replace", "copy" or { use: characterId }`);
      }
      if (same && sameCharacter(same, character)) { mapping[id] = id; continue; }
      if (same && decision === undefined) {
        conflicts.push({ kind: "character", id, code: "character.exists", message: `Character "${id}" already exists here with a different ` +
          "identity or Casting", options: ["replace", "copy", "use"] });
        continue;
      }
      if (!same && matches.length && decision === undefined) {
        conflicts.push({ kind: "character", id, code: "character.name", matches, message: `"${character.name}" may already exist here as ` +
          `${matches.map((item) => `"${item}"`).join(", ")}`, options: ["copy", "use"] });
        continue;
      }
      if (decision === "replace" && !same) throw new FrameworkError("VALIDATION", operation, `"replace" needs an existing Character "${id}"`);
      const target = decision === "replace" || !same ? id : slug(character.name, (candidate) => taken.has(candidate));
      taken.add(target);
      mapping[id] = target;
      characters.push({ character: { ...copy(character), id: target }, replace: decision === "replace" });
    }
    // Director Context: added when this workspace has none; otherwise an explicit keep, replace or append.
    let context: { content: string | Json; result: ImportResult["context"] } | undefined;
    let contextKept = false;
    const incoming = request.context === false ? undefined : await source.context.get();
    const present = await this.#context.get();
    if (incoming && !present) context = { content: incoming.content, result: "added" };
    else if (incoming && present && JSON.stringify(incoming.content) !== JSON.stringify(present.content)) {
      const decision = decisions.context;
      if (decision === undefined) {
        conflicts.push({ kind: "context", code: "context.exists", message: "This workspace already has a different Director Context",
          options: ["keep", "replace", "append"] });
      } else if (decision === "keep") contextKept = true;
      else if (decision === "replace") context = { content: incoming.content, result: "replaced" };
      else if (decision === "append") {
        if (typeof present.content !== "string" || typeof incoming.content !== "string") {
          throw new FrameworkError("VALIDATION", operation, "Only natural-language contexts can be appended; choose keep or replace");
        }
        context = { content: `${present.content.trimEnd()}

${incoming.content.trim()}`, result: "appended" };
      } else throw new FrameworkError("VALIDATION", operation, "The context decision is keep, replace or append");
    } else if (present) contextKept = true;
    // Scripts: a new ID is stored; an existing one needs overwrite, copy or skip.
    const scripts: { script: Script; overwrite: boolean }[] = [];
    const ids = new Set<string>();
    for (const value of Array.isArray(request.scripts) ? request.scripts : []) {
      const script = checkScript(value, operation);
      if (ids.has(script.id)) throw new FrameworkError("VALIDATION", operation, `Script "${script.id}" is listed twice`);
      ids.add(script.id);
      const decision = isRecord(decisions.scripts) ? (decisions.scripts as Record<string, unknown>)[script.id] : undefined;
      const exists = await this.#scriptStore(operation).has(script.id);
      const remapped: Script = { ...script, ranges: script.ranges.map((range) => range.characterId && mapping[range.characterId]
        ? { ...range, characterId: mapping[range.characterId] } : range) };
      if (exists && decision === undefined) {
        conflicts.push({ kind: "script", id: script.id, code: "script.exists", message: `This workspace already has a Script "${script.id}"`,
          options: ["overwrite", "copy", "skip"] });
      } else if (exists && decision === "skip") skipped.push({ kind: "script", id: script.id, reason: "skipped by decision" });
      else if (exists && decision === "copy") scripts.push({ script: { ...remapped, id: randomUUID(), revision: 0 }, overwrite: false });
      else if (exists && decision !== "overwrite") throw new FrameworkError("VALIDATION", operation, `The decision for Script "${script.id}" is overwrite, copy or skip`);
      else scripts.push({ script: { ...remapped, revision: exists ? remapped.revision : 0 }, overwrite: exists });
    }
    return { conflicts, skipped, mapping, characters, context, contextKept, scripts };
  }

  /** Finish pending writes and release the workspace. The configuration stays open and unchanged. */
  async close(): Promise<void> {
    if (this.#closed) return;
    // Director work stops (its requests are aborted) and can no longer write into this workspace.
    this.#lifetime.abort();
    await this.#queue.catch(() => {});
    this.#closed = true;
    if (this.#directory === undefined) {
      // A transient workspace releases its memory: characters, context and cached speech.
      this.#document = { ...this.#document, characters: [], generations: [] };
      await this.#context.clear();
      await this.#cache.clear();
    }
  }
}


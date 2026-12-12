import { FrameworkError, copyJson, directorModuleSlots, isIdentifier, isRecord, moduleSlots } from "../../contracts/index.js";
import type { AssetIntegrity, AssetInput, AudioAsset, CapabilityOptions, CharacterAttributeChanges, CharacterAttributeDefinition,
  CharacterAttributeInput, ConfigurationDefaults, ConfigurationDocument, ConfigurationFileInfo, ConfigurationMetadata,
  ConfigurationOrigin, ConfigurationProtection, DirectorChanges, DirectorConfiguration, DirectorReadiness, EffectiveSpeechSettings, Json,
  LlmProvider, ModelCapabilities, ModelDiscovery, ModuleBinding, ModuleBindingInput, ModuleSlot, OpenConfigurationOptions,
  PresetChanges, PresetGenerationOptions, PresetInput, PromptDefinition, ProviderDetection, ProviderInstance, ProviderKind, ReadinessIssue, RemoteVoice, SaveConfigurationOptions, ServiceChanges,
  ServiceDefinition, ServiceDiscovery, ServiceInput, ServiceTestResult, SpeechAudio, SpeechCheckOptions, SpeechReadiness, SpeechRequest,
  LongSpeech, LongSpeechOptions, SpeechDelivery, SpeechTarget, TextChunks, SegmentationMode, SpeechBatchItem, SpeechIdentity, SpeechItemResult,
  SpeechLookup, SpeechOperation, SpeechOperationOptions, SpeechStore, SpeechStream, SpeechStreamRequest, SuppliedSegment, TtsProvider, TtsRequest, ValidationIssue, ValidationReport, VoiceCatalog, VoiceChanges, VoiceFilter,
  VoiceDiscovery, VoiceIdentity, VoiceImportOptions, VoiceImportResult, VoiceInput, VoicePreset, VoiceProfile } from "../../contracts/index.js";
import { wavInfo, wavLayout } from "../audio/wav.js";
import { longSpeech, segmentText } from "../director/synthesis.js";
import { priorityRank } from "../speech/runtime.js";
import type { Schedule } from "../speech/runtime.js";
import { speechOperations } from "../speech/operation.js";
import { digestOf, filePath, readBounded, writeAtomic } from "../storage/file.js";
import { checkPassword, decodeContainer, deriveKey, encodeContainer, maxContainerBytes, sniff, unseal } from "./container.js";
import type { KeyMaterial } from "./container.js";
import { Issues, emptyDocument, maxAssetBytes, parseAsset, parseAttribute, parseDescriptive, parseDirector, parseDocument, parseModule,
  neededVersion, parsePreset, parseService, parseVoice, storedCredentialName, text, unknownFields, voiceSlug } from "./document.js";
import { nextPreset, slug as presetSlug } from "./presets.js";
import type { Candidate } from "./presets.js";
import { parseJsonOutput, renderPrompt, schemaViolations } from "./prompting.js";
import { capabilitiesOf, effectiveSettings, evidenceIssues, resolveVoice, sha256Of, specOf } from "./speech.js";
import type { Resolution, Use, VoiceSpec } from "./speech.js";
import { completenessCodes, defaultImplementations, isDirectorSlot, providerConfig, reason, referenceIssues, useOf } from "./validation.js";
import type { ConfigurationHost } from "./validation.js";

export type { ConfigurationHost } from "./validation.js";

const maxConfigurationBytes = maxContainerBytes;
const maxAssets = 256;
const maxAudioBytes = 512 * 1024 * 1024;
const maxSpeechText = 100_000;
/** Delivery parameters a temporary override may set (M6); identity-defining settings are excluded. */
export const deliveryParameters = Object.freeze(["speed"]);

/** One bounded module prompt call (M6): the result, or the reasons the answer stayed unusable. */
export interface PromptRun {
  output: Json;
  text: string;
  model: string;
  serviceId: string;
  elapsedMs: number;
  finishReason?: string;
  attempts: number;
}
export interface PromptRunOptions {
  serviceId?: string;
  signal?: AbortSignal;
  /** Extra checks of a parsed answer; reasons make the attempt fail. */
  check?: (output: Json) => string[];
  /** Additional attempts after an unusable answer (output repair). Service failures are never retried. */
  retries: number;
  /** Called before each request to the service (to count calls, including failed ones). */
  onAttempt?: () => void;
}
/** Library-internal access for Core modules (Director, long-form speech). Not part of the public API. */
export interface ConfigurationInternals {
  readonly host: ConfigurationHost;
  credentialVersion(ref: string): number;
  runPrompt(operation: string, prompt: PromptDefinition, variables: { [name: string]: string }, options: PromptRunOptions): Promise<PromptRun>;
  /** The LLM service and model a module would use. */
  llmOf(serviceId: string | undefined): { service: ServiceDefinition; model: string } | undefined;
  /** `speech.generate` with a live scheduling priority (038): the unit pipeline's single service request. */
  generate(request: SpeechRequest, schedule: Schedule): Promise<SpeechAudio>;
}
const internals = new WeakMap<object, ConfigurationInternals>();
export function internalsOf(configuration: ProjectConfiguration): ConfigurationInternals {
  const found = internals.get(configuration);
  if (!found) throw new FrameworkError("VALIDATION", "configuration", "Not a configuration of this Library");
  return found;
}

/** Parse a temporary delivery override (M6). */
export function parseDelivery(operation: string, value: unknown): SpeechDelivery {
  const bad = (message: string) => new FrameworkError("VALIDATION", operation, message);
  if (!isRecord(value)) throw bad("Delivery must be { instructions?, parameters? }");
  const unknown = Object.keys(value).find((key) => !["instructions", "parameters"].includes(key));
  if (unknown) throw bad(`"${unknown}" is not a delivery setting (instructions, parameters)`);
  const out: SpeechDelivery = {};
  if (value.instructions !== undefined) {
    if (typeof value.instructions !== "string" || value.instructions.length > 1000) throw bad("Delivery instructions must be text of at most 1000 characters");
    if (value.instructions.trim()) out.instructions = value.instructions.trim();
  }
  if (value.parameters !== undefined) {
    if (!isRecord(value.parameters)) throw bad("Delivery parameters must be an object");
    for (const [key, item] of Object.entries(value.parameters)) {
      if (!deliveryParameters.includes(key)) {
        throw bad(`"${key}" cannot be changed by delivery; only ${deliveryParameters.join(", ")} can (the voice and preset keep the rest)`);
      }
      if (typeof item !== "number" || !Number.isFinite(item) || item < 0.25 || item > 4) throw bad("Delivery speed must be a number between 0.25 and 4");
    }
    if (Object.keys(value.parameters).length) out.parameters = { ...(value.parameters as { speed?: number }) };
  }
  return out;
}

const mime: Record<string, string> = { wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac", opus: "audio/ogg", aac: "audio/aac" };

function slug(name: unknown, fallback: string, taken: (id: string) => boolean): string {
  const base = (typeof name === "string" ? name : "").toLowerCase().normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || fallback;
  let candidate = base;
  for (let index = 2; taken(candidate); index++) candidate = `${base}-${index}`;
  return candidate;
}

function applyChanges(operation: string, current: object, changes: unknown): Record<string, unknown> {
  if (!isRecord(changes)) throw new FrameworkError("VALIDATION", operation, "Changes must be an object");
  const id = (current as { id?: string }).id;
  if (changes.id !== undefined && changes.id !== id) throw new FrameworkError("VALIDATION", operation, "IDs cannot be changed");
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete merged[key];
    else if (value !== undefined) merged[key] = value;
  }
  return merged;
}

const copy = <T>(value: T): T => copyJson(value) as T;
const issueKey = (issue: ValidationIssue) => `${issue.path}|${issue.code}|${issue.message}`;
const signalContext = (signal?: AbortSignal) => signal ? { signal } : {};
const plural = (count: number, word: string) => `${word}${count === 1 ? "" : "s"}`;

function entity<T>(operation: string, parse: (issues: Issues, path: string, value: unknown) => T | undefined,
  path: string, value: unknown): T {
  const issues = new Issues();
  const parsed = parse(issues, path, value);
  if (!parsed) throw new FrameworkError("VALIDATION", operation, issues.list[0]?.message ?? "Invalid value", { issues: issues.list });
  return parsed;
}

interface FileState { path: string; digest: string; origin: ConfigurationOrigin; migratedFrom?: number;
  secrets?: Map<string, string>; key?: KeyMaterial; assets?: Map<string, Uint8Array> }

/** Facts of a WAV file the Library can store as an asset. */
function assetFacts(operation: string, bytes: unknown): { bytes: Uint8Array; sha256: string; audio: AudioAsset["audio"] } {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new FrameworkError("VALIDATION", operation, "Audio bytes are required");
  if (bytes.length > maxAssetBytes) {
    throw new FrameworkError("VALIDATION", operation, `Audio assets are limited to ${maxAssetBytes / 1048576} MiB`);
  }
  const layout = wavLayout(bytes);
  if (!layout || !layout.supported || layout.frames === 0) {
    throw new FrameworkError("VALIDATION", operation,
      "Project audio must be a WAV file with PCM or float samples. Prepare other formats with vox.audio.prepare first.");
  }
  const info = wavInfo(bytes, layout);
  const content = bytes.slice();
  return { bytes: content, sha256: sha256Of(content), audio: { sampleRate: layout.sampleRate, channels: layout.channels,
    bitsPerSample: layout.bitsPerSample, frames: layout.frames, durationSeconds: info.durationSeconds ?? 0 } };
}

const fileBase = (name: unknown) => typeof name === "string" ? name.replace(/^.*[\\/]/, "").slice(0, 200).trim() : "";

// ---------------------------------------------------------------------------------------------
// The editable configuration.
// ---------------------------------------------------------------------------------------------

export class ProjectConfiguration {
  #document: ConfigurationDocument;
  #path: string | undefined;
  #digest: string | undefined;
  #origin: ConfigurationOrigin;
  #migratedFrom: number | undefined;
  /** The file at #path uses an older schema; replacing it in place needs `upgrade`. */
  #legacyFile: boolean;
  #revision = 0;
  #savedRevision = 0;
  #writes: Promise<unknown> = Promise.resolve();
  #secrets: Map<string, string>;
  readonly #credentialVersions = new Map<string, number>();
  #key: KeyMaterial | undefined;
  /** Asset contents by SHA-256. Only contents named by the document's assets are saved. */
  #assets: Map<string, Uint8Array>;
  readonly #cache = new Map<string, ReadinessIssue[]>();
  #closed = false;
  readonly #lifetime = new AbortController();
  readonly #host: ConfigurationHost;

  constructor(host: ConfigurationHost, document: ConfigurationDocument, file?: FileState | { origin: "memory"; migratedFrom?: number }) {
    this.#host = host;
    this.#document = document;
    this.#origin = file?.origin ?? "memory";
    this.#migratedFrom = file?.migratedFrom;
    this.#legacyFile = file !== undefined && "path" in file && (file.origin === "json" || file.migratedFrom !== undefined);
    this.#path = file && "path" in file ? file.path : undefined;
    this.#digest = file && "digest" in file ? file.digest : undefined;
    this.#secrets = file && "secrets" in file && file.secrets ? file.secrets : new Map();
    this.#key = file && "key" in file ? file.key : undefined;
    this.#assets = file && "assets" in file && file.assets ? file.assets : new Map();
    internals.set(this, Object.freeze({
      host,
      credentialVersion: (ref: string) => this.#credentialVersions.get(ref) ?? 0,
      runPrompt: (operation: string, prompt: PromptDefinition, variables: { [name: string]: string }, options: PromptRunOptions) =>
        this.#runPrompt(operation, prompt, variables, options),
      llmOf: (serviceId: string | undefined) => this.#llmOf(serviceId),
      generate: (request: SpeechRequest, schedule: Schedule) => this.#generate("speech.generate", request, schedule),
    }));
  }

  /** Absolute path of the file this configuration was opened from or last saved to. */
  get path(): string | undefined { return this.#path; }
  /** Increments on every successful change. */
  get revision(): number { return this.#revision; }
  /** True when changes were made since the configuration was opened, created or last saved. */
  get dirty(): boolean { return this.#revision !== this.#savedRevision; }
  get metadata(): ConfigurationMetadata { return copy(this.#document.metadata); }
  /** Where this configuration was loaded from. */
  get origin(): ConfigurationOrigin { return this.#origin; }
  /** The schema version it was migrated from, when it was read from an older document and not saved since. */
  get migratedFrom(): number | undefined { return this.#migratedFrom; }
  get schemaVersion(): number { return this.#document.version; }
  get defaults(): ConfigurationDefaults { return copy(this.#document.defaults); }
  get protection(): ConfigurationProtection {
    return Object.freeze({ storedCredentials: this.#secrets.size, passwordSet: this.#key !== undefined });
  }
  get closed(): boolean { return this.#closed; }

  #open(operation: string) {
    if (this.#closed) throw new FrameworkError("CLOSED", operation, "This configuration was closed");
    if (this.#host.phase !== "ready") throw new FrameworkError("CLOSED", operation, "The Library context is closed");
  }

  #issues(document: ConfigurationDocument, mode: "report" | "guard", assets: ReadonlyMap<string, Uint8Array> = this.#assets) {
    return referenceIssues(document, this.#host, { mode, storedCredentials: new Set(this.#secrets.keys()), assets, cache: this.#cache });
  }

  /**
   * Apply a change only if it does not introduce a new reference, implementation, capability or binding error.
   * `added` holds asset contents the change introduces; they are kept only if the change is applied.
   */
  #mutate(operation: string, kind: "change" | "delete", apply: (draft: ConfigurationDocument) => void,
    added?: ReadonlyMap<string, Uint8Array>) {
    this.#open(operation);
    const errors = (document: ConfigurationDocument, contents: ReadonlyMap<string, Uint8Array>) =>
      this.#issues(document, "guard", contents).filter((issue) => issue.severity === "error");
    const before = new Set(errors(this.#document, this.#assets).map(issueKey));
    const draft = copy(this.#document);
    apply(draft);
    // The lowest schema that holds the change (3, 4 with Directing Instructions, 5 with preset Director permissions).
    draft.version = neededVersion(draft.director, draft.presets);
    // Contents added by the change (filled while applying it) count only for the draft.
    const assets = added?.size ? new Map([...this.#assets, ...added]) : this.#assets;
    const introduced = errors(draft, assets).filter((issue) => !before.has(issueKey(issue)));
    if (introduced.length) {
      const capability = ["preset.capability", "instructions.unsupported", "voice.native.unsupported", "voice.reference.unsupported",
        "reference.transcript.unsupported", "settings.unsupported"];
      const code = kind === "delete" ? "CONFLICT" : introduced.some((issue) => capability.includes(issue.code)) ? "CAPABILITY" : "VALIDATION";
      throw new FrameworkError(code, operation, introduced[0]!.message, { issues: introduced });
    }
    this.#document = draft;
    if (assets !== this.#assets) this.#assets = new Map(assets);
    // Drop contents no asset names any more.
    const named = new Set(draft.assets.map((asset) => asset.sha256));
    for (const digest of [...this.#assets.keys()]) if (!named.has(digest)) this.#assets.delete(digest);
    this.#revision++;
  }

  /** Director settings are preserved but frozen while Director is disabled. The Library enforces this. */
  #requireDirector(operation: string, what: string) {
    if (!this.#document.director.enabled) {
      throw new FrameworkError("CONFLICT", operation,
        `Director is disabled. Enable Director to change ${what}; its settings are kept unchanged meanwhile.`);
    }
  }

  /** Everything that refers to a service, prompt, stored credential, voice or asset, for delete protection. */
  #users(kind: "service" | "prompt" | "credential" | "voice" | "asset", id: string): string[] {
    const document = this.#document;
    if (kind === "credential") {
      return document.services.filter((service) => service.authentication.mode !== "none" &&
        service.authentication.credentialRef === `stored:${id}`).map((service) => `service ${service.id}`);
    }
    if (kind === "voice") {
      const presets = document.presets.filter((preset) => preset.voiceId === id).map((preset) => preset.id);
      return presets.length ? [`${plural(presets.length, "preset")} ${presets.join(", ")}`] : [];
    }
    if (kind === "asset") {
      const voices = document.voices.filter((voice) => voice.source.type === "reference" && voice.source.assetId === id).map((voice) => voice.id);
      return voices.length ? [`${plural(voices.length, "voice")} ${voices.join(", ")}`] : [];
    }
    const users: string[] = [];
    if (kind === "service") {
      const voices = document.voices.filter((voice) => voice.serviceId === id);
      if (voices.length) users.push(`${plural(voices.length, "voice")} ${voices.map((voice) => voice.id).join(", ")}`);
      const presets = document.presets.filter((preset) => voices.some((voice) => voice.id === preset.voiceId)).map((preset) => preset.id);
      if (presets.length) users.push(`${plural(presets.length, "preset")} ${presets.join(", ")}`);
      if (document.defaults.ttsServiceId === id) users.push("the default TTS service setting");
      if (document.director.serviceId === id) users.push("Director");
    }
    for (const slot of moduleSlots) {
      const binding = document.modules[slot];
      if (kind === "service" && binding?.serviceId === id) {
        users.push(`module ${slot}`);
      }
    }
    return users;
  }

  #refuseIfUsed(operation: string, kind: "service" | "credential" | "voice" | "asset", id: string, label: string) {
    const users = this.#users(kind, id);
    if (users.length) {
      throw new FrameworkError("CONFLICT", operation, `${label} "${id}" is used by ${users.join(", ")}. Reassign or delete them first.`);
    }
  }

  updateMetadata(changes: Partial<ConfigurationMetadata>): ConfigurationMetadata {
    const operation = "configuration.metadata";
    const metadata = parseMetadata(operation, { ...this.#document.metadata }, changes);
    this.#mutate(operation, "change", (draft) => { draft.metadata = metadata; });
    return this.metadata;
  }

  updateDefaults(changes: { ttsServiceId?: string | null }): ConfigurationDefaults {
    const operation = "configuration.defaults";
    const merged = applyChanges(operation, { ...this.#document.defaults }, changes);
    if (Object.keys(merged).some((key) => key !== "ttsServiceId") ||
        (merged.ttsServiceId !== undefined && !isIdentifier(merged.ttsServiceId))) {
      throw new FrameworkError("VALIDATION", operation, "Defaults accept only ttsServiceId, a service ID");
    }
    this.#mutate(operation, "change", (draft) => {
      draft.defaults = merged.ttsServiceId !== undefined ? { ttsServiceId: merged.ttsServiceId as string } : {};
    });
    return this.defaults;
  }

  /** Structural validity is guaranteed by every operation; this reports reference, binding and Director problems. */
  validate(): ValidationReport {
    this.#open("configuration.validate");
    const issues = this.#issues(this.#document, "report");
    return Object.freeze({ valid: !issues.some((issue) => issue.severity === "error"), issues: Object.freeze(issues) });
  }

  /** The serializable document. It never contains credential values. */
  toJSON(): ConfigurationDocument { return copy(this.#document); }

  readonly services = Object.freeze({
    list: (): ServiceDefinition[] => copy(this.#document.services),
    get: (id: string): ServiceDefinition | undefined => {
      const found = this.#document.services.find((item) => item.id === id);
      return found && copy(found);
    },
    create: (input: ServiceInput): ServiceDefinition => {
      const operation = "configuration.services.create";
      if (!isRecord(input)) throw new FrameworkError("VALIDATION", operation, "Service must be an object");
      const taken = (id: string) => this.#document.services.some((item) => item.id === id);
      const id = input.id ?? slug(input.name, "service", taken);
      if (taken(id)) throw new FrameworkError("CONFLICT", operation, `Service "${id}" already exists`);
      const service = entity(operation, parseService, `services/${id}`, { ...input, id });
      this.#mutate(operation, "change", (draft) => { draft.services.push(service); });
      return copy(service);
    },
    update: (id: string, changes: ServiceChanges): ServiceDefinition => {
      const operation = "configuration.services.update";
      const index = this.#index(operation, "services", id, "Service");
      const service = entity(operation, parseService, `services/${id}`, applyChanges(operation, this.#document.services[index]!, changes));
      this.#mutate(operation, "change", (draft) => { draft.services[index] = service; });
      return copy(service);
    },
    delete: (id: string): void => {
      const operation = "configuration.services.delete";
      const index = this.#index(operation, "services", id, "Service");
      this.#refuseIfUsed(operation, "service", id, "Service");
      this.#mutate(operation, "delete", (draft) => { draft.services.splice(index, 1); });
    },
    /** Explicit connectivity test. Never part of save; never generates audio or text. */
    test: async (id: string, options: { signal?: AbortSignal } = {}): Promise<ServiceTestResult> => {
      const operation = "configuration.services.test";
      const service = this.#document.services[this.#index(operation, "services", id, "Service")]!;
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      try {
        const result = await this.#withInstance(operation, service, options.signal,
          (instance, signal) => instance.test(signalContext(signal)));
        return { available: result.available === true, diagnostics: [...result.diagnostics].map(String), elapsedMs: elapsed() };
      } catch (cause) {
        if (cause instanceof FrameworkError && (cause.code === "CANCELLED" || cause.code === "CLOSED")) throw cause;
        return { available: false, diagnostics: [reason(cause)], elapsedMs: elapsed() };
      }
    },
    /** Model discovery for services whose implementation supports it. */
    models: async (id: string, options: { signal?: AbortSignal } = {}): Promise<string[]> => {
      const operation = "configuration.services.models";
      const service = this.#document.services[this.#index(operation, "services", id, "Service")]!;
      return this.#withInstance(operation, service, options.signal, async (instance, signal) => {
        if (typeof instance.listModels !== "function") {
          throw new FrameworkError("CAPABILITY", operation,
            `Service "${id}" does not support model discovery. Enter the model identifier manually.`);
        }
        const models = await instance.listModels(signalContext(signal));
        if (!Array.isArray(models)) throw new FrameworkError("PROVIDER", operation, "Model discovery returned an invalid list");
        return models.filter((item): item is string => typeof item === "string");
      });
    },
    /**
     * The native speakers of a TTS service's model (default: the service model), if known from a model profile or
     * the service configuration. No network access.
     */
    voices: (id: string, options: CapabilityOptions = {}): VoiceCatalog | undefined => {
      const operation = "configuration.services.voices";
      this.#open(operation);
      const service = this.#document.services[this.#index(operation, "services", id, "Service")]!;
      const model = isRecord(options) && typeof options.model === "string" ? options.model : service.model;
      return model ? this.#catalog(service, model) : undefined;
    },
    /**
     * Static capabilities of one model through this TTS service (default: the service model): native speakers,
     * reference voice, Voice Prompt, languages, parameters and reference audio requirements, each supported,
     * unsupported or unknown. No network access.
     */
    capabilities: (id: string, options: CapabilityOptions = {}): ModelCapabilities => {
      const operation = "configuration.services.capabilities";
      this.#open(operation);
      const service = this.#document.services[this.#index(operation, "services", id, "Service")]!;
      if (service.kind !== "tts") throw new FrameworkError("VALIDATION", operation, `"${id}" is not a TTS service`);
      if (!isRecord(options) || (options.model !== undefined && (typeof options.model !== "string" || !options.model.trim()))) {
        throw new FrameworkError("VALIDATION", operation, "Expected { model? }");
      }
      const model = options.model ?? service.model;
      if (!model) throw new FrameworkError("VALIDATION", operation, `Service "${id}" has no default model; name the model`);
      if (!this.#host.registration("tts", service.implementation)) {
        throw new FrameworkError("DEPENDENCY", operation, `TTS implementation "${service.implementation}" is not available in this Library context`);
      }
      const capabilities = capabilitiesOf(this.#host, service, model);
      if (!capabilities) throw new FrameworkError("VALIDATION", operation, `Service "${id}" is not configured correctly`);
      return capabilities;
    },
    /**
     * Non-destructive discovery: list the service's models (when the implementation can) and resolve each one's
     * capabilities and native speakers. Never changes the configuration. A failed listing still returns what is
     * known for the configured model, with the reason in `diagnostics`.
     */
    discover: async (id: string, options: { signal?: AbortSignal } = {}): Promise<ServiceDiscovery> => {
      const operation = "configuration.services.discover";
      const service = this.#document.services[this.#index(operation, "services", id, "Service")]!;
      if (service.kind !== "tts") throw new FrameworkError("VALIDATION", operation, `"${id}" is not a TTS service; use services.models for LLM services`);
      const started = performance.now();
      const diagnostics: string[] = [];
      let listed: string[] = [];
      let reachable = false;
      let listing = true;
      try {
        listed = await this.#withInstance(operation, service, options.signal, async (instance, signal) => {
          if (typeof instance.listModels !== "function") { listing = false; return []; }
          const models = await instance.listModels(signalContext(signal));
          return Array.isArray(models) ? models.filter((item): item is string => typeof item === "string") : [];
        });
        reachable = listing;
        diagnostics.push(listing ? `Listed ${listed.length} model(s).` : "This implementation cannot list models; enter the model manually.");
      } catch (cause) {
        if (cause instanceof FrameworkError && (cause.code === "CANCELLED" || cause.code === "CLOSED")) throw cause;
        diagnostics.push(reason(cause));
      }
      const current = this.#document.services.find((item) => item.id === id) ?? service;
      const names = [...new Set([...listed, ...(current.model ? [current.model] : [])])];
      const models: ModelDiscovery[] = names.flatMap((model) => {
        const capabilities = capabilitiesOf(this.#host, current, model);
        if (!capabilities) return [];
        if (listed.includes(model)) capabilities.sources = ["remote", ...capabilities.sources];
        return [{ model, listed: listed.includes(model), isDefault: model === current.model, capabilities }];
      });
      return { serviceId: id, reachable, listing, diagnostics, models, elapsedMs: Math.round(performance.now() - started) };
    },
    /**
     * Native voices of one model (default: the service model). When the implementation can list voices remotely,
     * the service's identifiers are authoritative and known profile descriptions are added where they match; when the
     * listing fails or is not available, the static catalog is returned with the reason. Never changes the configuration.
     */
    discoverVoices: async (id: string, options: { model?: string; signal?: AbortSignal } = {}): Promise<VoiceDiscovery> => {
      const operation = "configuration.services.discoverVoices";
      const service = this.#document.services[this.#index(operation, "services", id, "Service")]!;
      if (service.kind !== "tts") throw new FrameworkError("VALIDATION", operation, `"${id}" is not a TTS service`);
      if (!isRecord(options) || (options.model !== undefined && (typeof options.model !== "string" || !options.model.trim()))) {
        throw new FrameworkError("VALIDATION", operation, "Expected { model?, signal? }");
      }
      const model = options.model ?? service.model;
      if (!model) throw new FrameworkError("VALIDATION", operation, `Service "${id}" has no default model; name the model`);
      const started = performance.now();
      const capabilities = this.services.capabilities(id, { model });
      const staticVoices = capabilities.voices;
      // The built-in providers' shared options name configured voices `voices` and `models[model].voices`.
      const serviceOptions = service.parameters;
      const models = isRecord(serviceOptions.models) ? serviceOptions.models : {};
      const configuredModel = Object.entries(models).find(([key]) => key.toLowerCase() === model.toLowerCase())?.[1];
      const configuredVoices = serviceOptions.voices !== undefined || (isRecord(configuredModel) && configuredModel.voices !== undefined);
      const staticSource = !staticVoices ? "none" as const : configuredVoices ? "configured" as const : "profile" as const;
      const diagnostics: string[] = [];
      let listing = true;
      let remote: RemoteVoice[] | undefined;
      if (capabilities.voiceSources.native === "unsupported") {
        listing = false;
        diagnostics.push(`${capabilities.label ?? model} has no built-in speakers.`);
      } else {
        try {
          remote = await this.#withInstance(operation, service, options.signal, async (instance, signal) => {
            if (typeof instance.listVoices !== "function") { listing = false; return undefined; }
            const voices = await instance.listVoices({ model }, signalContext(signal));
            if (!Array.isArray(voices)) throw new FrameworkError("PROVIDER", operation, "Voice discovery returned an invalid list");
            return voices;
          });
          if (!listing) diagnostics.push("This implementation cannot list voices; the known catalog is shown.");
        } catch (cause) {
          if (cause instanceof FrameworkError && (cause.code === "CANCELLED" || cause.code === "CLOSED")) throw cause;
          diagnostics.push(reason(cause));
        }
      }
      const elapsedMs = () => Math.round(performance.now() - started);
      if (remote) {
        const voices = catalogEntries(operation, remote, staticVoices);
        diagnostics.push(`Listed ${voices.length} voice(s).`);
        return { serviceId: id, model, source: "remote", listing, reachable: true, voices, diagnostics, elapsedMs: elapsedMs() };
      }
      return { serviceId: id, model, source: staticSource, listing, reachable: false, voices: copy(staticVoices ?? []), diagnostics,
        elapsedMs: elapsedMs() };
    },
    /**
     * Recommend a provider implementation for this service's endpoint from read-only evidence (model listing and the
     * server's OpenAPI document). The service's own implementation is reported as `configured` and never changed.
     */
    detect: async (id: string, options: { signal?: AbortSignal } = {}): Promise<ProviderDetection> => {
      const operation = "configuration.services.detect";
      this.#open(operation);
      const service = this.#document.services[this.#index(operation, "services", id, "Service")]!;
      if (!service.endpoint) throw new FrameworkError("VALIDATION", operation, `Service "${id}" has no endpoint`);
      const combined = options.signal ? AbortSignal.any([options.signal, this.#lifetime.signal]) : this.#lifetime.signal;
      return this.#host.detectService(service.kind, copyJson({ endpoint: service.endpoint, authentication: service.authentication,
        ...(service.timeoutMs !== undefined && { timeoutMs: service.timeoutMs }) }),
        { storedSecrets: new Map(this.#secrets), configured: service.implementation, signal: combined });
    },
  });

  #catalog(service: ServiceDefinition, model: string): VoiceCatalog | undefined {
    if (service.kind !== "tts") return undefined;
    const registration = this.#host.registration("tts", service.implementation);
    if (!registration) return undefined;
    try {
      const config = providerConfig(service);
      registration.validateConfig(config);
      if (model === service.model && registration.voiceCatalog) {
        const catalog = registration.voiceCatalog(config);
        if (catalog) return copy(catalog);
      }
      const capabilities = capabilitiesOf(this.#host, service, model);
      if (!capabilities?.voices) return undefined;
      return { source: capabilities.sources.includes("profile") ? "built-in" : "configured", model,
        instructions: capabilities.instructions !== "unsupported", voices: capabilities.voices };
    } catch { return undefined; }
  }

  // -------------------------------------------------------------------------------------------
  // Voice Identities (M4)
  // -------------------------------------------------------------------------------------------

  /** Turn a source input into a stored source; reference audio bytes become a new (or existing) asset. */
  #source(operation: string, draft: ConfigurationDocument, voiceId: string, input: unknown, added: Map<string, Uint8Array>) {
    if (isRecord(input) && input.type === "reference" && input.audio !== undefined) {
      const facts = assetFacts(operation, input.audio);
      let asset = draft.assets.find((item) => item.sha256 === facts.sha256);
      if (!asset) {
        if (draft.assets.length >= maxAssets) throw new FrameworkError("VALIDATION", operation, `A project holds at most ${maxAssets} assets`);
        const id = voiceSlug(`${voiceId}-reference`, (candidate) => draft.assets.some((item) => item.id === candidate));
        asset = { id, name: fileBase(input.audioName) || `${voiceId}.wav`, kind: "audio", format: "wav", mimeType: "audio/wav",
          bytes: facts.bytes.length, sha256: facts.sha256, audio: facts.audio };
        draft.assets.push(asset);
        added.set(facts.sha256, facts.bytes);
      }
      return { type: "reference", assetId: asset.id, transcript: input.transcript };
    }
    return input;
  }

  /** Remove assets that no voice uses any more, among `candidates`. */
  static #pruneAssets(draft: ConfigurationDocument, candidates: readonly string[]): string[] {
    const removed = candidates.filter((id) => !draft.voices.some((voice) => voice.source.type === "reference" && voice.source.assetId === id));
    draft.assets = draft.assets.filter((asset) => !removed.includes(asset.id));
    return removed;
  }

  readonly voices = Object.freeze({
    /** Voice Identities, optionally filtered by service, effective model, source type and exact attribute values. */
    list: (filter: VoiceFilter = {}): VoiceIdentity[] => {
      if (!isRecord(filter)) throw new FrameworkError("VALIDATION", "configuration.voices.list", "Expected a filter object");
      const services = new Map(this.#document.services.map((service) => [service.id, service]));
      return copy(this.#document.voices.filter((voice) =>
        (filter.serviceId === undefined || voice.serviceId === filter.serviceId) &&
        (filter.model === undefined || (voice.model ?? services.get(voice.serviceId)?.model) === filter.model) &&
        (filter.source === undefined || voice.source.type === filter.source) &&
        Object.entries(filter.attributes ?? {}).every(([key, value]) => voice.attributes[key] === value)));
    },
    get: (id: string): VoiceIdentity | undefined => {
      const found = this.#document.voices.find((item) => item.id === id);
      return found && copy(found);
    },
    /**
     * Create a Voice Identity. A reference source given as `audio` bytes (a prepared WAV) is imported as an asset in
     * the same change: if the identity is refused, no asset is added.
     */
    create: (input: VoiceInput): VoiceIdentity => {
      const operation = "configuration.voices.create";
      if (!isRecord(input)) throw new FrameworkError("VALIDATION", operation, "Voice must be an object");
      const taken = (id: string) => this.#document.voices.some((item) => item.id === id);
      const id = input.id ?? voiceSlug(String(input.name ?? ""), taken);
      if (taken(id)) throw new FrameworkError("CONFLICT", operation, `Voice "${id}" already exists`);
      const added = new Map<string, Uint8Array>();
      let created: VoiceIdentity | undefined;
      this.#mutate(operation, "change", (draft) => {
        const source = this.#source(operation, draft, id, input.source, added);
        created = entity(operation, parseVoice, `voices/${id}`, { ...input, id, source });
        if (created.source.type === "reference" && !draft.assets.some((asset) => asset.id === (created!.source as { assetId: string }).assetId)) {
          throw new FrameworkError("VALIDATION", operation, `Reference audio "${created.source.assetId}" is not in this project`);
        }
        draft.voices.push(created);
      }, added);
      return copy(created!);
    },
    /**
     * Change an identity. Every preset that uses it follows the change; a change that would make one of them
     * invalid is refused. Replacing reference audio (`source.audio`) imports it atomically and removes the previous
     * asset when nothing else uses it; the transcript is whatever the update says (check it after new audio).
     */
    update: (id: string, changes: VoiceChanges): VoiceIdentity => {
      const operation = "configuration.voices.update";
      const index = this.#index(operation, "voices", id, "Voice");
      const current = this.#document.voices[index]!;
      if (!isRecord(changes)) throw new FrameworkError("VALIDATION", operation, "Changes must be an object");
      const added = new Map<string, Uint8Array>();
      let updated: VoiceIdentity | undefined;
      this.#mutate(operation, "change", (draft) => {
        const merged = applyChanges(operation, current, changes);
        if (changes.source !== undefined) merged.source = this.#source(operation, draft, id, changes.source, added);
        updated = entity(operation, parseVoice, `voices/${id}`, merged);
        if (updated.source.type === "reference" && !draft.assets.some((asset) => asset.id === (updated!.source as { assetId: string }).assetId)) {
          throw new FrameworkError("VALIDATION", operation, `Reference audio "${updated.source.assetId}" is not in this project`);
        }
        draft.voices[index] = updated;
        if (current.source.type === "reference") ProjectConfiguration.#pruneAssets(draft, [current.source.assetId]);
      }, added);
      return copy(updated!);
    },
    /** Copy an identity under a new ID and name. A reference copy shares the same asset (no duplicate audio). */
    duplicate: (id: string, options: { id?: string; name?: string } = {}): VoiceIdentity => {
      const operation = "configuration.voices.duplicate";
      const current = this.#document.voices[this.#index(operation, "voices", id, "Voice")]!;
      if (!isRecord(options)) throw new FrameworkError("VALIDATION", operation, "Expected { id?, name? }");
      const name = options.name ?? `${current.name} (copy)`;
      return this.voices.create({ ...copy(current), ...(options.id !== undefined ? { id: options.id } : { id: undefined as never }), name } as VoiceInput);
    },
    /** Delete an identity no preset uses. Its reference audio is removed too when no other voice uses it. */
    delete: (id: string): { removedAssets: string[] } => {
      const operation = "configuration.voices.delete";
      const index = this.#index(operation, "voices", id, "Voice");
      this.#refuseIfUsed(operation, "voice", id, "Voice");
      let removedAssets: string[] = [];
      this.#mutate(operation, "delete", (draft) => {
        const [removed] = draft.voices.splice(index, 1);
        if (removed?.source.type === "reference") removedAssets = ProjectConfiguration.#pruneAssets(draft, [removed.source.assetId]);
      });
      return { removedAssets };
    },
    /** Presets that use an identity. */
    references: (id: string): string[] => {
      this.#index("configuration.voices.references", "voices", id, "Voice");
      return this.#document.presets.filter((preset) => preset.voiceId === id).map((preset) => preset.id);
    },
    /**
     * Import native speakers of a model (default: the service model) as Voice Identities with their documented
     * descriptions and attributes. Speakers that already have an identity on that service and model are reported in
     * `existing` and left unchanged. Nothing is imported unless the speaker list is known.
     */
    import: (serviceId: string, options: VoiceImportOptions = {}): VoiceImportResult => {
      const operation = "configuration.voices.import";
      const service = this.#document.services[this.#index(operation, "services", serviceId, "Service")]!;
      if (!isRecord(options) || (options.speakers !== undefined && (!Array.isArray(options.speakers) ||
          options.speakers.some((item) => typeof item !== "string"))) || (options.voices !== undefined && !Array.isArray(options.voices))) {
        throw new FrameworkError("VALIDATION", operation, "Expected { model?, speakers?, voices? }");
      }
      const capabilities = this.services.capabilities(serviceId, options.model !== undefined ? { model: options.model as string } : {});
      const model = capabilities.model;
      if (capabilities.voiceSources.native === "unsupported") {
        throw new FrameworkError("CAPABILITY", operation, `${capabilities.label ?? model} has no built-in speakers`);
      }
      // A discovered catalog (remote voices) is authoritative; otherwise the model's static catalog.
      const catalog = options.voices !== undefined ? catalogEntries(operation, options.voices, capabilities.voices) : capabilities.voices;
      if (!catalog?.length) {
        throw new FrameworkError("VALIDATION", operation, `The speakers of ${capabilities.label ?? model} are not known. ` +
          "List them in the service option \"voices\" (or models[…].voices), or create native voices manually.");
      }
      const wanted = options.speakers ?? catalog.map((voice) => voice.voice);
      const profiles = wanted.map((speaker) => {
        const found = catalog.find((voice) => voice.voice.toLowerCase() === speaker.trim().toLowerCase());
        if (!found) throw new FrameworkError("VALIDATION", operation, `"${speaker}" is not a speaker of ${capabilities.label ?? model}`);
        return found;
      });
      const existingFor = (speaker: string, voices: readonly VoiceIdentity[]) => voices.find((voice) => voice.serviceId === serviceId &&
        (voice.model ?? service.model) === model && voice.source.type === "native" && voice.source.speaker.toLowerCase() === speaker.toLowerCase());
      const existing: VoiceIdentity[] = [];
      const created: VoiceIdentity[] = [];
      this.#mutate(operation, "change", (draft) => {
        for (const profile of profiles) {
          const found = existingFor(profile.voice, draft.voices);
          if (found) { if (!existing.includes(found)) existing.push(found); continue; }
          const voice: VoiceIdentity = { id: voiceSlug(profile.voice, (id) => draft.voices.some((item) => item.id === id)),
            name: profile.label, description: profile.description, serviceId, model, source: { type: "native", speaker: profile.voice },
            attributes: { ...profile.attributes } };
          draft.voices.push(voice);
          created.push(voice);
        }
      });
      return { created: copy(created), existing: copy(existing) };
    },
  });

  // -------------------------------------------------------------------------------------------
  // Embedded assets (M4)
  // -------------------------------------------------------------------------------------------

  readonly assets = Object.freeze({
    list: (): AudioAsset[] => copy(this.#document.assets),
    get: (id: string): AudioAsset | undefined => {
      const found = this.#document.assets.find((item) => item.id === id);
      return found && copy(found);
    },
    /** A copy of an asset's content. */
    read: (id: string): Uint8Array => {
      const operation = "configuration.assets.read";
      this.#open(operation);
      const asset = this.#document.assets[this.#index(operation, "assets", id, "Asset")]!;
      const content = this.#assets.get(asset.sha256);
      if (!content) throw new FrameworkError("VALIDATION", operation, `The content of asset "${id}" is missing`);
      return content.slice();
    },
    /** Store a finalized WAV file in the project. Identical content is stored once. */
    import: (input: AssetInput): AudioAsset => {
      const operation = "configuration.assets.import";
      if (!isRecord(input)) throw new FrameworkError("VALIDATION", operation, "Expected { bytes, name?, id? }");
      const facts = assetFacts(operation, input.bytes);
      if (this.#document.assets.length >= maxAssets) throw new FrameworkError("VALIDATION", operation, `A project holds at most ${maxAssets} assets`);
      const taken = (id: string) => this.#document.assets.some((item) => item.id === id);
      const name = fileBase(input.name) || "audio.wav";
      const id = input.id ?? voiceSlug(name.replace(/\.[^.]*$/, ""), taken);
      if (taken(id)) throw new FrameworkError("CONFLICT", operation, `Asset "${id}" already exists`);
      const asset = entity(operation, parseAsset, `assets/${id}`, { id, name, kind: "audio", format: "wav", mimeType: "audio/wav",
        bytes: facts.bytes.length, sha256: facts.sha256, audio: facts.audio });
      this.#mutate(operation, "change", (draft) => { draft.assets.push(asset); }, new Map([[facts.sha256, facts.bytes]]));
      return copy(asset);
    },
    /** Rename an asset. */
    update: (id: string, changes: { name?: string }): AudioAsset => {
      const operation = "configuration.assets.update";
      const index = this.#index(operation, "assets", id, "Asset");
      if (!isRecord(changes) || Object.keys(changes).some((key) => key !== "name")) {
        throw new FrameworkError("VALIDATION", operation, "Only the name of an asset can be changed; use replace for its content");
      }
      const asset = entity(operation, parseAsset, `assets/${id}`, { ...this.#document.assets[index]!, ...(changes.name !== undefined && { name: changes.name }) });
      this.#mutate(operation, "change", (draft) => { draft.assets[index] = asset; });
      return copy(asset);
    },
    /**
     * Replace an asset's content, keeping its ID. Every voice that uses it speaks with the new audio (their
     * transcripts stay as they are and may need updating); the change is refused if a voice could no longer use it.
     */
    replace: (id: string, input: { bytes: Uint8Array; name?: string }): AudioAsset => {
      const operation = "configuration.assets.replace";
      const index = this.#index(operation, "assets", id, "Asset");
      if (!isRecord(input)) throw new FrameworkError("VALIDATION", operation, "Expected { bytes, name? }");
      const facts = assetFacts(operation, input.bytes);
      const current = this.#document.assets[index]!;
      const asset = entity(operation, parseAsset, `assets/${id}`, { ...current, name: fileBase(input.name) || current.name,
        bytes: facts.bytes.length, sha256: facts.sha256, audio: facts.audio });
      this.#mutate(operation, "change", (draft) => { draft.assets[index] = asset; }, new Map([[facts.sha256, facts.bytes]]));
      return copy(asset);
    },
    /** Delete an asset no voice uses. */
    delete: (id: string): void => {
      const operation = "configuration.assets.delete";
      const index = this.#index(operation, "assets", id, "Asset");
      this.#refuseIfUsed(operation, "asset", id, "Asset");
      this.#mutate(operation, "delete", (draft) => { draft.assets.splice(index, 1); });
    },
    /** Voices that use an asset. */
    references: (id: string): string[] => {
      this.#index("configuration.assets.references", "assets", id, "Asset");
      return this.#users("asset", id).length ? this.#document.voices
        .filter((voice) => voice.source.type === "reference" && voice.source.assetId === id).map((voice) => voice.id) : [];
    },
    /** Recompute every asset's digest against its recorded SHA-256. */
    verify: (): AssetIntegrity[] => {
      this.#open("configuration.assets.verify");
      return this.#document.assets.map((asset) => {
        const content = this.#assets.get(asset.sha256);
        if (!content) return { assetId: asset.id, ok: false, problem: "content missing" };
        if (content.length !== asset.bytes) return { assetId: asset.id, ok: false, problem: "size differs" };
        return sha256Of(content) === asset.sha256 ? { assetId: asset.id, ok: true } : { assetId: asset.id, ok: false, problem: "digest differs" };
      });
    },
  });

  readonly presets = Object.freeze({
    list: (): VoicePreset[] => copy(this.#document.presets),
    get: (id: string): VoicePreset | undefined => {
      const found = this.#document.presets.find((item) => item.id === id);
      return found && copy(found);
    },
    /**
     * Create a preset for a Voice Identity (`voiceId`). For M3 compatibility, `serviceId` + optional `model` +
     * `voice` (a native speaker) resolve to the matching native identity, which is created when it does not exist.
     */
    create: (input: PresetInput): VoicePreset => {
      const operation = "configuration.presets.create";
      if (!isRecord(input)) throw new FrameworkError("VALIDATION", operation, "Preset must be an object");
      const taken = (id: string) => this.#document.presets.some((item) => item.id === id);
      const id = input.id ?? slug(input.name, "preset", taken);
      if (taken(id)) throw new FrameworkError("CONFLICT", operation, `Preset "${id}" already exists`);
      const { serviceId, model, voice, ...rest } = input;
      let preset: VoicePreset | undefined;
      this.#mutate(operation, "change", (draft) => {
        const voiceId = this.#legacyVoice(operation, draft, rest.voiceId, { serviceId, model, voice });
        preset = entity(operation, parsePreset, `presets/${id}`, { ...rest, id, ...(voiceId !== undefined && { voiceId }) });
        draft.presets.push(preset);
      });
      return copy(preset!);
    },
    /** Change a preset. `voiceId` switches its identity; M3 fields `serviceId`, `model` and `voice` resolve to one. */
    update: (id: string, changes: PresetChanges): VoicePreset => {
      const operation = "configuration.presets.update";
      const index = this.#index(operation, "presets", id, "Preset");
      if (!isRecord(changes)) throw new FrameworkError("VALIDATION", operation, "Changes must be an object");
      const { serviceId, model, voice, ...rest } = changes;
      let preset: VoicePreset | undefined;
      this.#mutate(operation, "change", (draft) => {
        const current = draft.presets[index]!;
        let voiceId = rest.voiceId;
        if (serviceId !== undefined || model !== undefined || voice !== undefined) {
          if (voiceId !== undefined) throw new FrameworkError("VALIDATION", operation, "Change either voiceId or serviceId/model/voice, not both");
          const base = draft.voices.find((item) => item.id === current.voiceId);
          const speaker = voice ?? (base?.source.type === "native" ? base.source.speaker : undefined);
          if (speaker === undefined) {
            throw new FrameworkError("VALIDATION", operation, "This preset uses a reference voice; choose another voice with voiceId");
          }
          voiceId = this.#legacyVoice(operation, draft, undefined, { serviceId: serviceId ?? base?.serviceId, voice: speaker,
            model: model === null ? undefined : model ?? base?.model });
        }
        preset = entity(operation, parsePreset, `presets/${id}`, applyChanges(operation, current, { ...rest, ...(voiceId !== undefined && { voiceId }) }));
        draft.presets[index] = preset;
      });
      return copy(preset!);
    },
    delete: (id: string): void => {
      const operation = "configuration.presets.delete";
      const index = this.#index(operation, "presets", id, "Preset");
      this.#mutate(operation, "delete", (draft) => { draft.presets.splice(index, 1); });
    },
    /**
     * Create one complete preset automatically: prefer a Voice Identity without presets (chosen at random), then a
     * catalog speaker not imported yet (its identity is created in the same change), then an identity with a
     * delivery style it does not have yet. Styles only where the model accepts a Voice Prompt; parameters only those
     * the model accepts. Local and immediate. Never repeats an effective synthesis configuration; CONFLICT when
     * every combination exists.
     */
    generate: (options: PresetGenerationOptions = {}): VoicePreset => {
      const operation = "configuration.presets.generate";
      this.#open(operation);
      if (!isRecord(options) || (options.serviceId !== undefined && typeof options.serviceId !== "string") ||
          (options.voiceId !== undefined && typeof options.voiceId !== "string")) {
        throw new FrameworkError("VALIDATION", operation, "Expected { serviceId?, voiceId? }");
      }
      const document = this.#document;
      const pinned = options.voiceId === undefined ? undefined : document.voices.find((voice) => voice.id === options.voiceId);
      if (options.voiceId !== undefined && !pinned) throw new FrameworkError("VALIDATION", operation, `Voice "${options.voiceId}" does not exist`);
      const tts = document.services.filter((service) => service.kind === "tts");
      const serviceId = pinned?.serviceId ?? options.serviceId ?? document.defaults.ttsServiceId ?? (tts.length === 1 ? tts[0]!.id : undefined);
      if (!serviceId) {
        throw new FrameworkError("VALIDATION", operation, tts.length === 0
          ? "Add a TTS service first: an automatic preset needs a service and its voices."
          : "This project has several TTS services. Choose one, or set the default TTS service in project settings.");
      }
      const service = document.services.find((item) => item.id === serviceId);
      if (!service || service.kind !== "tts") {
        throw new FrameworkError("VALIDATION", operation, `"${serviceId}" is not a TTS service in this project`);
      }
      if (!this.#host.registration("tts", service.implementation)) {
        throw new FrameworkError("DEPENDENCY", operation,
          `TTS implementation "${service.implementation}" used by service "${service.id}" is not available in this Library context`);
      }
      const context = this.#context();
      const candidates: Candidate[] = [];
      for (const voice of pinned ? [pinned] : document.voices.filter((item) => item.serviceId === service.id)) {
        const resolution = resolveVoice(context, specOf(voice), { prompt: "", parameters: {} });
        if (resolution.capabilities && !resolution.issues.length) candidates.push({ voice, imported: false, capabilities: resolution.capabilities });
      }
      const catalogCapabilities = !pinned && service.model ? capabilitiesOf(this.#host, service, service.model) : undefined;
      for (const profile of catalogCapabilities?.voiceSources.native === "supported" ? catalogCapabilities.voices ?? [] : []) {
        const known = document.voices.some((voice) => voice.serviceId === service.id && (voice.model ?? service.model) === service.model &&
          voice.source.type === "native" && voice.source.speaker.toLowerCase() === profile.voice.toLowerCase());
        if (known) continue;
        candidates.push({ imported: true, capabilities: catalogCapabilities!, voice: {
          id: voiceSlug(profile.voice, (id) => document.voices.some((voice) => voice.id === id)), name: profile.label,
          description: profile.description, serviceId: service.id, model: service.model!, source: { type: "native", speaker: profile.voice },
          attributes: { ...profile.attributes } } });
      }
      if (!candidates.length) {
        throw new FrameworkError("VALIDATION", operation,
          `Service "${service.id}" has no usable voices${service.model ? ` and no known speaker list for model "${service.model}"` : ""}. ` +
          "Import or create a Voice Identity first.");
      }
      const plan = nextPreset(document, service, candidates);
      if (!plan) {
        throw new FrameworkError("CONFLICT", operation,
          `Every voice and delivery style combination for service "${service.id}" already exists. Add a voice, edit a preset or create one manually.`);
      }
      this.#mutate(operation, "change", (draft) => {
        if (plan.imported) draft.voices.push(plan.voice);
        draft.presets.push(plan.preset);
      });
      return copy(plan.preset);
    },
  });

  /** M3 compatibility: the native identity for service + model + speaker, created in `draft` when missing. */
  #legacyVoice(operation: string, draft: ConfigurationDocument, voiceId: string | undefined,
    legacy: { serviceId?: unknown; model?: unknown; voice?: unknown }): string | undefined {
    if (legacy.serviceId === undefined && legacy.model === undefined && legacy.voice === undefined) return voiceId;
    if (voiceId !== undefined) throw new FrameworkError("VALIDATION", operation, "Name either voiceId or serviceId/model/voice, not both");
    const issues = new Issues();
    const spec = parseVoice(issues, "voice", { id: "legacy", name: "legacy", serviceId: legacy.serviceId,
      ...(legacy.model !== undefined && { model: legacy.model }), source: { type: "native", speaker: legacy.voice } });
    if (!spec || spec.source.type !== "native") {
      throw new FrameworkError("VALIDATION", operation, issues.list[0]?.message ?? "Invalid voice", { issues: issues.list });
    }
    const speaker = spec.source.speaker;
    const found = draft.voices.find((voice) => voice.serviceId === spec.serviceId && voice.model === spec.model &&
      voice.source.type === "native" && voice.source.speaker === speaker);
    if (found) return found.id;
    const id = voiceSlug(speaker, (candidate) => draft.voices.some((voice) => voice.id === candidate));
    draft.voices.push({ ...spec, id, name: speaker });
    return id;
  }

  #context() {
    return { document: this.#document, host: this.#host, assets: this.#assets, cache: this.#cache };
  }

  readonly attributes = Object.freeze({
    list: (): CharacterAttributeDefinition[] => copy(this.#document.characterAttributes),
    get: (id: string): CharacterAttributeDefinition | undefined => {
      const found = this.#document.characterAttributes.find((item) => item.id === id);
      return found && copy(found);
    },
    create: (input: CharacterAttributeInput): CharacterAttributeDefinition => {
      const operation = "configuration.attributes.create";
      if (!isRecord(input)) throw new FrameworkError("VALIDATION", operation, "Character attribute must be an object");
      const taken = (id: string) => this.#document.characterAttributes.some((item) => item.id === id);
      const id = input.id ?? slug(input.name, "attribute", taken);
      if (taken(id)) throw new FrameworkError("CONFLICT", operation, `Character attribute "${id}" already exists`);
      const attribute = entity(operation, parseAttribute, `characterAttributes/${id}`, { ...input, id });
      this.#mutate(operation, "change", (draft) => { draft.characterAttributes.push(attribute); });
      return copy(attribute);
    },
    update: (id: string, changes: CharacterAttributeChanges): CharacterAttributeDefinition => {
      const operation = "configuration.attributes.update";
      const index = this.#index(operation, "characterAttributes", id, "Character attribute");
      const attribute = entity(operation, parseAttribute, `characterAttributes/${id}`,
        applyChanges(operation, this.#document.characterAttributes[index]!, changes));
      this.#mutate(operation, "change", (draft) => { draft.characterAttributes[index] = attribute; });
      return copy(attribute);
    },
    delete: (id: string): void => {
      const operation = "configuration.attributes.delete";
      const index = this.#index(operation, "characterAttributes", id, "Character attribute");
      this.#mutate(operation, "delete", (draft) => { draft.characterAttributes.splice(index, 1); });
    },
    /** Arrange attributes. `ids` must list every attribute exactly once. */
    reorder: (ids: readonly string[]): CharacterAttributeDefinition[] => {
      const operation = "configuration.attributes.reorder";
      const current = this.#document.characterAttributes;
      if (!Array.isArray(ids) || ids.length !== current.length || new Set(ids).size !== ids.length ||
          ids.some((id) => !current.some((item) => item.id === id))) {
        throw new FrameworkError("VALIDATION", operation, "List every character attribute ID exactly once");
      }
      this.#mutate(operation, "change", (draft) => {
        draft.characterAttributes = ids.map((id) => draft.characterAttributes.find((item) => item.id === id)!);
      });
      return this.attributes.list();
    },
  });

  readonly modules = Object.freeze({
    /** Every module slot, in order, with its binding if configured. */
    list: (): { module: ModuleSlot; director: boolean; binding?: ModuleBinding }[] =>
      moduleSlots.map((module) => ({ module, director: isDirectorSlot(module),
        ...(this.#document.modules[module] && { binding: copy(this.#document.modules[module]!) }) })),
    get: (module: ModuleSlot): ModuleBinding | undefined => {
      const binding = this.#document.modules[this.#slot("configuration.modules.get", module)];
      return binding && copy(binding);
    },
    /** Configure a slot. `version` defaults to the registered implementation's version. */
    set: (module: ModuleSlot, input: ModuleBindingInput): ModuleBinding => {
      const operation = "configuration.modules.set";
      const slot = this.#slot(operation, module);
      if (isDirectorSlot(slot)) this.#requireDirector(operation, `the ${slot} module`);
      if (!isRecord(input)) throw new FrameworkError("VALIDATION", operation, "Module configuration must be an object");
      const registered = typeof input.implementation === "string" ? this.#host.modules.find(slot, input.implementation) : undefined;
      if (!registered && input.version === undefined && typeof input.implementation === "string") {
        throw new FrameworkError("VALIDATION", operation,
          `Module implementation "${input.implementation}" is not available for ${slot} in this Library context`);
      }
      const binding = entity(operation, parseModule, `modules/${slot}`,
        { ...input, version: input.version ?? registered?.version });
      this.#mutate(operation, "change", (draft) => { draft.modules[slot] = binding; });
      return copy(binding);
    },
    delete: (module: ModuleSlot): void => {
      const operation = "configuration.modules.delete";
      const slot = this.#slot(operation, module);
      if (isDirectorSlot(slot)) this.#requireDirector(operation, `the ${slot} module`);
      if (!this.#document.modules[slot]) throw new FrameworkError("VALIDATION", operation, `Module "${slot}" is not configured`);
      this.#mutate(operation, "delete", (draft) => { delete draft.modules[slot]; });
    },
  });

  readonly director = Object.freeze({
    get: (): DirectorConfiguration => copy(this.#document.director),
    /**
     * Change Director settings. `enabled` can always change; anything else needs Director enabled (or enabled in
     * the same call). Disabling keeps every setting, binding and prompt.
     */
    update: (changes: DirectorChanges): DirectorConfiguration => {
      const operation = "configuration.director.update";
      if (!isRecord(changes)) throw new FrameworkError("VALIDATION", operation, "Changes must be an object");
      const others = Object.keys(changes).filter((key) => key !== "enabled" && changes[key as keyof DirectorChanges] !== undefined);
      if (others.length && changes.enabled !== true) this.#requireDirector(operation, "Director settings");
      const director = entity(operation, parseDirector, "director", applyChanges(operation, this.#document.director, changes));
      this.#mutate(operation, "change", (draft) => { draft.director = director; });
      return this.director.get();
    },
    /**
     * (M10) Whether Director can run, from this configuration alone: no service is called and no credential is read.
     * Unbound modules use the built-in defaults. A disabled Director reports `off` with what enabling it would still need.
     */
    readiness: (): DirectorReadiness => {
      const director = this.#document.director;
      const evaluated = { ...this.#document, director: { ...director, enabled: true } };
      const directorPath = (path: string) => path.startsWith("director") ||
        moduleSlots.some((slot) => isDirectorSlot(slot) && path.startsWith(`modules/${slot}`));
      const issues = this.#issues(evaluated, "report").filter((issue) => issue.severity === "error" && directorPath(issue.path));
      const modules = directorModuleSlots.map((slot) => {
        const binding = this.#document.modules[slot];
        return { slot, implementation: binding?.implementation ?? defaultImplementations[slot], source: binding ? "configured" as const : "default" as const };
      });
      for (const module of modules) {
        const registration = this.#host.modules.find(module.slot, module.implementation);
        if (module.source === "default" && (!registration || registration.runtime !== "available")) {
          issues.push({ severity: "error", path: `modules/${module.slot}`, code: "module.implementation.unavailable",
            message: `Module "${module.slot}": the built-in ${module.implementation} is not available in this Library context` });
        }
      }
      const llm = this.#llmOf(undefined);
      return { state: !director.enabled ? "off" : issues.length ? "unavailable" : "ready", issues,
        ...(llm && { serviceId: llm.service.id, model: llm.model }), modules };
    },
  });

  /**
   * (M10) Explicit migration of an older configuration: remove its retired, saved Prompt Templates and every module
   * reference to them, so those modules use their built-in prompts. Nothing changes until this is called; an ordinary
   * save keeps the retired data unchanged. Returns what was removed.
   */
  retirePromptTemplates(): { templates: string[]; references: ModuleSlot[] } {
    const operation = "configuration.retirePromptTemplates";
    const templates = (this.#document.prompts ?? []).map((item) => item.id);
    const references = moduleSlots.filter((slot) => this.#document.modules[slot]?.promptId !== undefined);
    if (templates.length || references.length) {
      this.#mutate(operation, "change", (draft) => {
        delete draft.prompts;
        for (const slot of references) delete draft.modules[slot]!.promptId;
      });
    }
    return { templates, references };
  }

  readonly credentials = Object.freeze({
    /** Stored credential names and their users. Never values. */
    list: (): { name: string; ref: string; usedBy: string[] }[] => [...this.#secrets.keys()].sort()
      .map((name) => ({ name, ref: `stored:${name}`, usedBy: this.#users("credential", name) })),
    has: (name: string): boolean => this.#secrets.has(name),
    /**
     * Store a secret in this project. It is saved only inside the password-protected credential section and is
     * never returned by any Library operation. Returns the reference to use as a service `credentialRef`.
     */
    set: (name: string, value: string): { ref: string } => {
      const operation = "configuration.credentials.set";
      this.#open(operation);
      if (typeof name !== "string" || !storedCredentialName.test(name)) {
        throw new FrameworkError("VALIDATION", operation, "Credential names use letters, digits, \".\", \"_\" or \"-\" (max 128)");
      }
      if (typeof value !== "string" || !value || value.length > 8192 || /[\r\n\0]/.test(value)) {
        throw new FrameworkError("VALIDATION", operation, "A credential must be 1–8192 characters without line breaks");
      }
      if (this.#secrets.get(name) !== value) {
        this.#secrets.set(name, value);
        const ref = `stored:${name}`;
        this.#credentialVersions.set(ref, (this.#credentialVersions.get(ref) ?? 0) + 1);
        this.#revision++;
      }
      return { ref: `stored:${name}` };
    },
    delete: (name: string): void => {
      const operation = "configuration.credentials.delete";
      this.#open(operation);
      if (!this.#secrets.has(name)) throw new FrameworkError("VALIDATION", operation, `No stored credential "${String(name)}"`);
      this.#refuseIfUsed(operation, "credential", name, "Credential");
      this.#secrets.delete(name);
      this.#revision++;
    },
  });

  /**
   * Set the password that protects stored credentials in the file (scrypt + AES-256-GCM). `null` removes it,
   * which is only possible without stored credentials. The password itself is not kept, only the derived key.
   */
  async setPassword(password: string | null): Promise<void> {
    const operation = "configuration.password";
    this.#open(operation);
    if (password === null) {
      if (this.#secrets.size) {
        throw new FrameworkError("CONFLICT", operation, "Stored credentials need a password. Delete them before removing it.");
      }
      this.#key?.key.fill(0);
      this.#key = undefined;
      return;
    }
    const key = await deriveKey(operation, password);
    this.#open(operation);
    this.#key?.key.fill(0);
    this.#key = key;
    if (this.#secrets.size) this.#revision++;
  }

  readonly speech = Object.freeze({
    /**
     * The exact settings speech would use for a saved preset, a saved identity or an unsaved draft, validated
     * without contacting the service. Throws the first reason it is not ready.
     */
    resolve: (target: SpeechTarget): EffectiveSpeechSettings => {
      const operation = "speech.resolve";
      const { resolution, settings } = this.#resolveTarget(operation, target);
      if (resolution.issues.length) throw this.#notReady(operation, resolution.issues);
      return settings!;
    },
    /**
     * Readiness: whether speech with this target can run now, and every machine-readable reason it cannot
     * (unsupported, unknown, missing or invalid). Uses the same resolution as generation; never contacts a service.
     * Optional discovery `evidence` adds what the service itself established: a model it does not list, or a speaker
     * missing from the voices it listed for the model. Absent or inconclusive evidence adds nothing.
     */
    check: (target: SpeechTarget, options: SpeechCheckOptions = {}): SpeechReadiness => {
      const operation = "speech.check";
      if (!isRecord(options) || (options.evidence !== undefined && !isRecord(options.evidence))) {
        throw new FrameworkError("VALIDATION", operation, "Expected { evidence?: { services?, voices? } }");
      }
      let resolved;
      try { resolved = this.#resolveTarget(operation, target); } catch (cause) {
        if (cause instanceof FrameworkError && !cause.issues?.length && cause.code === "VALIDATION" && /does not exist/.test(cause.message)) {
          return { ready: false, issues: [{ code: "target.missing", kind: "missing", field: "voice", message: cause.message }] };
        }
        throw cause;
      }
      const { resolution, settings } = resolved;
      const issues = settings && options.evidence ? [...resolution.issues, ...evidenceIssues(settings, options.evidence)] : resolution.issues;
      return { ready: issues.length === 0, issues,
        ...(settings && { settings }), ...(resolution.capabilities && { capabilities: resolution.capabilities }) };
    },
    /**
     * Generate audio for text with a saved preset (`presetId`), a saved identity (`voiceId`) or an unsaved draft
     * (`voice`, including reference audio bytes and a transcript), optionally with an unsaved Voice Prompt and
     * parameters. Drafts never change the configuration. No workspace, Director, LLM or prompt is involved. Not
     * retried.
     */
    generate: (request: SpeechRequest): Promise<SpeechAudio> => this.#generate("speech.generate", request),
    /**
     * Technical segmentation (M6) with the configured `technicalSegmentation` module (default `sentence-chunking`):
     * ordered chunks of at most `maxCharacters` (the module's limit, never above the service's `maxInputCharacters`).
     * No Director, LLM or network.
     */
    segment: (request: { text: string; mode?: SegmentationMode; maxCharacters?: number; minCharacters?: number; serviceId?: string;
      signal?: AbortSignal }): Promise<TextChunks> => segmentText(this, request),
    /**
     * Long single-voice speech (M6): technical segmentation, one request per chunk in order (no retry, no fallback),
     * then assembly with the configured `audioProcessing` module. No Director or LLM. Nothing is saved.
     */
    generateLong: (request: SpeechRequest & LongSpeechOptions): Promise<LongSpeech> => longSpeech(this, request),
    /**
     * (038) Incremental speech: the text is divided into units (sentences by default) that are generated through the
     * context's scheduler and delivered as they complete, in input order by default. Iterate the result; leaving the
     * loop early cancels it. No Director, LLM or Workspace.
     */
    stream: (request: SpeechStreamRequest): SpeechStream => this.#operations().stream(request),
    /** (038) Many texts with their own voices, presets or drafts; one result per item, in input order by default. */
    batch: (items: readonly SpeechBatchItem[], options?: SpeechOperationOptions): SpeechOperation<SpeechItemResult> =>
      this.#operations().batch(items, options as Record<string, unknown>),
    /** (038) Generate items into a store ahead of time (background priority, no audio retained in results). */
    pregenerate: (items: readonly SpeechBatchItem[], options: SpeechOperationOptions & { store: SpeechStore }): SpeechOperation<SpeechItemResult> =>
      this.#operations().pregenerate(items, options as unknown as Record<string, unknown>),
    /** (038) The cache identity of a text spoken with a target: everything that affects synthesis, never a credential. No network. */
    identity: (request: SpeechTarget & { text: string }): SpeechIdentity => this.#operations().identity(request),
    /** (038) Whether every unit of a text (segmented as a stream would) is already in a store. No network. */
    lookup: (request: SpeechTarget & { text: string | readonly SuppliedSegment[]; store: SpeechStore; segmentation?: SegmentationMode;
      maxCharacters?: number; minCharacters?: number }): Promise<SpeechLookup> => this.#operations().lookup(request),
  });

  #speechOperations: ReturnType<typeof speechOperations> | undefined;
  #operations(): ReturnType<typeof speechOperations> {
    return this.#speechOperations ??= speechOperations(this, { assertOpen: (operation) => this.#open(operation) });
  }

  async #generate(operation: string, request: SpeechRequest, schedule?: Schedule): Promise<SpeechAudio> {
    if (!isRecord(request) || typeof request.text !== "string" ||
        (request.signal !== undefined && !(request.signal instanceof AbortSignal)) ||
        (request.priority !== undefined && !Object.hasOwn(priorityRank, request.priority))) {
      throw new FrameworkError("VALIDATION", operation, "Expected { presetId | voiceId | voice, text }");
    }
    if (!request.text.trim()) throw new FrameworkError("VALIDATION", operation, "Enter some text to speak");
    if (request.text.length > maxSpeechText) {
      throw new FrameworkError("VALIDATION", operation, `Text is longer than ${maxSpeechText} characters`);
    }
    const { resolution, settings } = this.#resolveTarget(operation, request);
    if (resolution.issues.length) throw this.#notReady(operation, resolution.issues);
    const service = resolution.service!;
    const prepared = resolution.request!;
    if (request.signal?.aborted) throw new FrameworkError("CANCELLED", operation, "Request cancelled");
    // Execution capacity (038): granted at once unless the context limits concurrency; the wait ends with the request's signal.
    const runtime = this.#host.speech;
    const rank = priorityRank[request.priority ?? "normal"];
    const permit = runtime ? await runtime.acquire({ id: service.id, implementation: service.implementation,
      ...(service.endpoint !== undefined && { endpoint: service.endpoint }) }, schedule ?? { rank: () => rank },
      request.signal ? AbortSignal.any([request.signal, this.#lifetime.signal]) : this.#lifetime.signal).catch((cause) => {
      if (this.#closed && cause instanceof FrameworkError && cause.code === "CANCELLED") {
        throw new FrameworkError("CLOSED", operation, "The configuration was closed while the request was waiting", { cause });
      }
      throw cause;
    }) : undefined;
    const started = performance.now();
    let outcome: "completed" | "failed" | "cancelled" = "failed";
    let audioSeconds: number | undefined;
    try {
      const result = await this.#withInstance(operation, service, request.signal, async (instance, signal) => {
        const tts = instance as TtsProvider;
        const { capabilities } = tts;
        if (prepared.instructions && capabilities.presentationInstructions === false && resolution.capabilities?.instructions !== "supported") {
          throw new FrameworkError("CAPABILITY", operation,
            `Service "${service.id}" does not support a Voice Prompt; the prompt was not discarded. Clear it to generate.`);
        }
        if (prepared.reference && capabilities.referenceVoice !== true) {
          throw new FrameworkError("CAPABILITY", operation, `Service "${service.id}" does not accept reference voices`);
        }
        const limit = capabilities.inputLimit;
        if (limit && limit.unit !== "tokens") {
          const size = limit.unit === "codePoints" ? [...request.text].length : new TextEncoder().encode(request.text).length;
          if (size > limit.max) {
            throw new FrameworkError("VALIDATION", operation,
              `Text has ${size} ${limit.unit === "codePoints" ? "characters" : "bytes"}; service "${service.id}" accepts at most ${limit.max}`);
          }
        }
        const input: TtsRequest = { text: request.text, model: prepared.model,
          ...(prepared.voice !== undefined && { voice: prepared.voice }),
          ...(prepared.reference && { reference: { ...prepared.reference, audio: prepared.reference.audio.slice() } }),
          ...(prepared.instructions && { instructions: prepared.instructions }), settings: copy(prepared.settings) };
        let result;
        try {
          result = await tts.synthesize(input, signalContext(signal));
        } catch (cause) {
          if (cause instanceof FrameworkError) throw cause;
          throw new FrameworkError("PROVIDER", operation, `TTS service "${service.id}" failed: ${reason(cause)}`, { cause });
        }
        if (!isRecord(result) || !(result.bytes instanceof Uint8Array) || result.bytes.length === 0 || !isIdentifier(result.format)) {
          throw new FrameworkError("PROVIDER", operation, `TTS service "${service.id}" returned no usable audio`);
        }
        const audio = isRecord(result.audio) ? Object.freeze({ ...result.audio }) : undefined;
        return Object.freeze({
          bytes: result.bytes, format: result.format,
          mimeType: typeof result.mimeType === "string" && result.mimeType ? result.mimeType : mime[result.format] ?? "application/octet-stream",
          ...(audio && { audio }),
          settings: Object.freeze(settings!), textLength: [...request.text].length,
          elapsedMs: Math.round(performance.now() - started),
          ...(permit && permit.queuedMs > 0 && { queuedMs: permit.queuedMs }),
        });
      });
      outcome = "completed";
      audioSeconds = (result.audio?.durationSeconds as number | undefined) ?? (result.format === "wav" ? (() => {
        const layout = wavLayout(result.bytes);
        return layout?.supported ? wavInfo(result.bytes, layout).durationSeconds : undefined;
      })() : undefined);
      return result;
    } catch (cause) {
      if (cause instanceof FrameworkError && (cause.code === "CANCELLED" || cause.code === "CLOSED")) outcome = "cancelled";
      throw cause;
    } finally {
      permit?.release(outcome, { generationMs: performance.now() - started, ...(audioSeconds !== undefined && { audioSeconds }) });
    }
  }

  /** The first reason, as the error speech operations throw. */
  #notReady(operation: string, issues: readonly ReadinessIssue[]): FrameworkError {
    const first = issues[0]!;
    const code = first.code === "implementation.unavailable" ? "DEPENDENCY"
      : first.kind === "unsupported" || first.kind === "unknown" ? "CAPABILITY" : "VALIDATION";
    return new FrameworkError(code, operation, first.message, { issues: issues.map((item) => ({ severity: "error" as const,
      path: item.field, code: item.code, message: item.message })) });
  }

  /** Resolve a speech target (saved preset, saved identity or unsaved draft) through the shared resolution. */
  #resolveTarget(operation: string, target: unknown): { resolution: Resolution; settings?: EffectiveSpeechSettings } {
    this.#open(operation);
    if (!isRecord(target)) throw new FrameworkError("VALIDATION", operation, "A speech target is required: presetId, voiceId or voice");
    const chosen = ["presetId", "voiceId", "voice"].filter((key) => target[key] !== undefined);
    const extra = Object.keys(target).find((key) => !["presetId", "voiceId", "voice", "prompt", "parameters", "delivery", "text", "signal",
      "priority"].includes(key));
    if (extra) throw new FrameworkError("VALIDATION", operation, `"${extra}" is not part of a speech target`);
    if (chosen.length !== 1) throw new FrameworkError("VALIDATION", operation, "Name exactly one of presetId, voiceId or voice");
    const document = this.#document;
    let spec: VoiceSpec;
    let use: Use;
    const ids: { presetId?: string; voiceId?: string } = {};
    if (target.presetId !== undefined) {
      if (typeof target.presetId !== "string") throw new FrameworkError("VALIDATION", operation, "A preset ID is required");
      if (target.prompt !== undefined || target.parameters !== undefined) {
        throw new FrameworkError("VALIDATION", operation, "A saved preset carries its own prompt and parameters; test changes with voiceId and prompt");
      }
      const preset = document.presets.find((item) => item.id === target.presetId);
      if (!preset) throw new FrameworkError("VALIDATION", operation, `Preset "${target.presetId}" does not exist`);
      const voice = document.voices.find((item) => item.id === preset.voiceId);
      if (!voice) throw new FrameworkError("VALIDATION", operation, `Preset "${preset.id}" refers to voice "${preset.voiceId}", which does not exist`);
      spec = specOf(voice);
      use = useOf(preset);
      ids.presetId = preset.id;
      ids.voiceId = voice.id;
    } else {
      const issues = new Issues();
      const prompt = text(issues, "prompt", target.prompt ?? "", "Voice Prompt", 4000, false) ?? "";
      const parameters = isRecord(target.parameters) || target.parameters === undefined
        ? parseDescriptiveJson(issues, target.parameters) : (issues.error("parameters", "field.type", "Parameters must be an object"), {});
      if (issues.list.length) throw new FrameworkError("VALIDATION", operation, issues.list[0]!.message, { issues: issues.list });
      use = { prompt, parameters };
      if (target.voiceId !== undefined) {
        const voice = document.voices.find((item) => item.id === target.voiceId);
        if (!voice) throw new FrameworkError("VALIDATION", operation, `Voice "${String(target.voiceId)}" does not exist`);
        spec = specOf(voice);
        ids.voiceId = voice.id;
      } else spec = draftSpec(operation, target.voice);
    }
    // M6: a temporary delivery appends its instructions to the Voice Prompt and overrides delivery parameters only.
    const delivery = target.delivery === undefined || target.delivery === null ? undefined : parseDelivery(operation, target.delivery);
    if (delivery) {
      use = { prompt: [use.prompt.trim(), delivery.instructions ?? ""].filter(Boolean).join("\n"),
        parameters: { ...use.parameters, ...(delivery.parameters ?? {}) } };
    }
    const resolution = resolveVoice(this.#context(), spec, use);
    const settings = resolution.service && effectiveSettings(resolution, spec, use, ids)!;
    if (settings && delivery && (delivery.instructions || delivery.parameters)) settings.delivery = copy(delivery);
    return { resolution, ...(settings && { settings }) };
  }

  /** Contents of the assets the document names, for writing. */
  #namedAssets(document: ConfigurationDocument): Map<string, Uint8Array> {
    const contents = new Map<string, Uint8Array>();
    for (const asset of document.assets) {
      const content = this.#assets.get(asset.sha256);
      if (!content) throw new FrameworkError("VALIDATION", "configuration.save", `The content of asset "${asset.id}" is missing`);
      contents.set(asset.sha256, content);
    }
    return contents;
  }

  /**
   * Save atomically as a version 2 container (schema 3) with embedded assets. Without `path`, saves to the current
   * file. Refuses to overwrite a file changed on disk since it was opened or saved, or an existing different file,
   * unless `overwrite` is set. A file of an older schema (M2 JSON, M3 container) is not replaced in place unless
   * `upgrade` is set.
   */
  async save(path?: string, options: SaveConfigurationOptions = {}): Promise<{ path: string }> {
    const operation = "configuration.save";
    this.#open(operation);
    const target = path === undefined ? this.#path : filePath(operation, path);
    if (!target) throw new FrameworkError("VALIDATION", operation, "This configuration has no file yet. Choose where to save it.");
    if (target === this.#path && this.#legacyFile && options.upgrade !== true) {
      const was = this.#migratedFrom === 1 ? "the M2 format (schema version 1)" : this.#migratedFrom === 2 ? "the M3 format (schema version 2)"
        : "a plain JSON configuration";
      throw new FrameworkError("VERSION", operation, `This file uses ${was}. Saving replaces it with the schema ${this.#document.version} ` +
        "project container, which older VoxSpindle versions cannot open. Save to a new file, or confirm the upgrade.");
    }
    const write = this.#writes.then(async () => {
      const revision = this.#revision;
      const bytes = encodeContainer(this.#document, this.#secrets, this.#key, this.#namedAssets(this.#document));
      const expect = options.overwrite === true ? undefined : target === this.#path ? this.#digest ?? "absent" : "absent";
      await writeAtomic(operation, target, bytes, expect, maxConfigurationBytes);
      this.#path = target;
      this.#digest = digestOf(bytes);
      this.#origin = "container";
      // The file now has the current schema; nothing on disk is "migrated" any more.
      this.#legacyFile = false;
      this.#migratedFrom = undefined;
      this.#savedRevision = revision;
      return { path: target };
    });
    this.#writes = write.catch(() => {});
    return write;
  }

  /**
   * Write a copy (export or duplicate) without changing this configuration's file, dirty state or identity.
   * `metadata` optionally renames the copy. Refuses to replace an existing file unless `overwrite` is set.
   */
  async saveCopy(path: string, options: { overwrite?: boolean; metadata?: Partial<ConfigurationMetadata> } = {}):
    Promise<{ path: string }> {
    const operation = "configuration.saveCopy";
    this.#open(operation);
    const target = filePath(operation, path);
    if (target === this.#path) throw new FrameworkError("VALIDATION", operation, "Choose a different file for the copy");
    const document = copy(this.#document);
    if (options.metadata !== undefined) document.metadata = parseMetadata(operation, document.metadata, options.metadata);
    const write = this.#writes.then(async () => {
      const bytes = encodeContainer(document, this.#secrets, this.#key, this.#namedAssets(document));
      await writeAtomic(operation, target, bytes, options.overwrite === true ? undefined : "absent", maxConfigurationBytes);
      return { path: target };
    });
    this.#writes = write.catch(() => {});
    return write;
  }

  /** Release this configuration: abort its in-flight service calls and forget its secrets and key. Idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#lifetime.abort();
    this.#secrets.clear();
    this.#key?.key.fill(0);
    this.#key = undefined;
    this.#assets.clear();
    this.#cache.clear();
  }

  #index(operation: string, field: "services" | "presets" | "characterAttributes" | "voices" | "assets", id: string,
    label: string): number {
    const index = (this.#document[field] as { id: string }[]).findIndex((item) => item.id === id);
    if (index < 0) throw new FrameworkError("VALIDATION", operation, `${label} "${String(id)}" does not exist`);
    return index;
  }

  #slot(operation: string, module: unknown): ModuleSlot {
    if (!moduleSlots.includes(module as ModuleSlot)) {
      throw new FrameworkError("VALIDATION", operation, `Unknown module "${String(module)}". Known modules: ${moduleSlots.join(", ")}`);
    }
    return module as ModuleSlot;
  }

  /** The LLM service and model for a module: its own service, else Director's; Director's model only for Director's service. */
  #llmOf(serviceId: string | undefined): { service: ServiceDefinition; model: string } | undefined {
    const director = this.#document.director;
    const id = serviceId ?? director.serviceId;
    const service = this.#document.services.find((item) => item.id === id && item.kind === "llm");
    if (!service) return undefined;
    const model = (service.id === director.serviceId ? director.model : undefined) ?? service.model;
    return model ? { service, model } : undefined;
  }

  /**
   * One module prompt (M6): render with the variables the prompt declares, call the LLM, parse JSON and check the
   * prompt's schema and the caller's checks. An unusable answer (empty, cut off, not JSON, contract misses) is asked for
   * again at most `retries` times with the reasons; service failures (unavailable, timeout, HTTP errors) are not retried.
   */
  async #runPrompt(operation: string, prompt: PromptDefinition, variables: { [name: string]: string }, options: PromptRunOptions): Promise<PromptRun> {
    this.#open(operation);
    const llm = this.#llmOf(options.serviceId);
    if (!llm) {
      throw new FrameworkError("VALIDATION", operation, options.serviceId ?? this.#document.director.serviceId
        ? `LLM service "${options.serviceId ?? this.#document.director.serviceId}" is missing or has no model` : "Choose Director's LLM service and model");
    }
    const declared = new Set(prompt.variables.map((variable) => variable.name));
    const rendered = renderPrompt(prompt, Object.fromEntries(Object.entries(variables).filter(([name]) => declared.has(name))), operation);
    const settings = { ...this.#document.director.settings, ...prompt.settings };
    const started = performance.now();
    let problems: string[] = [];
    let last: { text: string; finishReason?: string; model?: string } | undefined;
    for (let attempt = 1; attempt <= 1 + Math.max(0, Math.min(2, options.retries)); attempt++) {
      if (options.signal?.aborted) throw new FrameworkError("CANCELLED", operation, "Request cancelled");
      const content = attempt === 1 ? rendered : `${rendered}\n\nYour previous answer could not be used: ${problems.join("; ")}.\n` +
        "Answer again with only the complete JSON object.";
      options.onAttempt?.();
      const answer = await this.#withInstance(operation, llm.service, options.signal, async (instance, signal) => {
        const complete = (instance as LlmProvider).complete;
        if (typeof complete !== "function") {
          throw new FrameworkError("CAPABILITY", operation, `Service "${llm.service.id}" cannot run prompts (no completion support)`);
        }
        return complete.call(instance, { model: llm.model, messages: [{ role: "user", content }], output: "json", settings }, signalContext(signal));
      });
      if (!isRecord(answer) || typeof answer.text !== "string") {
        throw new FrameworkError("PROVIDER", operation, `LLM service "${llm.service.id}" returned no answer text`);
      }
      last = { text: answer.text, ...(typeof answer.finishReason === "string" && { finishReason: answer.finishReason }),
        ...(typeof answer.model === "string" && { model: answer.model }) };
      problems = [];
      const cutOff = answer.finishReason === "length";
      if (!answer.text.trim()) {
        problems.push(cutOff ? `the model returned no text: it stopped at the output limit${settings.maxTokens ? ` (${settings.maxTokens} tokens)` : ""}` +
          (answer.reasoning ? " while reasoning; raise maxTokens or set reasoning to none" : "; raise maxTokens") : "the model returned no text");
      } else {
        const parsed = parseJsonOutput(answer.text);
        if (parsed.problem) problems.push(cutOff ? "the answer was cut off at the output limit; raise maxTokens" : parsed.problem.replace(/^The/, "the"));
        else {
          if (prompt.output.format === "json" && prompt.output.schema !== undefined) problems.push(...schemaViolations(prompt.output.schema, parsed.value));
          if (!problems.length && options.check) problems.push(...options.check(parsed.value!));
          if (!problems.length) {
            return { output: parsed.value!, text: answer.text, model: last.model ?? llm.model, serviceId: llm.service.id,
              elapsedMs: Math.round(performance.now() - started), attempts: attempt, ...(last.finishReason && { finishReason: last.finishReason }) };
          }
        }
      }
    }
    throw new FrameworkError("VALIDATION", "director.output", `${prompt.name || prompt.id}: ${problems.slice(0, 6).join("; ")}`);
  }

  async #withInstance<T>(operation: string, service: ServiceDefinition, signal: AbortSignal | undefined,
    use: (instance: ProviderInstance, signal: AbortSignal) => Promise<T>): Promise<T> {
    this.#open(operation);
    const kind: ProviderKind = service.kind;
    if (!this.#host.registration(kind, service.implementation)) {
      throw new FrameworkError("DEPENDENCY", operation,
        `Implementation "${service.implementation}" used by service "${service.id}" is not available in this Library context`);
    }
    // The secrets this call may use are fixed when it starts. close() aborts every call still in flight.
    const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    let transient;
    try {
      transient = await this.#host.openTransient({ kind, implementationId: service.implementation,
        instanceId: service.id, config: providerConfig(service) }, { storedSecrets: new Map(this.#secrets) });
    } catch (cause) {
      // The Engine surfaces a Provider's own structured errors and wraps anything else.
      if (!(cause instanceof FrameworkError)) throw cause;
      if (!["provider.create", "provider.config"].includes(cause.operation)) throw cause;
      throw new FrameworkError("DEPENDENCY", operation, `Service "${service.id}" could not be started: ${reason(cause.cause ?? cause)}`, { cause });
    }
    try {
      return await use(transient.instance, combined);
    } catch (cause) {
      if (this.#closed && cause instanceof FrameworkError && cause.code === "CANCELLED") {
        throw new FrameworkError("CLOSED", operation, "The configuration was closed while the request was running", { cause });
      }
      throw cause;
    } finally { await transient.release().catch(() => {}); }
  }
}

function parseMetadata(operation: string, current: ConfigurationMetadata, changes: unknown): ConfigurationMetadata {
  const merged = applyChanges(operation, { ...current }, changes);
  const issues = new Issues();
  const name = text(issues, "metadata/name", merged.name ?? "", "Configuration name", 200, false);
  const description = text(issues, "metadata/description", merged.description ?? "", "Configuration description", 4000, false);
  unknownFields(issues, "metadata", merged, ["name", "description"]);
  if (issues.list.length) throw new FrameworkError("VALIDATION", operation, issues.list[0]!.message, { issues: issues.list });
  return { name: name ?? "", description: description ?? "" };
}

function parseDescriptiveJson(issues: Issues, value: unknown): { [key: string]: Json } {
  if (value === undefined) return {};
  try { return copyJson(value) as { [key: string]: Json }; } catch {
    issues.error("parameters", "field.type", "Parameters must contain only JSON values");
    return {};
  }
}

/** Check the shape of an unsaved voice draft. Its content is judged by the shared resolution. */
function draftSpec(operation: string, value: unknown): VoiceSpec {
  const bad = (message: string) => new FrameworkError("VALIDATION", operation, message);
  if (!isRecord(value) || typeof value.serviceId !== "string" || !value.serviceId) throw bad("A voice draft needs { serviceId, model?, source }");
  if (value.model !== undefined && (typeof value.model !== "string" || !value.model.trim())) throw bad("The draft model must be text");
  const source = value.source;
  if (!isRecord(source)) throw bad("The draft needs a source");
  const model = typeof value.model === "string" ? { model: value.model.trim() } : {};
  if (source.type === "native") {
    if (typeof source.speaker !== "string") throw bad("A native draft needs a speaker");
    return { serviceId: value.serviceId, ...model, source: { type: "native", speaker: source.speaker } };
  }
  if (source.type === "reference") {
    if (source.audio !== undefined && !(source.audio instanceof Uint8Array)) throw bad("Draft reference audio must be bytes (Uint8Array)");
    if (source.assetId !== undefined && typeof source.assetId !== "string") throw bad("assetId must be text");
    if (source.transcript !== undefined && typeof source.transcript !== "string") throw bad("The transcript must be text");
    return { serviceId: value.serviceId, ...model, source: { type: "reference",
      ...(source.audio instanceof Uint8Array && { audio: source.audio }), ...(typeof source.assetId === "string" && { assetId: source.assetId }),
      transcript: typeof source.transcript === "string" ? source.transcript : "" } };
  }
  throw bad("A draft source type must be native or reference");
}

// ---------------------------------------------------------------------------------------------
// Entry points used by the SDK.
// ---------------------------------------------------------------------------------------------

/** Validated catalog entries (remote or caller-supplied voices) as voice profiles; matching profile facts fill gaps. */
function catalogEntries(operation: string, entries: readonly unknown[], known?: readonly VoiceProfile[]): VoiceProfile[] {
  if (entries.length > 2_000) throw new FrameworkError("VALIDATION", operation, "A voice list holds at most 2000 voices");
  const seen = new Set<string>();
  const result: VoiceProfile[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.voice !== "string" || !entry.voice.trim() || entry.voice.length > 256) {
      throw new FrameworkError("VALIDATION", operation, "Each voice needs a voice identifier of at most 256 characters");
    }
    if (seen.has(entry.voice.toLowerCase())) continue;
    seen.add(entry.voice.toLowerCase());
    const match = known?.find((item) => item.voice.toLowerCase() === (entry.voice as string).toLowerCase());
    const attributes = isRecord(entry.attributes) ? Object.fromEntries(Object.entries(entry.attributes)
      .filter((item): item is [string, string] => typeof item[1] === "string" && item[0].length <= 64 && item[1].length <= 500)) : {};
    const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.slice(0, 200) : match?.label ?? entry.voice;
    const description = typeof entry.description === "string" && entry.description ? entry.description.slice(0, 1000) : match?.description ?? "";
    result.push({ voice: entry.voice, label, description, attributes: { ...match?.attributes, ...attributes },
      parameters: { ...match?.parameters }, promptLanguage: match?.promptLanguage ?? "en" });
  }
  return result;
}

export function createConfiguration(host: ConfigurationHost, init: unknown = {}): ProjectConfiguration {
  if (!isRecord(init)) throw new FrameworkError("VALIDATION", "configuration.create", "Expected { name?, description? }");
  return new ProjectConfiguration(host, emptyDocument(init.name, init.description));
}

export function loadConfiguration(host: ConfigurationHost, document: unknown): ProjectConfiguration {
  const parsed = parseDocument(document, "configuration.load");
  return new ProjectConfiguration(host, parsed.document, { origin: "memory",
    ...(parsed.migratedFrom !== undefined && { migratedFrom: parsed.migratedFrom }) });
}

async function readConfiguration(operation: string, path: unknown) {
  const target = filePath(operation, path);
  const bytes = await readBounded(operation, target, maxConfigurationBytes);
  if (!bytes) throw new FrameworkError("IO", operation, `${target} does not exist`);
  const encoding = sniff(bytes);
  if (encoding === "container") return { target, bytes, encoding, container: decodeContainer(operation, bytes) } as const;
  if (encoding === "json") {
    let value: unknown;
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch (cause) {
      throw new FrameworkError("VALIDATION", operation, "This file is not a VoxSpindle project configuration (not valid JSON)", { cause });
    }
    return { target, bytes, encoding, value } as const;
  }
  throw new FrameworkError("VALIDATION", operation, "This file is not a VoxSpindle project configuration");
}

export async function openConfiguration(host: ConfigurationHost, path: unknown, options: OpenConfigurationOptions = {}):
  Promise<ProjectConfiguration> {
  const operation = "configuration.open";
  if (host.phase !== "ready") throw new FrameworkError("CLOSED", operation, "The Library context is closed");
  if (!isRecord(options)) throw new FrameworkError("VALIDATION", operation, "Expected { password? }");
  const file = await readConfiguration(operation, path);
  const digest = digestOf(file.bytes);
  if (file.encoding === "json") {
    const parsed = parseDocument(file.value, operation);
    return new ProjectConfiguration(host, parsed.document, { path: file.target, digest, origin: "json",
      ...(parsed.migratedFrom !== undefined && { migratedFrom: parsed.migratedFrom }) });
  }
  const parsed = parseDocument(file.container.payload, operation);
  checkAssetContents(operation, parsed.document, file.container.assets);
  const unlocked = file.container.sealed ? await unseal(operation, file.container.sealed, options.password) : undefined;
  if (host.phase !== "ready") throw new FrameworkError("CLOSED", operation, "The Library context is closed");
  return new ProjectConfiguration(host, parsed.document, { path: file.target, digest, origin: "container",
    ...(parsed.migratedFrom !== undefined && { migratedFrom: parsed.migratedFrom }),
    ...(unlocked && { secrets: unlocked.secrets, key: unlocked.key }), assets: file.container.assets });
}

/** Every asset the document names must have its content in the container, with the recorded size. */
function checkAssetContents(operation: string, document: ConfigurationDocument, contents: ReadonlyMap<string, Uint8Array>) {
  for (const asset of document.assets) {
    const content = contents.get(asset.sha256);
    if (!content || content.length !== asset.bytes) {
      throw new FrameworkError("VALIDATION", operation, `The project file is damaged or incomplete (the audio of asset "${asset.id}" is missing)`);
    }
  }
}

/** Describe a configuration file without a password: format, versions, metadata and counts. */
export async function inspectConfiguration(path: unknown): Promise<ConfigurationFileInfo> {
  const operation = "configuration.inspect";
  const file = await readConfiguration(operation, path);
  const value = file.encoding === "json" ? file.value : file.container.payload;
  const { document } = parseDocument(value, operation);
  return {
    encoding: file.encoding,
    ...(file.encoding === "container" && { containerVersion: file.container.containerVersion }),
    schemaVersion: file.encoding === "container" ? file.container.schemaVersion : (value as { version: number }).version,
    name: document.metadata.name, description: document.metadata.description,
    protected: file.encoding === "container" && file.container.sealed !== undefined,
    assetBytes: file.encoding === "container" ? [...file.container.assets.values()].reduce((sum, item) => sum + item.length, 0) : 0,
    counts: { services: document.services.length, voices: document.voices.length, presets: document.presets.length,
      assets: document.assets.length, characterAttributes: document.characterAttributes.length,
      modules: Object.keys(document.modules).length },
    directorEnabled: document.director.enabled,
  };
}

/**
 * Explicit migration: write `source` (an M2 JSON file or any readable configuration) to `target` as a version 2
 * container. The source file is never modified. Refuses an existing target unless `overwrite` is set.
 */
export async function migrateConfiguration(host: ConfigurationHost, source: unknown, target: unknown,
  options: { overwrite?: boolean; password?: string } = {}): Promise<{ path: string; migratedFrom: number }> {
  const operation = "configuration.migrate";
  if (!isRecord(options)) throw new FrameworkError("VALIDATION", operation, "Expected { overwrite?, password? }");
  if (options.password !== undefined) checkPassword(operation, options.password);
  const destination = filePath(operation, target);
  if (destination === filePath(operation, source)) {
    throw new FrameworkError("VALIDATION", operation, "Migrate to a different file; the original is kept unchanged");
  }
  const configuration = await openConfiguration(host, source, options.password !== undefined ? { password: options.password } : {});
  try {
    const migratedFrom = configuration.migratedFrom ?? configuration.schemaVersion;
    await configuration.save(destination, { overwrite: options.overwrite === true });
    return { path: destination, migratedFrom };
  } finally { configuration.close(); }
}

/** Write generated audio. Refuses to replace an existing file unless `overwrite` is set. */
export async function saveAudio(audio: unknown, path: unknown, options: { overwrite?: boolean } = {}):
  Promise<{ path: string; bytes: number }> {
  const operation = "audio.save";
  if (!isRecord(audio) || !(audio.bytes instanceof Uint8Array) || audio.bytes.length === 0) {
    throw new FrameworkError("VALIDATION", operation, "Expected generated audio with bytes");
  }
  if (audio.bytes.length > maxAudioBytes) throw new FrameworkError("VALIDATION", operation, "Audio is too large");
  const target = filePath(operation, path);
  await writeAtomic(operation, target, audio.bytes, options.overwrite === true ? undefined : "absent", maxAudioBytes);
  return { path: target, bytes: audio.bytes.length };
}

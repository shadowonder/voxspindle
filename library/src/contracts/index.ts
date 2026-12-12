export type ErrorCode = "VALIDATION" | "CAPABILITY" | "DEPENDENCY" | "CONFLICT" |
  "IO" | "PROVIDER" | "CANCELLED" | "CLOSED" | "VERSION" | "UNAVAILABLE" | "TIMEOUT" | "LOCKED";

/** One problem found while validating a configuration. `path` uses `/` separated IDs, e.g. `presets/narrator/prompt`. */
export interface ValidationIssue {
  readonly severity: "error" | "warning";
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface FrameworkErrorOptions extends ErrorOptions {
  /** Validation problems behind a rejected configuration change or document. */
  issues?: readonly ValidationIssue[];
  /** HTTP status reported by an external service, when one responded. */
  status?: number;
}

export class FrameworkError extends Error {
  readonly issues?: readonly ValidationIssue[];
  readonly status?: number;
  constructor(readonly code: ErrorCode, readonly operation: string, message: string,
    options?: FrameworkErrorOptions, readonly retryable = false) {
    super(message, options);
    this.name = "FrameworkError";
    if (options?.issues) this.issues = Object.freeze([...options.issues]);
    if (options?.status !== undefined) this.status = options.status;
  }
}

export interface OperationContext {
  signal?: AbortSignal;
  emit?: (event: { stage: string; completed?: number; total?: number }) => void;
}

export interface Lifecycle { close(): Promise<void> }
export interface SecretResolver { resolve(ref: string): Promise<string | undefined> }

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
}

/** Copy plain JSON data without collapsing invalid values into a different configuration. */
export function copyJson(value: unknown): Json {
  const ancestors = new Set<unknown>();
  function visit(input: unknown, depth: number): Json {
    if (input === null || typeof input === "string" || typeof input === "boolean" ||
      (typeof input === "number" && Number.isFinite(input))) return input;
    if (depth > 64 || ancestors.has(input) || (!Array.isArray(input) && !isRecord(input))) {
      throw new FrameworkError("VALIDATION", "json", "Expected finite, acyclic JSON data");
    }
    ancestors.add(input);
    try {
      if (Array.isArray(input)) return Array.from(input, (item) => visit(item, depth + 1));
      return Object.fromEntries(Object.entries(input).map(([key, item]) => [key, visit(item, depth + 1)]));
    } finally { ancestors.delete(input); }
  }
  return visit(value, 0);
}

export interface Capabilities {
  operations: readonly string[];
  abort: "none" | "best-effort";
  structuredOutput?: boolean;
  presentationInstructions?: boolean;
  referenceVoice?: boolean;
  streaming?: boolean;
  inputLimit?: { unit: "utf8Bytes" | "codePoints" | "tokens"; max: number };
  outputFormats?: readonly string[];
}
export interface ProviderInstance extends Lifecycle {
  readonly id: string;
  readonly capabilities: Capabilities;
  test(ctx?: OperationContext): Promise<{ available: boolean; diagnostics: readonly string[] }>;
  /** Optional model discovery. Absent when the service has no discovery endpoint. */
  listModels?(ctx?: OperationContext): Promise<readonly string[]>;
  /**
   * Optional native voice discovery for one model (M4 extension). The returned identifiers are authoritative; labels,
   * descriptions and attributes are only what the service reports. Absent when the service cannot list voices.
   */
  listVoices?(input: { model: string }, ctx?: OperationContext): Promise<readonly RemoteVoice[]>;
}
/** A native voice reported by a service. */
export interface RemoteVoice {
  voice: string;
  label?: string;
  description?: string;
  attributes?: { [key: string]: string };
}
/**
 * Read-only facts about a service endpoint, collected for provider detection with bounded metadata requests (the
 * OpenAI-style model listing at the endpoint and the server's OpenAPI document). Nothing is generated or loaded.
 */
export interface ServiceEvidence {
  endpoint: string;
  /** Lower-case host name of the endpoint. */
  host: string;
  /** Models the endpoint listed, when it answered a listing. */
  models?: string[];
  /** The server's OpenAPI document, when it publishes one at `{origin}/openapi.json`. */
  openapi?: {
    title?: string;
    version?: string;
    /** Documented paths, for example `/v1/audio/speech`. */
    paths: string[];
    /** Request body fields of the documented speech operation (`…/audio/speech`), when found. */
    speechFields?: string[];
  };
  diagnostics: string[];
}
/** What one provider implementation concludes from service evidence. No numeric scores. */
export interface ProviderRecognition {
  /** `recognized`: the evidence identifies this implementation's API. `compatible`: it may work; not established. */
  match: "recognized" | "compatible";
  reasons: string[];
}
/** Collects evidence for detection. Supplied by the SDK; the Core never performs HTTP itself. */
export type ServiceProbe = (input: { config: Json; secrets: SecretResolver; signal?: AbortSignal }) => Promise<ServiceEvidence>;
/** One LLM call with explicit messages, model and settings (M3 prompt tests). */
export interface LlmRequest {
  model: string;
  messages: readonly { role: "system" | "user"; content: string }[];
  /** `json` asks the service for a JSON object where it supports that. */
  output: "text" | "json";
  settings: Readonly<LlmSettings>;
}
export interface LlmResult {
  /** The model's answer text, without any separate reasoning trace. */
  text: string;
  model?: string;
  finishReason?: string;
  usage?: { promptTokens?: number; completionTokens?: number };
  /** The service reported a separate reasoning trace (not part of `text`). */
  reasoning?: boolean;
}
export interface LlmProvider extends ProviderInstance {
  analyze(input: { source: string; prompt: string; outputSchema: unknown }, ctx: OperationContext): Promise<unknown>;
  /** Optional general completion. Required for prompt tests. */
  complete?(request: LlmRequest, ctx: OperationContext): Promise<LlmResult>;
}
/** Facts a Provider could establish from the returned audio container. */
export interface AudioFacts {
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  durationSeconds?: number;
}
/** Reference voice material for one request (M4). Sent only to Providers that declare reference voice support. */
export interface TtsReference {
  /** The prepared reference audio file. */
  audio: Uint8Array;
  format: string;
  /** Transcript of the reference audio; empty when the model does not use one. */
  transcript: string;
}
export interface TtsRequest {
  text: string;
  /** Effective model identifier, or an empty string when neither preset nor service names one. */
  model: string;
  /**
   * Native speaker identifier understood by the service. Absent for reference voice requests (M4); Providers that
   * never declare reference support always receive it.
   */
  voice?: string;
  /** Reference voice (M4). Present instead of `voice` when the voice is defined by reference audio. */
  reference?: TtsReference;
  /** Voice Prompt. The Provider maps it to the field its service supports, or rejects it. */
  instructions?: string;
  /** Provider-specific generation settings from the preset. */
  settings: Readonly<Record<string, unknown>>;
}
export interface TtsResult {
  bytes: Uint8Array;
  format: string;
  mimeType?: string;
  audio?: AudioFacts;
}
export interface TtsProvider extends ProviderInstance {
  synthesize(input: TtsRequest, ctx: OperationContext): Promise<TtsResult>;
}
export interface AudioProvider extends ProviderInstance {
  process(input: { kind: "probe" | "convert" | "concat"; inputs: readonly string[]; output?: string;
    format?: string; sampleRate?: number }, ctx: OperationContext): Promise<{ metadata: Readonly<Record<string, unknown>> }>;
}
export interface ProviderFamilies { llm: LlmProvider; tts: TtsProvider; audio: AudioProvider }
export type ProviderKind = keyof ProviderFamilies;
export const providerKinds = ["llm", "tts", "audio"] as const;
export interface ProviderRegistration<T extends ProviderInstance> {
  implementationId: string;
  version: string;
  /** Optional human-readable name for configuration editors. */
  label?: string;
  /** Optional one-sentence description of the API variant this implementation speaks. */
  description?: string;
  /** Optional discovery support, declared statically so consumers can tell before creating an instance. */
  discovery?: { models?: boolean; voices?: boolean };
  /**
   * Optional provider detection: decide from read-only service evidence whether this implementation's API is
   * recognized, merely compatible, or not indicated (undefined). Pure function, no network access.
   */
  recognize?(evidence: ServiceEvidence): ProviderRecognition | undefined;
  validateConfig(config: unknown): void;
  /**
   * Optional static check of preset generation settings against a validated service config, without
   * resolving credentials or contacting the service. Throw a FrameworkError to reject.
   */
  validateSettings?(request: Omit<TtsRequest, "text">, config: Json): void;
  /**
   * Optional static voice catalog for a validated service config (configured voices, or voices known for its
   * model). Used by automatic preset creation and voice pickers. No network access.
   */
  voiceCatalog?(config: Json): VoiceCatalog | undefined;
  /**
   * Optional static capabilities of one model through a validated service config (M4): known model profiles kept in
   * the implementation, completed or overridden by explicit service configuration. No network access. Return
   * undefined when nothing is known; the Core then reports unknown capabilities.
   */
  modelCapabilities?(config: Json, model: string): ModelCapabilities | undefined;
  /** A successful factory transfers a fresh instance to the Engine. An unsuccessful factory cleans its own partial work. */
  create(input: { instanceId: string; config: Json; secrets: SecretResolver }): Promise<T>;
}
/**
 * A configurable module implementation (M3; executable since M6). It describes what a project configuration may select
 * for a module slot. `runtime: "available"` with a `run` function executes; `planned` is recognized and validated only.
 */
interface ModuleRegistrationBase {
  implementationId: string;
  version: string;
  label?: string;
  description?: string;
  runtime: "available" | "planned";
  /** Whether the module calls an LLM service. Defaults to `none`. */
  service?: "none" | "optional" | "required";
  /** Whether the module uses an LLM Prompt. Defaults to `none`. `optional` modules fall back to `defaultPrompt`. */
  prompt?: "none" | "optional" | "required";
  /** Static check of the binding's parameters. Throw a FrameworkError to reject. */
  validateParameters?(parameters: Json): void;
  /** The prompt used when the binding names none (M6). */
  defaultPrompt?: DefaultPrompt;
}
/** A module registration for one slot, with that slot's typed runner (M6). */
export type ModuleRegistration = { [K in ModuleSlot]: ModuleRegistrationBase & { module: K; run?: ModuleRunners[K] } }[ModuleSlot];
export interface ModuleInfo {
  module: ModuleSlot;
  implementationId: string;
  version: string;
  label?: string;
  description?: string;
  runtime: "available" | "planned";
  service: "none" | "optional" | "required";
  prompt: "none" | "optional" | "required";
  /** True for modules that only run as part of Director. */
  director: boolean;
  /** The built-in prompt used when a binding names none (M6). */
  defaultPrompt?: DefaultPrompt;
}
export type Registrations = { [K in ProviderKind]?: readonly ProviderRegistration<ProviderFamilies[K]>[] } & {
  modules?: readonly ModuleRegistration[];
};
export interface ProviderDefinition<K extends ProviderKind = ProviderKind> {
  kind: K;
  implementationId: string;
  instanceId: string;
  config?: Json;
}

export interface TechnicalSegmentationStrategy {
  split(input: { text: string; maxUnits: number; measure: (text: string) => number }):
    readonly { start: number; end: number }[];
}
// ---------------------------------------------------------------------------------------------
// M4: audio decoding strategy and audio processing types
// ---------------------------------------------------------------------------------------------

/** Decoded audio: planar float samples in [-1, 1], one array per channel, all the same length. */
export interface PcmAudio {
  sampleRate: number;
  channels: Float32Array[];
}
/** Facts about an audio file. Fields a decoder could not establish are absent. */
export interface AudioInfo {
  /** Container format: wav, mp3, flac, ogg, m4a, aac, aiff, or `unknown`. */
  format: string;
  bytes: number;
  codec?: string;
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  sampleFormat?: "int" | "float";
  frames?: number;
  durationSeconds?: number;
  /** Whether this context can decode it, and how. */
  decoder: "native" | "external" | "unavailable";
  /** Why it cannot be decoded, when it cannot. */
  problem?: string;
}
export interface AudioDecoderStatus {
  /** How each known input format is decoded in this context. */
  formats: { [format: string]: "native" | "external" | "unavailable" };
  /** The optional external decoder (FFmpeg for the default strategy). */
  external?: { name: string; available: boolean; version?: string; reason?: string };
}
/**
 * Replaceable audio decoding. The default decodes WAV natively and other formats with an optional FFmpeg
 * executable. Implementations throw `DEPENDENCY` when a format needs a decoder that is not available.
 */
export interface AudioDecoderStrategy {
  status(): Promise<AudioDecoderStatus>;
  /** Facts without decoding the whole file where possible. Never throws for an unavailable decoder. */
  inspect(input: { bytes: Uint8Array }, ctx?: OperationContext): Promise<AudioInfo>;
  decode(input: { bytes: Uint8Array }, ctx?: OperationContext): Promise<{ audio: PcmAudio; info: AudioInfo }>;
}

/** One reason audio does not meet requirements. */
export interface AudioValidationIssue {
  /** `audio.format`, `audio.sampleFormat`, `audio.sampleRate`, `audio.channels`, `audio.tooShort`, `audio.tooLong`, `audio.tooLarge`, `audio.silent`, `audio.undecodable`. */
  code: string;
  message: string;
}
export interface AudioValidation {
  valid: boolean;
  issues: AudioValidationIssue[];
  info: AudioInfo;
  /**
   * Which checks ran: `audio` (decodable and not silent only; no model was checked) or `requirements` (also a
   * model's reference audio requirements). Valid `audio` results say nothing about compatibility with any model.
   */
  checked: "audio" | "requirements";
}
export interface AudioTrim {
  /** Start in seconds (default 0). */
  start?: number;
  /** End in seconds (default: the end). */
  end?: number;
}
export interface PrepareAudioOptions {
  /** Target the requirements of a model (from `services.capabilities(…).referenceAudio`). */
  requirements?: ReferenceAudioRequirements;
  trim?: AudioTrim;
  /** Peak-normalize; `true` uses -1 dBFS. */
  normalize?: boolean | { peakDb: number };
  /** Explicit targets when no requirements apply. */
  sampleRate?: number;
  channels?: 1 | 2;
  signal?: AbortSignal;
}
export interface PreparedAudio {
  /** A WAV file (PCM16), or the original bytes when nothing had to change. */
  bytes: Uint8Array;
  format: "wav";
  mimeType: "audio/wav";
  /** Facts about the prepared audio. */
  info: AudioInfo;
  /** Facts about the input. */
  source: AudioInfo;
  /** False when the input already satisfied every requirement and was returned unchanged. */
  converted: boolean;
  /** What was done, in order: `decode`, `trim`, `mixdown`, `resample`, `normalize`, `encode`. */
  steps: string[];
  /**
   * The prepared audio checked against `requirements`. Without requirements only generic checks run
   * (`validation.checked` is `audio`): valid then means decodable and not silent, never model compatibility.
   */
  validation: AudioValidation;
}
export interface Waveform {
  durationSeconds: number;
  sampleRate: number;
  /** Per point: the minimum and maximum sample of the mixed-down signal, in [-1, 1]. */
  min: number[];
  max: number[];
}

export interface StrategyFamilies {
  technicalSegmentation: TechnicalSegmentationStrategy;
  /** Audio decoding (M4). */
  audioDecoder: AudioDecoderStrategy;
}

export type EnginePhase = "initializing" | "ready" | "closing" | "closed" | "failed";
export interface CloseReport { readonly released: boolean; readonly failedResources: number }
/**
 * Library context options. M7 retired the M1 `workspaceRoot` and named `instances` options: Workspaces are folders
 * given to `workspaces.create/open`, and services are defined in a configuration.
 */
export interface EngineOptions {
  registrations?: Registrations;
  secretResolver?: SecretResolver;
  /** An injected resource is borrowed by default. Set ownership to transfer it to the Engine. */
  resources?: readonly { resource: Lifecycle; ownership?: "borrowed" | "owned" }[];
}
export interface ImplementationInfo {
  kind: ProviderKind;
  implementationId: string;
  version: string;
  label?: string;
  description?: string;
  /** Declared discovery support; absent when the implementation does not declare it. */
  discovery?: { models: boolean; voices: boolean };
  /** Whether the implementation takes part in provider detection. */
  detection: boolean;
}
export interface TransientInstance<T> { readonly instance: T; release(): Promise<void> }
export interface Engine {
  readonly phase: EnginePhase;
  providers: {
    list(): readonly ImplementationInfo[];
    /** One registered implementation, or undefined. */
    info(kind: ProviderKind, implementationId: string): ImplementationInfo | undefined;
    /** Recommend a provider implementation for an endpoint from read-only evidence. Never changes anything. */
    detect(input: DetectionInput): Promise<ProviderDetection>;
  };
  /** Internal: create an owned, unnamed instance for one operation. The caller must release it. */
  openTransient<K extends ProviderKind>(definition: ProviderDefinition<K>,
    options?: { storedSecrets?: ReadonlyMap<string, string> }): Promise<TransientInstance<ProviderFamilies[K]>>;
  /** Internal: detection for a service config, resolving `stored:` credentials of a configuration. */
  detectService(kind: ProviderKind, config: Json, options?: { storedSecrets?: ReadonlyMap<string, string>; configured?: string;
    signal?: AbortSignal }): Promise<ProviderDetection>;
  /** Internal: the registration for an implementation, if this context has one. */
  registration<K extends ProviderKind>(kind: K, implementationId: string): ProviderRegistration<ProviderFamilies[K]> | undefined;
  /** Registered module implementations. */
  modules: {
    list(): readonly ModuleInfo[];
    find(module: ModuleSlot, implementationId: string): ModuleRegistration | undefined;
  };
  close(): Promise<CloseReport>;
}

export * from "./configuration.js";
export * from "./workspace.js";
export * from "./director.js";
export * from "./text.js";
export * from "./script.js";
export * from "./speech.js";
import type { DefaultPrompt, ModuleRunners } from "./director.js";
import type { DetectionInput, LlmSettings, ModelCapabilities, ModuleSlot, ProviderDetection, ReferenceAudioRequirements,
  VoiceCatalog } from "./configuration.js";

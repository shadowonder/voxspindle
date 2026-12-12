import type { AudioFacts, Json, ValidationIssue } from "./index.js";
import type { SpeechPriority } from "./speech.js";

/** Service families a project configuration can define. */
export type ServiceKind = "tts" | "llm";

/**
 * How a service authenticates. Configurations only ever hold a credential *reference* (`scheme:name`).
 * `env:OPENAI_API_KEY` and other schemes resolve through the injected SecretResolver; `stored:NAME`
 * names a secret kept in the configuration file's password-protected credential section.
 */
export type ServiceAuthentication =
  | { mode: "none" }
  | { mode: "bearer"; credentialRef: string }
  | { mode: "header"; header: string; credentialRef: string }
  | { mode: "basic"; username: string; credentialRef: string };

/** Persistent AI service definition. A runtime Provider instance is created from it per operation. */
export interface ServiceDefinition {
  id: string;
  name: string;
  kind: ServiceKind;
  /** Registered Provider implementation ID, e.g. `openai-speech`. */
  implementation: string;
  endpoint?: string;
  /** Default model for this service. Presets may name another. */
  model?: string;
  authentication: ServiceAuthentication;
  /** Request timeout for generation and other calls. */
  timeoutMs?: number;
  /** Provider-specific service options, validated by the implementation. */
  parameters: { [key: string]: Json };
}

/**
 * Reusable speech configuration (schema 3): a Voice Identity plus how to use it. The service, model and speaker or
 * reference audio come only from the identity, so a preset cannot contradict its voice.
 */
export interface VoicePreset {
  id: string;
  name: string;
  description: string;
  /** The Voice Identity this preset speaks with. */
  voiceId: string;
  /**
   * Descriptive attributes of this preset (usage, delivery, overrides). Effective descriptive attributes are the
   * identity's attributes overridden by these. Never sent to TTS.
   */
  attributes: { [key: string]: string };
  /** Voice Prompt: TTS generation instruction. Empty when unused. */
  prompt: string;
  /** Provider-specific generation parameters, validated by the implementation and the model's capabilities. */
  parameters: { [key: string]: Json };
  /**
   * What Director may change for this preset, among the controls its model supports (M10 follow-up). Absent or `true`
   * allows; `false` keeps Director from adding a natural-language instruction (`instructions`) or changing `speed`.
   * Only `false` values are stored (schema 5). Unsupported controls are always excluded, whatever this says.
   */
  director?: PresetDirectorPermissions;
}
export interface PresetDirectorPermissions { instructions?: boolean; speed?: boolean }

/** The M3 preset (schema 1 and 2), migrated into a Voice Identity plus a schema 3 preset. */
export interface VoicePresetV2 {
  id: string;
  name: string;
  description: string;
  serviceId: string;
  model?: string;
  voice: string;
  attributes: { [key: string]: string };
  prompt: string;
  parameters: { [key: string]: Json };
}

// ---------------------------------------------------------------------------------------------
// M4: Voice Identities and audio assets
// ---------------------------------------------------------------------------------------------

/** A speaker the model itself provides, named by its identifier. */
export interface NativeVoiceSource { type: "native"; speaker: string }
/** A voice defined by a reference recording embedded in the project, and its transcript when the model needs one. */
export interface ReferenceVoiceSource { type: "reference"; assetId: string; transcript: string }
export type VoiceSource = NativeVoiceSource | ReferenceVoiceSource;

/** The canonical, reusable underlying voice: what speaks, on which service and model. */
export interface VoiceIdentity {
  id: string;
  name: string;
  description: string;
  /** The TTS service this voice belongs to. */
  serviceId: string;
  /** Overrides the service default model. The voice belongs to the effective model. */
  model?: string;
  source: VoiceSource;
  /**
   * Descriptive Voice Attributes (gender, apparent age, accent, pitch, timbre …) for people, filtering and future
   * voice selection. Optional, free-form, never sent to TTS and never a generation instruction.
   */
  attributes: { [key: string]: string };
}

/** A reference source given as audio bytes: imported as a new asset together with the identity, atomically. */
export interface ReferenceAudioInput { type: "reference"; audio: Uint8Array; transcript: string; audioName?: string }
export type VoiceSourceInput = NativeVoiceSource | ReferenceVoiceSource | ReferenceAudioInput;
export interface VoiceInput {
  id?: string;
  name: string;
  description?: string;
  serviceId: string;
  model?: string;
  source: VoiceSourceInput;
  attributes?: { [key: string]: string };
}
export interface VoiceChanges {
  name?: string;
  description?: string;
  serviceId?: string;
  model?: string | null;
  source?: VoiceSourceInput;
  attributes?: { [key: string]: string };
}
export interface VoiceFilter {
  serviceId?: string;
  /** Effective model. */
  model?: string;
  source?: VoiceSource["type"];
  /** Every listed attribute must match exactly. */
  attributes?: { [key: string]: string };
}
export interface VoiceImportOptions {
  /** Model whose native speakers to import. Defaults to the service default model. */
  model?: string;
  /** Speakers to import; all catalog speakers when omitted. */
  speakers?: string[];
  /**
   * The catalog to import from, typically `services.discoverVoices(…).voices` (remote voices). Without it the model's
   * static catalog (profile or service configuration) is used.
   */
  voices?: readonly VoiceCatalogEntry[];
}
/** A voice to import: an identifier plus optional descriptive facts. */
export interface VoiceCatalogEntry {
  voice: string;
  label?: string;
  description?: string;
  attributes?: { [key: string]: string };
}
export interface VoiceImportResult {
  /** Identities created by this import. */
  created: VoiceIdentity[];
  /** Requested speakers that already had an identity (nothing duplicated or overwritten). */
  existing: VoiceIdentity[];
}
/** Facts about embedded PCM audio, established by the Library. */
export interface AudioAssetFacts {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  frames: number;
  durationSeconds: number;
}
/**
 * Metadata of an embedded binary asset (schema 3). The content is stored once per SHA-256 in the container's asset
 * section, which is integrity-checked but not encrypted.
 */
export interface AudioAsset {
  id: string;
  /** Display name, for example the original file name (never a path). */
  name: string;
  kind: "audio";
  format: "wav";
  mimeType: "audio/wav";
  /** Content size in bytes. */
  bytes: number;
  /** SHA-256 of the content, lowercase hex. */
  sha256: string;
  audio: AudioAssetFacts;
}
export interface AssetInput { id?: string; name?: string; bytes: Uint8Array }
export interface AssetIntegrity { assetId: string; ok: boolean; problem?: string }

export interface ConfigurationMetadata { name: string; description: string }

// ---------------------------------------------------------------------------------------------
// M3: character attribute definitions
// ---------------------------------------------------------------------------------------------

export type CharacterAttributeType = "text" | "number" | "boolean" | "select" | "multiselect";

/**
 * One attribute of this project's character schema. Character *values* arrive with workspaces (M5).
 * `voiceAttribute` optionally names the voice preset attribute with the same meaning (for future matching).
 */
export interface CharacterAttributeDefinition {
  id: string;
  name: string;
  description: string;
  type: CharacterAttributeType;
  /** Allowed values for select and multiselect. Empty for other types. */
  options: string[];
  required: boolean;
  /** Optional default; must match the type (a list of options for multiselect). */
  default?: Json;
  /** Bounds for number attributes. */
  minimum?: number;
  maximum?: number;
  voiceAttribute?: string;
}
export type CharacterAttributeInput = Omit<CharacterAttributeDefinition, "id" | "description" | "options" | "required"> & {
  id?: string; description?: string; options?: string[]; required?: boolean;
};
export type CharacterAttributeChanges = {
  [K in Exclude<keyof CharacterAttributeDefinition, "id">]?: CharacterAttributeDefinition[K] |
    (undefined extends CharacterAttributeDefinition[K] ? null : never);
};

// ---------------------------------------------------------------------------------------------
// M3: modules, Director and LLM Prompts
// ---------------------------------------------------------------------------------------------

/** Modules that only run as part of Director. */
export const directorModuleSlots = ["semanticSegmentation", "characterAnalysis", "voiceSelection", "speechDirection"] as const;
/** Modules usable without Director. */
export const independentModuleSlots = ["technicalSegmentation", "audioProcessing"] as const;
export const moduleSlots = [...directorModuleSlots, ...independentModuleSlots] as const;
export type DirectorModuleSlot = (typeof directorModuleSlots)[number];
export type ModuleSlot = (typeof moduleSlots)[number];

/** Configuration of one module slot: which registered implementation, at which version, with what bindings. */
export interface ModuleBinding {
  implementation: string;
  /** Implementation version this configuration was written for. */
  version: string;
  parameters: { [key: string]: Json };
  /** LLM service override; defaults to the Director service for Director modules. */
  serviceId?: string;
  /**
   * Retired (M10): a reference to a saved Prompt Template from an older configuration. It is kept unchanged in the file,
   * reported, and never run; `retirePromptTemplates()` removes it so the module uses its built-in prompt.
   */
  promptId?: string;
}
export type ModuleBindingInput = Omit<ModuleBinding, "parameters" | "version"> & {
  version?: string; parameters?: { [key: string]: Json };
};

/** Generic LLM invocation settings. Providers map them to their own request fields. */
export interface LlmSettings {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  /**
   * Reasoning effort for models that reason before answering (M6). `none` asks the service to answer directly; providers
   * map it to their field (`openai-chat`: `reasoning_effort`). Absent: the service default.
   */
  reasoning?: "none" | "low" | "medium" | "high";
}

export interface DirectorConfiguration {
  /** Director is optional. Disabled by default; disabling preserves every Director setting. */
  enabled: boolean;
  /** Default LLM service for Director modules and prompt tests. */
  serviceId?: string;
  /** Overrides the service default model. */
  model?: string;
  settings: LlmSettings;
  /**
   * (M7) Directing Instructions: the user's natural-language direction for the work (style, pacing, what to leave out),
   * given to Director's LLM modules. Optional; a configuration that sets them is written as schema version 4.
   */
  instructions?: string;
}
export type DirectorChanges = {
  enabled?: boolean; serviceId?: string | null; model?: string | null; settings?: LlmSettings; instructions?: string | null;
};

/**
 * (M10) Whether Director can run with this configuration, from local facts only (no service request): `off` (disabled),
 * `unavailable` (enabled, but something required is missing or invalid; `issues` say what) or `ready`. `modules` names
 * the implementation each Director slot runs and whether it is the built-in default or a configured binding.
 */
export interface DirectorReadiness {
  state: "off" | "unavailable" | "ready";
  issues: ValidationIssue[];
  serviceId?: string;
  model?: string;
  modules: { slot: DirectorModuleSlot; implementation: string; source: "default" | "configured" }[];
}

/** Legacy (retired in M10): `general`, or the Director module a saved Prompt Template was written for. */
export type PromptPurpose = "general" | DirectorModuleSlot;
export interface PromptVariable { name: string; description: string; required: boolean; default?: string }
/** What a prompt asks the model to return. `schema` is a JSON Schema subset checked by the Library. */
export type PromptOutput = { format: "text" } | { format: "json"; schema?: Json };

/**
 * Legacy (retired in M10): a saved, user-managed Prompt Template from an older configuration, kept unchanged in
 * `ConfigurationDocument.prompts` until removed. Director runs only the built-in prompts of its module implementations.
 */
export interface PromptDefinition {
  id: string;
  name: string;
  description: string;
  purpose: PromptPurpose;
  /** Template text. `{{name}}` inserts a declared variable. */
  content: string;
  variables: PromptVariable[];
  output: PromptOutput;
  settings: LlmSettings;
}
export interface ConfigurationDefaults {
  /** TTS service used by automatic preset creation when none is named. */
  ttsServiceId?: string;
}

/**
 * Serialized project configuration, schema version 3 (M4), or 4 (M7) when it sets Directing Instructions: version 4
 * adds only `director.instructions`, and a configuration without them is still written as version 3.
 */
export interface ConfigurationDocument {
  format: "voxspindle.configuration";
  version: 3 | 4 | 5;
  metadata: ConfigurationMetadata;
  defaults: ConfigurationDefaults;
  services: ServiceDefinition[];
  voices: VoiceIdentity[];
  presets: VoicePreset[];
  assets: AudioAsset[];
  characterAttributes: CharacterAttributeDefinition[];
  modules: { [K in ModuleSlot]?: ModuleBinding };
  director: DirectorConfiguration;
  /** Legacy (retired in M10): saved Prompt Templates of an older file, present only when it has some. */
  prompts?: PromptDefinition[];
}

/** The M3 document (schema version 2). It opens and is migrated in memory. */
export interface ConfigurationDocumentV2 {
  format: "voxspindle.configuration";
  version: 2;
  metadata: ConfigurationMetadata;
  defaults: ConfigurationDefaults;
  services: ServiceDefinition[];
  presets: VoicePresetV2[];
  characterAttributes: CharacterAttributeDefinition[];
  modules: { [K in ModuleSlot]?: ModuleBinding };
  director: DirectorConfiguration;
  prompts: PromptDefinition[];
}

/** The M2 document (schema version 1). It opens and is migrated in memory. */
export interface ConfigurationDocumentV1 {
  format: "voxspindle.configuration";
  version: 1;
  metadata: ConfigurationMetadata;
  services: ServiceDefinition[];
  presets: VoicePresetV2[];
}

/** Input for creating a service. Omitted `id` is derived from `name`. */
export type ServiceInput = Omit<ServiceDefinition, "id" | "authentication" | "parameters"> & {
  id?: string;
  authentication?: ServiceAuthentication;
  parameters?: { [key: string]: Json };
};
/** Changes to a service. `null` clears an optional field. The `id` is immutable. */
export type ServiceChanges = {
  [K in Exclude<keyof ServiceDefinition, "id">]?: ServiceDefinition[K] | (undefined extends ServiceDefinition[K] ? null : never);
};
/**
 * Input for creating a preset. Name a Voice Identity with `voiceId`, or (M3 compatibility) a native speaker with
 * `serviceId`, optional `model` and `voice`: the Library reuses the matching native identity or creates one.
 */
export interface PresetInput {
  id?: string;
  name: string;
  description?: string;
  voiceId?: string;
  attributes?: { [key: string]: string };
  prompt?: string;
  parameters?: { [key: string]: Json };
  director?: PresetDirectorPermissions;
  /** M3 compatibility: the TTS service of a native speaker. */
  serviceId?: string;
  /** M3 compatibility: model of a native speaker. */
  model?: string;
  /** M3 compatibility: native speaker identifier. */
  voice?: string;
}
/** Changes to a preset. `voiceId` switches the identity; M3 fields `serviceId`/`model`/`voice` resolve to one. */
export interface PresetChanges {
  name?: string;
  description?: string;
  voiceId?: string;
  attributes?: { [key: string]: string };
  prompt?: string;
  parameters?: { [key: string]: Json };
  /** `null` restores the default (Director may use every supported control). */
  director?: PresetDirectorPermissions | null;
  serviceId?: string;
  model?: string | null;
  voice?: string;
}

export interface ValidationReport { valid: boolean; issues: readonly ValidationIssue[] }

export interface ServiceTestResult {
  available: boolean;
  diagnostics: readonly string[];
  elapsedMs: number;
}

/** Fully resolved settings that speech will send, for a preset, an identity or an unsaved draft. */
export interface EffectiveSpeechSettings {
  /** Set when speaking with a saved preset. */
  presetId?: string;
  /** Set when the voice is a saved identity. */
  voiceId?: string;
  serviceId: string;
  implementation: string;
  model: string;
  source: VoiceSource["type"];
  /** The native speaker; empty for a reference voice. */
  voice: string;
  /** Reference audio facts (never the bytes) for a reference voice. */
  reference?: { assetId?: string; sha256: string; durationSeconds: number; transcript: string };
  instructions: string;
  parameters: { [key: string]: Json };
  /** The temporary delivery included in `instructions` and `parameters` (M6), when one was requested. */
  delivery?: SpeechDelivery;
}

/** An unsaved voice: what Scenario C tests before anything is imported into the project. */
export interface VoiceDraft {
  serviceId: string;
  model?: string;
  source: NativeVoiceSource | { type: "reference"; audio?: Uint8Array; assetId?: string; transcript: string };
}
/**
 * What to speak with: a saved preset (A), a saved identity (B) or an unsaved voice draft (C). B and C optionally
 * carry an unsaved Voice Prompt and parameters, which is also how an unsaved preset is tested.
 */
export type SpeechTarget = (
  | { presetId: string }
  | { voiceId: string; prompt?: string; parameters?: { [key: string]: Json } }
  | { voice: VoiceDraft; prompt?: string; parameters?: { [key: string]: Json } }
) & {
  /** Temporary delivery for this request only (M6 Speech Direction); never changes the voice or preset. */
  delivery?: SpeechDelivery;
};
/**
 * Temporary, validated delivery overrides (M6). Precedence: the Voice Identity fixes service, model, speaker or
 * reference audio; the preset (or the target's `prompt`/`parameters`) supplies the base Voice Prompt and parameters;
 * delivery then appends `instructions` to the Voice Prompt and overrides delivery parameters. Only `speed` is a
 * delivery parameter: identity-defining settings (`language`, response format, voice) cannot be overridden here.
 */
export interface SpeechDelivery {
  instructions?: string;
  parameters?: { speed?: number };
}
export type SpeechRequest = SpeechTarget & {
  text: string;
  /** Cancels the local wait. A remote service may still finish its work. */
  signal?: AbortSignal;
  /** (038) Scheduling priority when the context limits concurrency (default `normal`). */
  priority?: SpeechPriority;
};

/** Why an operation is not possible or not ready. */
export interface ReadinessIssue {
  /** Machine-readable reason, for example `voice.reference.unsupported` or `reference.transcript.missing`. */
  code: string;
  /**
   * `unsupported`: the model or service cannot do it. `unknown`: its support is not established; declare it in
   * the service configuration. `missing`: a required value is absent. `invalid`: a value is present but rejected.
   */
  kind: "unsupported" | "unknown" | "missing" | "invalid";
  /** What the reason is about: `voice`, `speaker`, `reference.audio`, `reference.transcript`, `prompt`, `parameters/<name>`, `service`, `model`, `text`. */
  field: string;
  message: string;
}
export interface SpeechReadiness {
  ready: boolean;
  issues: ReadinessIssue[];
  /** The settings that would be sent, when they could be resolved. */
  settings?: EffectiveSpeechSettings;
  /** Capabilities of the resolved service and model, when known. */
  capabilities?: ModelCapabilities;
}
/**
 * Optional discovery evidence for `speech.check`, typically the caller's latest `services.discover` and
 * `services.discoverVoices` results for the service's current connection. `check` never contacts a service; it only
 * compares the resolved model and speaker with what these results established. Results for another service or model,
 * failed listings and static catalogs establish nothing and are ignored. Issues: `model.unlisted` (the service listed
 * its models and this one was not among them) and `speaker.unlisted` (the service listed this model's voices and the
 * speaker was not among them).
 */
export interface SpeechCheckOptions {
  evidence?: { services?: readonly ServiceDiscovery[]; voices?: readonly VoiceDiscovery[] };
}

// ---------------------------------------------------------------------------------------------
// M4: model capabilities and discovery
// ---------------------------------------------------------------------------------------------

/** Whether a capability is established as supported or unsupported, or not known. */
export type CapabilitySupport = "supported" | "unsupported" | "unknown";

/** What a model (through this service) accepts as reference audio. Describes a service contract, not a universal rule. */
export interface ReferenceAudioRequirements {
  /** Accepted audio container formats, for example `["wav"]`. */
  formats: string[];
  /** Sample format inside the container. */
  sampleFormat?: "pcm16";
  sampleRate?: number;
  channels?: number;
  minSeconds?: number;
  maxSeconds?: number;
  /** Maximum size of the audio file in bytes. */
  maxBytes?: number;
  transcript: "required" | "optional" | "unsupported";
}

export interface ModelCapabilities {
  model: string;
  /** Where the facts come from: the service listing, a known model profile, or the service configuration. */
  sources: ("remote" | "profile" | "configured")[];
  /** Known profile identifier, when one matched. */
  profile?: string;
  label?: string;
  description?: string;
  voiceSources: { native: CapabilitySupport; reference: CapabilitySupport };
  /** Voice Prompt (instruction) support. */
  instructions: CapabilitySupport;
  /** Languages the model accepts in the `language` parameter; absent when unknown. */
  languages?: string[];
  /**
   * (M6) `all`: every speaker speaks every language in `languages` (Qwen3-TTS). `own`: each speaker speaks only its own
   * language, given by its voice attributes (Kokoro). Absent when unknown.
   */
  speakerLanguages?: "all" | "own";
  /** Generation parameter names the model accepts; absent when unknown (the implementation still validates). */
  parameters?: string[];
  /** Reference audio requirements when reference voices are supported. */
  referenceAudio?: ReferenceAudioRequirements;
  /** Native speakers known for the model; absent when the list is unknown. */
  voices?: VoiceProfile[];
}

export interface ModelDiscovery {
  model: string;
  /** Listed by the service just now. */
  listed: boolean;
  /** The service default model. */
  isDefault: boolean;
  capabilities: ModelCapabilities;
}
/** Non-destructive discovery: nothing in the configuration changes. */
export interface ServiceDiscovery {
  serviceId: string;
  /** The service answered its listing. */
  reachable: boolean;
  /** Whether the implementation can list models at all. */
  listing: boolean;
  diagnostics: string[];
  models: ModelDiscovery[];
  elapsedMs: number;
}
export interface CapabilityOptions { model?: string }

/** Native voices of one model (M4 extension). Never changes the configuration. */
export interface VoiceDiscovery {
  serviceId: string;
  model: string;
  /**
   * `remote`: listed by the service just now (identifiers authoritative; known profile descriptions added where the
   * identifiers match). `profile` / `configured`: the static catalog. `none`: no voice list is known.
   */
  source: "remote" | "profile" | "configured" | "none";
  /** Whether the implementation can list voices remotely. */
  listing: boolean;
  /** The service answered the voice listing. */
  reachable: boolean;
  voices: VoiceProfile[];
  diagnostics: string[];
  elapsedMs: number;
}

/** Input of provider detection for an endpoint that is not (yet) a saved service. */
export interface DetectionInput {
  endpoint: string;
  /** Service kind; default `tts`. */
  kind?: ServiceKind;
  /** Authentication used for the endpoint's own model listing. Default `{ mode: "none" }`. */
  authentication?: ServiceAuthentication;
  timeoutMs?: number;
  /** An explicitly selected implementation. It is reported back and always takes precedence over a recommendation. */
  implementation?: string;
  signal?: AbortSignal;
}
export interface ProviderCandidate {
  implementationId: string;
  label?: string;
  match: "recognized" | "compatible";
  reasons: string[];
}
/** Provider detection result. Detection never changes a configuration. */
export interface ProviderDetection {
  endpoint: string;
  kind: ServiceKind;
  /**
   * `recognized`: exactly one implementation recognized the API (recommended). `compatible`: none recognized it but
   * exactly one may work (recommended, unconfirmed). `uncertain`: several candidates, no recommendation.
   * `unknown`: no reliable match; select an implementation explicitly or register a custom one.
   */
  status: "recognized" | "compatible" | "uncertain" | "unknown";
  recommended?: string;
  candidates: ProviderCandidate[];
  /** The explicitly selected implementation, when there is one. It takes precedence over `recommended`. */
  configured?: string;
  /** Models the endpoint listed. */
  models: string[];
  /** The endpoint answered at least one metadata request. */
  reachable: boolean;
  diagnostics: string[];
  elapsedMs: number;
}

export interface SpeechAudio {
  readonly bytes: Uint8Array;
  readonly format: string;
  readonly mimeType: string;
  readonly audio?: Readonly<AudioFacts>;
  readonly settings: Readonly<EffectiveSpeechSettings>;
  readonly textLength: number;
  /** The service request, from receiving execution capacity to the answer (milliseconds). */
  readonly elapsedMs: number;
  /** (038) Present when the request waited for execution capacity: the wait in milliseconds. */
  readonly queuedMs?: number;
}

// ---------------------------------------------------------------------------------------------
// M3: voice catalogs and automatic presets
// ---------------------------------------------------------------------------------------------

/** A voice a TTS service is known to support, with descriptive facts for people and automatic presets. */
export interface VoiceProfile {
  voice: string;
  label: string;
  description: string;
  /** Descriptive voice attributes, copied to generated presets. */
  attributes: { [key: string]: string };
  /** Generation parameters suitable for this voice (for example its native language). */
  parameters: { [key: string]: Json };
  /** Language of generated Voice Prompts for this voice. */
  promptLanguage: "zh" | "en";
}
export interface VoiceCatalog {
  /** Where the list comes from: configured on the service, or built into the implementation for its model. */
  source: "configured" | "built-in";
  /** The model the voices belong to. */
  model: string;
  /** Whether the service accepts a Voice Prompt. */
  instructions: boolean;
  voices: VoiceProfile[];
}
export interface PresetGenerationOptions {
  /** TTS service to use. Defaults to `defaults.ttsServiceId`, then the only TTS service. */
  serviceId?: string;
  /** Use this Voice Identity (its service). */
  voiceId?: string;
}

// ---------------------------------------------------------------------------------------------
// M3: protection and file inspection
// ---------------------------------------------------------------------------------------------

export interface ConfigurationProtection {
  /** Number of secrets stored in the file's protected section. */
  storedCredentials: number;
  /** A password (derived key) is available for saving them. */
  passwordSet: boolean;
}

/**
 * Where an open configuration came from. `json` files (M2 schema version 1, or a plain JSON export) are migrated
 * in memory; saving over them in place needs `upgrade: true`.
 */
export type ConfigurationOrigin = "memory" | "container" | "json";

/** Facts about a configuration file, read without a password. */
export interface ConfigurationFileInfo {
  encoding: "container" | "json";
  /** Size of the embedded assets in bytes. */
  assetBytes: number;
  containerVersion?: number;
  schemaVersion: number;
  name: string;
  description: string;
  /** Stored credentials present: opening needs a password. */
  protected: boolean;
  counts: { services: number; voices: number; presets: number; assets: number; characterAttributes: number;
    modules: number };
  directorEnabled: boolean;
}

export interface OpenConfigurationOptions {
  /** Unlocks stored credentials. Required when the file has them. */
  password?: string;
}
export interface SaveConfigurationOptions {
  overwrite?: boolean;
  /** Required to replace an older file (M2 JSON, M3 container) in place with the current schema and container. */
  upgrade?: boolean;
}

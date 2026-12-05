// Shared building blocks of the built-in TTS providers: service options, model resolution (profile, then explicit
// configuration), generation settings, request checks and audio response handling. Each provider keeps only its own
// protocol: endpoint paths, field names and response parsing.
import { FrameworkError, isRecord } from "../contracts/index.js";
import type { CapabilitySupport, Json, ModelCapabilities, ReferenceAudioRequirements, TtsRequest,
  VoiceProfile } from "../contracts/index.js";
import { detectFormat, mimeTypes, wavFacts } from "./audio.js";
import { checkKnownKeys, readLimited, rejectStatus } from "./http.js";
import type { HttpServiceConfig } from "./http.js";
import type { ModelProfile, ReferenceRequestFields } from "./models.js";

export const maxAudioBytes = 256 * 1024 * 1024;
export const speechFormats = ["wav", "mp3", "flac", "opus", "aac"] as const;

/** Every generation parameter a built-in provider may accept. Each provider lists the subset its API has. */
export const parameterNames = ["language", "responseFormat", "speed", "stability", "similarityBoost", "style"] as const;
export type ParameterName = (typeof parameterNames)[number];

export function invalid(operation: string, message: string) { return new FrameworkError("VALIDATION", operation, message); }
const support = (value: boolean | undefined, fallback: CapabilitySupport): CapabilitySupport =>
  value === undefined ? fallback : value ? "supported" : "unsupported";

/** What a speech protocol can carry, and what is assumed about models without a profile. */
export interface SpeechProtocol {
  /** Implementation ID, used in operation names. */
  id: string;
  /** Generation parameters the API accepts. */
  parameters: readonly ParameterName[];
  /** Parameters assumed for a model without a profile or explicit configuration (default: `parameters`). */
  unknownParameters?: readonly ParameterName[];
  /** Assumptions for a model without a profile. */
  unknown: { native: CapabilitySupport; reference: CapabilitySupport; instructions: CapabilitySupport };
  /** Known model profiles reachable through this protocol. */
  profile(model: string): ModelProfile | undefined;
  /**
   * How reference audio travels: `fields` (an explicit configuration names the request fields), a fixed transport
   * of the API, or `none` (this API cannot carry reference audio; `reference: true` is refused).
   */
  reference: "fields" | "none" | { fixed: ReferenceRequestFields; requirements: ReferenceAudioRequirements };
}

/** Explicit capabilities of one model, declared in the service configuration (`parameters.models[modelId]`). */
export interface ConfiguredModel {
  label?: string;
  native?: boolean;
  reference?: boolean;
  instructions?: boolean;
  languages?: string[];
  parameters?: string[];
  voices?: VoiceProfile[];
  referenceAudio?: ReferenceAudioRequirements & Partial<ReferenceRequestFields>;
}

/** Service options (`service.parameters`) shared by the built-in TTS providers. */
export interface SpeechServiceOptions {
  /** M2: explicit service-wide Voice Prompt support. Absent means not declared. */
  supportsInstructions?: boolean;
  maxInputCharacters?: number;
  /** M3: the service's supported native voices (all models that have native speakers). */
  voices?: VoiceProfile[];
  /** M4: explicit per-model capabilities. */
  models: Record<string, ConfiguredModel>;
}

/** `voices`: the service's supported voices, as names or `{ voice, label?, description?, attributes?, parameters?, promptLanguage? }`. */
export function configuredVoices(op: string, value: Json, protocol: SpeechProtocol): VoiceProfile[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) throw invalid(op, "voices must be a list of 1–64 voices");
  const seen = new Set<string>();
  return value.map((entry) => {
    const item = typeof entry === "string" ? { voice: entry } : entry;
    if (!isRecord(item)) throw invalid(op, "Each voice is a name or { voice, label?, description?, attributes?, parameters?, promptLanguage? }");
    checkKnownKeys(op, "voice field", item, ["voice", "label", "description", "attributes", "parameters", "promptLanguage"]);
    const { voice, label, description, attributes, parameters, promptLanguage } = item;
    if (typeof voice !== "string" || !voice.trim() || voice.length > 256) throw invalid(op, "Each voice needs a non-empty voice identity");
    if (seen.has(voice.toLowerCase())) throw invalid(op, `Voice "${voice}" is listed twice`);
    seen.add(voice.toLowerCase());
    for (const [key, text, max] of [["label", label, 200], ["description", description, 1000]] as const) {
      if (text !== undefined && (typeof text !== "string" || text.length > max)) throw invalid(op, `Voice ${key} must be text`);
    }
    if (attributes !== undefined && (!isRecord(attributes) || Object.values(attributes).some((item) => typeof item !== "string"))) {
      throw invalid(op, "Voice attributes must be text values");
    }
    if (parameters !== undefined && !isRecord(parameters)) throw invalid(op, "Voice parameters must be an object");
    if (parameters !== undefined) speechSettings(protocol, parameters);
    if (promptLanguage !== undefined && promptLanguage !== "zh" && promptLanguage !== "en") throw invalid(op, "promptLanguage must be zh or en");
    return { voice, label: typeof label === "string" && label ? label : voice, description: typeof description === "string" ? description : "",
      attributes: { ...(attributes as Record<string, string> | undefined) }, parameters: { ...(parameters as Record<string, Json> | undefined) },
      promptLanguage: promptLanguage === "en" ? "en" : "zh" };
  });
}

const fieldPattern = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
function configuredModel(op: string, id: string, value: Json, protocol: SpeechProtocol): ConfiguredModel {
  if (!isRecord(value)) throw invalid(op, `models.${id} must be an object`);
  checkKnownKeys(op, `models.${id} field`, value, ["label", "native", "reference", "instructions", "languages", "parameters", "voices", "referenceAudio"]);
  const model: ConfiguredModel = {};
  if (value.label !== undefined) {
    if (typeof value.label !== "string" || value.label.length > 200) throw invalid(op, `models.${id}.label must be text`);
    model.label = value.label;
  }
  for (const key of ["native", "reference", "instructions"] as const) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "boolean") throw invalid(op, `models.${id}.${key} must be true or false`);
    model[key] = value[key] as boolean;
  }
  if (model.reference && protocol.reference === "none") {
    throw invalid(op, `models.${id}.reference: this API (${protocol.id}) cannot carry reference audio`);
  }
  for (const key of ["languages", "parameters"] as const) {
    const list = value[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > 64 || list.some((item) => typeof item !== "string" || !item.trim() || item.length > 64)) {
      throw invalid(op, `models.${id}.${key} must be a list of names`);
    }
    if (key === "parameters" && list.some((item) => !(protocol.parameters as readonly string[]).includes(item as string))) {
      throw invalid(op, `models.${id}.parameters may list only ${protocol.parameters.join(", ")}`);
    }
    model[key] = list as string[];
  }
  if (value.voices !== undefined) model.voices = configuredVoices(op, value.voices, protocol);
  if (value.referenceAudio !== undefined) {
    const ref = value.referenceAudio;
    if (!isRecord(ref)) throw invalid(op, `models.${id}.referenceAudio must be an object`);
    const fields = protocol.reference === "fields" ? ["audioField", "transcriptField"] : [];
    checkKnownKeys(op, `models.${id}.referenceAudio field`, ref, ["formats", "sampleFormat", "sampleRate", "channels", "minSeconds",
      "maxSeconds", "maxBytes", "transcript", ...fields]);
    const formats = ref.formats ?? ["wav"];
    if (!Array.isArray(formats) || formats.length === 0 || formats.some((item) => typeof item !== "string")) {
      throw invalid(op, `models.${id}.referenceAudio.formats must list audio formats`);
    }
    for (const key of ["sampleRate", "channels", "minSeconds", "maxSeconds", "maxBytes"] as const) {
      const item = ref[key];
      if (item !== undefined && (typeof item !== "number" || !Number.isFinite(item) || item <= 0)) {
        throw invalid(op, `models.${id}.referenceAudio.${key} must be a positive number`);
      }
    }
    if (ref.sampleFormat !== undefined && ref.sampleFormat !== "pcm16") throw invalid(op, `models.${id}.referenceAudio.sampleFormat must be pcm16`);
    const transcript = ref.transcript ?? "required";
    if (!["required", "optional", "unsupported"].includes(String(transcript))) {
      throw invalid(op, `models.${id}.referenceAudio.transcript must be required, optional or unsupported`);
    }
    for (const key of ["audioField", "transcriptField"] as const) {
      if (ref[key] !== undefined && (typeof ref[key] !== "string" || !fieldPattern.test(ref[key] as string))) {
        throw invalid(op, `models.${id}.referenceAudio.${key} must be a request field name`);
      }
    }
    model.referenceAudio = { ...(ref as unknown as ReferenceAudioRequirements & Partial<ReferenceRequestFields>),
      formats: formats as string[], transcript: transcript as ReferenceAudioRequirements["transcript"] };
  }
  return model;
}

/** Parse the shared service options; `extra` names provider-specific options the provider checks itself. */
export function speechOptions(protocol: SpeechProtocol, parameters: Record<string, Json>, extra: readonly string[] = []): SpeechServiceOptions {
  const op = `${protocol.id}.config`;
  checkKnownKeys(op, "service parameter", parameters, ["supportsInstructions", "maxInputCharacters", "voices", "models", ...extra]);
  const { supportsInstructions, maxInputCharacters, models } = parameters;
  if (supportsInstructions !== undefined && typeof supportsInstructions !== "boolean") {
    throw invalid(op, "supportsInstructions must be true or false");
  }
  if (maxInputCharacters !== undefined && (typeof maxInputCharacters !== "number" ||
      !Number.isSafeInteger(maxInputCharacters) || maxInputCharacters < 1 || maxInputCharacters > 1_000_000)) {
    throw invalid(op, "maxInputCharacters must be a positive integer");
  }
  if (models !== undefined && (!isRecord(models) || Object.keys(models).length > 32)) {
    throw invalid(op, "models must be an object keyed by model ID (at most 32)");
  }
  return {
    ...(typeof supportsInstructions === "boolean" && { supportsInstructions }),
    ...(typeof maxInputCharacters === "number" && { maxInputCharacters }),
    ...(parameters.voices !== undefined && { voices: configuredVoices(op, parameters.voices, protocol) }),
    models: Object.fromEntries(Object.entries((models ?? {}) as Record<string, Json>)
      .map(([id, value]) => [id.toLowerCase(), configuredModel(op, id, value, protocol)])),
  };
}

export interface ResolvedModel { capabilities: ModelCapabilities; profile?: ModelProfile; referenceRequest?: ReferenceRequestFields }

/** Capabilities of `model` on this service: known profile, then service-wide and per-model explicit configuration. */
export function resolveModel(protocol: SpeechProtocol, options: SpeechServiceOptions, model: string): ResolvedModel {
  const profile = protocol.profile(model);
  const configured = options.models[model.toLowerCase()];
  const sources: ModelCapabilities["sources"] = [];
  if (profile) sources.push("profile");
  if (configured || options.supportsInstructions !== undefined || options.voices) sources.push("configured");
  const native = support(configured?.native, profile?.native ?? protocol.unknown.native);
  const reference = protocol.reference === "none" ? "unsupported"
    : support(configured?.reference, profile?.reference ?? protocol.unknown.reference);
  const instructions = support(configured?.instructions ?? options.supportsInstructions, profile?.instructions ?? protocol.unknown.instructions);
  const voices = native === "unsupported" ? undefined : configured?.voices ?? options.voices ?? profile?.voices;
  const languages = configured?.languages ?? profile?.languages;
  const parameters = configured?.parameters ?? profile?.parameters ?? protocol.unknownParameters;
  let referenceAudio: ReferenceAudioRequirements | undefined;
  let referenceRequest: ReferenceRequestFields | undefined;
  if (reference === "supported") {
    const fixed = typeof protocol.reference === "object" ? protocol.reference : undefined;
    const declared = configured?.referenceAudio;
    if (declared) {
      const { audioField, transcriptField, ...requirements } = declared;
      referenceAudio = requirements;
      const fields = audioField ? { audioField, transcriptField: transcriptField ?? "" } : profile?.referenceRequest ?? fixed?.fixed;
      if (fields) referenceRequest = fields;
    } else {
      const requirements = profile?.referenceAudio ?? fixed?.requirements;
      if (requirements) referenceAudio = requirements;
      const fields = profile?.referenceRequest ?? fixed?.fixed;
      if (fields) referenceRequest = fields;
    }
  }
  const capabilities: ModelCapabilities = {
    model, sources,
    ...(profile && { profile: profile.id, description: profile.description }),
    ...((configured?.label ?? profile?.label) && { label: configured?.label ?? profile!.label }),
    voiceSources: { native, reference }, instructions,
    ...(languages && { languages: [...languages] }),
    ...(!configured?.languages && profile?.speakerLanguages && { speakerLanguages: profile.speakerLanguages }),
    ...(parameters && { parameters: [...parameters] }),
    ...(referenceAudio && { referenceAudio: { ...referenceAudio, formats: [...referenceAudio.formats] } }),
    ...(voices && { voices: voices.map((voice) => ({ ...voice, attributes: { ...voice.attributes }, parameters: { ...voice.parameters } })) }),
  };
  return { capabilities, ...(profile && { profile }), ...(referenceRequest && { referenceRequest }) };
}

/** Normalized generation settings (`preset.parameters`). Each provider maps them to its own request fields. */
export interface SpeechSettings {
  format: (typeof speechFormats)[number];
  language?: string;
  speed?: number;
  stability?: number;
  similarityBoost?: number;
  style?: number;
}

/** Check generation settings against the protocol and (when known) the model's accepted parameters and languages. */
export function speechSettings(protocol: SpeechProtocol, settings: Readonly<Record<string, unknown>>,
  capabilities?: ModelCapabilities): SpeechSettings {
  const op = `${protocol.id}.settings`;
  checkKnownKeys(op, "generation parameter", settings, capabilities?.parameters ?? [...protocol.parameters]);
  const { language, responseFormat, speed } = settings;
  if (language !== undefined && (typeof language !== "string" || !language.trim() || language.length > 64)) {
    throw invalid(op, "language must be a short non-empty string, for example Chinese or English");
  }
  if (typeof language === "string" && capabilities?.languages &&
      !capabilities.languages.some((item) => item.toLowerCase() === language.trim().toLowerCase())) {
    throw invalid(op, `language "${language}" is not supported by ${capabilities.label ?? capabilities.model}. Supported: ${capabilities.languages.join(", ")}`);
  }
  if (responseFormat !== undefined && !speechFormats.includes(responseFormat as never)) {
    throw invalid(op, `responseFormat must be one of ${speechFormats.join(", ")}`);
  }
  if (speed !== undefined && (typeof speed !== "number" || !Number.isFinite(speed) || speed < 0.25 || speed > 4)) {
    throw invalid(op, "speed must be a number between 0.25 and 4");
  }
  const unit: Partial<Record<"stability" | "similarityBoost" | "style", number>> = {};
  for (const key of ["stability", "similarityBoost", "style"] as const) {
    const value = settings[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) throw invalid(op, `${key} must be a number between 0 and 1`);
    unit[key] = value;
  }
  return {
    format: (responseFormat ?? "wav") as (typeof speechFormats)[number],
    ...(typeof language === "string" && { language }),
    ...(typeof speed === "number" && { speed }),
    ...unit,
  };
}

/** Static request check shared by validation, readiness and synthesis. */
export function checkSpeechRequest(protocol: SpeechProtocol, request: Omit<TtsRequest, "text">, options: SpeechServiceOptions) {
  const op = `${protocol.id}.settings`;
  if (typeof request.model !== "string" || !request.model.trim()) {
    throw invalid(op, "A model is required. Set it on the voice or as the service default model");
  }
  const resolved = resolveModel(protocol, options, request.model);
  const { capabilities } = resolved;
  const name = capabilities.label ?? request.model;
  if (request.reference) {
    if (capabilities.voiceSources.reference !== "supported" || !resolved.referenceRequest) {
      throw new FrameworkError("CAPABILITY", op, protocol.reference === "none"
        ? `${name} cannot use reference voices through this service API (${protocol.id})`
        : capabilities.voiceSources.reference === "unsupported"
          ? `${name} does not support reference voices`
          : `Reference voice support of model "${request.model}" is unknown. Declare it in the service option models["${request.model}"] (reference, referenceAudio${protocol.reference === "fields" ? " with its request fields" : ""})`);
    }
    if (request.voice) throw invalid(op, "A reference voice request cannot also name a speaker");
    if (capabilities.referenceAudio?.transcript === "required" && !request.reference.transcript.trim()) {
      throw invalid(op, `${name} needs the exact transcript of the reference audio`);
    }
  } else {
    if (capabilities.voiceSources.native === "unsupported") {
      throw new FrameworkError("CAPABILITY", op, `${name} has no built-in speakers; it needs a reference voice`);
    }
    if (typeof request.voice !== "string" || !request.voice.trim()) throw invalid(op, "A voice identity is required");
    if (capabilities.voices && !capabilities.voices.some((voice) => voice.voice.toLowerCase() === request.voice!.trim().toLowerCase())) {
      throw invalid(op, `Speaker "${request.voice}" is not a voice of ${name}. Known speakers: ${capabilities.voices.map((voice) => voice.voice).join(", ")}`);
    }
  }
  if (request.instructions && capabilities.instructions === "unsupported") {
    throw new FrameworkError("CAPABILITY", op, options.supportsInstructions === false
      ? "This service is configured without Voice Prompt (instructions) support. Clear the prompt or enable supportsInstructions"
      : `${name} does not accept a Voice Prompt (instructions). Clear the prompt`);
  }
  return { settings: speechSettings(protocol, request.settings, capabilities), resolved };
}

/** Text checks shared by every synthesize call. */
export function checkText(operation: string, text: unknown, options: SpeechServiceOptions) {
  if (typeof text !== "string" || !text.trim()) throw invalid(operation, "Text is required");
  const length = [...text].length;
  if (options.maxInputCharacters && length > options.maxInputCharacters) {
    throw invalid(operation, `Text has ${length} characters; this service accepts at most ${options.maxInputCharacters}`);
  }
}

export function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/**
 * Failure while reading a response body that already started: the service was reached, so a broken connection is
 * an incomplete answer (`PROVIDER`), not an unreachable service. Cancellation, timeout and close keep their codes.
 */
export function interrupted(operation: string, fail: (cause: unknown) => FrameworkError) {
  return (cause: unknown) => {
    const failure = fail(cause);
    return failure.code === "UNAVAILABLE"
      ? new FrameworkError("PROVIDER", operation, "The audio response was interrupted before it was complete; nothing playable was kept", { cause })
      : failure;
  };
}

/**
 * Read an audio response and check it is the requested container. `empty` explains an empty body (some servers
 * report generation failures after they have already answered 200).
 */
export async function readSpeech(operation: string, response: Response, service: HttpServiceConfig,
  fail: (cause: unknown) => FrameworkError, format: SpeechSettings["format"], empty = "The service returned empty audio") {
  if (!response.ok) await rejectStatus(operation, "Speech generation failed", response, service.secret);
  const contentType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (contentType && !contentType.startsWith("audio/") && contentType !== "application/octet-stream") {
    await response.body?.cancel().catch(() => {});
    throw new FrameworkError("PROVIDER", operation,
      `The service answered with ${contentType} instead of audio; nothing playable was returned`);
  }
  const bytes = await readLimited(response, maxAudioBytes, interrupted(operation, fail));
  if (!bytes) throw new FrameworkError("PROVIDER", operation, "Audio response is too large");
  if (bytes.length === 0) throw new FrameworkError("PROVIDER", operation, empty);
  const detected = detectFormat(bytes);
  if (detected !== format) {
    throw new FrameworkError("PROVIDER", operation, detected
      ? `Requested ${format} audio but the service returned ${detected}`
      : `The response is not valid ${format} audio`);
  }
  const audio = format === "wav" ? wavFacts(bytes) : undefined;
  if (format === "wav" && !audio) {
    throw new FrameworkError("PROVIDER", operation, "The service returned a WAV file without playable audio data");
  }
  return { bytes, format, mimeType: mimeTypes[format]!, ...(audio && { audio }) };
}

/** Common language names and their ISO 639-1 codes, for APIs that take codes. Codes are accepted as given. */
export const isoLanguages: Readonly<Record<string, string>> = Object.freeze({
  chinese: "zh", mandarin: "zh", english: "en", japanese: "ja", korean: "ko", german: "de", french: "fr", russian: "ru",
  portuguese: "pt", spanish: "es", italian: "it", hindi: "hi", arabic: "ar", dutch: "nl", polish: "pl", turkish: "tr",
});

/** The ISO 639-1 code of a language name or code, or undefined. */
export function isoLanguage(language: string): string | undefined {
  const value = language.trim().toLowerCase();
  return /^[a-z]{2}$/.test(value) ? value : isoLanguages[value];
}

// One resolution path for every speech scenario (saved preset, saved Voice Identity, unsaved draft): service →
// effective model → model capabilities → voice source → Voice Prompt and parameters → provider request. The same
// reasons feed validation, readiness checks and generation, so they can never disagree.
import { createHash } from "node:crypto";
import { FrameworkError, copyJson } from "../../contracts/index.js";
import type { ConfigurationDocument, EffectiveSpeechSettings, Json, ModelCapabilities, ReadinessIssue, SpeechCheckOptions,
  ReferenceAudioRequirements, ServiceDefinition, ServiceDiscovery, TtsRequest, VoiceDiscovery, VoiceIdentity } from "../../contracts/index.js";
import { validateWav } from "../audio/prepare.js";
import { wavInfo, wavLayout } from "../audio/wav.js";
import type { ConfigurationHost } from "./validation.js";
import { providerConfig, reason } from "./validation.js";

/** A voice to resolve: a saved identity's fields, or an unsaved draft. */
export interface VoiceSpec {
  serviceId: string;
  model?: string;
  source: { type: "native"; speaker: string } |
    { type: "reference"; assetId?: string; audio?: Uint8Array; transcript: string };
}
export interface Use { prompt: string; parameters: { [key: string]: Json } }

export interface ResolveContext {
  document: ConfigurationDocument;
  host: ConfigurationHost;
  /** Asset contents by SHA-256. */
  assets: ReadonlyMap<string, Uint8Array>;
  /** Reference audio validation results, keyed by content digest and requirements. */
  cache: Map<string, ReadinessIssue[]>;
}

export interface Resolution {
  issues: ReadinessIssue[];
  service?: ServiceDefinition;
  capabilities?: ModelCapabilities;
  model: string;
  /** Present when the voice could be resolved far enough to build a request. */
  request?: Omit<TtsRequest, "text">;
  reference?: { bytes: Uint8Array; sha256: string; durationSeconds: number; transcript: string; assetId?: string };
}

const issue = (code: string, kind: ReadinessIssue["kind"], field: string, message: string): ReadinessIssue => ({ code, kind, field, message });

/** Capabilities of a model on a service: the implementation's static knowledge, or honest unknowns. */
export function capabilitiesOf(host: ConfigurationHost, service: ServiceDefinition, model: string): ModelCapabilities | undefined {
  const registration = host.registration("tts", service.implementation);
  if (!registration) return undefined;
  const config = providerConfig(service);
  try { registration.validateConfig(config); } catch { return undefined; }
  if (registration.modelCapabilities) {
    try {
      const known = registration.modelCapabilities(config, model);
      if (known) return copyJson(known) as unknown as ModelCapabilities;
    } catch { /* fall through to unknown */ }
  }
  let voices: ModelCapabilities["voices"];
  try {
    const catalog = registration.voiceCatalog?.(config);
    if (catalog && catalog.model === model) voices = copyJson(catalog.voices) as unknown as ModelCapabilities["voices"];
  } catch { /* unknown */ }
  // The TTS contract selects a native speaker by `voice`. Nothing else is known about this implementation's models.
  return { model, sources: [], voiceSources: { native: "supported", reference: "unknown" }, instructions: "unknown",
    ...(voices && { voices }) };
}

function referenceIssues(context: ResolveContext, bytes: Uint8Array, sha256: string, requirements: ReferenceAudioRequirements | undefined):
  ReadinessIssue[] {
  const key = `${sha256}|${JSON.stringify(requirements ?? null)}`;
  let found = context.cache.get(key);
  if (!found) {
    const check = validateWav(bytes, requirements);
    found = check.issues.map((item) => issue(`reference.${item.code}`, "invalid", "reference.audio",
      `Reference audio: ${item.message}`));
    if (context.cache.size > 512) context.cache.clear();
    context.cache.set(key, found);
  }
  return found;
}

export const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Resolve a voice and its use. Never throws for configuration problems; they are returned as reasons. */
export function resolveVoice(context: ResolveContext, spec: VoiceSpec, use: Use): Resolution {
  const { document, host } = context;
  const issues: ReadinessIssue[] = [];
  const service = document.services.find((item) => item.id === spec.serviceId);
  if (!service) {
    issues.push(issue("service.missing", "missing", "service", `Service "${spec.serviceId}" does not exist`));
    return { issues, model: spec.model ?? "" };
  }
  if (service.kind !== "tts") {
    issues.push(issue("service.kind", "invalid", "service", `"${service.id}" is not a TTS service`));
    return { issues, service, model: spec.model ?? "" };
  }
  const registration = host.registration("tts", service.implementation);
  if (!registration) {
    issues.push(issue("implementation.unavailable", "missing", "service",
      `TTS implementation "${service.implementation}" used by service "${service.id}" is not available in this Library context`));
    return { issues, service, model: spec.model ?? service.model ?? "" };
  }
  const config = providerConfig(service);
  try { registration.validateConfig(config); } catch (cause) {
    issues.push(issue("service.invalid", "invalid", "service", `Service "${service.id}": ${reason(cause)}`));
    return { issues, service, model: spec.model ?? service.model ?? "" };
  }
  const model = spec.model ?? service.model ?? "";
  if (!model) {
    issues.push(issue("model.missing", "missing", "model", `A model is required: set one on the voice or a default model on service "${service.id}"`));
    return { issues, service, model };
  }
  const capabilities = capabilitiesOf(host, service, model)!;
  const name = capabilities.label ?? model;
  const source = spec.source;
  let reference: Resolution["reference"];
  if (source.type === "native") {
    const native = capabilities.voiceSources.native;
    if (native !== "supported") {
      issues.push(issue(`voice.native.${native}`, native, "voice", native === "unsupported"
        ? `${name} has no built-in speakers; use a reference voice`
        : `Whether ${name} has built-in speakers is unknown. Declare it in the service configuration.`));
    } else if (!source.speaker.trim()) {
      issues.push(issue("speaker.missing", "missing", "speaker", "Choose or enter a speaker"));
    } else if (capabilities.voices && !capabilities.voices.some((voice) => voice.voice.toLowerCase() === source.speaker.trim().toLowerCase())) {
      issues.push(issue("speaker.unknown", "invalid", "speaker",
        `Speaker "${source.speaker}" is not a voice of ${name}. Known speakers: ${capabilities.voices.map((voice) => voice.voice).join(", ")}`));
    }
  } else {
    const support = capabilities.voiceSources.reference;
    if (support !== "supported") {
      issues.push(issue(`voice.reference.${support}`, support, "voice", support === "unsupported"
        ? `${name} does not support reference voices; choose a model that clones from reference audio`
        : `Whether ${name} supports reference voices is unknown. Declare it in the service configuration (models["${model}"].reference).`));
    }
    const requirements = capabilities.referenceAudio;
    let bytes = source.audio;
    let sha256: string | undefined;
    if (!bytes && source.assetId !== undefined) {
      const asset = document.assets.find((item) => item.id === source.assetId);
      if (!asset) issues.push(issue("reference.asset.missing", "missing", "reference.audio", `Reference audio "${source.assetId}" is not in this project`));
      else {
        bytes = context.assets.get(asset.sha256);
        sha256 = asset.sha256;
        if (!bytes) issues.push(issue("reference.asset.content", "missing", "reference.audio", `The content of reference audio "${asset.id}" is missing`));
      }
    } else if (!bytes) {
      issues.push(issue("reference.audio.missing", "missing", "reference.audio", "Add reference audio"));
    }
    if (bytes) {
      sha256 ??= sha256Of(bytes);
      if (support === "supported") issues.push(...referenceIssues(context, bytes, sha256, requirements));
      const layout = wavLayout(bytes);
      const duration = layout ? wavInfo(bytes, layout).durationSeconds ?? 0 : 0;
      reference = { bytes, sha256, durationSeconds: duration, transcript: source.transcript,
        ...(source.assetId !== undefined && { assetId: source.assetId }) };
    }
    const transcriptNeed = requirements?.transcript ?? (support === "supported" ? "optional" : undefined);
    if (transcriptNeed === "required" && !source.transcript.trim()) {
      issues.push(issue("reference.transcript.missing", "missing", "reference.transcript",
        `${name} needs the exact transcript of the reference audio`));
    } else if (transcriptNeed === "unsupported" && source.transcript.trim()) {
      issues.push(issue("reference.transcript.unsupported", "unsupported", "reference.transcript", `${name} does not use a reference transcript; clear it`));
    }
  }
  if (use.prompt.trim() && capabilities.instructions === "unsupported") {
    issues.push(issue("instructions.unsupported", "unsupported", "prompt", `${name} does not accept a Voice Prompt (instructions); clear it`));
  }
  if (capabilities.parameters) {
    for (const key of Object.keys(use.parameters)) {
      if (!capabilities.parameters.includes(key)) {
        issues.push(issue("parameter.unsupported", "unsupported", `parameters/${key}`,
          `Unsupported generation parameter "${key}" for ${name}. Supported: ${capabilities.parameters.join(", ") || "none"}`));
      }
    }
  }
  const request: Omit<TtsRequest, "text"> = {
    model, settings: use.parameters,
    ...(source.type === "native" ? { voice: source.speaker.trim() }
      : reference ? { reference: { audio: reference.bytes, format: "wav", transcript: source.transcript } } : {}),
    ...(use.prompt && { instructions: use.prompt }),
  };
  // Provider-specific static checks, only when the Core found nothing (its reasons are clearer and not repeated).
  if (!issues.length && registration.validateSettings) {
    try { registration.validateSettings(request, config); } catch (cause) {
      const unsupported = cause instanceof FrameworkError && cause.code === "CAPABILITY";
      issues.push(issue(unsupported ? "settings.unsupported" : "settings.invalid", unsupported ? "unsupported" : "invalid",
        /instruction|voice prompt/i.test(reason(cause)) ? "prompt" : "parameters", reason(cause)));
    }
  }
  return { issues, service, capabilities, model, request, ...(reference && { reference }) };
}

/** The settings a resolution would send, for display and results. */
export function effectiveSettings(resolution: Resolution, spec: VoiceSpec, use: Use,
  ids: { presetId?: string; voiceId?: string }): EffectiveSpeechSettings | undefined {
  if (!resolution.service) return undefined;
  return {
    ...(ids.presetId !== undefined && { presetId: ids.presetId }), ...(ids.voiceId !== undefined && { voiceId: ids.voiceId }),
    serviceId: resolution.service.id, implementation: resolution.service.implementation, model: resolution.model,
    source: spec.source.type, voice: spec.source.type === "native" ? spec.source.speaker.trim() : "",
    ...(resolution.reference && { reference: { ...(resolution.reference.assetId !== undefined && { assetId: resolution.reference.assetId }),
      sha256: resolution.reference.sha256, durationSeconds: resolution.reference.durationSeconds, transcript: resolution.reference.transcript } }),
    instructions: use.prompt, parameters: copyJson(use.parameters) as { [key: string]: Json },
  };
}

export const specOf = (voice: VoiceIdentity): VoiceSpec => ({ serviceId: voice.serviceId, ...(voice.model !== undefined && { model: voice.model }),
  source: voice.source.type === "native" ? { type: "native", speaker: voice.source.speaker }
    : { type: "reference", assetId: voice.source.assetId, transcript: voice.source.transcript } });

/**
 * Readiness issues established by discovery evidence (never by the absence of evidence): the service listed its
 * models and the resolved model was not among them, or it listed the model's voices and the speaker was not among them.
 */
export function evidenceIssues(settings: EffectiveSpeechSettings, evidence: NonNullable<SpeechCheckOptions["evidence"]>): ReadinessIssue[] {
  const issues: ReadinessIssue[] = [];
  const services: readonly ServiceDiscovery[] = Array.isArray(evidence.services) ? evidence.services : [];
  const voices: readonly VoiceDiscovery[] = Array.isArray(evidence.voices) ? evidence.voices : [];
  const listing = services.find((item) => item?.serviceId === settings.serviceId && item.reachable === true && item.listing === true &&
    Array.isArray(item.models));
  if (listing && !listing.models.some((item) => item.listed && item.model === settings.model)) {
    const listed = listing.models.filter((item) => item.listed).map((item) => item.model);
    issues.push({ code: "model.unlisted", kind: "invalid", field: "model", message: `Service "${settings.serviceId}" does not list ` +
      `"${settings.model}" (listed: ${listed.slice(0, 10).join(", ") || "none"}). Choose a listed model, or make this one available on the service.` });
  }
  if (settings.source === "native" && settings.voice) {
    const catalog = voices.find((item) => item?.serviceId === settings.serviceId && item.model === settings.model &&
      item.source === "remote" && item.reachable === true && Array.isArray(item.voices));
    const speaker = settings.voice.toLowerCase();
    if (catalog && !catalog.voices.some((item) => item.voice.toLowerCase() === speaker)) {
      issues.push({ code: "speaker.unlisted", kind: "invalid", field: "speaker", message: `"${settings.voice}" is not among the ` +
        `${catalog.voices.length} voices service "${settings.serviceId}" lists for "${settings.model}". Choose a listed speaker.` });
    }
  }
  return issues;
}

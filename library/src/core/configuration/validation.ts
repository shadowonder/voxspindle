// Reference, implementation, module and Director validation against the owning Library context.
import type { SpeechRuntime } from "../speech/runtime.js";
import { FrameworkError, copyJson, directorModuleSlots, moduleSlots } from "../../contracts/index.js";
import type { AudioDecoderStrategy, ConfigurationDocument, Engine, Json, ModuleSlot, ReadinessIssue,
  ServiceDefinition, TechnicalSegmentationStrategy, ValidationIssue, VoiceIdentity, VoicePreset } from "../../contracts/index.js";
import { Issues } from "./document.js";
import { resolveVoice, specOf } from "./speech.js";

/**
 * What a configuration needs from its owning Library context. `runtime` (M6) carries the context's audio decoder and
 * optional technical segmentation behavior for module execution.
 */
export type ConfigurationHost = Pick<Engine, "registration" | "openTransient" | "phase" | "modules" | "detectService"> & {
  runtime?: { audioDecoder(): AudioDecoderStrategy; splitter?: TechnicalSegmentationStrategy };
  /** The context's speech runtime (038): scheduling, in-flight sharing and statistics. */
  speech?: SpeechRuntime;
};

/**
 * The implementation a module slot uses when the configuration does not bind one (M10): the built-in pipeline. Selecting
 * an LLM service and enabling Director is enough for a complete Director; an explicit binding always wins.
 */
export const defaultImplementations: Readonly<Record<ModuleSlot, string>> = Object.freeze({
  semanticSegmentation: "llm-segmentation", characterAnalysis: "llm-character-analysis", voiceSelection: "attribute-matching",
  speechDirection: "llm-speech-direction", technicalSegmentation: "sentence-chunking", audioProcessing: "wav-concatenation",
});

/** Message for a module binding that still names a retired Prompt Template (M10). */
export const retiredPromptMessage = (slot: string, id: string) => `Module "${slot}" uses the retired Prompt Template "${id}". ` +
  "Prompt Templates are no longer run; remove the retired templates to use the built-in prompt (this changes that module's prompt)";

export function providerConfig(service: ServiceDefinition): Json {
  return copyJson({
    ...(service.endpoint !== undefined && { endpoint: service.endpoint }),
    ...(service.model !== undefined && { model: service.model }),
    authentication: service.authentication,
    ...(service.timeoutMs !== undefined && { timeoutMs: service.timeoutMs }),
    parameters: service.parameters,
  });
}

/** The use part of a preset: what it adds to its voice. */
export const useOf = (preset: Pick<VoicePreset, "prompt" | "parameters">) => ({ prompt: preset.prompt, parameters: preset.parameters });
export type { VoiceIdentity };

export const reason = (cause: unknown) => cause instanceof Error && cause.message ? cause.message : "rejected by its implementation";
export const isDirectorSlot = (slot: string): boolean => (directorModuleSlots as readonly string[]).includes(slot);

/**
 * Issues that describe an incomplete configuration rather than a broken one. They are reported while Director is
 * enabled, but never block an edit, so a configuration can be completed in any order.
 */
export const completenessCodes: ReadonlySet<string> = new Set(["director.service.required", "director.model.required",
  "module.service.required", "module.prompt.required", "reference.transcript.missing", "voice.reference.unknown",
  "voice.native.unknown"]);

export interface ValidationMode {
  /**
   * `report` gives the user-facing view: Director-specific rules apply only while Director is enabled.
   * `guard` is used to protect edits: references are always checked as if Director were enabled, so even a
   * disabled Director's bindings cannot be broken, and completeness is ignored.
   */
  mode: "report" | "guard";
  storedCredentials: ReadonlySet<string>;
  /** Asset contents by SHA-256 (M4). */
  assets: ReadonlyMap<string, Uint8Array>;
  /** Reference audio check results, reused across validations. */
  cache: Map<string, ReadinessIssue[]>;
}

/** Readiness reasons that belong to the service entry itself, reported there once. */
const serviceLevel = new Set(["implementation.unavailable", "service.invalid"]);

export function referenceIssues(document: ConfigurationDocument, host: ConfigurationHost, options: ValidationMode): ValidationIssue[] {
  const issues = new Issues();
  const report = options.mode === "report";
  const directorActive = !report || document.director.enabled;
  const usable = new Set<string>();
  const services = new Map(document.services.map((service) => [service.id, service]));

  for (const service of document.services) {
    const path = `services/${service.id}`;
    const auth = service.authentication;
    if (auth.mode !== "none" && auth.credentialRef.startsWith("stored:") &&
        !options.storedCredentials.has(auth.credentialRef.slice(7))) {
      issues.error(`${path}/authentication/credentialRef`, "credential.missing",
        `Service "${service.id}": the stored credential "${auth.credentialRef.slice(7)}" is not in this project`);
    }
    const registration = host.registration(service.kind, service.implementation);
    if (!registration) {
      issues.error(`${path}/implementation`, "implementation.unavailable",
        `Service "${service.id}": implementation "${service.implementation}" is not available for ${service.kind} services`);
      continue;
    }
    try {
      registration.validateConfig(providerConfig(service));
      usable.add(service.id);
    } catch (cause) {
      issues.error(path, "service.invalid", `Service "${service.id}": ${reason(cause)}`);
    }
  }
  if (report) {
    const used = new Set(document.services.flatMap((service) => service.authentication.mode !== "none" &&
      service.authentication.credentialRef.startsWith("stored:") ? [service.authentication.credentialRef.slice(7)] : []));
    for (const name of options.storedCredentials) {
      if (!used.has(name)) issues.warning(`credentials/${name}`, "credential.unused", `Stored credential "${name}" is not used by any service`);
    }
  }

  // M4: Voice Identities, presets and assets. Readiness reasons come from the same resolution speech uses.
  const context = { document, host, assets: options.assets, cache: options.cache };
  const at: Record<string, string> = { voice: "source", service: "serviceId", speaker: "source/speaker", "reference.audio": "source/assetId",
    "reference.transcript": "source/transcript" };
  const add = (path: string, item: ReadinessIssue) => {
    if (serviceLevel.has(item.code) || (!report && completenessCodes.has(item.code))) return;
    issues.error(`${path}/${at[item.field] ?? item.field}`, item.code, item.message);
  };
  const voices = new Map(document.voices.map((voice) => [voice.id, voice]));
  for (const voice of document.voices) {
    const resolution = resolveVoice(context, specOf(voice), { prompt: "", parameters: {} });
    for (const item of resolution.issues) {
      add(`voices/${voice.id}`, { ...item, message: `Voice "${voice.id}": ${item.message}` });
    }
  }
  for (const preset of document.presets) {
    const path = `presets/${preset.id}`;
    const voice = voices.get(preset.voiceId);
    if (!voice) {
      issues.error(`${path}/voiceId`, "preset.voice.missing", `Preset "${preset.id}": voice "${preset.voiceId}" does not exist`);
      continue;
    }
    const resolution = resolveVoice(context, specOf(voice), useOf(preset));
    // Only what the preset adds (prompt, parameters) is reported here; the voice's own problems are reported on it.
    for (const item of resolution.issues) {
      if (item.field === "prompt" || item.field.startsWith("parameters")) {
        add(path, { ...item, code: item.field === "prompt" ? "preset.capability" : item.code === "parameter.unsupported" ? item.code : "preset.settings",
          message: `Preset "${preset.id}": ${item.message}` });
      }
    }
  }
  const used = new Set(document.voices.flatMap((voice) => voice.source.type === "reference" ? [voice.source.assetId] : []));
  for (const asset of document.assets) {
    if (!options.assets.has(asset.sha256)) {
      issues.error(`assets/${asset.id}`, "asset.content.missing", `Asset "${asset.id}": its content is missing`);
    } else if (report && !used.has(asset.id)) {
      issues.warning(`assets/${asset.id}`, "asset.unused", `Asset "${asset.id}" is not used by any voice`);
    }
  }

  const defaultTts = document.defaults.ttsServiceId;
  if (defaultTts !== undefined && services.get(defaultTts)?.kind !== "tts") {
    issues.error("defaults/ttsServiceId", "defaults.service", `The default TTS service "${defaultTts}" is not a TTS service in this project`);
  }

  if (report && document.prompts?.length) {
    issues.warning("prompts", "prompts.retired", `${document.prompts.length} saved Prompt Template(s) are retired and no longer used. ` +
      "They stay in the file unchanged until you remove them.");
  }

  // A Director reference problem is an error while Director is evaluated; while it is disabled the user still
  // sees it, as a warning, and nothing about it blocks direct speech.
  const directorProblem = (path: string, code: string, message: string) => directorActive
    ? issues.error(path, code, message) : issues.warning(path, code, `${message} (Director is disabled)`);
  const isLlm = (id: string | undefined) => id !== undefined && services.get(id)?.kind === "llm";

  const director = document.director;
  if (director.serviceId !== undefined && !isLlm(director.serviceId)) {
    directorProblem("director/serviceId", "director.service.missing",
      `Director service "${director.serviceId}" is not an LLM service in this project`);
  }
  if (report && directorActive) {
    if (director.serviceId === undefined) {
      issues.error("director/serviceId", "director.service.required", "Director is enabled but has no LLM service");
    } else if (isLlm(director.serviceId) && !director.model && !services.get(director.serviceId)!.model) {
      issues.error("director/model", "director.model.required",
        `Director has no model: set one, or a default model on service "${director.serviceId}"`);
    }
  }

  for (const slot of moduleSlots) {
    const binding = document.modules[slot];
    const director = isDirectorSlot(slot);
    // An unbound slot uses its built-in default (M10), checked when it runs.
    if (!binding) continue;
    const path = `modules/${slot}`;
    const problem = (at: string, code: string, message: string) => director ? directorProblem(at, code, message)
      : issues.error(at, code, message);
    if (binding.serviceId !== undefined && !isLlm(binding.serviceId)) {
      problem(`${path}/serviceId`, "module.service.missing", `Module "${slot}": service "${binding.serviceId}" is not an LLM service in this project`);
    }
    if (binding.promptId !== undefined) problem(`${path}/promptId`, "module.prompt.retired", retiredPromptMessage(slot, binding.promptId));
    if (director && !directorActive) continue;
    const registration = host.modules.find(slot as ModuleSlot, binding.implementation);
    if (!registration) {
      issues.error(`${path}/implementation`, "module.implementation.unavailable",
        `Module "${slot}": implementation "${binding.implementation}" is not available in this Library context`);
      continue;
    }
    if (registration.version !== binding.version) {
      issues.warning(`${path}/version`, "module.version",
        `Module "${slot}": configured for ${binding.implementation} version ${binding.version}, available version is ${registration.version}`);
    }
    try { registration.validateParameters?.(copyJson(binding.parameters)); } catch (cause) {
      issues.error(`${path}/parameters`, "module.parameters", `Module "${slot}": ${reason(cause)}`);
    }
    const service = registration.service ?? "none";
    const promptNeed = registration.prompt ?? "none";
    if (service === "none" && binding.serviceId !== undefined) {
      issues.error(`${path}/serviceId`, "module.service.unsupported", `Module "${slot}": ${binding.implementation} does not use an LLM service`);
    }
    if (report && service === "required" && binding.serviceId === undefined && (!director || document.director.serviceId === undefined)) {
      issues.error(`${path}/serviceId`, "module.service.required", `Module "${slot}": ${binding.implementation} needs an LLM service`);
    }
    if (report && promptNeed === "required" && !registration.defaultPrompt) {
      issues.error(`${path}/implementation`, "module.prompt.required", `Module "${slot}": ${binding.implementation} declares no built-in prompt`);
    }
  }
  return issues.list;
}

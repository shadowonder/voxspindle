// Voice facts for Director (M6): candidates, language compatibility and the synthesis fingerprint used for stale-plan
// detection and the speech cache. Facts come only from the configuration (voice attributes, model capabilities);
// nothing provider-specific is decided here.
import { createHash } from "node:crypto";
import { languageCode, languageCodes } from "../../contracts/index.js";
import type { Character, EffectiveSpeechSettings, VoiceAssignment, VoiceCandidate, VoiceIdentity } from "../../contracts/index.js";
import { internalsOf } from "../configuration/project.js";
import type { ProjectConfiguration } from "../configuration/project.js";

export interface LanguageFacts {
  /** Languages the voice itself is described as speaking (voice or catalog attributes `languages`/`language`). */
  own: string[];
  /** The speaker's native language (`nativeLanguage`). */
  native: string[];
  /** Languages the model accepts. */
  model: string[];
  scope?: "all" | "own";
  label: string;
}
export interface LanguageFit { status: "compatible" | "incompatible" | "unknown"; reason: string }

const names: Record<string, string> = { zh: "Chinese", en: "English", ja: "Japanese", ko: "Korean", es: "Spanish", fr: "French",
  hi: "Hindi", it: "Italian", pt: "Portuguese", de: "German", ru: "Russian" };
export const languageName = (code: string) => names[code] ?? code;

export function languageFacts(configuration: ProjectConfiguration, voice: VoiceIdentity): LanguageFacts {
  let capabilities;
  try { capabilities = configuration.services.capabilities(voice.serviceId, voice.model !== undefined ? { model: voice.model } : {}); } catch { /* unknown */ }
  const speaker = voice.source.type === "native" ? voice.source.speaker.toLowerCase() : undefined;
  const catalog = speaker ? capabilities?.voices?.find((item) => item.voice.toLowerCase() === speaker)?.attributes : undefined;
  const own = languageCodes(voice.attributes.languages ?? voice.attributes.language ?? catalog?.languages ?? catalog?.language);
  const native = languageCodes(voice.attributes.nativeLanguage ?? catalog?.nativeLanguage);
  const model = [...new Set((capabilities?.languages ?? []).map(languageCode).filter((code): code is string => !!code))];
  return { own, native, model, ...(capabilities?.speakerLanguages && { scope: capabilities.speakerLanguages }),
    label: capabilities?.label ?? capabilities?.model ?? voice.model ?? voice.serviceId };
}

/** Languages a voice is known to speak (for candidates and prompts). */
export function knownLanguages(facts: LanguageFacts): string[] {
  if (facts.own.length) return facts.own;
  if (facts.scope === "all" && facts.model.length) return facts.model;
  return facts.native;
}

/**
 * Whether a voice can speak a language. `incompatible` only from established facts: the model does not accept the
 * language, the model's speakers speak only their own language and this one is another, or the preset fixes another
 * language. Everything else not established is `unknown`.
 */
export function languageFit(facts: LanguageFacts, language: string, presetLanguage?: unknown): LanguageFit {
  if (!language || language === "und") return { status: "compatible", reason: "" };
  const want = languageName(language);
  const fixed = typeof presetLanguage === "string" ? languageCode(presetLanguage) : undefined;
  if (fixed && fixed !== language) return { status: "incompatible", reason: `the preset sets language ${presetLanguage}, the text is ${want}` };
  if (facts.model.length && !facts.model.includes(language)) {
    return { status: "incompatible", reason: `${facts.label} does not speak ${want} (it lists ${facts.model.map(languageName).join(", ")})` };
  }
  if (facts.scope === "own") {
    if (!facts.own.length) return { status: "unknown", reason: `the voice's language is not recorded; ${facts.label} voices speak only their own language` };
    return facts.own.includes(language) ? { status: "compatible", reason: "" }
      : { status: "incompatible", reason: `the voice speaks ${facts.own.map(languageName).join(", ")}; ${facts.label} voices do not speak other languages` };
  }
  if (facts.scope === "all" && facts.model.includes(language)) return { status: "compatible", reason: "" };
  if (facts.own.includes(language) || facts.native.includes(language)) return { status: "compatible", reason: "" };
  if (facts.own.length) return { status: "unknown", reason: `the voice is described as ${facts.own.map(languageName).join(", ")}; whether it speaks ${want} is unknown` };
  return { status: "unknown", reason: `whether the voice speaks ${want} is unknown` };
}

/** The Voice Identity an assignment speaks with, if the configuration resolves it. */
export function voiceOf(configuration: ProjectConfiguration, assignment: VoiceAssignment): VoiceIdentity | undefined {
  const voiceId = assignment.type === "voice" ? assignment.voiceId : configuration.presets.get(assignment.presetId)?.voiceId;
  return voiceId ? configuration.voices.get(voiceId) : undefined;
}

/** Every voice and preset of the configuration as a candidate, with intrinsic and preset attributes kept apart. */
export function candidatesOf(configuration: ProjectConfiguration, characters: readonly Character[]): VoiceCandidate[] {
  const users = new Map<string, string[]>();
  for (const character of characters) {
    const voice = character.voice && voiceOf(configuration, character.voice);
    if (voice) users.set(voice.id, [...(users.get(voice.id) ?? []), character.id]);
  }
  const out: VoiceCandidate[] = [];
  const facts = new Map<string, LanguageFacts>();
  const factsOf = (voice: VoiceIdentity) => facts.get(voice.id) ?? (facts.set(voice.id, languageFacts(configuration, voice)), facts.get(voice.id)!);
  for (const voice of configuration.voices.list()) {
    let model = voice.model ?? configuration.services.get(voice.serviceId)?.model ?? "";
    out.push({ id: `voice:${voice.id}`, assignment: { voiceId: voice.id }, voiceId: voice.id, name: voice.name, voiceAttributes: { ...voice.attributes },
      presetAttributes: {}, serviceId: voice.serviceId, model, languages: knownLanguages(factsOf(voice)), usedBy: users.get(voice.id) ?? [] });
    for (const preset of configuration.presets.list().filter((item) => item.voiceId === voice.id)) {
      model = voice.model ?? configuration.services.get(voice.serviceId)?.model ?? "";
      out.push({ id: `preset:${preset.id}`, assignment: { presetId: preset.id }, voiceId: voice.id, name: `${preset.name} (${voice.name})`,
        voiceAttributes: { ...voice.attributes }, presetAttributes: { ...preset.attributes }, serviceId: voice.serviceId, model,
        languages: knownLanguages(factsOf(voice)), usedBy: users.get(voice.id) ?? [] });
    }
  }
  return out;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  }
  return value;
}
export const sha256 = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");

/**
 * Identity of everything that materially affects synthesis, except the text: implementation and its version, the
 * service's endpoint and provider options (never its credential), model, speaker or reference audio digest and
 * transcript, Voice Prompt and parameters. The service ID itself is not included: the same endpoint and settings speak the same.
 */
export function settingsFingerprint(configuration: ProjectConfiguration, settings: EffectiveSpeechSettings): string {
  const service = configuration.services.get(settings.serviceId);
  const version = internalsOf(configuration).host.registration("tts", settings.implementation)?.version ?? "";
  return sha256(JSON.stringify(canonical({ v: 1, implementation: settings.implementation, version, endpoint: service?.endpoint ?? "",
    options: service?.parameters ?? {}, model: settings.model, source: settings.source, voice: settings.voice,
    reference: settings.reference ? { sha256: settings.reference.sha256, transcript: settings.reference.transcript } : null,
    instructions: settings.instructions, parameters: settings.parameters })));
}
/** Cache key of one synthesis: the fingerprint and the exact text. */
export const cacheKey = (fingerprint: string, text: string) => sha256(`${fingerprint}\n${text}`);

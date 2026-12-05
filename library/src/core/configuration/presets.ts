// One-click automatic voice presets (identity-aware since M4). Local rules only: Voice Identities (and catalog speakers
// not yet imported) crossed with delivery styles the model supports. No network, no LLM. A generated preset never
// repeats an existing effective synthesis configuration, and delivery styles are never separate voices.
import type { AudioAsset, ConfigurationDocument, Json, ModelCapabilities, ServiceDefinition, VoiceIdentity,
  VoicePreset } from "../../contracts/index.js";

interface Style { id: string; label: string; description: string; zh: string; en: string }

/** Delivery styles. Order matters: earlier styles are used first. */
export const deliveryStyles: readonly Style[] = Object.freeze([
  { id: "natural", label: "Natural", description: "Natural, clear delivery.",
    zh: "用自然、清晰、平稳的语气说话。", en: "Speak in a natural, clear and steady tone." },
  { id: "gentle", label: "Gentle", description: "Gentle, soothing delivery.",
    zh: "用温柔、亲切、安抚人心的语气说话。", en: "Speak gently and warmly, in a soothing tone." },
  { id: "cheerful", label: "Cheerful", description: "Bright, lively delivery.",
    zh: "用开朗、轻快、充满活力的语气说话。", en: "Speak cheerfully, with light and lively energy." },
  { id: "narration", label: "Storyteller", description: "Calm storytelling delivery.",
    zh: "用沉稳、从容的讲述语气朗读，节奏舒缓。", en: "Read like a calm, unhurried storyteller." },
  { id: "serious", label: "Serious", description: "Serious, firm delivery.",
    zh: "用严肃、坚定、有分量的语气说话。", en: "Speak seriously and firmly, with weight." },
  { id: "sad", label: "Sad", description: "Low, sorrowful delivery.",
    zh: "用低落、伤感、略带哽咽的语气说话。", en: "Speak sadly, in a low and slightly choked voice." },
  { id: "angry", label: "Angry", description: "Angry, agitated delivery.",
    zh: "用愤怒、急促、情绪激动的语气说话。", en: "Speak angrily, fast and agitated." },
  { id: "nervous", label: "Nervous", description: "Tense, uneasy delivery.",
    zh: "用紧张、不安、语速稍快的语气说话。", en: "Speak nervously and uneasily, a little fast." },
  { id: "whisper", label: "Whispering", description: "Soft, whispered delivery.",
    zh: "用轻声细语、像说悄悄话一样的语气说话。", en: "Speak softly, as if whispering a secret." },
  { id: "excited", label: "Excited", description: "Excited, rising delivery.",
    zh: "用兴奋、惊喜、语调上扬的语气说话。", en: "Speak excitedly, with rising, delighted intonation." },
]);
const plainStyle: Style = { id: "plain", label: "Plain", description: "No Voice Prompt.", zh: "", en: "" };

function canonical(value: Json): Json {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, Json>)[key]!)]));
  }
  return value;
}

/**
 * The effective synthesis configuration of a preset: what the service would actually receive, independent of IDs,
 * names and descriptive attributes. Two services pointing at the same endpoint and implementation are the same
 * synthesizer. Native speakers compare case-insensitively; reference voices compare by audio content and transcript.
 */
export function synthesisKey(service: ServiceDefinition, voice: Pick<VoiceIdentity, "model" | "source">, assets: readonly AudioAsset[],
  use: Pick<VoicePreset, "prompt" | "parameters">): string {
  const source = voice.source.type === "native" ? ["native", voice.source.speaker.trim().toLowerCase()]
    : ["reference", assets.find((asset) => asset.id === (voice.source as { assetId: string }).assetId)?.sha256 ?? voice.source.assetId,
      voice.source.transcript.trim()];
  return JSON.stringify([service.implementation, (service.endpoint ?? "").replace(/\/+$/, "").toLowerCase(),
    voice.model ?? service.model ?? "", source, use.prompt.trim(), canonical(use.parameters)]);
}

export function slug(value: string, taken: (id: string) => boolean, fallback = "preset"): string {
  const base = value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || fallback;
  let candidate = base;
  for (let index = 2; taken(candidate); index++) candidate = `${base}-${index}`;
  return candidate;
}

/** A voice the generator may use: an existing identity, or a catalog speaker it would import first. */
export interface Candidate {
  voice: VoiceIdentity;
  /** True when the identity does not exist yet and is created together with the preset. */
  imported: boolean;
  capabilities: ModelCapabilities;
}

export interface Plan { voice: VoiceIdentity; imported: boolean; preset: VoicePreset }

const pick = <T>(items: readonly T[], random: () => number): T => items[Math.min(items.length - 1, Math.floor(random() * items.length))]!;

/** Prompt language for generated Voice Prompts: the catalog's, or the script of a reference transcript. */
function promptLanguage(candidate: Candidate): "zh" | "en" {
  const { source } = candidate.voice;
  if (source.type === "native") {
    const profile = candidate.capabilities.voices?.find((voice) => voice.voice.toLowerCase() === source.speaker.toLowerCase());
    if (profile) return profile.promptLanguage;
  } else if (!/[\u3400-\u9fff]/.test(source.transcript)) return "en";
  return "zh";
}

/**
 * The next automatic preset: prefer identities without presets (random among them), then a catalog speaker not yet
 * imported (random), then an existing identity with a delivery style it does not have yet (random among the least
 * used). Delivery styles are used only when the model supports a Voice Prompt; parameters only when the model
 * accepts them. Returns undefined when every combination exists.
 */
export function nextPreset(document: ConfigurationDocument, service: ServiceDefinition, candidates: readonly Candidate[],
  random: () => number = Math.random): Plan | undefined {
  const services = new Map(document.services.map((item) => [item.id, item]));
  const voices = new Map(document.voices.map((voice) => [voice.id, voice]));
  const existing = new Set(document.presets.flatMap((preset) => {
    const voice = voices.get(preset.voiceId);
    const owner = voice && services.get(voice.serviceId);
    return owner && voice ? [synthesisKey(owner, voice, document.assets, preset)] : [];
  }));
  const names = new Set(document.presets.map((preset) => preset.name.trim().toLowerCase()));
  const used = (voice: VoiceIdentity) => document.presets.filter((preset) => preset.voiceId === voice.id).length;
  const options = (candidate: Candidate) => {
    const styles = candidate.capabilities.instructions === "supported" ? deliveryStyles : [plainStyle];
    const profile = candidate.voice.source.type === "native"
      ? candidate.capabilities.voices?.find((voice) => voice.voice.toLowerCase() === (candidate.voice.source as { speaker: string }).speaker.toLowerCase())
      : undefined;
    const accepted = candidate.capabilities.parameters;
    const defaults: { [key: string]: Json } = profile ? { ...profile.parameters }
      : accepted?.includes("language") && candidate.capabilities.languages?.includes("Auto") ? { language: "Auto" } : {};
    const parameters = Object.fromEntries(Object.entries(defaults).filter(([key]) => !accepted || accepted.includes(key)));
    const language = promptLanguage(candidate);
    return styles.map((style) => ({ style, prompt: language === "zh" ? style.zh : style.en, parameters }))
      .filter((option) => !existing.has(synthesisKey(service, candidate.voice, document.assets, { prompt: option.prompt, parameters: option.parameters })));
  };
  const unused = candidates.filter((candidate) => !candidate.imported && used(candidate.voice) === 0 && options(candidate).length);
  const fresh = candidates.filter((candidate) => candidate.imported && options(candidate).length);
  let chosen: Candidate | undefined;
  if (unused.length) chosen = pick(unused, random);
  else if (fresh.length) chosen = pick(fresh, random);
  else {
    const open = candidates.filter((candidate) => !candidate.imported && options(candidate).length);
    if (open.length) {
      const fewest = Math.min(...open.map((candidate) => used(candidate.voice)));
      chosen = pick(open.filter((candidate) => used(candidate.voice) === fewest), random);
    }
  }
  if (!chosen) return undefined;
  const choices = options(chosen);
  const unusedStyles = choices.filter((option) => option.style.id === "natural");
  const option = used(chosen.voice) === 0 && unusedStyles.length ? unusedStyles[0]! : pick(choices, random);
  const label = chosen.voice.name;
  let name = option.style.id === "plain" ? label : `${label} · ${option.style.label}`;
  for (let suffix = 2; names.has(name.toLowerCase()); suffix++) name = `${option.style.id === "plain" ? label : `${label} · ${option.style.label}`} ${suffix}`;
  const id = slug(option.style.id === "plain" ? chosen.voice.id : `${chosen.voice.id}-${option.style.id}`,
    (id) => document.presets.some((preset) => preset.id === id));
  return {
    voice: chosen.voice, imported: chosen.imported,
    preset: {
      id, name, description: option.style.description, voiceId: chosen.voice.id,
      attributes: option.style.id === "plain" ? {} : { delivery: option.style.id },
      prompt: option.prompt, parameters: structuredClone(option.parameters),
    },
  };
}

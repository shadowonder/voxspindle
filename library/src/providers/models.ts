import type { CapabilitySupport, ReferenceAudioRequirements, VoiceProfile } from "../contracts/index.js";

// Known model profiles. A profile records documented facts about a model (its voice sources, speakers, languages and
// accepted parameters). It is not a provider: which API carries a request is the service's implementation, and a
// profile applies only through the implementations that list it. Explicit service configuration
// (`parameters.models[modelId]`) completes or overrides a profile.

/** How a reference voice travels in the request body: a provider-specific extension, never a standard field. */
export interface ReferenceRequestFields { audioField: string; transcriptField: string }

export interface ModelProfile {
  id: string;
  label: string;
  description: string;
  native: CapabilitySupport;
  reference: CapabilitySupport;
  instructions: CapabilitySupport;
  languages?: readonly string[];
  /** Whether every speaker speaks all of `languages` (`all`) or only its own language (`own`) (M6). */
  speakerLanguages?: "all" | "own";
  parameters: readonly string[];
  voices?: readonly VoiceProfile[];
  referenceAudio?: ReferenceAudioRequirements;
  referenceRequest?: ReferenceRequestFields;
  /** How the model's API names languages, keyed by lower-case language name (for example Kokoro's `lang_code`). */
  languageCodes?: Readonly<Record<string, string>>;
  /** Sample rate of the model's raw PCM output, for APIs that return headerless audio. */
  outputSampleRate?: number;
}

// Built-in voices of the Qwen3-TTS CustomVoice models, whose public speaker list is fixed. The descriptions follow
// the speaker table the model publishes; they are descriptive guidance, not a listening evaluation. Every voice
// can speak the model's other languages; `language: "Auto"` lets the service detect the text's language.
const qwenCustomVoice: readonly VoiceProfile[] = Object.freeze([
  ["Vivian", "Vivian", "Bright, slightly edgy young female voice.", "female", "young", "bright, slightly edgy", "Chinese", "", "zh"],
  ["Serena", "Serena", "Warm, gentle young female voice.", "female", "young", "warm, gentle", "Chinese", "", "zh"],
  ["Uncle_Fu", "Uncle Fu", "Seasoned male voice with a low, mellow timbre.", "male", "mature", "low, mellow", "Chinese", "", "zh"],
  ["Dylan", "Dylan", "Youthful Beijing male voice with a clear, natural timbre.", "male", "young", "clear, natural", "Chinese", "Beijing", "zh"],
  ["Eric", "Eric", "Lively Chengdu male voice with a slightly husky brightness.", "male", "adult", "lively, slightly husky", "Chinese", "Sichuan", "zh"],
  ["Ryan", "Ryan", "Dynamic male voice with strong rhythmic drive.", "male", "adult", "dynamic, rhythmic", "English", "", "en"],
  ["Aiden", "Aiden", "Sunny American male voice with a clear midrange.", "male", "young", "sunny, clear", "English", "American", "en"],
  ["Ono_Anna", "Ono Anna", "Playful Japanese female voice with a light, nimble timbre.", "female", "young", "light, nimble", "Japanese", "", "en"],
  ["Sohee", "Sohee", "Warm Korean female voice with rich emotion.", "female", "young", "warm, emotional", "Korean", "", "en"],
].map(([voice, label, description, gender, age, timbre, nativeLanguage, accent, promptLanguage]) => Object.freeze({
  voice: voice!, label: label!, description: description!,
  attributes: Object.freeze({ gender: gender!, age: age!, timbre: timbre!, nativeLanguage: nativeLanguage!, ...(accent && { accent }) }),
  parameters: Object.freeze({ language: "Auto" }),
  promptLanguage: promptLanguage as "zh" | "en",
})));

/** Languages Qwen3-TTS accepts in `language` (case-insensitive), plus automatic detection. */
const qwenLanguages = Object.freeze(["Auto", "Chinese", "English", "Japanese", "Korean", "German", "French", "Russian",
  "Portuguese", "Spanish", "Italian"]);

const customVoice = (size: "1.7B" | "0.6B"): ModelProfile => Object.freeze({
  id: "qwen3-tts-customvoice", label: `Qwen3-TTS ${size} CustomVoice`,
  description: "Nine built-in speakers selected by name. No reference audio." +
    (size === "1.7B" ? " Accepts a Voice Prompt (instructions)." : " Instruction support is not documented for this size."),
  native: "supported", reference: "unsupported", instructions: size === "1.7B" ? "supported" : "unknown",
  languages: qwenLanguages, speakerLanguages: "all", parameters: Object.freeze(["language", "responseFormat"]), voices: qwenCustomVoice,
});

// The Base model clones a voice from reference audio. Its request extension (`ref_audio` as raw base64 WAV, `ref_text`)
// and the audio limits below are the contract of the Qwen3-TTS OpenAI-compatible server (the local MLX server), not
// universal TTS rules. A service whose server differs declares its own values in `parameters.models`.
const base = (size: "1.7B" | "0.6B"): ModelProfile => Object.freeze({
  id: "qwen3-tts-base", label: `Qwen3-TTS ${size} Base`,
  description: "Voice cloning from a reference recording and its exact transcript. No built-in speakers and no Voice Prompt.",
  native: "unsupported", reference: "supported", instructions: "unsupported",
  languages: qwenLanguages, speakerLanguages: "all", parameters: Object.freeze(["language", "responseFormat"]),
  referenceAudio: Object.freeze({ formats: ["wav"], sampleFormat: "pcm16", sampleRate: 24_000, channels: 1, minSeconds: 3,
    maxSeconds: 30, maxBytes: 2 * 1024 * 1024, transcript: "required" }) as ReferenceAudioRequirements,
  referenceRequest: Object.freeze({ audioField: "ref_audio", transcriptField: "ref_text" }),
});

const qwenProfiles: Readonly<Record<string, ModelProfile>> = Object.freeze({
  "qwen/qwen3-tts-12hz-1.7b-customvoice": customVoice("1.7B"),
  "qwen/qwen3-tts-12hz-0.6b-customvoice": customVoice("0.6B"),
  "qwen/qwen3-tts-12hz-1.7b-base": base("1.7B"),
  "qwen/qwen3-tts-12hz-0.6b-base": base("0.6B"),
});

/** The Qwen3-TTS profile of an exact model ID (case-insensitive), if any. */
export function qwenProfile(model: string | undefined): ModelProfile | undefined {
  return model ? qwenProfiles[model.toLowerCase()] : undefined;
}

/** The base request fields of the Qwen3-TTS server's reference extension, and its reference audio limits. */
export const qwenReference = Object.freeze({ fixed: qwenProfiles["qwen/qwen3-tts-12hz-1.7b-base"]!.referenceRequest!,
  requirements: qwenProfiles["qwen/qwen3-tts-12hz-1.7b-base"]!.referenceAudio! });

// Kokoro 82M (any MLX conversion, for example mlx-community/Kokoro-82M-bf16). Its voice packs are listed by the
// server, so no speaker list is kept here. Language codes follow the Kokoro pipeline of mlx-audio 0.6.9
// (`LANG_CODES`): each voice ID starts with its language code (af_heart → a, zf_xiaoxiao → z). Non-English
// languages need the server's optional text-processing packages (misaki[zh], misaki[ja], espeak-ng).
const kokoro: ModelProfile = Object.freeze({
  id: "kokoro-82m", label: "Kokoro 82M",
  description: "Built-in voice packs selected by ID (listed by the server). No reference audio and no Voice Prompt.",
  native: "supported", reference: "unsupported", instructions: "unsupported",
  languages: Object.freeze(["English", "American English", "British English", "Spanish", "French", "Hindi", "Italian",
    "Portuguese", "Japanese", "Chinese", "Mandarin"]),
  // Each Kokoro voice pack belongs to one language (its ID prefix); voices do not speak the other languages reliably.
  speakerLanguages: "own",
  parameters: Object.freeze(["language", "speed"]),
  languageCodes: Object.freeze({ english: "a", "american english": "a", "british english": "b", spanish: "e", french: "f",
    hindi: "h", italian: "i", portuguese: "p", japanese: "j", chinese: "z", mandarin: "z" }),
});

/** The Kokoro profile of a model ID whose name contains `Kokoro-82M`, if any. */
export function kokoroProfile(model: string | undefined): ModelProfile | undefined {
  return model && /kokoro-82m/i.test(model) ? kokoro : undefined;
}

// CosyVoice models as served by the official FastAPI server (runtime/python/fastapi). The server returns headerless
// 16-bit PCM at the model's sample rate (CosyVoice 1: 22050 Hz, CosyVoice 2 and 3: 24000 Hz) and resamples the prompt
// audio to 16 kHz (at least 16 kHz, at most 30 s). Speaker lists are not published, so none are kept here.
const cosyReference = Object.freeze({ formats: ["wav"], sampleFormat: "pcm16", sampleRate: 16_000, channels: 1, maxSeconds: 30,
  transcript: "optional" }) as ReferenceAudioRequirements;
const cosy = (id: string, label: string, description: string, outputSampleRate: number,
  facts: Pick<ModelProfile, "native" | "reference" | "instructions">): ModelProfile => Object.freeze({
  id, label, description, ...facts, parameters: Object.freeze([]),
  outputSampleRate, ...(facts.reference === "supported" && { referenceAudio: cosyReference }),
});
const cosyProfiles: Readonly<Record<string, ModelProfile>> = Object.freeze({
  "cosyvoice-300m-sft": cosy("cosyvoice-300m-sft", "CosyVoice 300M SFT", "Built-in speakers selected by speaker ID (sft mode).",
    22_050, { native: "supported", reference: "unsupported", instructions: "unsupported" }),
  "cosyvoice-300m-instruct": cosy("cosyvoice-300m-instruct", "CosyVoice 300M Instruct",
    "Built-in speakers with an instruction text (instruct mode).", 22_050, { native: "supported", reference: "unsupported", instructions: "supported" }),
  "cosyvoice-300m": cosy("cosyvoice-300m", "CosyVoice 300M", "Voice cloning from prompt audio (zero-shot; cross-lingual without a transcript).",
    22_050, { native: "unknown", reference: "supported", instructions: "unsupported" }),
  "cosyvoice2-0.5b": cosy("cosyvoice2-0.5b", "CosyVoice 2 0.5B", "Voice cloning from prompt audio (zero-shot; cross-lingual without a transcript).",
    24_000, { native: "unknown", reference: "supported", instructions: "unsupported" }),
  "fun-cosyvoice3-0.5b": cosy("fun-cosyvoice3-0.5b", "Fun-CosyVoice 3 0.5B",
    "Voice cloning from prompt audio (zero-shot; cross-lingual without a transcript).", 24_000,
    { native: "unknown", reference: "supported", instructions: "unsupported" }),
});

/** The CosyVoice profile of a model directory or repository name (last path segment), if any. */
export function cosyVoiceProfile(model: string | undefined): ModelProfile | undefined {
  const name = model?.split(/[\\/]/).pop()?.toLowerCase().replace(/-25hz$/, "");
  if (!name) return undefined;
  return cosyProfiles[name] ?? (name.startsWith("fun-cosyvoice3-0.5b") ? cosyProfiles["fun-cosyvoice3-0.5b"] : undefined);
}

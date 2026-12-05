// Audio preparation for reference voices and other consumers: decode → trim → mixdown → resample → normalize →
// PCM16 WAV, checked against a model's reference requirements. Already-compliant input is returned unchanged.
import { FrameworkError, isRecord } from "../../contracts/index.js";
import type { AudioDecoderStrategy, AudioInfo, AudioValidation, AudioValidationIssue, PcmAudio, PrepareAudioOptions,
  PreparedAudio, ReferenceAudioRequirements } from "../../contracts/index.js";
import { durationOf, mixdown, normalize, peakOf, resample, trim } from "./pcm.js";
import { decodeWav, encodeWav16, sniffAudio, wavInfo, wavLayout } from "./wav.js";

/** Largest audio file the Library processes. */
export const maxAudioInputBytes = 256 * 1024 * 1024;
const mib = (bytes: number) => `${Math.round((bytes / 1048576) * 100) / 100} MiB`;

export function checkRequirements(operation: string, value: unknown): ReferenceAudioRequirements | undefined {
  if (value === undefined) return undefined;
  const ok = isRecord(value) && Array.isArray(value.formats) && value.formats.every((item) => typeof item === "string") &&
    ["required", "optional", "unsupported"].includes(String(value.transcript)) &&
    (["sampleRate", "channels", "minSeconds", "maxSeconds", "maxBytes"] as const)
      .every((key) => value[key] === undefined || (typeof value[key] === "number" && Number.isFinite(value[key]) && (value[key] as number) > 0)) &&
    (value.sampleFormat === undefined || value.sampleFormat === "pcm16");
  if (!ok) throw new FrameworkError("VALIDATION", operation, "Invalid reference audio requirements");
  return value as unknown as ReferenceAudioRequirements;
}

/** Check audio facts (and, when decoded, its content) against requirements. */
export function validateFacts(info: AudioInfo, requirements: ReferenceAudioRequirements | undefined, audio?: PcmAudio): AudioValidation {
  const issues: AudioValidationIssue[] = [];
  const add = (code: string, message: string) => issues.push({ code, message });
  const wrongFormat = requirements !== undefined && !requirements.formats.includes(info.format);
  if (info.decoder === "unavailable" && !wrongFormat) add("audio.undecodable", info.problem ?? "The audio cannot be decoded");
  if (requirements) {
    if (wrongFormat) {
      add("audio.format", `The model needs ${requirements.formats.map((item) => item.toUpperCase()).join(" or ")} audio, not ${info.format.toUpperCase()}`);
    } else if (requirements.sampleFormat === "pcm16" && (info.sampleFormat !== "int" || info.bitsPerSample !== 16)) {
      add("audio.sampleFormat", `The model needs 16-bit PCM samples, not ${info.codec ?? "this encoding"}`);
    }
    if (requirements.sampleRate && info.sampleRate !== undefined && info.sampleRate !== requirements.sampleRate) {
      add("audio.sampleRate", `The model needs ${requirements.sampleRate} Hz audio, not ${info.sampleRate} Hz`);
    }
    if (requirements.channels && info.channels !== undefined && info.channels !== requirements.channels) {
      add("audio.channels", `The model needs ${requirements.channels === 1 ? "mono" : `${requirements.channels}-channel`} audio, not ${info.channels === 2 ? "stereo" : `${info.channels} channels`}`);
    }
    const seconds = info.durationSeconds;
    if (seconds !== undefined && requirements.minSeconds && seconds < requirements.minSeconds) {
      add("audio.tooShort", `The reference is ${seconds.toFixed(2)} s; the model needs at least ${requirements.minSeconds} s`);
    }
    if (seconds !== undefined && requirements.maxSeconds && seconds > requirements.maxSeconds) {
      add("audio.tooLong", `The reference is ${seconds.toFixed(2)} s; the model accepts at most ${requirements.maxSeconds} s. Trim it.`);
    }
    if (requirements.maxBytes && info.bytes > requirements.maxBytes) {
      add("audio.tooLarge", `The reference file is ${mib(info.bytes)}; the model accepts at most ${mib(requirements.maxBytes)}`);
    }
  }
  if (audio && peakOf(audio) < 1e-4) add("audio.silent", "The audio is silent");
  return { valid: issues.length === 0, issues, info, checked: requirements ? "requirements" : "audio" };
}

/** Decode with the native WAV reader when possible, otherwise through the strategy. */
export async function decodeAudio(decoder: AudioDecoderStrategy, bytes: Uint8Array, signal?: AbortSignal):
  Promise<{ audio: PcmAudio; info: AudioInfo }> {
  if (bytes.length > maxAudioInputBytes) throw new FrameworkError("VALIDATION", "audio.decode", "The audio file is too large to process");
  const result = await decoder.decode({ bytes }, signal ? { signal } : {});
  if (!result || !Array.isArray(result.audio?.channels) || !result.audio.channels.length || !result.audio.channels[0]!.length) {
    throw new FrameworkError("VALIDATION", "audio.decode", "The audio file contains no samples");
  }
  return result;
}

/** Native validation of a WAV file (used before speech; never needs an external decoder). */
export function validateWav(bytes: Uint8Array, requirements: ReferenceAudioRequirements | undefined): AudioValidation {
  const format = sniffAudio(bytes);
  const layout = format === "wav" ? wavLayout(bytes) : undefined;
  if (!layout) {
    return validateFacts({ format, bytes: bytes.length, decoder: "unavailable",
      problem: format === "wav" ? "The WAV file is damaged or has no audio data" : `Reference audio must be a prepared WAV file, not ${format.toUpperCase()}` },
    requirements);
  }
  const info = wavInfo(bytes, layout);
  return validateFacts(info, requirements, layout.supported && layout.frames > 0 ? decodeWav("audio.validate", bytes, layout) : undefined);
}

export async function prepareAudio(decoder: AudioDecoderStrategy, bytes: Uint8Array, options: PrepareAudioOptions):
  Promise<PreparedAudio> {
  const operation = "audio.prepare";
  const requirements = checkRequirements(operation, options.requirements);
  if (requirements && !requirements.formats.includes("wav")) {
    throw new FrameworkError("CAPABILITY", operation,
      `The model needs ${requirements.formats.join(" or ")} reference audio; the Library prepares WAV only`);
  }
  const normalizeTo = options.normalize === true ? -1 : isRecord(options.normalize) ? Number(options.normalize.peakDb) : undefined;
  if (normalizeTo !== undefined && !(normalizeTo <= 0 && normalizeTo >= -60)) {
    throw new FrameworkError("VALIDATION", operation, "Normalization peak must be between -60 and 0 dBFS");
  }
  if (options.channels !== undefined && options.channels !== 1 && options.channels !== 2) {
    throw new FrameworkError("VALIDATION", operation, "channels must be 1 or 2");
  }
  if (options.sampleRate !== undefined && (!Number.isSafeInteger(options.sampleRate) || options.sampleRate < 8000 || options.sampleRate > 192_000)) {
    throw new FrameworkError("VALIDATION", operation, "sampleRate must be a whole number between 8000 and 192000");
  }
  // Already compliant and nothing requested: keep the original bytes.
  if (!options.trim && normalizeTo === undefined && requirements && options.sampleRate === undefined && options.channels === undefined) {
    const check = validateWav(bytes, requirements);
    if (check.valid) {
      return { bytes, format: "wav", mimeType: "audio/wav", info: check.info, source: check.info, converted: false, steps: [], validation: check };
    }
  }
  const steps = ["decode"];
  const decoded = await decodeAudio(decoder, bytes, options.signal);
  let audio = decoded.audio;
  if (options.trim) { audio = trim(operation, audio, options.trim); steps.push("trim"); }
  const channels = (requirements?.channels ?? options.channels) as 1 | 2 | undefined;
  if (channels && channels !== audio.channels.length) {
    if (channels !== 1 && channels !== 2) throw new FrameworkError("CAPABILITY", operation, `Cannot produce ${channels} channels`);
    audio = mixdown(audio, channels);
    steps.push("mixdown");
  }
  const rate = requirements?.sampleRate ?? options.sampleRate;
  if (rate && rate !== audio.sampleRate) { audio = resample(audio, rate); steps.push("resample"); }
  if (normalizeTo !== undefined) { audio = normalize(audio, normalizeTo); steps.push("normalize"); }
  if (options.signal?.aborted) throw new FrameworkError("CANCELLED", operation, "Preparation cancelled");
  const output = encodeWav16(audio);
  steps.push("encode");
  const layout = wavLayout(output)!;
  const info = wavInfo(output, layout);
  return { bytes: output, format: "wav", mimeType: "audio/wav", info, source: decoded.info, converted: true, steps,
    validation: validateFacts(info, requirements, audio) };
}

export { durationOf };

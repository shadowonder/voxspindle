// Audio operations exposed by the SDK as `vox.audio`. Everything works on bytes or a file path and uses the context's
// decoder strategy only when a format needs it.
import { FrameworkError, isRecord } from "../../contracts/index.js";
import type { AudioDecoderStrategy, AudioInfo, AudioTrim, AudioValidation, PcmAudio, PrepareAudioOptions, PreparedAudio,
  ReferenceAudioRequirements, Waveform } from "../../contracts/index.js";
import { filePath, readBounded } from "../storage/file.js";
import { checkPcm, mixdown, normalize, resample, trim, waveform } from "./pcm.js";
import { checkRequirements, decodeAudio, maxAudioInputBytes, prepareAudio, validateFacts, validateWav } from "./prepare.js";
import { encodeWav16, sniffAudio } from "./wav.js";

export { createAudioDecoder } from "./decoder.js";
export type { AudioDecoderOptions } from "./decoder.js";

export type AudioInput = Uint8Array | string;

async function bytesOf(operation: string, input: unknown): Promise<Uint8Array> {
  if (input instanceof Uint8Array) {
    if (!input.length) throw new FrameworkError("VALIDATION", operation, "The audio is empty");
    if (input.length > maxAudioInputBytes) throw new FrameworkError("VALIDATION", operation, "The audio file is too large to process");
    return input;
  }
  const path = filePath(operation, input);
  const bytes = await readBounded(operation, path, maxAudioInputBytes);
  if (!bytes) throw new FrameworkError("IO", operation, `${path} does not exist`);
  if (!bytes.length) throw new FrameworkError("VALIDATION", operation, "The audio file is empty");
  return bytes;
}

export interface TransformOptions { trim?: AudioTrim; channels?: 1 | 2; sampleRate?: number; normalize?: boolean | { peakDb: number } }

export function createAudioOperations(decoder: () => AudioDecoderStrategy) {
  return {
    /** How this context decodes each input format, and whether the optional external decoder is present. */
    decoders: () => decoder().status(),
    /** Format, codec, rate, channels and duration. Never throws for an unavailable decoder: see `decoder`/`problem`. */
    inspect: async (input: AudioInput, options: { signal?: AbortSignal } = {}): Promise<AudioInfo> =>
      decoder().inspect({ bytes: await bytesOf("audio.inspect", input) }, options.signal ? { signal: options.signal } : {}),
    /** Decode to planar float PCM. `DEPENDENCY` when the format needs a decoder this context lacks. */
    decode: async (input: AudioInput, options: { signal?: AbortSignal } = {}): Promise<PcmAudio> =>
      (await decodeAudio(decoder(), await bytesOf("audio.decode", input), options.signal)).audio,
    /**
     * Decode, trim, convert channels and sample rate, normalize and encode PCM16 WAV for `requirements` (from
     * `services.capabilities(…).referenceAudio`). Input that already satisfies them is returned unchanged.
     */
    prepare: async (input: AudioInput, options: PrepareAudioOptions = {}): Promise<PreparedAudio> => {
      if (!isRecord(options as unknown)) throw new FrameworkError("VALIDATION", "audio.prepare", "Expected preparation options");
      return prepareAudio(decoder(), await bytesOf("audio.prepare", input), options);
    },
    /** Check audio against reference requirements. WAV is checked natively; other formats are decoded first. */
    validate: async (input: AudioInput, requirements?: ReferenceAudioRequirements): Promise<AudioValidation> => {
      const operation = "audio.validate";
      const checked = checkRequirements(operation, requirements);
      const bytes = await bytesOf(operation, input);
      if (sniffAudio(bytes) === "wav") return validateWav(bytes, checked);
      const info = await decoder().inspect({ bytes });
      return validateFacts(info, checked);
    },
    /** Min/max envelope for drawing, optionally of a trimmed range. */
    waveform: async (input: AudioInput | PcmAudio, options: { points?: number; trim?: AudioTrim; signal?: AbortSignal } = {}): Promise<Waveform> => {
      const operation = "audio.waveform";
      const points = options.points ?? 512;
      if (!Number.isSafeInteger(points) || points < 1 || points > 10_000) throw new FrameworkError("VALIDATION", operation, "points must be 1–10000");
      let audio = input instanceof Uint8Array || typeof input === "string"
        ? (await decodeAudio(decoder(), await bytesOf(operation, input), options.signal)).audio : checkPcm(operation, input);
      if (options.trim) audio = trim(operation, audio, options.trim);
      return waveform(audio, points);
    },
    /** Trim, convert channels and sample rate and normalize decoded audio, in that order. */
    transform: (input: PcmAudio, options: TransformOptions = {}): PcmAudio => {
      const operation = "audio.transform";
      let audio = checkPcm(operation, input);
      if (!isRecord(options as unknown)) throw new FrameworkError("VALIDATION", operation, "Expected transform options");
      if (options.trim) audio = trim(operation, audio, options.trim);
      if (options.channels !== undefined) {
        if (options.channels !== 1 && options.channels !== 2) throw new FrameworkError("VALIDATION", operation, "channels must be 1 or 2");
        audio = mixdown(audio, options.channels);
      }
      if (options.sampleRate !== undefined) {
        if (!Number.isSafeInteger(options.sampleRate) || options.sampleRate < 8000 || options.sampleRate > 192_000) {
          throw new FrameworkError("VALIDATION", operation, "sampleRate must be a whole number between 8000 and 192000");
        }
        audio = resample(audio, options.sampleRate);
      }
      if (options.normalize) audio = normalize(audio, options.normalize === true ? -1 : options.normalize.peakDb);
      return audio;
    },
    /** Encode decoded audio as a PCM16 WAV file. */
    encodeWav: (input: PcmAudio): Uint8Array => encodeWav16(checkPcm("audio.encodeWav", input)),
  };
}

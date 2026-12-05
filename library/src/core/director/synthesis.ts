// Technical segmentation, chunked synthesis and assembly (M6). Independent of Director: long single-voice speech uses
// the same path. One logical voice target per call; chunks never re-run analysis or voice selection.
import { FrameworkError, codePoints, coverageProblem, hasSpeech, isRecord } from "../../contracts/index.js";
import type { AssembledAudio, AudioPart, CacheMode, EffectiveSpeechSettings, Json, RunChunk, SpeechAudio, SpeechTarget,
  TextChunks } from "../../contracts/index.js";
import { wavInfo, wavLayout } from "../audio/wav.js";
import type { ProjectConfiguration } from "../configuration/project.js";
import { resolveModule, runModule } from "./modules.js";
import type { ResolvedModule } from "./modules.js";
import type { SpeechCacheStorage } from "./store.js";
import { cacheKey, settingsFingerprint } from "./voices.js";

export const defaultChunkCharacters = 240;
const param = (parameters: { [key: string]: Json }, key: string, fallback: number) =>
  typeof parameters[key] === "number" ? parameters[key] as number : fallback;

/** Largest chunk for a service: the module's `maxCharacters` (or an override), never above the service's `maxInputCharacters`. */
export function chunkLimit(configuration: ProjectConfiguration, module: ResolvedModule<"technicalSegmentation">, serviceId?: string,
  override?: number): number {
  let limit = override ?? param(module.parameters, "maxCharacters", defaultChunkCharacters);
  const declared = serviceId ? configuration.services.get(serviceId)?.parameters.maxInputCharacters : undefined;
  if (typeof declared === "number" && declared > 0) limit = Math.min(limit, declared);
  return Math.max(1, Math.floor(limit));
}

/** Split text with the configured technical segmentation and verify the result (order, coverage, size). */
export async function technicalChunks(configuration: ProjectConfiguration, text: string, limit: number,
  module = resolveModule(configuration, "technicalSegmentation")!, signal?: AbortSignal): Promise<TextChunks> {
  const operation = "director.technicalSegmentation";
  // Nothing without letters or digits is sent to a TTS service as a request of its own (M10).
  if (!hasSpeech(text)) throw new FrameworkError("VALIDATION", operation, "There is nothing to speak in this text");
  if (codePoints(text) <= limit) {
    const start = text.length - text.trimStart().length;
    return { maxCharacters: limit, implementation: module.info.implementation, chunks: [{ start, end: text.trimEnd().length, text: text.trim() }] };
  }
  const output = await runModule(configuration, module, { text, maxCharacters: limit }, signal ? { signal } : {});
  const ranges = Array.isArray(output.chunks) ? output.chunks.filter(isRecord).map((item) => ({ start: Number(item.start), end: Number(item.end) })) : [];
  const problem = coverageProblem(text, ranges) ?? (ranges.find((range) => codePoints(text.slice(range.start, range.end)) > limit)
    ? `a chunk is longer than ${limit} characters` : undefined);
  if (problem || !ranges.length) {
    throw new FrameworkError("VALIDATION", operation, `${module.info.implementation} returned unusable chunks: ${problem ?? "none"}`);
  }
  return { maxCharacters: limit, implementation: module.info.implementation,
    chunks: ranges.filter((range) => hasSpeech(text.slice(range.start, range.end)))
      .map((range) => ({ ...range, text: text.slice(range.start, range.end).trim() })) };
}

export interface ChunkAudio { bytes: Uint8Array; format: string; mimeType: string; durationSeconds?: number; sampleRate?: number; channels?: number }
export interface Synthesis {
  parts: ChunkAudio[];
  chunks: RunChunk[];
  settings: EffectiveSpeechSettings;
  fingerprint: string;
}
export interface SynthesisOptions {
  limit: number;
  module: ResolvedModule<"technicalSegmentation">;
  cache?: SpeechCacheStorage;
  mode?: CacheMode;
  signal?: AbortSignal;
  /** Refuse when the target no longer resolves to these settings (a stale plan). */
  expected?: string;
  onChunk?: (done: number, total: number) => void;
}

const facts = (audio: { bytes: Uint8Array; format: string; audio?: SpeechAudio["audio"] }) => {
  const layout = audio.format === "wav" ? wavLayout(audio.bytes) : undefined;
  const info = layout?.supported ? wavInfo(audio.bytes, layout) : undefined;
  const durationSeconds = audio.audio?.durationSeconds ?? info?.durationSeconds;
  const sampleRate = audio.audio?.sampleRate ?? info?.sampleRate;
  const channels = audio.audio?.channels ?? info?.channels;
  return { ...(durationSeconds !== undefined && { durationSeconds }), ...(sampleRate !== undefined && { sampleRate }),
    ...(channels !== undefined && { channels }) };
};

/** Speak `text` with one target, chunk by chunk, in order, reusing valid cached chunks when allowed. */
export async function synthesize(configuration: ProjectConfiguration, target: SpeechTarget, text: string, options: SynthesisOptions): Promise<Synthesis> {
  const operation = "director.speech";
  const settings = configuration.speech.resolve(target);
  const fingerprint = settingsFingerprint(configuration, settings);
  if (options.expected && options.expected !== fingerprint) {
    throw new FrameworkError("VALIDATION", operation, "The voice settings changed since the plan was made; revise the plan to accept them");
  }
  const { chunks } = await technicalChunks(configuration, text, options.limit, options.module, options.signal);
  const mode = options.mode ?? "use";
  const parts: ChunkAudio[] = [];
  const records: RunChunk[] = [];
  for (const [index, chunk] of chunks.entries()) {
    if (options.signal?.aborted) throw new FrameworkError("CANCELLED", operation, "Cancelled");
    const key = cacheKey(fingerprint, chunk.text);
    const started = performance.now();
    const hit = options.cache && mode === "use" ? await options.cache.get(key) : undefined;
    let part: ChunkAudio;
    if (hit) part = { bytes: hit.bytes, format: hit.format, mimeType: hit.mimeType, ...facts({ bytes: hit.bytes, format: hit.format }) };
    else {
      const audio = await configuration.speech.generate({ ...target, text: chunk.text, ...(options.signal && { signal: options.signal }) } as never);
      if (settingsFingerprint(configuration, audio.settings) !== fingerprint) {
        throw new FrameworkError("VALIDATION", operation, "The voice settings changed while generating; revise the plan and generate again");
      }
      part = { bytes: audio.bytes, format: audio.format, mimeType: audio.mimeType, ...facts(audio) };
      if (options.cache && mode !== "bypass") {
        await options.cache.put(key, { ...part, settings: audio.settings });
      }
    }
    parts.push(part);
    records.push({ text: chunk.text, start: chunk.start, end: chunk.end, cached: !!hit, key, elapsedMs: Math.round(performance.now() - started),
      ...(part.durationSeconds !== undefined && { durationSeconds: part.durationSeconds }) });
    options.onChunk?.(index + 1, chunks.length);
  }
  return { parts, chunks: records, settings, fingerprint };
}

/** Assemble parts with the configured audio processing and check the result is a playable WAV of the expected length. */
export async function assemble(configuration: ProjectConfiguration, parts: AudioPart[], signal?: AbortSignal,
  module = resolveModule(configuration, "audioProcessing")!): Promise<AssembledAudio> {
  const operation = "director.audioProcessing";
  if (!parts.length) throw new FrameworkError("VALIDATION", operation, "Nothing to assemble");
  const output = await runModule(configuration, module, { parts }, signal ? { signal } : {});
  const layout = output.bytes instanceof Uint8Array ? wavLayout(output.bytes) : undefined;
  if (!layout?.supported || !layout.frames || !Array.isArray(output.parts) || output.parts.length !== parts.length) {
    throw new FrameworkError("VALIDATION", operation, `${module.info.implementation} did not return playable WAV audio for every part`);
  }
  const info = wavInfo(output.bytes, layout);
  return { bytes: output.bytes, format: "wav", mimeType: "audio/wav", sampleRate: info.sampleRate!, channels: info.channels!,
    durationSeconds: info.durationSeconds!, parts: output.parts.map((part) => ({ ...part })) };
}

/** One audio from a synthesis: the single part unchanged when it is already WAV, otherwise assembled with chunk pauses. */
export async function joinChunks(configuration: ProjectConfiguration, synthesis: Pick<Synthesis, "parts">, signal?: AbortSignal,
  module = resolveModule(configuration, "audioProcessing")!, pauseMs?: number): Promise<AssembledAudio> {
  const only = synthesis.parts.length === 1 ? synthesis.parts[0]! : undefined;
  const layout = only?.format === "wav" ? wavLayout(only.bytes) : undefined;
  if (only && layout?.supported && layout.frames) {
    const info = wavInfo(only.bytes, layout);
    return { bytes: only.bytes, format: "wav", mimeType: "audio/wav", sampleRate: info.sampleRate!, channels: info.channels!,
      durationSeconds: info.durationSeconds!, parts: [{ startSeconds: 0, durationSeconds: info.durationSeconds!, resampled: false }] };
  }
  // Technical joins get the technical pause only, never a performance pause (AUD-008).
  const pause = pauseMs ?? param(module.parameters, "chunkSilenceMs", 120);
  return assemble(configuration, synthesis.parts.map((part) => ({ bytes: part.bytes, pauseAfterMs: pause })), signal, module);
}

/** Technical segmentation of a text for a service (or the module's limit alone). Independent of Director. */
export async function segmentText(configuration: ProjectConfiguration, request: unknown): Promise<TextChunks> {
  const operation = "speech.segment";
  if (!isRecord(request) || typeof request.text !== "string" || !hasSpeech(request.text)) {
    throw new FrameworkError("VALIDATION", operation, "Expected { text, maxCharacters?, serviceId? }");
  }
  if (request.maxCharacters !== undefined && (typeof request.maxCharacters !== "number" || !(request.maxCharacters >= 1))) {
    throw new FrameworkError("VALIDATION", operation, "maxCharacters must be a positive number");
  }
  const module = resolveModule(configuration, "technicalSegmentation")!;
  const limit = chunkLimit(configuration, module, typeof request.serviceId === "string" ? request.serviceId : undefined,
    request.maxCharacters as number | undefined);
  return technicalChunks(configuration, request.text, limit, module, request.signal instanceof AbortSignal ? request.signal : undefined);
}

/** Long single-voice speech (no Director, no LLM): technical segmentation, one request per chunk, in order, then assembly. */
export async function longSpeech(configuration: ProjectConfiguration, request: unknown, cache?: SpeechCacheStorage, mode: CacheMode = "use"):
  Promise<import("../../contracts/index.js").LongSpeech> {
  const operation = "speech.generateLong";
  if (!isRecord(request) || typeof request.text !== "string" || !hasSpeech(request.text)) {
    throw new FrameworkError("VALIDATION", operation, "Expected { presetId | voiceId | voice, text }");
  }
  if (request.text.length > 200_000) throw new FrameworkError("VALIDATION", operation, "Text is longer than 200000 characters");
  const { text, signal, onProgress, maxCharacters, cache: _cache, ...target } = request as Record<string, unknown>;
  const started = performance.now();
  const module = resolveModule(configuration, "technicalSegmentation")!;
  const settings = configuration.speech.resolve(target as SpeechTarget);
  const limit = chunkLimit(configuration, module, settings.serviceId, typeof maxCharacters === "number" ? maxCharacters : undefined);
  const synthesis = await synthesize(configuration, target as SpeechTarget, text as string, { limit, module, ...(cache && { cache }), mode,
    ...(signal instanceof AbortSignal && { signal }),
    ...(typeof onProgress === "function" && { onChunk: (completed: number, total: number) => {
      try { (onProgress as (progress: { completed: number; total: number }) => void)({ completed, total }); } catch { /* ignored */ }
    } }) });
  const joined = await joinChunks(configuration, synthesis, signal instanceof AbortSignal ? signal : undefined);
  return { ...joined, settings: synthesis.settings, chunks: synthesis.chunks, elapsedMs: Math.round(performance.now() - started) };
}

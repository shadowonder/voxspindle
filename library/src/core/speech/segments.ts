import { speechTextParts } from "../../contracts/spoken.js";
// Units of independent speech generation (038). Sentences come from the platform segmenter already used for Scripts
// (`Intl.Segmenter`), paragraphs from line breaks, and anything longer than the technical limit from the configured
// technical segmentation, so a custom `technicalSegmentation` behavior applies here too. Pure apart from that module;
// never an LLM. Source text is never changed: units are ranges of it (or caller-supplied strings), trimmed of whitespace.
import { FrameworkError, codePoints, hasSpeech, isRecord, quotePairs } from "../../contracts/index.js";
import type { SegmentBoundary, SegmentationMode, ScriptPacing, SpeechSourceMapping, SuppliedSegment, TextRange } from "../../contracts/index.js";
import type { ProjectConfiguration } from "../configuration/project.js";
import { resolveModule } from "../director/modules.js";
import { chunkLimit, technicalChunks } from "../director/synthesis.js";
import { sentenceRanges } from "../script/document.js";

export const segmentationModes: readonly SegmentationMode[] = Object.freeze(["sentence", "paragraph", "technical", "none"]);
export const defaultMinCharacters = 12;

export interface TextUnit {
  text: string;
  start?: number;
  end?: number;
  /** The boundary after this unit; `end` after the last unit of the text. */
  after: SegmentBoundary | "end";
}
export interface SegmentOptions {
  mode: SegmentationMode;
  maxCharacters?: number | undefined;
  minCharacters?: number | undefined;
  serviceId?: string | undefined;
  signal?: AbortSignal | undefined;
  operation: string;
}

const trimmed = (text: string, start: number, end: number) => {
  while (start < end && /\s/u.test(text[start]!)) start++;
  while (end > start && /\s/u.test(text[end - 1]!)) end--;
  return { start, end };
};

/** Paragraph ranges: text between line breaks, trimmed, with something to speak. */
function paragraphs(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let at = 0;
  for (const line of text.split("\n")) {
    const range = trimmed(text, at, at + line.length);
    if (range.end > range.start && hasSpeech(text.slice(range.start, range.end))) out.push(range);
    at += line.length + 1;
  }
  return out;
}

/** Sentences of one paragraph, short ones joined to the next (and text without speech joined to a neighbour). */
function sentencesOf(text: string, paragraph: { start: number; end: number }, min: number, limit: number): { start: number; end: number }[] {
  const local = sentenceRanges(text.slice(paragraph.start, paragraph.end)).map((range) =>
    ({ start: range.start + paragraph.start, end: range.end + paragraph.start }));
  const out: { start: number; end: number }[] = [];
  for (const range of local) {
    const previous = out.at(-1);
    const speakable = hasSpeech(text.slice(range.start, range.end));
    if (previous && (!speakable || (codePoints(text.slice(previous.start, previous.end)) < min &&
        codePoints(text.slice(previous.start, range.end)) <= limit))) previous.end = range.end;
    else out.push({ ...range });
  }
  // A leading unit without speech joins the next one; a short last sentence joins the one before it.
  if (out.length > 1 && !hasSpeech(text.slice(out[0]!.start, out[0]!.end))) { out[1]!.start = out[0]!.start; out.shift(); }
  const last = out.at(-1);
  const before = out.at(-2);
  if (last && before && codePoints(text.slice(last.start, last.end)) < min && codePoints(text.slice(before.start, last.end)) <= limit) {
    before.end = last.end;
    out.pop();
  }
  return out.filter((range) => hasSpeech(text.slice(range.start, range.end)));
}

/** The units of a text (or of caller-supplied units) for independent generation, with the boundary after each. */
export async function speechUnits(configuration: ProjectConfiguration, input: string | readonly SuppliedSegment[], options: SegmentOptions): Promise<TextUnit[]> {
  const { operation, mode } = options;
  const module = resolveModule(configuration, "technicalSegmentation")!;
  const limit = chunkLimit(configuration, module, options.serviceId, options.maxCharacters);
  const min = options.minCharacters ?? defaultMinCharacters;
  // Long pieces are split by the technical segmentation; its joins are technical.
  const split = async (text: string, offset: number | undefined, after: TextUnit["after"]): Promise<TextUnit[]> => {
    if (mode === "none" || codePoints(text) <= limit) {
      const range = trimmed(text, 0, text.length);
      return [{ text: text.slice(range.start, range.end), ...(offset !== undefined && { start: offset + range.start, end: offset + range.end }), after }];
    }
    const { chunks } = await technicalChunks(configuration, text, limit, module, options.signal);
    return chunks.map((chunk, index) => ({ text: chunk.text, ...(offset !== undefined && { start: offset + chunk.start, end: offset + chunk.end }),
      after: index === chunks.length - 1 ? after : "technical" as const }));
  };
  const units: TextUnit[] = [];
  if (typeof input !== "string") {
    for (const item of input) {
      const text = typeof item === "string" ? item : item.text;
      if (!hasSpeech(text)) continue;
      const after = typeof item === "string" ? "sentence" : item.after ?? "sentence";
      units.push(...await split(text, undefined, after));
    }
  } else if (mode === "none" || mode === "technical") {
    if (hasSpeech(input)) {
      if (mode === "none") units.push(...await split(input, 0, "end"));
      else {
        const { chunks } = await technicalChunks(configuration, input, limit, module, options.signal);
        const starts = new Set(sentenceRanges(input).map((range) => range.start));
        for (const [index, chunk] of chunks.entries()) {
          const next = chunks[index + 1];
          let sentence = false;
          if (next) for (let at = chunk.end; at <= next.start && !sentence; at++) sentence = starts.has(at);
          units.push({ text: chunk.text, start: chunk.start, end: chunk.end, after: !next ? "end"
            : input.slice(chunk.end, next.start).includes("\n") ? "paragraph" : sentence ? "sentence" : "technical" });
        }
      }
    }
  } else {
    for (const paragraph of paragraphs(input)) {
      const pieces = mode === "paragraph" ? [paragraph] : sentencesOf(input, paragraph, min, limit);
      for (const [index, piece] of pieces.entries()) {
        units.push(...await split(input.slice(piece.start, piece.end), piece.start, index === pieces.length - 1 ? "paragraph" : "sentence"));
      }
    }
  }
  if (!units.length) throw new FrameworkError("VALIDATION", operation, "There is nothing to speak in this text");
  units.at(-1)!.after = "end";
  return units;
}

/** The pause after a unit for its boundary. */
export function pauseAfter(after: TextUnit["after"], pacing: Required<ScriptPacing>): { ms: number; rule: "sentence" | "paragraph" | "technical" | "end" } {
  return after === "end" ? { ms: 0, rule: "end" } : { ms: after === "paragraph" ? pacing.paragraphMs : after === "sentence" ? pacing.sentenceMs
    : pacing.technicalMs, rule: after };
}

/** Validate the segmentation options shared by `segment`, streams and batches. */
export function segmentationOptions(operation: string, value: Record<string, unknown>): { mode?: SegmentationMode; maxCharacters?: number;
  minCharacters?: number } {
  const bad = (message: string) => new FrameworkError("VALIDATION", operation, message);
  if (value.segmentation !== undefined && !segmentationModes.includes(value.segmentation as SegmentationMode)) {
    throw bad(`segmentation must be one of ${segmentationModes.join(", ")}`);
  }
  if (value.maxCharacters !== undefined && (typeof value.maxCharacters !== "number" || !(value.maxCharacters >= 1))) {
    throw bad("maxCharacters must be a positive number");
  }
  if (value.minCharacters !== undefined && (typeof value.minCharacters !== "number" || !Number.isInteger(value.minCharacters) ||
      value.minCharacters < 0 || value.minCharacters > 200)) throw bad("minCharacters must be a whole number from 0 to 200");
  return { ...(value.segmentation !== undefined && { mode: value.segmentation as SegmentationMode }),
    ...(typeof value.maxCharacters === "number" && { maxCharacters: value.maxCharacters }),
    ...(typeof value.minCharacters === "number" && { minCharacters: value.minCharacters }) };
}

/** Caller-supplied units: a list of text or `{ text, after? }`. */
export function suppliedSegments(operation: string, value: unknown): readonly SuppliedSegment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length > 100_000) throw new FrameworkError("VALIDATION", operation, "At most 100000 units");
  for (const item of value) {
    const text = typeof item === "string" ? item : isRecord(item) ? item.text : undefined;
    if (typeof text !== "string" || text.length > 100_000 ||
        (isRecord(item) && item.after !== undefined && !["sentence", "paragraph", "technical"].includes(String(item.after)))) {
      throw new FrameworkError("VALIDATION", operation, "Each unit is text or { text, after?: sentence | paragraph | technical }");
    }
  }
  return value as SuppliedSegment[];
}

// ---------------------------------------------------------------------------------------------
// Source mapping (040): where a unit's spoken text is in the text it was taken from. Computed from the same ranges the
// segmentation produced, never by searching the text; Script preparation rejects a mapping that cannot be verified.
// ---------------------------------------------------------------------------------------------

/** One contiguous piece of spoken text taken from the source: spoken `[at, at + end - start)` is source `[start, end)`. */
export interface SpokenPiece { at: number; start: number; end: number }

/** The exact range of `text` within `[start, end)` of `source` (surrounding whitespace removed), or undefined. */
export function exactRange(source: string, start: number, end: number, text: string): TextRange | undefined {
  if (!(start >= 0 && end <= source.length && start <= end)) return undefined;
  const range = trimmed(source, start, end);
  return range.end > range.start && source.slice(range.start, range.end) === text ? range : undefined;
}

/**
 * Source pieces from the same transform used by `speechTextOf`, verified against the prepared speech text.
 */
export function spokenPieces(source: string, start: number, end: number, spoken: string): SpokenPiece[] | undefined {
  const result = speechTextParts(source.slice(start, end));
  return result.text === spoken ? result.pieces.map((piece) => ({ at: piece.at, start: start + piece.start, end: start + piece.end })) : undefined;
}

/** The source mapping of spoken `[start, end)` through `pieces`. */
export function mapThrough(pieces: readonly SpokenPiece[], start: number, end: number): SpeechSourceMapping | undefined {
  const ranges: TextRange[] = [];
  for (const piece of pieces) {
    const length = piece.end - piece.start;
    const from = Math.max(start, piece.at);
    const to = Math.min(end, piece.at + length);
    if (to > from) ranges.push({ start: piece.start + from - piece.at, end: piece.start + to - piece.at });
  }
  if (!ranges.length) return undefined;
  return { start: ranges[0]!.start, end: ranges.at(-1)!.end, ranges };
}

/** The source mapping of a unit taken directly from `source` (a stream's or batch item's text). */
export function directMapping(source: string, start: number | undefined, end: number | undefined, text: string): SpeechSourceMapping | undefined {
  if (start === undefined || end === undefined) return undefined;
  const range = exactRange(source, start, end, text);
  return range && { start: range.start, end: range.end, ranges: [{ start: range.start, end: range.end }] };
}

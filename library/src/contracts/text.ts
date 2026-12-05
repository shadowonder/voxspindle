// Deterministic text rules shared by Core validation and the built-in Strategies (M6). Pure functions, no I/O.

/** Opening quotation marks and their closing partners. ASCII `"` opens and closes; straight `'` is never a delimiter. */
export const quotePairs: Readonly<Record<string, string>> = Object.freeze({
  "“": "”", "‘": "’", "「": "」", "『": "』", "﹁": "﹂", "＂": "＂",
  "«": "»", "‹": "›", "\"": "\"",
});

const speakable = /[\p{L}\p{N}]/u;
/** Whether a piece of text has anything to speak (a letter or digit). */
export const hasSpeech = (text: string): boolean => speakable.test(text);
/** Length in Unicode code points. */
export const codePoints = (text: string): number => { let count = 0; for (const _ of text) count++; return count; };

/**
 * What is spoken for a source range: surrounding whitespace trimmed and one outer pair of quotation marks removed (any
 * punctuation after the closing mark is kept). `transforms` names what was done, so the change is explicit.
 */
export function speechTextOf(source: string): { text: string; transforms: string[] } {
  const transforms: string[] = [];
  let text = source.trim();
  if (text !== source) transforms.push("trim");
  const close = quotePairs[text[0] ?? ""];
  if (close) {
    const match = new RegExp(`^${escape(text[0]!)}([\\s\\S]*)${escape(close)}([\\p{P}\\s]*)$`, "u").exec(text);
    if (match && (match[1]! + match[2]!).trim() && hasSpeech(match[1]!)) {
      text = (match[1]!.trim() + match[2]!.trim()).trim();
      transforms.push("quotes");
    }
  }
  return { text, transforms };
}
const escape = (value: string) => value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

const languageNames: Readonly<Record<string, string>> = Object.freeze({
  chinese: "zh", mandarin: "zh", cantonese: "zh", "中文": "zh", "汉语": "zh", "普通话": "zh", zh: "zh", "zh-cn": "zh", "zh-tw": "zh",
  english: "en", "american english": "en", "british english": "en", "英语": "en", en: "en", "en-us": "en", "en-gb": "en",
  japanese: "ja", "日语": "ja", ja: "ja", korean: "ko", "韩语": "ko", ko: "ko", spanish: "es", es: "es", french: "fr", fr: "fr",
  hindi: "hi", hi: "hi", italian: "it", it: "it", portuguese: "pt", pt: "pt", german: "de", de: "de", russian: "ru", ru: "ru",
});
/** Canonical code (`zh`, `en`, …) of a language name or code, or undefined (also for `Auto`). */
export function languageCode(name: unknown): string | undefined {
  return typeof name === "string" ? languageNames[name.trim().toLowerCase()] : undefined;
}
/** Canonical codes of a free-text list such as "English, Chinese" or "zh/en". */
export function languageCodes(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return [...new Set(value.split(/[,;/|、，]+/).map(languageCode).filter((code): code is string => !!code))];
}

/**
 * Split `text` into ordered chunks of at most `max` code points, preferring line breaks, then sentence ends, then
 * clause punctuation, then spaces; a hard cut only when nothing else fits. Chunks never start or end with whitespace
 * and together cover every non-whitespace character exactly once.
 */
export function splitSentences(text: string, max: number): { start: number; end: number }[] {
  const chunks: { start: number; end: number }[] = [];
  const limit = Math.max(1, Math.floor(max));
  let position = 0;
  const skip = (at: number) => { while (at < text.length && /\s/u.test(text[at]!)) at++; return at; };
  position = skip(position);
  while (position < text.length) {
    // Find the furthest index (UTF-16) reachable within `limit` code points.
    let end = position, count = 0;
    while (end < text.length && count < limit) { end += text.codePointAt(end)! > 0xffff ? 2 : 1; count++; }
    if (end >= text.length) { pushTrimmed(chunks, text, position, text.length); break; }
    const window = text.slice(position, end);
    const cut = lastBreak(window, /\n/g) ?? lastBreak(window, /[。！？!?…]+["'”’」』）)]*|[.;；](?=\s|["'”’」』）)])/g) ??
      lastBreak(window, /[，,、：:；;—–]+/g) ?? lastBreak(window, /\s+/g);
    const next = cut !== undefined && cut > 0 ? position + cut : end;
    pushTrimmed(chunks, text, position, next);
    position = skip(next);
  }
  return chunks;
}
function lastBreak(window: string, pattern: RegExp): number | undefined {
  let found: number | undefined;
  for (const match of window.matchAll(pattern)) {
    found = match.index! + match[0].length;
  }
  return found !== undefined && window.slice(0, found).trim() ? found : undefined;
}
function pushTrimmed(chunks: { start: number; end: number }[], text: string, start: number, end: number) {
  while (start < end && /\s/u.test(text[start]!)) start++;
  while (end > start && /\s/u.test(text[end - 1]!)) end--;
  if (end > start) chunks.push({ start, end });
}

/**
 * Whether ordered ranges cover every speakable part of `text` exactly once. Gaps may hold whitespace or text without
 * speech (letters or digits), such as a standalone `……` paragraph (M10): nothing there is synthesized. Returns the first
 * problem, or undefined.
 */
export function coverageProblem(text: string, ranges: readonly { start: number; end: number }[]): string | undefined {
  let position = 0;
  for (const [index, range] of ranges.entries()) {
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end > text.length ||
        range.end <= range.start) return `range ${index + 1} is not inside the text`;
    if (range.start < position) return `range ${index + 1} overlaps or is out of order`;
    if (hasSpeech(text.slice(position, range.start))) return `text before range ${index + 1} is not covered`;
    position = range.end;
  }
  if (hasSpeech(text.slice(position))) return "the end of the text is not covered";
  return undefined;
}

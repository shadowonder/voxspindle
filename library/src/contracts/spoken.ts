// One authoritative, pure speech-text transform. Pieces are UTF-16 offsets into the input.
export const quotePairs: Readonly<Record<string, string>> = Object.freeze({
  "“": "”", "‘": "’", "「": "」", "『": "』", "﹁": "﹂", "＂": "＂",
  "«": "»", "‹": "›", "\"": "\"",
});

export const hasSpeech = (text: string): boolean => /[\p{L}\p{N}]/u.test(text);
const escape = (value: string) => value.replace(/[\^$.*+?()[\]{}|]/g, "\\$&");

export function speechTextParts(source: string): { text: string; transforms: string[]; pieces: { at: number; start: number; end: number }[] } {
  const transforms: string[] = [];
  const start = source.length - source.trimStart().length;
  const trimmed = source.trim();
  if (trimmed !== source) transforms.push("trim");
  let text = trimmed;
  let pieces = text ? [{ at: 0, start, end: start + text.length }] : [];
  const close = quotePairs[text[0] ?? ""];
  if (close) {
    const match = new RegExp(`^${escape(text[0]!)}([\\s\\S]*)${escape(close)}([\\p{P}\\s]*)$`, "u").exec(text);
    if (match && (match[1]! + match[2]!).trim() && hasSpeech(match[1]!)) {
      const inner = match[1]!;
      const after = match[2]!;
      const first = inner.trim();
      const trailing = after.trim();
      text = (first + trailing).trim();
      pieces = [];
      if (first) {
        const from = start + 1 + inner.length - inner.trimStart().length;
        pieces.push({ at: 0, start: from, end: from + first.length });
      }
      if (trailing) {
        const from = start + 1 + inner.length + close.length + after.length - after.trimStart().length;
        pieces.push({ at: first.length, start: from, end: from + trailing.length });
      }
      transforms.push("quotes");
    }
  }
  return { text, transforms, pieces };
}

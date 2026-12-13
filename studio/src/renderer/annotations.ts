// Presentation only: native DOM and JavaScript strings share UTF-16 offsets.
export function actorColor(id: string): string {
  let hash = 2166136261;
  for (const unit of id) hash = Math.imul(hash ^ unit.charCodeAt(0), 16777619);
  // Spread sequential IDs around the hue wheel instead of clustering them at a few remainders.
  const hue = Math.round((((hash >>> 0) * 0.618033988749895) % 1) * 360);
  return `hsl(${hue} 60% 82%)`;
}
export function fragments(start: number, end: number, ranges: { start: number; end: number }[]) {
  const points = [...new Set([start, end, ...ranges.flatMap((item) => [item.start, item.end]).filter((at) => at > start && at < end)])].sort((a, b) => a - b);
  return points.slice(0, -1).map((at, index) => ({ start: at, end: points[index + 1]! }));
}

/** Fill sentence gaps with verbatim whitespace, keeping DOM text identical to source. */
export function documentSpans(length: number, sentences: { start: number; end: number }[]) {
  const out: { start: number; end: number; sentence: boolean }[] = [];
  let at = 0;
  for (const item of sentences) {
    if (item.start > at) out.push({ start: at, end: item.start, sentence: false });
    out.push({ ...item, sentence: true }); at = item.end;
  }
  if (at < length) out.push({ start: at, end: length, sentence: false });
  return out;
}

/** Read a presentation-layer hit position; this never changes domain ranges. */
export function pointOffset(root: HTMLElement, x: number, y: number): number | undefined {
  const browser = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
  const caret = browser.caretRangeFromPoint?.(x, y);
  if (!caret || !root.contains(caret.startContainer)) return;
  const prefix = document.createRange(); prefix.selectNodeContents(root); prefix.setEnd(caret.startContainer, caret.startOffset);
  return prefix.toString().length;
}

/**
 * The sentence (from the SDK's sentence list) that holds a caret offset: the one containing it, else the one ending at it
 * (a caret right after a sentence's final punctuation still edits that sentence). Presentation only.
 */
export function sentenceAt(sentences: readonly { start: number; end: number }[], at: number): { start: number; end: number } | undefined {
  return sentences.find((item) => item.start <= at && at < item.end) ?? sentences.find((item) => item.end === at);
}

/** Selection scope for display: code points and the sentences it touches. */
export function selectionScope(text: string, sentences: readonly { start: number; end: number }[], start: number, end: number) {
  return { characters: [...text.slice(start, end)].length, sentences: sentences.filter((item) => item.start < end && item.end > start).length };
}

/** The first rendered box of the character at a UTF-16 offset in the mirror (presentation geometry only). */
export function offsetRect(root: HTMLElement, offset: number): DOMRect | undefined {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let at = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text, length = node.data.length;
    if (offset < at + length) {
      const range = document.createRange(); range.setStart(node, offset - at); range.setEnd(node, Math.min(length, offset - at + 1));
      return range.getClientRects()[0] ?? range.getBoundingClientRect();
    }
    at += length;
  }
}

/**
 * Width weight of a unit: its letters, digits and pictographs (code points). Whitespace and punctuation weigh nothing, so
 * a punctuation-only unit keeps only the minimum width. Presentation only: the SDK's text is never re-segmented.
 */
export function readableWeight(text: string): number {
  return text.match(/[\p{L}\p{N}\p{Extended_Pictographic}]/gu)?.length ?? 0;
}

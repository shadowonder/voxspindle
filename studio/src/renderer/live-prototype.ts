/** Temporary, deterministic Studio exploration. This never invokes speech or changes a Script. */
export type GenerationState = "queued" | "generating" | "ready" | "failed" | "cancelled";
export type PlaybackState = "not-played" | "playing" | "paused" | "played" | "skipped";

// Completion 2 arrives before 1; 3 fails. Two requests can be generating together.
const readyAt = [2, 6, 4, 8, 7, 11, 10, 13, 15, 14];
export function generationState(index: number, tick: number): GenerationState {
  const ready = readyAt[index] ?? 16 + index * 2;
  if (index === 3 && tick >= ready) return "failed";
  if (index === 8 && tick >= ready) return "cancelled";
  if (tick >= ready) return "ready";
  return tick >= Math.max(0, ready - 3) ? "generating" : "queued";
}

export const prototypeScript = `晨光照进排练室。林问：“现在开始吗？”陈答：“再等一秒。” The cue light turns green. 😀

这一句故意写得很长，包含中文、English words、一个 emoji 🎧 和连续的修饰语，让它在窄窗口中自然跨过好几行，同时仍保留同一个连续文档中的原始字符位置。旁边的短句也在同一段。

“我听见了。”林轻声说。陈点头：“继续。” Outside, the rain gets louder. The recording carries on. 最后一句结束。`
  + Array.from({ length: 24 }, (_, index) => `\n\n第${index + 2}页的台词仍在同一份 Script 中。林把纸翻到下一页，轻声核对每一句话的顺序。Chen reads the next cue aloud, then waits for the recorder. 风从窗边吹过，排练继续。`).join("");

/** Compare every rendered UTF-16 character's rectangle with and without all prototype paint classes. */
export function checkDecorationGeometry(root: HTMLElement): { characters: number; moved: number; linesBefore: number; linesAfter: number } {
  const decorated = [...root.querySelectorAll<HTMLElement>(".sentence")];
  const paint = ["demo-queued", "demo-generating", "demo-ready", "demo-failed", "demo-cancelled", "playback-playing", "playback-paused", "playback-played", "playback-waiting", "playback-not-played"];
  const saved = decorated.map((element) => paint.filter((name) => element.classList.contains(name)));
  const rectangles = () => {
    const values: { left: number; top: number; width: number; height: number }[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      for (let at = 0; at < (node.textContent?.length ?? 0); at++) {
        const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + 1);
        const rect = range.getBoundingClientRect();
        values.push({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
      }
    }
    return values;
  };
  try {
    for (const element of decorated) element.classList.remove(...paint);
    const before = rectangles();
    decorated.forEach((element, index) => element.classList.add(...saved[index]!));
    const after = rectangles();
    const moved = before.reduce((count, item, index) => {
      const next = after[index];
      return count + (!next || ["left", "top", "width", "height"].some((key) => Math.abs(item[key as keyof typeof item] - next[key as keyof typeof item]) > .01) ? 1 : 0);
    }, 0) + Math.max(0, after.length - before.length);
    return { characters: before.length, moved, linesBefore: new Set(before.map((item) => item.top.toFixed(2))).size,
      linesAfter: new Set(after.map((item) => item.top.toFixed(2))).size };
  } finally {
    decorated.forEach((element, index) => { element.classList.remove(...paint); element.classList.add(...saved[index]!); });
  }
}

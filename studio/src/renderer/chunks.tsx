import { useEffect, useRef, useState } from "react";

export { readableWeight } from "./annotations.ts";

/** One SDK speech unit as Chunk Navigation shows it. The caller derives every fact; this component owns none of them. */
export interface ChunkSegment {
  /** SDK unit number, passed back to `onSelect`. */
  unit: number;
  /** Relative width: readable characters of the unit's prepared speech text (see `readableWeight`). */
  weight: number;
  generation: "waiting" | "generating" | "generated" | "failed";
  /** On the Player's timeline now. A unit generated out of order behind a gap is generated but not yet playable. */
  playable: boolean;
  /** Its audio played to the end in this generation context. */
  played: boolean;
  current: boolean;
  /** Tooltip: a title, an excerpt of the original text and further known facts. Unknown facts are left out. */
  tip: { title: string; excerpt: string; details: string[] };
}

const triangle = (direction: "left" | "right") => <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
  <path d={direction === "left" ? "M7.5 1.5v7L2 5z" : "M2.5 1.5v7L8 5z"} fill="currentColor" /></svg>;

/**
 * Chunk Navigation: the Script's speech units as one thin weighted bar. Click a playable unit to play it (`onSelect`).
 * Widths are fixed by the units' text, so positions stay put while units generate and play. Three controls at the right
 * move only the bar's own view: to the beginning, to the end, or back to tracking (the current unit stays centered).
 * Manual horizontal scrolling and the beginning/end controls suspend tracking; nothing here touches playback.
 */
export function ChunkNavigation({ segments, onSelect }: { segments: ChunkSegment[]; onSelect: (unit: number) => void }) {
  const [hover, setHover] = useState<{ index: number; x: number }>();
  const [tracking, setTracking] = useState(true);
  const [edges, setEdges] = useState({ start: true, end: true });
  const frame = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const current = segments.findIndex((item) => item.current);
  const measure = () => {
    const bar = track.current;
    if (bar) setEdges({ start: bar.scrollLeft <= 1, end: bar.scrollLeft + bar.clientWidth >= bar.scrollWidth - 1 });
  };
  const center = () => {
    const bar = track.current, element = bar?.children[current] as HTMLElement | undefined;
    if (bar && element) bar.scrollLeft = element.offsetLeft + element.offsetWidth / 2 - bar.clientWidth / 2;
  };
  const scrollTo = (left: number) => { setTracking(false); if (track.current) track.current.scrollLeft = left; };
  useEffect(() => { if (tracking) center(); measure(); }, [current, tracking, segments.length]);
  useEffect(() => {
    const bar = track.current;
    if (!bar) return;
    const observer = new ResizeObserver(() => { if (tracking) center(); measure(); }); observer.observe(bar);
    return () => observer.disconnect();
  }, [tracking, current]);
  const show = (index: number, element: HTMLElement) => {
    const outer = frame.current!.getBoundingClientRect(), rect = element.getBoundingClientRect();
    setHover({ index, x: rect.left + rect.width / 2 - outer.left });
  };
  const tip = hover && segments[hover.index]?.tip;
  return <div className="chunk-nav" ref={frame} data-testid="chunk-nav" onMouseLeave={() => setHover(undefined)}>
    <div className="chunk-track" ref={track} role="group" aria-label="Speech units" onScroll={() => { setHover(undefined); measure(); }}
      onWheel={(event) => { if (event.deltaX !== 0 || event.shiftKey) setTracking(false); }}>
      {segments.map((item, index) => {
        const state = item.current ? "current" : item.played ? "played" : item.generation === "generated" ? item.playable ? "ready" : "held" : item.generation;
        return <button key={item.unit} type="button" tabIndex={-1} className={`chunk ${state}`} data-unit={item.unit} data-state={state}
          style={{ flexGrow: item.weight }} aria-label={item.tip.title} aria-current={item.current || undefined} aria-disabled={!item.playable}
          onMouseEnter={(event) => show(index, event.currentTarget)} onFocus={(event) => show(index, event.currentTarget)}
          onClick={() => { if (item.playable) onSelect(item.unit); }} />;
      })}
    </div>
    <div className="chunk-controls">
      <button type="button" className="chunk-control" data-testid="chunk-start" disabled={edges.start} aria-label="Scroll to the beginning"
        title="Scroll to the beginning" onClick={() => scrollTo(0)}>{triangle("left")}</button>
      <button type="button" className={`chunk-control chunk-center${tracking ? " tracking" : ""}`} data-testid="chunk-track" disabled={!segments.length}
        aria-pressed={tracking} aria-label="Center the current unit and keep it centered"
        title={tracking ? "Keeping the current unit centered" : "Center the current unit and keep it centered"}
        onClick={() => { setTracking(true); center(); }}><span className="chunk-dot" /></button>
      <button type="button" className="chunk-control" data-testid="chunk-end" disabled={edges.end} aria-label="Scroll to the end"
        title="Scroll to the end" onClick={() => scrollTo(track.current?.scrollWidth ?? 0)}>{triangle("right")}</button>
    </div>
    {tip && <div className="chunk-tip" role="tooltip" style={{ left: Math.max(130, Math.min(hover.x, (frame.current?.clientWidth ?? 0) - 130)) }}>
      <strong>{tip.title}</strong>{tip.excerpt && <span className="chunk-excerpt">{tip.excerpt}</span>}{tip.details.map((line) => <span key={line}>{line}</span>)}
    </div>}
  </div>;
}

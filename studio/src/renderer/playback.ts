// Pure logical-timeline rules for the one Global Player. No audio, no React: the hook in player.tsx owns execution.
import type { ProgressiveView } from "../bridge/protocol.ts";

/** One contiguous ready speech unit on the logical timeline, in original media seconds (pause included in `end`). */
export interface TimelinePart { unit: number; start: number; audioEnd: number; end: number }

/** The contiguous ordered available prefix: a unit behind a gap is generated but not yet playable. */
export function timeline(units: ProgressiveView["units"] | undefined): { parts: TimelinePart[]; duration: number } {
  const parts: TimelinePart[] = [];
  let duration = 0;
  for (const unit of units ?? []) {
    if (!unit.ready) break;
    const start = duration;
    duration += unit.duration + unit.pauseMs / 1000;
    parts.push({ unit: unit.unit, start, audioEnd: start + unit.duration, end: duration });
  }
  return { parts, duration };
}

/** Seconds into a unit after which Previous restarts the unit instead of moving to the one before. */
export const restartThreshold = 1.5;

/**
 * Speech-unit navigation at actual unit boundaries, never fixed skips. `next` is undefined when the following unit is
 * not playable; `blocked` then says truthfully why (still generating, or failed).
 */
export function neighbours(units: ProgressiveView["units"], parts: TimelinePart[], unit: number, position: number) {
  const index = parts.findIndex((part) => part.unit === unit);
  if (index < 0) return { index, previous: undefined, next: undefined, blocked: undefined };
  const part = parts[index]!;
  const previous = position - part.start > restartThreshold || index === 0 ? part.start : parts[index - 1]!.start;
  const next = parts[index + 1]?.start;
  const following = units[units.findIndex((item) => item.unit === unit) + 1];
  const blocked = next !== undefined || !following ? undefined
    : following.state === "failed" || following.state === "cancelled" ? "failed" as const : "pending" as const;
  return { index, previous, next, blocked };
}

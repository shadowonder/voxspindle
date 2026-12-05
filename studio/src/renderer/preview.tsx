import { useEffect, useState } from "react";
import type { PreviewTarget, ReadinessView, Snapshot, Take } from "../bridge/protocol.ts";
import { ErrorBox, Field, ReadinessList, message, voiceLabel } from "./common.tsx";
import type { Problem } from "./common.tsx";

export const sampleText = "你为什么现在才回来？我已经等了你很久了。";

export interface Player {
  current: string | undefined;
  playing: boolean;
  play(take: Take): Promise<void>;
  /** Play Host audio that is not a take (reference audio, Voice Lab audio). `key` must change when the audio does. */
  playAudio(key: string, load: () => Promise<{ mimeType: string; data: string }>): Promise<void>;
  pause(): void;
  exportTake(take: Take): void;
  /** M5: keep a character preview in its workspace. */
  saveTake(take: Take): Promise<void>;
}
export type Generate = (target: PreviewTarget, text: string, label: string) => Promise<void>;

const seconds = (ms: number | null) => ms === null ? "" : `${(ms / 1000).toFixed(1)} s`;

export function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** A play/pause toggle for non-take audio. */
export function PlayButton({ player, audioKey, load, label, testid, disabled }: {
  player: Player; audioKey: string; load: () => Promise<{ mimeType: string; data: string }>; label: string; testid: string; disabled?: boolean;
}) {
  const active = player.current === audioKey && player.playing;
  return <button type="button" className="secondary small" data-testid={testid} disabled={disabled}
    onClick={() => active ? player.pause() : void player.playAudio(audioKey, load)}>{active ? "❚❚ Pause" : `▶ ${label}`}</button>;
}

const kinds: Record<Take["kind"], string> = { preset: "Preset", voice: "Voice", draft: "Unsaved", lab: "Voice Lab", character: "Character" };

export function TakeRow({ take, player }: { take: Take; player: Player }) {
  const now = useNow(take.state === "running");
  const active = player.current === take.id && player.playing;
  return <div className={`take ${take.state}`} data-testid={`take-${take.state}`} data-take={take.id}>
    <div className="take-head">
      <span className="tag">{kinds[take.kind]}</span>
      <strong>{take.label}</strong>
      <span className="muted">{take.voice}{take.prompt ? ` · “${take.prompt.slice(0, 40)}${take.prompt.length > 40 ? "…" : ""}”` : ""}</span>
    </div>
    <div className="take-text">{take.text}</div>
    <div className="take-status">
      {take.state === "running" && <span role="status" data-testid="take-status">Generating… {seconds(now - take.startedAt)}</span>}
      {take.state === "succeeded" && take.audio && <>
        <button type="button" data-testid={active ? "take-pause" : "take-play"} onClick={() => active ? player.pause() : void player.play(take)}>
          {active ? "❚❚ Pause" : "▶ Play"}</button>
        <button type="button" className="secondary" data-testid="take-export" onClick={() => player.exportTake(take)}>Export…</button>
        {take.saveable && <button type="button" className="secondary" data-testid="take-save" onClick={() => void player.saveTake(take)}>Save to workspace</button>}
        {take.savedAs && <span className="tag accent" data-testid="take-saved">Saved in workspace</span>}
        {take.kind === "character" && !take.saveable && !take.savedAs && <span className="muted small">Preview only</span>}
        <span className="muted">{take.audio.durationSeconds ? `${take.audio.durationSeconds.toFixed(2)} s audio` : take.audio.format}
          {" · "}generated in {seconds(take.elapsedMs)}</span>
      </>}
      {take.state === "cancelled" && <span className="muted">Cancelled after {seconds(take.elapsedMs)}.</span>}
      {take.state === "failed" && take.error && <span className="error-text" role="alert" data-testid="take-error">{take.error.message}</span>}
    </div>
  </div>;
}

/**
 * A small "try it" block shared by the voice, preset and Voice Lab editors: demo text, a compact Generate button that
 * follows Library readiness, and the latest matching take. Nothing is saved by generating.
 */
export function QuickPreview({ snapshot, target, readiness, label, generate, player, testid, match, title = "Quick preview",
  hint = "Uses the editor as it is now, saved or not. Nothing is saved by generating." }: {
  snapshot: Snapshot; target: PreviewTarget | null; readiness: ReadinessView | null; label: string; generate: Generate; player: Player;
  testid: string; match: (take: Take) => boolean; title?: string; hint?: string;
}) {
  const [text, setText] = useState(sampleText);
  const [error, setError] = useState<Problem>();
  const running = snapshot.takes.some((take) => take.state === "running");
  const latest = snapshot.takes.find(match);
  const blocked = !target || !readiness?.ready;
  return <div className="try" data-testid={testid}>
    <h3>{title}</h3>
    <p className="muted small">{hint}</p>
    <textarea rows={2} value={text} data-testid={`${testid}-text`} onChange={(event) => setText(event.target.value)} />
    <div className="actions">
      <button type="button" className="small" data-testid={`${testid}-generate`} disabled={running || !text.trim() || blocked}
        title={blocked ? readiness?.issues.map((issue) => issue.message).join("\n") ?? "Checking…" : ""}
        onClick={async () => {
          try { await generate(target!, text, label); setError(undefined); } catch (cause) { setError(message(cause)); }
        }}>{running ? "Generating…" : "Generate demo"}</button>
      {!readiness && target && <span className="muted small">Checking…</span>}
    </div>
    {readiness && !readiness.ready && <ReadinessList readiness={readiness} testid={`${testid}-reasons`} />}
    <ErrorBox error={error} />
    {latest && <TakeRow take={latest} player={player} />}
  </div>;
}

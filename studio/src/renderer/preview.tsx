import { useEffect, useRef, useState } from "react";
import type { PreviewTarget, ReadinessView, Snapshot, Take } from "../bridge/protocol.ts";
import type { Call } from "./common.tsx";
import { ErrorBox, Field, ReadinessList, message, voiceLabel } from "./common.tsx";
import type { Problem } from "./common.tsx";
import type { Playback } from "./player.tsx";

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
  /** The one Global Player's playback facts and operations (current unit, source mapping, stop, navigation). */
  playback: Playback;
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

/** A short fingerprint of the Project configuration: preview audio keyed by it is requested again after any change. */
function configurationKey(document: unknown): string {
  let hash = 2166136261;
  for (const unit of JSON.stringify(document ?? null)) hash = Math.imul(hash ^ unit.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(36);
}
class Superseded extends Error {}

const listenIcons = {
  reference: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2 7v2M5 4.5v7M8 2.5v11M11 5v6M14 7v2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none" /></svg>,
  sample: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 2.8v10.4c0 .5.5.8.9.5l7.8-5.2c.4-.3.4-.8 0-1L4.9 2.3c-.4-.3-.9 0-.9.5Z" fill="currentColor" /><path d="M13 1.2v2.6M11.7 2.5h2.6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /></svg>,
  busy: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 2a6 6 0 1 0 6 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" fill="none" /></svg>,
};

/**
 * Director Casting: hear the selected Actor Preset before applying a Character. The first button plays the Preset voice's
 * reference recording (no synthesis); the second speaks the standard sample with the Preset's effective settings through
 * the Host and the SDK speech cache. Both play in the one Global Player. Nothing is applied, cast or saved.
 * `owner` names what the choice belongs to (the proposal); with the Preset, the Project session and the Script it bounds a
 * request's life: a result that arrives after any of them changed, after a newer request here, or after unmount (Apply,
 * Dismiss) never plays and reports nothing. The Player itself drops a load overtaken by newer playback anywhere.
 */
export function PresetListen({ snapshot, call, player, presetId, owner, testid }: {
  snapshot: Snapshot; call: Call; player: Player; presetId: string | null; owner: string; testid: string;
}) {
  const [pending, setPending] = useState<number>();
  const [error, setError] = useState<string>();
  // The number of the only request whose result may still play here: each request takes the next one, and so does any
  // change of what the selection belongs to and the unmount.
  const latest = useRef(0);
  const scope = `${snapshot.project?.session}:${snapshot.workbench.opening}:${owner}:${presetId}`;
  useEffect(() => { latest.current++; setPending(undefined); setError(undefined); return () => { latest.current++; }; }, [scope]);
  const document = snapshot.project?.document;
  const preset = presetId ? document?.presets.find((item) => item.id === presetId) : undefined;
  const voice = preset ? document?.voices.find((item) => item.id === preset.voiceId) : undefined;
  const source = voice?.source as { type?: string; assetId?: string } | undefined;
  const reference = voice && source?.type === "reference" && source.assetId ? { id: String(voice.id), key: `voice:${String(voice.id)}:${source.assetId}` } : undefined;
  async function listen(key: string, load: Parameters<Playback["playAudio"]>[1], busy: boolean) {
    const request = ++latest.current;
    setPending(busy ? request : undefined); setError(undefined);
    try {
      await player.playback.playAudio(key, async () => {
        const result = await load();
        if (latest.current !== request) throw new Superseded();
        return result;
      });
    } catch (cause) {
      if (!(cause instanceof Superseded) && latest.current === request) setError(message(cause).text);
    } finally { setPending((value) => value === request ? undefined : value); }
  }
  const busy = pending !== undefined;
  return <>
    <button type="button" className="listen-button" data-testid={`${testid}-reference`} disabled={!reference}
      aria-label="Play reference recording" title={reference ? `Play the reference recording of ${String(voice!.name)}` : "This Preset's voice has no reference recording"}
      onClick={() => { if (reference) void listen(reference.key, async () => (await call("voiceAudio", { id: reference.id })).result, false); }}>{listenIcons.reference}</button>
    <button type="button" className={`listen-button${busy ? " busy" : ""}`} data-testid={`${testid}-sample`} disabled={!presetId || busy}
      aria-label="Generate and play a sample" title={busy ? "Generating the sample…" : "Generate and play “使用这一个声线播放。” with this Preset"}
      onClick={() => { if (presetId) void listen(`casting:${presetId}:${configurationKey(document)}`,
        async () => (await call("castingPreview", { presetId })).result, true); }}>{busy ? listenIcons.busy : listenIcons.sample}</button>
    {error && <small className="listen-error" role="alert" data-testid={`${testid}-error`}>{error}</small>}
  </>;
}

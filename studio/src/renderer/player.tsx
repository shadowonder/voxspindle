import { useEffect, useRef, useState } from "react";
import type { ProgressiveView } from "../bridge/protocol.ts";
import { blobUrl } from "./common.tsx";
import type { Call } from "./common.tsx";
import { neighbours, timeline } from "./playback.ts";
import type { TimelinePart } from "./playback.ts";

type AudioData = { mimeType: string; data: string };
type SourceRange = NonNullable<ProgressiveView["units"][number]["source"]>;

/**
 * What the one Global Player exposes to its presentation and to other Studio components. Facts are read from the shared
 * audio element and the Host's progressive view; nothing here is a second playback store.
 */
export interface Playback {
  /** The active source: ordinary audio by key, or the progressive Script timeline of one generation context. */
  source: { kind: "audio"; key: string } | { kind: "script"; context: string } | undefined;
  /** Ordinary audio key (compatibility with page Play/Pause toggles). */
  current: string | undefined;
  /** Listening intent: the Script timeline may be silent while waiting or pacing and still be "playing". */
  playing: boolean;
  waiting: boolean;
  /** Logical seconds for Script audio, media seconds for ordinary audio. */
  position: number;
  /** Contiguous available duration for Script audio, media duration for ordinary audio. */
  duration: number;
  /** The current speech unit with its SDK identity and authoritative source mapping (Script audio only). */
  unit: { index: number; unit: number; key: string; source: SourceRange | null } | undefined;
  /** Available units on the logical timeline, and the number of units in the active manifest. */
  parts: TimelinePart[]; total: number;
  /** (S2) SDK unit numbers of the active Script context whose audio played to its natural end; seeking or skipping never adds one. */
  played: ReadonlySet<number>;
  canPrevious: boolean; canNext: boolean; nextBlocked: "pending" | "failed" | undefined;
  volume: number; muted: boolean; speed: number;
  playAudio(key: string, load: () => Promise<AudioData>): Promise<void>;
  /** Start or resume the Script timeline (from the paused position, else the beginning). */
  listen(): Promise<void>;
  resume(): Promise<void>;
  pause(): void;
  stop(): void;
  seek(seconds: number): Promise<void>;
  previous(): Promise<void>;
  next(): Promise<void>;
  playUnit(unit: number): Promise<void>;
  setVolume(volume: number): void;
  setMuted(muted: boolean): void;
  setSpeed(rate: number): void;
  /** Props for the single root `<audio>` element; render it exactly once, outside any presentation. */
  audioProps: React.AudioHTMLAttributes<HTMLAudioElement> & { ref: React.RefObject<HTMLAudioElement | null> };
}

export const speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];
const none: ReadonlySet<number> = new Set();

/** One audio element for completed takes, saved audio and progressive Script units. */
export function usePlayback(call: Call, session: string | undefined, opening: string | undefined, stream: ProgressiveView | undefined,
  report: (cause: unknown) => void): Playback {
  const element = useRef<HTMLAudioElement | null>(null);
  const urls = useRef(new Map<string, string>());
  const unitUrl = useRef<string | undefined>(undefined);
  const [current, setCurrent] = useState<string>();
  const [progress, setProgress] = useState({ context: "", unit: -1, position: 0, intent: false, waiting: false, mode: false });
  const progressRef = useRef(progress); progressRef.current = progress;
  const ownership = useRef(session); ownership.current = session;
  const playback = useRef(0);
  const silence = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const silenceEnd = useRef(0);
  const [speed, setSpeedState] = useState(1);
  const speedRef = useRef(1);
  const [volume, setVolumeState] = useState(1);
  const [muted, setMutedState] = useState(false);
  const [elementPlaying, setElementPlaying] = useState(false);
  const [media, setMedia] = useState({ time: 0, duration: 0 });
  const [played, setPlayed] = useState<{ context: string; units: ReadonlySet<number> }>({ context: "", units: new Set() });
  const { parts: index, duration } = timeline(stream?.units);
  const live = useRef({ stream, index, duration, opening }); live.current = { stream, index, duration, opening };
  const update = (change: Partial<typeof progress>) => setProgress((previous) => ({ ...previous, ...change }));
  const clearSilence = () => { if (silence.current) clearTimeout(silence.current); silence.current = undefined; silenceEnd.current = 0; };
  const releaseUnit = () => { if (unitUrl.current) URL.revokeObjectURL(unitUrl.current); unitUrl.current = undefined; };
  /** Every new source resets playbackRate to defaultPlaybackRate; keep both equal so speed survives unit transitions. */
  const applyRate = (audio: HTMLAudioElement) => { audio.defaultPlaybackRate = speedRef.current; audio.playbackRate = speedRef.current; };
  function stopProgressive() {
    // load() discards the queued "pause" event, so the playing flag is cleared here, not by onPause.
    playback.current++; clearSilence(); element.current?.pause(); releaseUnit(); setElementPlaying(false);
    if (element.current) { element.current.removeAttribute("src"); element.current.load(); }
    setProgress({ context: "", unit: -1, position: 0, intent: false, waiting: false, mode: false });
  }
  useEffect(() => { if (element.current) element.current.preservesPitch = true; }, []);
  useEffect(() => () => {
    stopProgressive();
    for (const url of urls.current.values()) URL.revokeObjectURL(url);
    urls.current.clear(); setCurrent(undefined);
  }, [session]);
  useEffect(() => {
    if (progressRef.current.mode && progressRef.current.context !== stream?.context) stopProgressive();
  }, [stream?.context]);
  useEffect(() => {
    const state = progressRef.current;
    if (state.mode && state.waiting && !stream?.active) { update({ waiting: false, intent: false }); return; }
    if (state.mode && state.waiting && state.intent && live.current.duration > state.position + 0.001) void seek(state.position, true).catch(() => update({ intent: false, waiting: false }));
  }, [duration, stream?.active]);
  /** Ordinary audio replaces the progressive source, but leaves Script generation independent. */
  async function playAudio(key: string, load: () => Promise<AudioData>) {
    if (progressRef.current.mode) stopProgressive();
    const owner = ownership.current, request = ++playback.current;
    const audio = element.current!;
    let url = urls.current.get(key);
    if (!url) {
      const data = await load();
      if (owner !== ownership.current || request !== playback.current) return;
      url = blobUrl(data); urls.current.set(key, url);
    }
    if (audio.src !== url) audio.src = url;
    applyRate(audio);
    setCurrent(key);
    try { await audio.play(); } catch (cause) {
      if (owner !== ownership.current || request !== playback.current) return;
      throw cause;
    }
  }
  async function seek(seconds: number, intent = progressRef.current.intent) {
    const { stream: source, index: parts, duration: max, opening: document } = live.current;
    if (!source || !document) return;
    const position = Math.max(0, Math.min(seconds, max));
    const request = ++playback.current;
    clearSilence(); element.current?.pause();
    setCurrent(undefined);
    const part = parts.find((item) => position < item.end - 0.001) ?? parts.at(-1);
    // Nothing playable yet, or at the available edge: wait while generation continues (listening intent kept), else stop.
    if (!source.active && (!part || position >= max - 0.001)) {
      update({ context: source.context, position, unit: part?.unit ?? -1, intent: false, waiting: false, mode: true }); return;
    }
    if (!part || position >= max - 0.001) {
      update({ context: source.context, position, unit: part?.unit ?? -1, intent, waiting: intent && source.active, mode: true }); return;
    }
    update({ context: source.context, position, unit: part.unit, intent, waiting: false, mode: true });
    if (position >= part.audioEnd - 0.001) {
      releaseUnit();
      if (intent) {
        const remaining = Math.max(0, (part.end - position) * 1000 / speedRef.current);
        silenceEnd.current = Date.now() + remaining;
        silence.current = setTimeout(() => { if (request === playback.current) void seek(part.end, true).catch(() => update({ intent: false })); }, remaining);
      }
      return;
    }
    try {
      const response = await call("workbenchUnitAudio", { opening: document, context: source.context, unit: part.unit });
      if (request !== playback.current || source.context !== live.current.stream?.context) return;
      const result = response.result;
      if (result.kind !== "audio") throw new Error("Audio is unavailable.");
      const url = blobUrl(result);
      releaseUnit(); unitUrl.current = url;
      const audio = element.current!; audio.src = url;
      applyRate(audio);
      if (audio.readyState < 1) await new Promise<void>((resolve, reject) => {
        const clear = () => { audio.removeEventListener("loadedmetadata", loaded); audio.removeEventListener("error", failed); };
        const loaded = () => { clear(); resolve(); };
        const failed = () => { clear(); reject(new Error(audio.error?.message || "Audio could not be loaded.")); };
        audio.addEventListener("loadedmetadata", loaded, { once: true });
        audio.addEventListener("error", failed, { once: true });
      });
      if (request !== playback.current) return;
      audio.currentTime = Math.min(Math.max(0, position - part.start), Math.max(0, audio.duration - 0.01));
      if (intent) await audio.play();
    } catch (cause) {
      if (request === playback.current) { update({ intent: false, waiting: false }); throw cause; }
    }
  }
  function onEnded() {
    const state = progressRef.current;
    if (!state.mode || !state.intent) return;
    const part = live.current.index.find((item) => item.unit === state.unit);
    if (!part) return;
    setPlayed((previous) => ({ context: state.context, units: new Set(previous.context === state.context ? [...previous.units, part.unit] : [part.unit]) }));
    return seek(part.audioEnd, true);
  }
  const syncMedia = () => {
    const audio = element.current;
    if (audio && !progressRef.current.mode) setMedia({ time: audio.currentTime, duration: Number.isFinite(audio.duration) ? audio.duration : 0 });
  };
  function onTimeUpdate() {
    const state = progressRef.current;
    if (!state.mode) { syncMedia(); return; }
    const part = live.current.index.find((item) => item.unit === state.unit);
    if (part && !silence.current) update({ position: Math.min(part.audioEnd, part.start + (element.current?.currentTime ?? 0)) });
  }
  const pause = () => {
    playback.current++; const state = progressRef.current;
    if (state.mode) {
      const part = live.current.index.find((item) => item.unit === state.unit);
      const position = silence.current && part ? part.end - Math.max(0, silenceEnd.current - Date.now()) * speedRef.current / 1000
        : part ? Math.min(part.audioEnd, part.start + (element.current?.currentTime ?? 0)) : state.position;
      clearSilence(); update({ position, intent: false, waiting: false });
    }
    element.current?.pause();
  };
  const listen = () => { const state = progressRef.current; return seek(state.mode && state.context === stream?.context && state.position < live.current.duration - 0.001 ? state.position : 0, true); };
  const changeSpeed = (rate: number) => {
    const state = progressRef.current;
    const part = live.current.index.find((item) => item.unit === state.unit);
    const position = silence.current && part ? part.end - Math.max(0, silenceEnd.current - Date.now()) * speedRef.current / 1000 : state.position;
    speedRef.current = rate;
    setSpeedState(rate);
    if (element.current) applyRate(element.current);
    if (silence.current) void seek(position, state.intent);
  };
  const stop = () => { stopProgressive(); setCurrent(undefined); setMedia({ time: 0, duration: 0 }); };
  const mode = progress.mode;
  const units = stream?.units ?? [];
  const position = mode ? progress.position : media.time;
  const near = mode ? neighbours(units, index, progress.unit, progress.position) : undefined;
  const entry = mode ? units.find((item) => item.unit === progress.unit) : undefined;
  return {
    source: mode ? { kind: "script", context: progress.context } : current ? { kind: "audio", key: current } : undefined,
    current, playing: mode ? progress.intent : elementPlaying, waiting: mode && progress.waiting,
    position, duration: mode ? duration : media.duration,
    unit: entry ? { index: units.indexOf(entry), unit: entry.unit, key: entry.key, source: entry.source } : undefined,
    parts: index, total: units.length, played: played.context === stream?.context ? played.units : none,
    canPrevious: near?.previous !== undefined, canNext: near?.next !== undefined, nextBlocked: near?.blocked,
    volume, muted, speed,
    playAudio, listen, pause, stop, seek: (seconds) => {
      if (progressRef.current.mode) return seek(seconds);
      const audio = element.current;
      if (audio && audio.getAttribute("src")) { audio.currentTime = Math.max(0, Math.min(seconds, media.duration || seconds)); syncMedia(); }
      return Promise.resolve();
    },
    resume: async () => {
      if (progressRef.current.mode) return listen();
      const audio = element.current;
      if (audio?.getAttribute("src")) { applyRate(audio); await audio.play(); }
    },
    previous: async () => { if (near?.previous !== undefined) await seek(near.previous); },
    next: async () => { if (near?.next !== undefined) await seek(near.next); },
    playUnit: async (unit) => { const part = live.current.index.find((item) => item.unit === unit); if (part) await seek(part.start, true); },
    setVolume: (value) => { if (element.current) element.current.volume = value; setVolumeState(value); if (value > 0 && muted) { if (element.current) element.current.muted = false; setMutedState(false); } },
    setMuted: (value) => { if (element.current) element.current.muted = value; setMutedState(value); },
    setSpeed: changeSpeed,
    audioProps: { ref: element, onPlay: () => setElementPlaying(true), onPause: () => setElementPlaying(false),
      onEnded: () => { setElementPlaying(false); void onEnded()?.catch(report); syncMedia(); },
      onTimeUpdate, onLoadedMetadata: syncMedia, onDurationChange: syncMedia,
      onEmptied: () => { setElementPlaying(!element.current?.paused); syncMedia(); } },
  };
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const rate = (value: number) => `${value}×`;

const icon = (path: React.ReactNode) => <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">{path}</svg>;
const icons = {
  play: icon(<path d="M4.5 2.6v10.8c0 .5.5.8.9.5l8.3-5.4c.4-.3.4-.8 0-1L5.4 2.1c-.4-.3-.9 0-.9.5Z" fill="currentColor" />),
  pause: icon(<><rect x="3.5" y="2.5" width="3.2" height="11" rx="1" fill="currentColor" /><rect x="9.3" y="2.5" width="3.2" height="11" rx="1" fill="currentColor" /></>),
  previous: icon(<><rect x="2.5" y="3" width="2" height="10" rx=".8" fill="currentColor" /><path d="M13.5 3.6v8.8c0 .5-.5.8-.9.5L6.1 8.5c-.4-.3-.4-.8 0-1l6.5-4.4c.4-.3.9 0 .9.5Z" fill="currentColor" /></>),
  next: icon(<><rect x="11.5" y="3" width="2" height="10" rx=".8" fill="currentColor" /><path d="M2.5 3.6v8.8c0 .5.5.8.9.5l6.5-4.4c.4-.3.4-.8 0-1L3.4 3.1c-.4-.3-.9 0-.9.5Z" fill="currentColor" /></>),
  stop: icon(<rect x="3.5" y="3.5" width="9" height="9" rx="1.6" fill="currentColor" />),
  speaker: (muted: boolean, volume: number) => icon(<>
    <path d="M2 6.1v3.8c0 .4.3.7.7.7h2.1l3.3 2.8c.4.3 1 0 1-.5V3.1c0-.5-.6-.8-1-.5L4.8 5.4H2.7c-.4 0-.7.3-.7.7Z" fill="currentColor" />
    {muted || volume === 0 ? <path d="m11 6 3.4 4m0-4L11 10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" />
      : <><path d="M10.9 5.6a3.4 3.4 0 0 1 0 4.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" />
        {volume > 0.5 && <path d="M12.6 3.9a5.8 5.8 0 0 1 0 8.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" />}</>}
  </>),
};

/**
 * The Global Player presentation. Continuous shows the timeline; Chunk hides it for progressive reading. Both render the
 * same playback; switching presentation never touches the audio element. `cue` is what Play starts when nothing is loaded.
 */
export function AudioPlayer({ playback, presentation, cue, onError }: {
  playback: Playback; presentation: "continuous" | "chunk"; cue?: { label: string; start: () => Promise<void> }; onError: (cause: unknown) => void;
}) {
  const [drag, setDrag] = useState<{ position: number; maximum: number } | null>(null);
  const [speedMenu, setSpeedMenu] = useState(false);
  const speedRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!speedMenu) return;
    const outside = (event: PointerEvent) => { if (!speedRef.current?.contains(event.target as Node)) setSpeedMenu(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setSpeedMenu(false); };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [speedMenu]);
  const run = (work: () => Promise<void>) => { void work().catch(onError); };
  const { source, playing, waiting, duration } = playback;
  const script = source?.kind === "script" || (!source && presentation === "chunk");
  const maximum = drag ? drag.maximum : duration;
  const position = Math.min(drag ? drag.position : playback.position, maximum);
  const commit = () => { if (drag) { const target = drag.position; setDrag(null); run(() => playback.seek(target)); } };
  const toggle = () => {
    if (playing) playback.pause();
    else if (source) run(playback.resume);
    else if (cue) run(cue.start);
  };
  const nextTitle = playback.canNext ? "Next speech unit" : playback.nextBlocked === "failed" ? "The next speech unit could not be generated"
    : playback.nextBlocked === "pending" ? "The next speech unit is not available yet" : "No next speech unit";
  const unitText = playback.total ? `${playback.unit ? playback.unit.index + 1 : "–"} / ${playback.total}` : "";
  const percent = maximum > 0 ? Math.min(100, position / maximum * 100) : 0;
  return <div className={`audio-player ${presentation}${waiting ? " waiting" : ""}`} role="group" aria-label="Player"
    data-testid="audio-player" data-presentation={presentation} data-unit={playback.unit?.unit}>
    {script && <button className="ap-button" data-testid="player-previous" disabled={!playback.canPrevious} onClick={() => run(playback.previous)}
      aria-label="Previous speech unit" title="Previous speech unit">{icons.previous}</button>}
    <button className="ap-button ap-play" data-testid="player-play" disabled={!source && !cue} onClick={toggle}
      aria-label={playing ? "Pause" : source ? "Play" : cue?.label ?? "Play"} title={waiting ? "Waiting for audio…" : playing ? "Pause" : source ? "Play" : cue?.label ?? "Nothing to play"}>
      {playing ? icons.pause : icons.play}</button>
    {script && <button className="ap-button" data-testid="player-next" disabled={!playback.canNext} onClick={() => run(playback.next)}
      aria-label="Next speech unit" title={nextTitle}>{icons.next}</button>}
    <span className="ap-unit" aria-label="Current speech unit" title={waiting ? "Waiting for audio…" : "Speech unit"}>{presentation === "chunk" ? unitText : ""}</span>
    <div className="ap-timeline" aria-hidden={presentation === "chunk"}>
      <span className="ap-time">{clock(position)}</span>
      <input type="range" className="ap-range" aria-label="Playback position" tabIndex={presentation === "chunk" ? -1 : undefined}
        min={0} max={Math.max(0.01, maximum)} step={0.01} value={position} disabled={!source || maximum <= 0}
        style={{ "--fill": `${percent}%` } as React.CSSProperties}
        aria-valuetext={`${clock(position)} of ${clock(maximum)}`}
        onPointerDown={() => setDrag({ position: playback.position, maximum: duration })}
        onChange={(event) => setDrag({ position: Number(event.target.value), maximum: drag?.maximum ?? duration })}
        onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
      <span className="ap-time">{clock(maximum)}</span>
    </div>
    <div className="ap-volume">
      <button className="ap-button" data-testid="player-mute" aria-label={playback.muted ? "Unmute" : "Mute"} title={playback.muted ? "Unmute" : "Mute"}
        onClick={() => playback.setMuted(!playback.muted)}>{icons.speaker(playback.muted, playback.volume)}</button>
      <div className="ap-popup ap-volume-popup">
        <input type="range" className="ap-range ap-vertical" aria-label="Volume" min={0} max={1} step={0.05} value={playback.muted ? 0 : playback.volume}
          style={{ "--fill": `${(playback.muted ? 0 : playback.volume) * 100}%` } as React.CSSProperties}
          onChange={(event) => playback.setVolume(Number(event.target.value))} />
      </div>
    </div>
    <div className="ap-speed" ref={speedRef}>
      <button className="ap-button ap-speed-button" data-testid="player-speed" aria-haspopup="menu" aria-expanded={speedMenu}
        aria-label={`Playback speed ${rate(playback.speed)}`} title="Playback speed" onClick={() => setSpeedMenu(!speedMenu)}>{rate(playback.speed)}</button>
      {speedMenu && <div className="ap-popup ap-speed-menu" role="menu" aria-label="Playback speed">
        {speeds.map((value) => <button key={value} role="menuitemradio" aria-checked={value === playback.speed}
          onClick={() => { playback.setSpeed(value); setSpeedMenu(false); }}>{rate(value)}</button>)}
      </div>}
    </div>
    <button className="ap-button ap-stop" data-testid="player-stop" disabled={!source} onClick={playback.stop} aria-label="Stop" title="Stop">{icons.stop}</button>
  </div>;
}

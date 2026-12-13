import { useDraftSave } from "./save.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Snapshot, WorkbenchAction } from "../bridge/protocol.ts";
import type { Call, Problem, Section } from "./common.tsx";
import { ErrorBox, Field, Modal, message } from "./common.tsx";
import { actorColor, documentSpans, fragments, offsetRect, pointOffset, selectionScope, sentenceAt } from "./annotations.ts";
import { ChunkNavigation, readableWeight } from "./chunks.tsx";
import type { ChunkSegment } from "./chunks.tsx";
import { directorLabel } from "./director.tsx";
import type { Player } from "./preview.tsx";
import { PresetListen } from "./preview.tsx";

const proposalTextOf = (proposal: unknown) => Array.isArray(proposal)
  ? proposal.map((item: { slot: string; text: string }) => `${item.slot}:\n${item.text}`).join("\n\n") : "";

export function WorkbenchPanel({ snapshot, call, player, visible, reportDraft, navigate }: {
  /** The Script page is shown. The Workbench stays mounted (and its playback continues) on other pages. */
  snapshot: Snapshot; call: Call; player: Player; visible: boolean; reportDraft: (opening: string, dirty: boolean) => void; navigate: (section: Section) => void;
}) {
  const wb = snapshot.workbench, script = wb.script;
  const [text, setText] = useState(script.source.text);
  const [error, setError] = useState<Problem>();
  const [pending, setPending] = useState(false);
  const [saveDialog, setSaveDialog] = useState(false);
  const [panel, setPanel] = useState<"documents" | "director" | "pacing">();
  const [name, setName] = useState(script.name);
  const nameRef = useRef(name); nameRef.current = name;
  const submittedName = useRef(name);
  const [context, setContext] = useState(typeof wb.context === "string" ? wb.context : JSON.stringify(wb.context, null, 2));
  const [contextJson, setContextJson] = useState(typeof wb.context !== "string");
  const [omissions, setOmissions] = useState(false);
  const [replaceManual, setReplaceManual] = useState(false);
  const [choice, setChoice] = useState<{ start: number; end: number; x: number; y: number; source: string; opening: string }>();
  const menu = useRef<HTMLDivElement>(null);
  const contextSelection = useRef<{ start: number; end: number; source: string } | undefined>(undefined);
  const [pause, setPause] = useState("500");
  const doc = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const submitted = useRef(script.source.text);
  const documentId = useRef(script.id);
  const [hover, setHover] = useState<number>();
  // Follow Playback (S2): on by default; manual scrolling, typing or selecting holds it until the user resumes it.
  const [follow, setFollow] = useState(true);
  const [held, setHeld] = useState(false);
  const markerLayer = useRef<HTMLDivElement>(null);
  const [layoutTick, setLayoutTick] = useState(0);
  // The native selection (UTF-16, half-open). Collapsed, it is the caret, whose sentence is the active sentence: a
  // presentation state only, never a Script annotation and never a native "select the sentence" (M10).
  const [sel, setSel] = useState<{ start: number; end: number; focused: boolean }>({ start: 0, end: 0, focused: false });
  const latest = useRef(snapshot); latest.current = snapshot;
  const textRef = useRef(text); textRef.current = text;
  const actors = snapshot.project?.document.presets ?? [];
  const voices = snapshot.project?.document.voices ?? [];
  const voiceName = (id: string) => voices.find((item) => item.id === id)?.name as string | undefined;
  // Failed reflects the latest operation only: the Host clears it when any other action starts (M10 follow-up).
  const analysisFailed = wb.failed === "analyse" && !!wb.error;
  const director = snapshot.project?.director;
  const track = (input: HTMLTextAreaElement) => {
    setSel({ start: input.selectionStart, end: input.selectionEnd, focused: true });
    if (input.selectionStart !== input.selectionEnd) setHeld(true);
  };
  /** The mirror and the marker layer follow the textarea's scroll position. */
  const syncScroll = (input: HTMLTextAreaElement) => {
    if (doc.current) { doc.current.scrollTop = input.scrollTop; doc.current.scrollLeft = input.scrollLeft; }
    if (markerLayer.current) markerLayer.current.style.transform = `translateY(${-input.scrollTop}px)`;
  };
  useEffect(() => {
    // Selection changes that raise no key or mouse event in the textarea (Select All from a menu, programmatic changes).
    const changed = () => { if (editor.current && document.activeElement === editor.current) track(editor.current); };
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  }, []);
  useEffect(() => {
    if (documentId.current !== script.id || textRef.current === submitted.current) setText(script.source.text);
    if (documentId.current !== script.id) { setChoice(undefined); setName(script.name); }
    documentId.current = script.id;
  }, [script.id, script.source.sha256]);
  useEffect(() => { if (nameRef.current === submittedName.current) setName(script.name); }, [script.name]);
  useEffect(() => {
    if ((text === script.source.text && name === script.name) || composing.current) return;
    const timer = setTimeout(() => { void flush().catch((cause) => setError(message(cause))); }, 180);
    return () => clearTimeout(timer);
  }, [text, name, script.source.sha256, script.name]);
  useEffect(() => { setContext(typeof wb.context === "string" ? wb.context : JSON.stringify(wb.context, null, 2)); setContextJson(typeof wb.context !== "string"); }, [JSON.stringify(wb.context)]);
  const flushing = useRef<Promise<Snapshot["workbench"]> | undefined>(undefined);
  function acceptResponse(answer: { snapshot: Snapshot }, opening?: string) {
    if (opening && latest.current.workbench.opening !== opening) throw new Error("The document changed while this edit was synchronizing.");
    if (answer.snapshot.revision >= latest.current.revision) latest.current = answer.snapshot;
  }
  async function flushOnce() {
    let current = latest.current.workbench;
    const owner = current.opening;
    if (textRef.current !== current.script.source.text) {
      submitted.current = textRef.current;
      const answer = await call("workbench", { action: "text", opening: current.opening, digest: current.script.source.sha256, data: { text: submitted.current } });
      acceptResponse(answer, owner); current = answer.snapshot.workbench;
    }
    if (nameRef.current !== current.script.name) {
      submittedName.current = nameRef.current;
      const answer = await call("workbench", { action: "update", opening: current.opening, digest: current.script.source.sha256, data: { name: submittedName.current } });
      acceptResponse(answer, owner); current = answer.snapshot.workbench;
    }
    reportDraft(current.opening, textRef.current !== current.script.source.text || nameRef.current !== current.script.name);
    return current;
  }
  function flush(): Promise<Snapshot["workbench"]> {
    if (!flushing.current) flushing.current = flushOnce().finally(() => { flushing.current = undefined; });
    return flushing.current.then((current) => (textRef.current !== current.script.source.text || nameRef.current !== current.script.name) && !composing.current ? flush() : current);
  }
  async function act(action: WorkbenchAction, data: Record<string, unknown> = {}, intent?: { source: string; opening: string }) {
    setPending(true);
    try {
      const current = await flush();
      const captured = intent ?? ((data.range || action === "pause") ? choice : undefined);
      if (captured && (current.opening !== captured.opening || current.script.source.text !== captured.source || textRef.current !== captured.source)) throw new Error("The source changed. Select the intended text again.");
      const projectSession = latest.current.project?.session;
      const answer = await call("workbench", { action, opening: current.opening, digest: current.script.source.sha256, data });
      if (latest.current.project?.session !== projectSession) return;
      acceptResponse(answer);
      if (["undo", "redo", "new", "open", "delete"].includes(action) && answer.result.kind !== "cancelled") {
        submitted.current = answer.snapshot.workbench.script.source.text; textRef.current = submitted.current; setText(submitted.current); nameRef.current = answer.snapshot.workbench.script.name; submittedName.current = nameRef.current; setName(nameRef.current);
      }
      setError(undefined); return answer;
    } catch (cause) { setError(message(cause)); } finally { setPending(false); }
  }
  async function save(create: boolean) {
    setPending(true);
    try {
      const current = await flush();
      const result = await call("workbenchSave", { opening: current.opening, create, decisions: {} });
      if (result.result.kind !== "cancelled") setSaveDialog(false); setError(undefined);
    } catch (cause) { setError(message(cause)); } finally { setPending(false); }
  }
  const toggle = (next: typeof panel) => setPanel(panel === next ? undefined : next);
  // The selector holds a Voice Preset ID, or `voice:<id>` for a Voice narrator set through the SDK (shown, not offered).
  const narrator = !script.narrator ? "" : "presetId" in script.narrator ? script.narrator.presetId : `voice:${script.narrator.voiceId}`;
  const narratorName = !script.narrator ? undefined : "presetId" in script.narrator
    ? actors.find((item) => item.id === narrator)?.name as string | undefined : voiceName(script.narrator.voiceId);
  function placeChoice(range: { start: number; end: number }, x: number, y: number) {
    setChoice({ ...range, source: textRef.current, opening: latest.current.workbench.opening, x: Math.max(12, Math.min(window.innerWidth - 292, x)), y: Math.max(80, Math.min(window.innerHeight - 365, y + 12)) });
  }
  /** The text an actor action applies to: a nonempty native selection, else the active sentence at the caret (M10). */
  function targetRange(current: Snapshot["workbench"]): { start: number; end: number } | undefined {
    const input = editor.current;
    if (!input || current.script.source.text !== input.value) return undefined;
    if (input.selectionStart !== input.selectionEnd) return { start: input.selectionStart, end: input.selectionEnd };
    if (!sel.focused) return undefined;
    return sentenceAt(current.sentences, input.selectionStart);
  }
  /** Option-Enter (optional shortcut): the actor menu for the selection or the active sentence. */
  async function openAtCaret() {
    try {
      const current = await flush();
      const range = targetRange(current);
      const rect = editor.current?.getBoundingClientRect();
      if (range && rect) placeChoice(range, rect.left + 30, rect.top + 30);
    } catch (cause) { setError(message(cause)); }
  }
  function offsetAt(input: HTMLTextAreaElement, x: number, y: number) {
    if (!doc.current) return;
    input.style.pointerEvents = "none"; doc.current.style.pointerEvents = "auto";
    try { return pointOffset(doc.current, x, y); }
    finally { input.style.pointerEvents = ""; doc.current.style.pointerEvents = ""; }
  }
  function trackHover(event: React.MouseEvent<HTMLTextAreaElement>) {
    if (text !== script.source.text) { setHover(undefined); return; }
    const at = offsetAt(event.currentTarget, event.clientX, event.clientY);
    setHover(at === undefined ? undefined : wb.sentences.findIndex((item) => item.start <= at && item.end > at));
  }
  async function openContext(event: React.MouseEvent<HTMLTextAreaElement>) {
    if (event.shiftKey) return; // Preserve the complete native text-editing menu.
    event.preventDefault();
    const input = event.currentTarget, source = textRef.current;
    const at = offsetAt(input, event.clientX, event.clientY);
    const selected = contextSelection.current; contextSelection.current = undefined;
    const x = event.clientX, y = event.clientY;
    try {
      const current = await flush();
      if (source !== textRef.current || current.script.source.text !== source) return;
      const range = selected && selected.source === source && selected.start < selected.end && at !== undefined && at >= selected.start && at < selected.end
        ? selected : current.sentences.find((item) => at !== undefined && item.start <= at && item.end > at);
      if (range) placeChoice(range, x, y);
    } catch (cause) { setError(message(cause)); }
  }
  useEffect(() => {
    if (!choice) return;
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node) && !(event.target as Element).closest?.(".actor-strip")) setChoice(undefined); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.isComposing) { setChoice(undefined); editor.current?.focus(); } };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [choice]);
  function copySelection(cut = false) {
    if (!choice || choice.source !== textRef.current) return;
    const input = editor.current!; input.focus(); input.setSelectionRange(choice.start, choice.end);
    if (!document.execCommand("copy")) setError({ text: "Use ⌘C to copy, or Shift-right-click for the native editing menu.", issues: [] });
    else if (cut) document.execCommand("delete");
    setChoice(undefined);
  }
  /** Actor Palette: the open menu's captured range, else the selection, else the active sentence; with neither, the narrator. */
  async function paletteActor(id: unknown) {
    if (choice) return annotate("assign", { target: { presetId: id } });
    try {
      const current = await flush();
      const range = targetRange(current);
      if (range) return act("assign", { range, assignment: { target: { presetId: id } } }, { source: current.script.source.text, opening: current.opening });
    } catch (cause) { setError(message(cause)); return; }
    return act("update", { narrator: { presetId: id } });
  }
  /** One click: a ready Director analyses at once with the default, source-preserving options. */
  function runDirector() {
    if (director?.state !== "ready") { navigate("director"); return; }
    setPanel(undefined);
    void act("analyse", { replaceManual: false, omissions: false });
  }
  async function annotate(action: "assign" | "clear" | "omit" | "restore", assignment?: Record<string, unknown>) {
    if (!choice) return;
    const range = { start: choice.start, end: choice.end };
    setChoice(undefined); editor.current?.focus();
    await act(action, { range, ...(assignment && { assignment }) });
  }
  const busy = pending || !!wb.job;
  const completeRun = wb.progressive.method === "run";
  const generating = wb.progressive.active || wb.job?.kind === "generate";
  /** A new method replaces the generation and playback context (Host); this Script's completed-run audio stops too. */
  function changeMethod(method: string) {
    const source = player.playback.source;
    if (source?.kind === "audio" && source.key.startsWith(`script:${wb.opening}:`)) player.playback.stop();
    void act("method", { method });
  }
  /**
   * Generate hands an idle Player back to this Script: a paused or finished source that is not this Script's audio (for
   * example an ended Voice preview) is released, so Play reaches the Script's ready or reused audio. Playing audio is kept.
   */
  function startGeneration() {
    const { source, playing } = player.playback;
    if (source?.kind === "audio" && !playing && !source.key.startsWith(`script:${wb.opening}:`)) player.playback.stop();
    void act(completeRun ? "generate" : "stream");
  }
  // Audio of a superseded run stops like superseded progressive audio, so Play always means this Script's current audio.
  const runKey = wb.run ? `script:${wb.opening}:${wb.run.id}:${wb.run.updatedAt}` : "";
  useEffect(() => {
    const source = player.playback.source;
    if (source?.kind === "audio" && source.key.startsWith(`script:${wb.opening}:`) && (!runKey || !source.key.startsWith(runKey))) player.playback.stop();
  }, [runKey]);
  // The current playback unit of this Script's context: Editor decoration, Chunk Navigation and Follow Playback read it.
  const playing = player.playback.source?.kind === "script" && player.playback.source.context === wb.progressive.context ? player.playback.unit : undefined;
  useDraftSave("script", true, async () => {
    if (busy || saveDialog || composing.current) return false;
    if (wb.workspace) await save(false); else { await flush(); setSaveDialog(true); }
    return true;
  });
  const actorFor = (at: number) => {
    const range = script.ranges.find((item) => item.start <= at && item.end > at);
    const character = wb.characters.find((item) => item.id === range?.characterId);
    const target = range?.target ?? (character?.voice?.type === "preset" ? { presetId: character.voice.presetId } : character?.voice?.type === "voice" ? { voiceId: character.voice.voiceId } : undefined);
    const preset = target && "presetId" in target ? actors.find((item) => item.id === target.presetId) : undefined;
    const voice = target && "voiceId" in target ? voiceName(target.voiceId) : undefined;
    return { range, label: preset ? String(preset.name) : voice ? `Voice · ${voice}` : character ? `${character.name}${character.voice ? "" : " · unresolved Casting"}` : target ? `${"presetId" in target ? target.presetId : target.voiceId} (unavailable actor)` : `Default narrator${narrator ? ` · ${narratorName ?? `${narrator} (unavailable)`}` : " (not selected)"}`,
      id: target && "presetId" in target ? target.presetId : undefined,
      color: target ? actorColor("presetId" in target ? target.presetId : `voice:${target.voiceId}`) : undefined, unresolved: (!!range?.characterId && !character?.voice) || wb.pendingRanges.some((item) => item.start <= at && item.end > at) };
  };
  const synced = text === script.source.text;
  // S2: Chunk Navigation, the reading decoration, generation markers and Follow Playback all read this Script's progressive
  // view (Host, SDK manifest and unit states) and the one Playback engine; none keeps its own index.
  const playback = player.playback;
  const units = wb.progressive.units;
  const speaking = synced ? playing?.source?.ranges ?? [] : [];
  const excerpt = (unit: typeof units[number]) => {
    const value = (synced && unit.source ? unit.source.ranges.map((item) => text.slice(item.start, item.end)).join("") : unit.text).replace(/\s+/g, " ").trim();
    return value.length > 72 ? `${value.slice(0, 71)}…` : value;
  };
  const speakerOf = (unit: typeof units[number]) => {
    const character = unit.characterId ? wb.characters.find((item) => item.id === unit.characterId)?.name : undefined;
    const target = unit.target;
    const actor = !target ? undefined : "presetId" in target ? actors.find((item) => item.id === target.presetId)?.name as string | undefined : voiceName(target.voiceId);
    return [character, actor].filter(Boolean).join(" · ");
  };
  const playable = new Set(playback.parts.map((part) => part.unit));
  const segments: ChunkSegment[] = units.map((unit, index) => {
    const current = playing?.unit === unit.unit, played = playback.played.has(unit.unit);
    const generation = unit.ready ? "generated" : unit.state === "failed" ? "failed" : unit.state === "active" ? "generating" : "waiting";
    const status = current ? playback.waiting ? "Waiting for audio" : playback.playing ? "Playing" : "Paused"
      : unit.ready ? played ? "Played" : playable.has(unit.unit) ? "Ready" : "Ready · plays after earlier units"
      : generation === "failed" ? "Failed" : generation === "generating" ? "Generating" : unit.state === "cancelled" ? "Stopped" : "Waiting";
    return { unit: unit.unit, weight: readableWeight(unit.text), generation, playable: playable.has(unit.unit), played, current,
      tip: { title: `Unit ${index + 1} of ${units.length} · ${status}`, excerpt: excerpt(unit),
        details: [speakerOf(unit), unit.ready ? `${unit.duration.toFixed(1)} s` : "", unit.error ?? ""].filter(Boolean) } };
  });
  // Generating and Failed markers sit in the editor's left padding, one per visual line, so they never cover text.
  const flagged = synced ? units.filter((unit) => unit.source && !unit.ready && (unit.state === "active" || unit.state === "failed")) : [];
  const flaggedKey = flagged.map((unit) => `${unit.unit}:${unit.state}`).join(",");
  const [markers, setMarkers] = useState<{ top: number; failed: boolean; units: typeof units }[]>([]);
  useEffect(() => {
    const input = editor.current;
    if (!input) return;
    const observer = new ResizeObserver(() => setLayoutTick((value) => value + 1)); observer.observe(input);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const mirror = doc.current;
    if (!mirror || !flagged.length) { setMarkers((previous) => previous.length ? [] : previous); return; }
    const style = getComputedStyle(mirror), line = parseFloat(style.lineHeight), padding = parseFloat(style.paddingTop);
    const origin = mirror.getBoundingClientRect().top - mirror.scrollTop + padding;
    const lines = new Map<number, { top: number; failed: boolean; units: typeof units }>();
    for (const unit of flagged) {
      const rect = offsetRect(mirror, unit.source!.ranges[0]?.start ?? unit.source!.start);
      if (!rect) continue;
      const row = Math.floor((rect.top + rect.height / 2 - origin) / line);
      const entry = lines.get(row) ?? { top: padding + row * line + line / 2, failed: false, units: [] };
      entry.failed ||= unit.state === "failed"; entry.units.push(unit); lines.set(row, entry);
    }
    setMarkers([...lines.values()]);
  }, [flaggedKey, text, synced, layoutTick, script.ranges, visible]);
  useLayoutEffect(() => { if (editor.current) syncScroll(editor.current); }, [markers]);
  const following = follow && !held;
  // Hidden, the editor has no geometry and must not scroll; on return to Script it catches up with the reading range.
  useEffect(() => {
    if (!visible || !following || !speaking.length) return;
    const input = editor.current, marks = doc.current ? [...doc.current.querySelectorAll<HTMLElement>(".speaking")] : [];
    const first = marks[0]?.getClientRects()[0], last = marks.length ? [...marks.at(-1)!.getClientRects()].at(-1) : undefined;
    if (!input || !first || !last) return;
    const view = input.getBoundingClientRect(), margin = 24;
    if (first.top >= view.top + margin && last.bottom <= view.bottom - margin) return;
    // Bring the reading range a third of the way down, or its start near the top when the range is taller than that allows.
    const offset = Math.max(margin, Math.min(view.height / 3, view.height - margin - (last.bottom - first.top)));
    input.scrollTop += first.top - view.top - offset; syncScroll(input);
  }, [visible, following, playing?.unit, playing?.key, synced]);
  const selected = sel.start !== sel.end && synced ? selectionScope(text, wb.sentences, sel.start, sel.end) : undefined;
  const active = sel.focused && sel.start === sel.end && synced ? sentenceAt(wb.sentences, sel.start) : undefined;
  const attention = !!wb.plan && (wb.plan.characters.some((item) => item.status !== "existing") || wb.notices.length > 0) || !!proposalTextOf(wb.proposal);
  useEffect(() => { if (attention && !wb.job) setPanel("director"); }, [attention, wb.job]);
  const failed = wb.run && !wb.run.output ? wb.run.failed : [];
  const proposalText = proposalTextOf(wb.proposal);
  const newCharacters = wb.plan?.characters.filter((item) => item.status !== "existing") ?? [];
  return <section className="workbench" aria-label="Script Workbench" onKeyDown={(event) => {
    if (event.key === "Escape") setChoice(undefined);
    if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") { event.preventDefault(); void act(event.shiftKey ? "redo" : "undo"); }
  }}>
    <header className="wb-header">
      <div className="wb-title"><input aria-label="Script name" value={name} onChange={(event) => { nameRef.current = event.target.value; setName(event.target.value); reportDraft(wb.opening, true); }} />
        <small>{wb.workspace?.name ?? "Unsaved · in memory"} <span aria-label="Save status">{wb.dirty || text !== script.source.text ? "· Edited" : "· Saved"}</span></small></div>
      <button className="secondary" onClick={() => toggle("documents")} aria-expanded={panel === "documents"}>Scripts</button>
      <div className={`split-button director-${wb.job?.kind === "analyse" ? "analysing" : analysisFailed ? "failed" : director?.state ?? "off"}`} data-testid="wb-director-control">
        <button className="secondary" data-testid="wb-director" disabled={busy && director?.state === "ready"} onClick={runDirector}
          title={director?.state === "ready" ? "Analyse this Script with Director" : director?.state === "unavailable" ? "Director is not configured: open its settings" : "Director is off: open its settings"}>
          {wb.job?.kind === "analyse" ? "Analysing…" : director?.state === "ready" ? "✧ Director" : director?.state === "unavailable" ? "⚠ Director" : "Director"}
          <span className="director-state">{wb.job?.kind === "analyse" ? "" : analysisFailed ? "Failed" : director ? directorLabel(director.state) : "Off"}</span></button>
        <button className="secondary" aria-label="Director options" data-testid="wb-director-menu" aria-expanded={panel === "director"} onClick={() => toggle("director")}>▾</button>
      </div>
      <button data-testid="wb-save" disabled={busy} onClick={() => wb.workspace ? void save(false) : setSaveDialog(true)}>Save</button>
    </header>
    <div className="actor-strip" aria-label="Actor Palette">
      <label className={`narrator-picker${wb.narratorNeeded ? " needs-narrator" : ""}`} title={wb.narratorNeeded ? "Text without an actor is spoken by the Narrator: choose one to generate" : undefined}><span className="actor-dot neutral" />Narrator<select aria-label="Default narrator" data-testid="wb-narrator" value={narrator} disabled={busy} onChange={(event) => { if (!event.target.value.startsWith("voice:")) void act("update", { narrator: event.target.value ? { presetId: event.target.value } : null }); }}>
        <option value="">Choose actor…</option>{narrator.startsWith("voice:") && <option value={narrator}>Voice · {narratorName ?? `${narrator.slice(6)} (unavailable)`}</option>}
        {actors.map((actor) => <option key={String(actor.id)} value={String(actor.id)}>{String(actor.name)}</option>)}
      </select>{wb.narratorNeeded && <small className="narrator-needed" data-testid="wb-narrator-needed">Needed to generate</small>}</label>
      <div className="actor-scroll">{actors.map((actor) => <button key={String(actor.id)} className={`actor-chip ${actor.id === narrator ? "is-narrator" : ""}`} title={choice ? "Assign to selected text" : "Use as default narrator"}
        style={{ "--actor": actorColor(String(actor.id)) } as CSSProperties} disabled={busy}
        onMouseDown={(event) => event.preventDefault()} onClick={() => void paletteActor(actor.id)}><span className="actor-dot" />{String(actor.name)}</button>)}
        {!actors.length && <span className="muted">Write freely. Choose a Configuration with Voice Presets when you’re ready to listen.</span>}</div>
    </div>
    <div className="wb-tools">
      <button className="quiet" disabled={busy || !wb.undo} onClick={() => void act("undo")} aria-label="Undo arrangement" title="Undo actor change">↶</button>
      <button className="quiet" disabled={busy || !wb.redo} onClick={() => void act("redo")} aria-label="Redo arrangement" title="Redo actor change">↷</button>
      <span className="wb-scope" data-testid="wb-scope" role="status">{selected ? `${selected.characters} characters selected · ${selected.sentences} sentence${selected.sentences === 1 ? "" : "s"}`
        : active ? `Active sentence · ${[...text.slice(active.start, active.end)].length} characters` : ""}</span>
    </div>
    <ErrorBox error={error} />
    {wb.error && <div className="error" role="alert" data-testid="wb-error">{wb.failed === "analyse" ? "Director analysis failed: " : wb.failed ? "Could not generate: " : ""}{wb.error}</div>}
    <div className="wb-stage">
      <div className={`unified-editor${playing && !playback.playing ? " paused" : ""}`} data-playback-unit={playing?.unit} data-playback-source={playing?.source ? `${playing.source.start}-${playing.source.end}` : undefined}>
        <div ref={doc} className="annotation-layer editor-text" aria-hidden="true" data-testid="wb-annotations">
          {synced ? documentSpans(text.length, wb.sentences).map((sentence, index) => <span key={index} className={!sentence.sentence ? ""
            : `sentence${wb.sentences[hover ?? -1]?.start === sentence.start ? " hovered" : ""}${active?.start === sentence.start ? " active" : ""}`}>
            {fragments(sentence.start, sentence.end, [...script.ranges, ...script.omissions, ...wb.pendingRanges, ...speaking]).map((part) => {
              const actor = actorFor(part.start); const omitted = script.omissions.some((item) => item.start <= part.start && item.end > part.start);
              const spoken = speaking.some((item) => item.start <= part.start && item.end > part.start);
              return <span key={part.start} className={`annotation ${actor.color ? "assigned" : ""} ${omitted ? "omitted" : ""} ${actor.unresolved ? "unresolved" : ""}${spoken ? " speaking" : ""}`} style={actor.color ? { backgroundColor: actor.color } : undefined}>{text.slice(part.start, part.end)}</span>;
            })}</span>) : text}<span>{"\n"}</span>
        </div>
        <textarea ref={editor} className="source-editor editor-text" data-testid="wb-source" aria-label="Script source" spellCheck={false} value={text} disabled={!!wb.job}
          placeholder="Paste or write your Script…" onSelect={(event) => track(event.currentTarget)} onKeyUp={(event) => track(event.currentTarget)}
          onFocus={(event) => track(event.currentTarget)}
          onCompositionStart={() => { composing.current = true; setChoice(undefined); }}
          onCompositionEnd={(event) => { composing.current = false; textRef.current = event.currentTarget.value; setText(textRef.current); void flush().catch((cause) => setError(message(cause))); }}
          onChange={(event) => { textRef.current = event.target.value; setText(event.target.value); track(event.target); setChoice(undefined); reportDraft(wb.opening, event.target.value !== script.source.text); }}
          onScroll={(event) => syncScroll(event.currentTarget)}
          onWheel={() => setHeld(true)}
          onMouseDown={(event) => {
            if (event.nativeEvent.offsetX >= event.currentTarget.clientWidth) setHeld(true); // the scrollbar
            if (event.button === 2 && !event.shiftKey) {
              contextSelection.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd, source: textRef.current };
              event.preventDefault();
            }
          }} onContextMenu={(event) => void openContext(event)} onMouseMove={trackHover} onMouseLeave={() => setHover(undefined)} onMouseUp={(event) => track(event.currentTarget)}
          onKeyDown={(event) => {
            if (!["Shift", "Meta", "Control", "Alt", "CapsLock"].includes(event.key)) setHeld(true);
            if (event.altKey && event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void openAtCaret(); }
          }} />
        <div className="gen-markers"><div ref={markerLayer} className="gen-markers-content">
          {markers.map((line) => <span key={line.top} className={`gen-marker ${line.failed ? "failed" : "generating"}`} style={{ top: line.top }} data-testid="gen-marker">
            <span className="gen-tip" role="tooltip">{line.units.map((unit) => <span key={unit.unit}>
              <strong>{unit.state === "failed" ? "Failed" : "Generating"} · unit {unit.unit + 1} of {units.length}</strong>{excerpt(unit)}
              {speakerOf(unit) && <small>{speakerOf(unit)}</small>}{unit.error && <small className="gen-error">{unit.error}</small>}</span>)}</span>
          </span>)}
        </div></div>
      </div>
      {panel && <aside className="wb-inspector" aria-label={panel}>
        <div className="inspector-title"><strong>{({ documents: "Scripts", director: "Director", pacing: "Pacing" })[panel]}</strong><button className="quiet" onClick={() => setPanel(undefined)} aria-label="Close panel">✕</button></div>
        {panel === "documents" && <>
          <button className="secondary" disabled={busy} onClick={() => void act("new")}>+ New Script</button>
          <h3>{wb.workspace?.name ?? "No persistent Workspace"}</h3>
          {wb.scripts.map((item) => <div className="script-file" key={item.id}><button className="quiet" disabled={busy || !!item.problem} onClick={() => void act("open", { id: item.id })}>{item.name}</button>
            <button className="quiet" aria-label={`Delete ${item.name}`} onClick={() => { if (window.confirm(`Delete “${item.name}”? Saved audio remains available.`)) void act("delete", { id: item.id }); }}>×</button>{item.problem && <small>{item.problem}</small>}</div>)}
          <h3>Saved audio runs</h3>{wb.runs.map((item) => <div className="script-file" key={item.id}><button className="quiet" disabled={busy || !!item.problem} onClick={() => void act("openRun", { id: item.id })}>{item.name}</button><button className="quiet" aria-label={`Delete run ${item.name}`} onClick={() => { if (window.confirm(`Delete saved audio “${item.name}”?`)) void act("deleteRun", { id: item.id }); }}>×</button></div>)}
          <hr /><button className="secondary" disabled={busy} onClick={async () => { try { await flush(); await call("workbenchWorkspace", { create: false }); } catch (cause) { setError(message(cause)); } }}>Open Workspace…</button>
          <p className="muted">Save an unsaved Script to explicitly choose or create its Workspace.</p>
        </>}
        {panel === "director" && <>
          {director?.state !== "ready" && <div className="note">{director?.state === "unavailable" ? "Director is not configured yet." : "Director is off."}
            {director?.issues[0] && <> {director.issues[0].message}</>} <button className="link" onClick={() => navigate("director")}>Open Director settings</button></div>}
          {wb.plan && <>
            {newCharacters.length > 0 ? <p>Director found {newCharacters.length} new Character{newCharacters.length === 1 ? "" : "s"}. Check each actor, then apply to add them to Casting and arrange their lines.</p>
              : <p className="muted">Director arranged this Script. Correct any line with the palette or right-click.</p>}
            {wb.narratorNeeded && <p className="note" data-testid="wb-director-narrator">Choose a Narrator in the actor bar to speak the narration. This analysis is kept; choosing one needs no new analysis.</p>}
            {newCharacters.map((character) => <div className="casting-item" key={character.ref}><strong>{character.name}</strong><small>{character.status}</small>
              {character.proposal.map((item, index) => <small key={`proposal-${index}`}>{item}</small>)}
              {character.issues.map((issue, index) => <small key={index} className="error">{issue}</small>)}
              <small>Actor: {character.actor?.name ?? "Unresolved"}</small>
              <select disabled={busy} aria-label={`Resolve ${character.name} identity`} value={character.characterId ?? ""} onChange={(event) => void act("resolve", { ref: character.ref, characterId: event.target.value })}><option value="">New Character / unresolved</option>{wb.characters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
              <div className="actor-pick"><select disabled={busy} aria-label={`Actor for ${character.name}`} value={character.actor?.presetId ?? ""} onChange={(event) => void act("resolve", { ref: character.ref, target: { presetId: event.target.value } })}><option value="" disabled>Choose actor…</option>{actors.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.name)}</option>)}</select>
                <PresetListen snapshot={snapshot} call={call} player={player} presetId={character.actor?.presetId ?? null}
                  owner={`${character.ref}:${character.name}:${character.characterId ?? ""}`} testid={`casting-listen-${character.ref}`} /></div>
              <button className="secondary" disabled={busy} onClick={() => void act("apply", { characters: [character.ref] })}>Apply</button>
            </div>)}
            <div className="actions">
              {newCharacters.length > 1 && <button disabled={busy || newCharacters.some((item) => !item.actor)} data-testid="wb-apply-all" onClick={() => void act("apply", { characters: newCharacters.map((item) => item.ref) })}>Apply all</button>}
              <button className="quiet" disabled={busy} onClick={() => void act("dismiss")}>{newCharacters.length ? "Dismiss proposals" : "Done"}</button>
            </div>
            {!!wb.notices.length && <p className="muted">{wb.notices.join(" · ")}</p>}
          </>}
          {proposalText && <><h3>Proposed Director Context</h3><pre className="context-proposal">{proposalText}</pre>
            <div className="actions"><button disabled={busy} onClick={() => void act("proposal", { accept: true, content: (wb.proposal as { text: string }[]).map((item) => item.text).join("\n\n") })}>Accept</button>
              <button className="quiet" onClick={() => void act("proposal", { accept: false })}>Reject</button></div>
            <p className="muted">Accept replaces the current Context with the proposed text.</p></>}
          <details><summary>Analysis options</summary>
            <p className="muted">By default Director keeps your manual actor choices, never leaves text out, and reuses established Casting and Context.</p>
            <label className="check"><input type="checkbox" checked={replaceManual} onChange={(event) => setReplaceManual(event.target.checked)} />Replace my manual actor choices</label>
            <label className="check"><input type="checkbox" checked={omissions} onChange={(event) => setOmissions(event.target.checked)} />Allow reversible omissions (only where Directing Instructions ask)</label>
            <button className="secondary" disabled={busy || director?.state !== "ready" || !text.trim()} data-testid="wb-analyse" onClick={() => void act("analyse", { replaceManual, omissions })}>Analyse with these options</button>
          </details>
          <details><summary>Casting ({wb.characters.length})</summary>
            <p className="muted">Applies to every Script in this {wb.workspace ? "Workspace" : "draft"}. Assigning selected text changes only that text.</p>
            {wb.characters.length === 0 && <p className="muted">No Characters yet.</p>}
            {wb.characters.map((item) => <Field key={item.id} label={item.name}><select aria-label={`Casting ${item.name}`} value={item.voice?.type === "preset" ? item.voice.presetId : ""} disabled={busy}
              onChange={(event) => void act("cast", { id: item.id, target: event.target.value ? { presetId: event.target.value } : null })}><option value="">{item.voice?.type === "voice" ? "Voice Identity assignment" : "Unassigned"}</option>{actors.map((actor) => <option key={String(actor.id)} value={String(actor.id)}>{String(actor.name)}</option>)}</select></Field>)}
          </details>
          <details><summary>Director Context</summary>
            <p className="muted">Shared understanding of the work for this {wb.workspace ? "Workspace" : "draft"}. Director never changes it without your approval.</p>
            <label className="check"><input type="checkbox" checked={contextJson} onChange={(event) => setContextJson(event.target.checked)} />JSON content</label>
            <textarea aria-label="Director Context" rows={8} value={context} onChange={(event) => setContext(event.target.value)} />
            <div className="actions"><button disabled={busy} onClick={() => { try { void act("context", { content: contextJson ? JSON.parse(context) : context }); } catch (cause) { setError(message(cause)); } }}>Update Context</button>
              <button className="quiet" disabled={busy} onClick={() => void act("context", { clear: true })}>Clear</button></div>
          </details>
          {wb.plan && <details><summary>Diagnostics</summary>{wb.plan.issues.map((issue, index) => <p key={index}>{issue}</p>)}{wb.plan.modules.map((item) => <p key={item.slot}>{item.slot} · {item.implementation} · {item.calls} calls · {item.elapsedMs} ms<br />{item.diagnostics.join(" · ")}</p>)}</details>}
        </>}
        {panel === "pacing" && <><p className="muted">Pauses in milliseconds. Blank inherits Project settings, then the defaults below. Boundary overrides replace other pauses at the same join.</p>
          {([['sentenceMs', 'Sentence'], ['speakerMs', 'Speaker change'], ['paragraphMs', 'Paragraph'], ['technicalMs', 'Technical join']] as const).map(([key, label]) => <Field key={key} label={`${label} (ms)`} hint={`Default: ${{ sentenceMs: 0, speakerMs: 400, paragraphMs: 700, technicalMs: 120 }[key]} ms`}><input type="number" min="0" max="10000" aria-label={`${label} pause`} defaultValue={script.pacing[key] ?? ""} key={`${script.id}-${script.pacing[key]}`} disabled={busy}
            onBlur={(event) => { const value = event.target.value; if ((value === "" ? undefined : Number(value)) !== script.pacing[key]) void act("update", { pacing: { [key]: value === "" ? null : Number(value) } }); }} /></Field>)}
          <button className="quiet" data-testid="wb-pacing-defaults" disabled={busy || !Object.values(script.pacing).some((value) => value !== undefined)}
            onClick={() => void act("update", { pacing: { sentenceMs: null, speakerMs: null, paragraphMs: null, technicalMs: null } })}>Restore defaults</button>
          <h3>Boundary overrides</h3><p className="muted">Select text, then set a pause at its end.</p>
          {script.pauses.map((item) => <div className="script-file" key={item.at}><span>Offset {item.at} · {item.ms} ms</span><button className="quiet" onClick={() => void act("pause", { at: item.at, ms: null })}>Remove</button></div>)}
        </>}
      </aside>}
    </div>
    {!completeRun && <div className="chunk-row">
      <ChunkNavigation segments={segments} onSelect={(unit) => void playback.playUnit(unit).catch((cause) => setError(message(cause)))} />
      <button className={`follow-toggle${follow ? held ? " held" : " on" : ""}`} data-testid="wb-follow" aria-pressed={following}
        title={!follow ? "Follow Playback is off: keep the reading position in view" : held ? "Following is held after scrolling or editing: resume it" : "Following the reading position: turn off"}
        onClick={() => { if (follow && held) setHeld(false); else { setFollow(!follow); setHeld(false); } }}>
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M8 2.5v8m0 0-3-3m3 3 3-3M3 13.5h10" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
        {follow && held ? "Resume follow" : "Follow"}</button>
    </div>}
    {wb.run && !wb.run.matchesScript && <div className="annotation-notice" role="status">Saved audio preview · different Script or Project settings. Generate to hear the current Script.</div>}
    {!wb.plan && wb.notices.length > 0 && <div className="annotation-notice" role="status">Annotations updated: {[...new Set(wb.notices)].join(" · ")}</div>}
    <div className="wb-transport">
      <button data-testid="wb-generate" disabled={pending || (!generating && (busy || !text.trim()))} onClick={() => {
        if (wb.progressive.active) void act("streamStop"); else if (wb.job?.kind === "generate") void act("cancel"); else startGeneration();
      }}>{generating ? "Generating…" : "Generate"}</button>
      <label className="generation-method">Method <select aria-label="Generation method" data-testid="wb-method" value={wb.progressive.method}
        onChange={(event) => changeMethod(event.target.value)}>
        <option value="sentence">By sentence</option><option value="paragraph">By paragraph</option><option value="technical">Long passage</option><option value="run">Complete run</option>
      </select></label>
      <span className="generation-count" role="status">{wb.progressive.total ? `${wb.progressive.generated} / ${wb.progressive.total} generated${wb.progressive.generating ? ` · ${wb.progressive.generating} generating` : ""}${wb.progressive.failed ? ` · ${wb.progressive.failed} failed` : ""}${wb.progressive.reused ? ` · ${wb.progressive.reused} reused` : ""}` : ""}</span>
      <button className="quiet" disabled={!wb.run || busy || wb.progressive.active} onClick={() => void act("regenerate")}>{wb.run && !wb.run.matchesScript ? "Regenerate saved run" : "Regenerate"}</button>
      <div className="generation-status" role="status">{wb.job ? `${wb.job.stage} · ${wb.job.completed}/${wb.job.total}` : wb.progressive.error ? wb.progressive.error : wb.progressive.outcome === "stopped" ? "Generation stopped · available audio retained" : wb.run ? `${wb.run.name} · ${wb.run.status} · ${wb.run.completed}/${wb.run.total} parts · ${wb.run.duration.toFixed(1)} s${wb.run.saved ? " · saved" : " · preview"}` : `${text.length.toLocaleString()} characters`}</div>
      {wb.job && wb.job.kind !== "generate" && <button className="danger" onClick={() => void act("cancel")}>Cancel</button>}
      <button className="quiet" onClick={() => toggle("pacing")}>Pacing</button>
      <button className="quiet" disabled={!wb.run?.output || busy} onClick={async () => {
        try { await call("workbenchExport", { opening: wb.opening, run: wb.run!.id, fileName: script.name.replace(/[/\\:]/g, "-") || "speech" }); } catch (cause) { setError(message(cause)); }
      }}>Export…</button>
    </div>
    {failed.length > 0 && <div className="run-problem" role="alert" data-testid="wb-run-problem">
      <strong>{wb.run!.completed} of {wb.run!.total} parts generated. {failed.length === 1 ? "One part" : `${failed.length} parts`} could not be completed.</strong>
      <span className="muted">{wb.run!.matchesScript ? " Finished parts are kept and are not generated again." : " The Script changed since this run; unchanged parts are reused."}</span>
      <div className="actions"><button data-testid="wb-retry" disabled={busy} onClick={() => void act("generate")}>{wb.run!.matchesScript ? "Retry failed parts" : "Generate again"}</button></div>
      <details><summary>Details</summary><ul>{failed.map((part) => <li key={part.id}><q>{part.text.slice(0, 80)}{part.text.length > 80 ? "…" : ""}</q> · {part.status === "cancelled" ? "cancelled" : part.message ?? "failed"}</li>)}</ul></details>
    </div>}
    {wb.run && !wb.run.output && wb.run.parts.length > 0 && <details className="generated-parts"><summary>Preview finished parts (not the complete audio)</summary>{wb.run.parts.map((part) => <button className="quiet" key={part.id} onClick={() => void player.playAudio(`script:${wb.opening}:${wb.run!.id}:${wb.run!.updatedAt}:${part.id}`, async () => (await call("workbenchAudio", { opening: wb.opening, run: wb.run!.id, segmentId: part.id })).result)}>▶ {part.text.slice(0, 65)}</button>)}</details>}
    {choice && <div ref={menu} className="actor-popover" role="dialog" aria-label="Assign selected text" style={{ left: choice.x, top: choice.y }} onMouseDown={(event) => event.preventDefault()}>
      <div className="popover-caption">{choice.end - choice.start} characters selected<button className="quiet" aria-label="Close actor selection" onClick={() => setChoice(undefined)}>✕</button></div>
      <div className="current-actor" data-testid="current-actor">Current: {[...new Set(fragments(choice.start, choice.end, script.ranges).map((part) => actorFor(part.start).label))].join(" / ")}</div>
      <button className="actor-option" onClick={() => void annotate("clear")}><span className="actor-dot neutral" />Default narration</button>
      <div className="popover-actors">{actors.map((actor) => <button className="actor-option" key={String(actor.id)} aria-pressed={fragments(choice.start, choice.end, script.ranges).every((part) => actorFor(part.start).id === actor.id)} onClick={() => void annotate("assign", { target: { presetId: actor.id } })}><span className="actor-dot" style={{ background: actorColor(String(actor.id)) }} />{String(actor.name)}</button>)}</div>
      <div className="native-edit-actions"><button className="quiet" onClick={() => copySelection()}>Copy</button><button className="quiet" onClick={() => copySelection(true)}>Cut</button><small>⌘V Paste · Shift-right-click for native editing</small></div>
      <div className="popover-actions"><button className="quiet" onClick={() => void annotate("omit")}>Omit</button><button className="quiet" onClick={() => void annotate("restore")}>Restore speech</button>
        <button className="quiet" onClick={() => { void act("generate", { range: { start: choice.start, end: choice.end } }); setChoice(undefined); }}>Generate selection</button><button className="quiet" disabled={!wb.run} onClick={() => { void act("regenerate", { range: { start: choice.start, end: choice.end } }); setChoice(undefined); }}>Regenerate selection</button></div>
      <div className="inline"><input aria-label="Boundary pause milliseconds" type="number" min="0" max="10000" value={pause} onChange={(event) => setPause(event.target.value)} onMouseDown={(event) => event.stopPropagation()} /><button className="quiet" onClick={() => { void act("pause", { at: choice.end, ms: Number(pause) }); setChoice(undefined); }}>Pause after</button></div>
    </div>}
    {saveDialog && <Modal title="Save Script to Workspace" onCancel={() => setSaveDialog(false)}><p>Your draft and generated preview stay here if you cancel.</p><ErrorBox error={error} /><div className="actions">
      <button disabled={pending} onClick={() => void save(false)}>Choose existing Workspace…</button><button className="secondary" disabled={pending} onClick={() => void save(true)}>Create Workspace in folder…</button><button className="quiet" onClick={() => setSaveDialog(false)}>Cancel</button>
    </div></Modal>}
  </section>;
}

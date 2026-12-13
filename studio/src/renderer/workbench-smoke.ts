// Supplemental native smoke: real rendered editor + Host + public SDK; only OS pickers are stubbed.
import type { Snapshot, WorkbenchAction } from "../bridge/protocol.ts";
import type { Call } from "./common.tsx";

export async function runWorkbenchSmoke({ call, rpc, tts }: { call: Call; rpc: { send: { smokeStep: (value: { step: string }) => void; smokeChoose: (value: { fileName: string }) => void; smokeComplete: (value: { passed: boolean; detail: string }) => void } }; tts: string }) {
  let steps = 0;
  const step = (text: string) => { steps++; rpc.send.smokeStep({ step: text }); };
  const get = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
  const click = (id: string) => { const element = get(id); if (!element) throw new Error(`Missing ${id}`); element.click(); };
  const until = async (label: string, check: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 40)); }
    throw new Error(`Timed out: ${label}`);
  };
  const snapshot = async (): Promise<Snapshot> => (await call("snapshot")).snapshot;
  function fill(text: string) {
    const input = get("wb-source") as HTMLTextAreaElement;
    input.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function choose(id: string, value: string) {
    const select = get(id) as HTMLSelectElement;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }
  /** 052: Script → Voice Preview → Script → Generate, and pause timing at 1× and 2×. */
  async function previewThenGenerate() {
    const audio = get("audio") as HTMLAudioElement, player = () => get("audio-player");
    const playing = () => get("player-play").getAttribute("aria-label") === "Pause";
    const press = async (id: string) => { await until(`${id} enabled`, () => !!get(id) && !(get(id) as HTMLButtonElement).disabled); click(id); };
    const sync = async (text: string) => { fill(text); await until("source synced", async () => (await snapshot()).workbench.script.source.text === text); };
    const progressive = async () => (await snapshot()).workbench.progressive;
    const speed = async (label: string) => {
      click("player-speed"); await until("speed menu", () => !!document.querySelector(".ap-speed-menu"));
      [...document.querySelectorAll<HTMLButtonElement>(".ap-speed-menu button")].find((button) => button.textContent === label)!.click();
      await until(`speed ${label}`, () => get("player-speed").textContent === label);
    };
    if (!(get("player-stop") as HTMLButtonElement).disabled) click("player-stop");
    choose("wb-method", "sentence"); await until("sentence", async () => (await progressive()).method === "sentence");
    const text = "The first sentence is spoken here. The second sentence follows it. The third sentence ends the paragraph.";
    await sync(text);
    await press("wb-generate"); await until("generated", async () => (await progressive()).outcome === "completed");
    click("player-play"); await until("Script playing", () => playing()); await until("Script ended", () => !playing());
    const replay = async () => {
      click("nav-voices"); await until("take row", () => !!get("take-play"));
      click("take-play"); await until("preview loaded", () => player().dataset.presentation === "continuous" && !get("player-previous") && audio.currentTime > 0);
      await until("preview ended", () => !playing());
      click("nav-script"); await until("Script page", () => get("wb-source")?.offsetHeight > 0);
      if (player().dataset.presentation !== "continuous") throw new Error("The ended preview should still own the Player before Generate");
    };
    await call("generate", { target: { presetId: "actor-0" }, text: "预览。", label: "052 preview" });
    await until("preview take", async () => (await snapshot()).takes[0]?.label === "052 preview" && (await snapshot()).takes[0]?.state === "succeeded");
    await replay();
    const context = (await progressive()).context;
    await press("wb-generate");
    await until("unchanged Script is reused and handed to the Player", async () => { const p = await progressive();
      return p.outcome === "completed" && p.generated === p.total && p.reused === p.total && player().dataset.presentation === "chunk"
        && get("player-play").getAttribute("aria-label") === "Listen to Script" && /reused/.test(document.querySelector(".generation-count")?.textContent ?? ""); });
    if ((await progressive()).context !== context) throw new Error("Generate replaced a valid context");
    click("player-play"); await until("Script audio restored", () => playing() && player().dataset.unit !== undefined && !!get("player-previous"));
    await until("restored Script ended", () => !playing());
    step("Script → ended Voice preview → Script: Generate reuses every unit from the SDK cache, shows it, and hands the Player back to the Script");
    await sync(text + " A fourth sentence is new.");
    await replay();
    await press("wb-generate");
    await until("modified Script generated", async () => { const p = await progressive(); return p.outcome === "completed" && p.total === 4 && p.generated === 4; });
    const changed = await progressive();
    if (changed.reused < 1 || changed.reused >= changed.total || player().dataset.presentation !== "chunk") throw new Error(`Modified Script: ${JSON.stringify({ reused: changed.reused, total: changed.total })}`);
    click("player-play"); await until("modified Script plays", () => playing() && !!get("player-previous"));
    await until("modified Script ended", () => !playing());
    step(`Modified Script after a Voice preview: Generate synthesizes only new audio (${changed.total - changed.reused} new, ${changed.reused} reused) and the Player plays the Script`);
    await act052("update", { pacing: { sentenceMs: 1200 } });
    await press("wb-generate"); await until("paced", async () => { const p = await progressive(); return p.outcome === "completed" && p.units.length === 4; });
    const units = (await progressive()).units;
    const logical = units.reduce((sum, item) => sum + item.duration + item.pauseMs / 1000, 0);
    if (units.slice(0, -1).some((item) => item.pauseMs !== 1200)) throw new Error(`Sentence pauses ${units.map((item) => item.pauseMs)}`);
    const timed: Record<string, number> = {};
    for (const [label, rate] of [["1×", 1], ["2×", 2]] as const) {
      await speed(label);
      const started = performance.now(); click("player-play");
      await until("timed playing", () => playing()); await until("timed ended", () => !playing());
      timed[label] = (performance.now() - started) / 1000;
      // Each unit start adds a constant media-element latency (see Report 052), never less than the logical time.
      if (timed[label]! < logical / rate - 0.1 || timed[label]! > logical / rate + 0.6 * units.length) throw new Error(`At ${label} playback took ${timed[label]!.toFixed(2)} s for ${logical.toFixed(2)} logical seconds`);
    }
    // The constant per-unit latency cancels in the difference: audio and pauses both scale with the rate.
    const scaled = timed["1×"]! - timed["2×"]!;
    if (Math.abs(scaled - logical / 2) > 0.3) throw new Error(`1× − 2× = ${scaled.toFixed(2)} s, expected ${(logical / 2).toFixed(2)} s`);
    await speed("1×");
    step(`Configured 1200 ms sentence pauses reach progressive units and scale with speed: ${logical.toFixed(2)} logical s took ${timed["1×"]!.toFixed(2)} s at 1× and ${timed["2×"]!.toFixed(2)} s at 2× (difference ${scaled.toFixed(2)} s; media-element latency ${((timed["1×"]! - logical) / units.length).toFixed(2)} s per unit)`);
    await act052("update", { pacing: { sentenceMs: null } });
  }
  /** S2: Chunk Navigation, played state, reading decoration, generation markers, Follow Playback and context integrity. */
  async function scriptVisualization() {
    const player = () => get("audio-player");
    const playing = () => get("player-play").getAttribute("aria-label") === "Pause";
    const progressive = async () => (await snapshot()).workbench.progressive;
    const segments = () => [...document.querySelectorAll<HTMLElement>("[data-testid=chunk-nav] .chunk")];
    const segment = (unit: number) => document.querySelector<HTMLElement>(`[data-testid=chunk-nav] .chunk[data-unit="${unit}"]`)!;
    const spoken = () => [...document.querySelectorAll(".annotation.speaking")].map((item) => item.textContent).join("");
    const editor = get("wb-source") as HTMLTextAreaElement, mirror = get("wb-annotations");
    const sync = async (text: string) => { fill(text); await until("source synced", async () => (await snapshot()).workbench.script.source.text === text); };
    const generate = async (check: (p: Snapshot["workbench"]["progressive"]) => boolean) => {
      await until("Generate enabled", () => !(get("wb-generate") as HTMLButtonElement).disabled); click("wb-generate");
      await until("generation settled", async () => { const p = await progressive(); return !p.active && p.outcome !== "idle" && p.outcome !== "running" && check(p); });
    };
    /** Select a unit in Chunk Navigation and pause at once: the unit becomes current without playing to its end. */
    const select = async (unit: number) => {
      segment(unit).click(); await until(`unit ${unit} starts`, () => playing()); click("player-play");
      await until(`unit ${unit} current`, () => player().dataset.unit === String(unit) && !playing() && segment(unit).dataset.state === "current");
    };
    const rects = () => { const out: string[] = []; const walker = document.createTreeWalker(mirror, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) { const node = walker.currentNode; for (let at = 0; at < (node.textContent?.length ?? 0); at++) {
        const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + 1); const r = range.getBoundingClientRect();
        out.push(`${r.left.toFixed(2)},${r.top.toFixed(2)},${r.width.toFixed(2)}`); } } return out; };
    if (!(get("player-stop") as HTMLButtonElement).disabled) click("player-stop");
    choose("wb-method", "run"); await until("run", async () => (await progressive()).method === "run");
    if (get("chunk-nav")) throw new Error("Complete run should keep its traditional Player without Chunk Navigation");
    choose("wb-method", "sentence"); await until("sentence", async () => (await progressive()).method === "sentence" && !!get("chunk-nav"));
    step("Chunk Navigation appears for progressive methods only; Complete run keeps its traditional Player");
    // An unreachable service for one sentence gives an actual failed unit.
    await call("saveService", { originalId: null, secret: null, service: { id: "offline", name: "Offline", kind: "tts", implementation: "openai-speech", endpoint: "http://127.0.0.1:9/v1",
      model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", authentication: { mode: "none" }, timeoutMs: 2000, parameters: {} } });
    await call("importVoices", { serviceId: "offline", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", speakers: ["Vivian"] });
    const offline = (await snapshot()).project!.document.voices.find((voice) => voice.serviceId === "offline")!;
    await call("savePreset", { originalId: null, preset: { id: "actor-offline", name: "Offline actor", voiceId: offline.id, description: "", prompt: "", attributes: {}, parameters: {} } });
    const failing = "A second voice answered from the far end of the pier.";
    const text = `The harbour lights came on one by one along the quiet water. ${failing}\n\n……\n\n第三句是一段比较长的中文句子，用来检查宽度是否按照可读字符的数量来分配，也用来检查自然换行。The final sentence is short but still complete.`;
    await sync(text);
    const at = text.indexOf(failing);
    await act052("assign", { range: { start: at, end: at + failing.length }, assignment: { target: { presetId: "actor-offline" } } });
    await generate((p) => p.outcome === "failed");
    let state = await progressive();
    const bad = state.units.find((unit) => unit.state === "failed")!;
    if (!bad || segments().length !== state.total || segment(bad.unit).dataset.state !== "failed") throw new Error(`Failed unit: ${JSON.stringify(state.units.map((unit) => unit.state))}`);
    await until("failed marker", () => !!document.querySelector(".gen-marker.failed"));
    const marker = document.querySelector<HTMLElement>(".gen-marker.failed")!, markerBox = marker.getBoundingClientRect(), editorBox = editor.getBoundingClientRect();
    if (markerBox.right > editorBox.left + 20) throw new Error("The failed marker must stay in the editor's left padding");
    if (!/Offline actor/.test(marker.textContent ?? "") || !/pier/.test(marker.textContent ?? "")) throw new Error(`Marker tooltip: ${marker.textContent}`);
    const held = state.units.filter((unit) => unit.ready && unit.unit > bad.unit);
    if (held.some((unit) => segment(unit.unit).dataset.state !== "held")) throw new Error("Units after a failed gap are generated but not playable");
    segment(bad.unit).click(); if (held[0]) segment(held[0].unit).click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (playing() || player().dataset.unit !== undefined) throw new Error("A failed or not-yet-playable unit started playback");
    const weights = state.units.map((unit) => unit.text.match(/[\p{L}\p{N}\p{Extended_Pictographic}]/gu)?.length ?? 0);
    const widths = segments().map((item) => item.getBoundingClientRect().width);
    if (widths.indexOf(Math.max(...widths)) !== weights.indexOf(Math.max(...weights))) throw new Error(`Widths ${widths} do not follow weights ${weights}`);
    step(`Failed unit: failed segment and an editor-gutter marker naming the actor; later generated units are shown held, not playable; widths follow readable characters (${weights.join("/")})`);
    await act052("clear", { range: { start: at, end: at + failing.length } });
    await generate((p) => p.outcome === "completed" && p.generated === p.total);
    state = await progressive();
    const lefts = segments().map((item) => Math.round(item.getBoundingClientRect().left));
    await select(0);
    const source = state.units[0]!.source!.ranges.map((range) => text.slice(range.start, range.end)).join("");
    if (spoken() !== source) throw new Error(`Decoration "${spoken()}" is not unit 0 "${source}"`);
    const decorated = rects();
    click("player-play"); await until("unit 0 ends naturally", () => segment(0).dataset.state === "played" || player().dataset.unit !== "0");
    await until("Script finished", () => !playing());
    const after = state.units.map((unit) => segment(unit.unit).dataset.state);
    if (after.slice(0, -1).some((value) => value !== "played") || after.at(-1) !== "current") throw new Error(`Played states after a full reading: ${after}`);
    if (segments().some((item, index) => Math.round(item.getBoundingClientRect().left) !== lefts[index])) throw new Error("Segment positions moved during playback");
    click("player-stop"); await until("stopped", () => !player().dataset.unit && !spoken());
    const plain = rects();
    if (decorated.length !== plain.length || decorated.some((value, index) => value !== plain[index])) throw new Error("The reading decoration moved text");
    step(`Segment click plays that unit; Editor underline = its SDK source range; natural completion marks units played; positions stable; ${plain.length} rendered characters unmoved by the decoration`);
    // Skipping is not playing: a unit left by Next stays unplayed, the unit played to its end becomes played.
    await act052("update", { pacing: { sentenceMs: 1 } });
    await generate((p) => p.outcome === "completed" && p.generated === p.total);
    await select(1);
    click("player-next"); await until("Next", () => player().dataset.unit === "2" && segment(2).dataset.state === "current" && spoken().length > 0);
    click("player-play"); await until("unit 2 played", () => segment(2).dataset.state === "played");
    click("player-stop"); await until("stopped", () => !player().dataset.unit);
    const marks = state.units.map((unit) => segment(unit.unit).dataset.state);
    if (marks[0] !== "ready" || marks[1] !== "ready" || marks[2] !== "played") throw new Error(`Skip states ${marks}`);
    step("Next synchronizes Player, Chunk Navigation and Editor; a skipped unit stays unplayed; a new context forgets earlier played units");
    await act052("update", { pacing: { sentenceMs: null } });
    // Follow Playback on a long Script.
    const long = Array.from({ length: 40 }, (_, index) => `Paragraph ${index + 1} keeps the reading position moving down the page.`).join("\n\n");
    await sync(long);
    await generate((p) => p.outcome === "completed" && p.generated === 40);
    const visible = () => { const first = document.querySelector(".annotation.speaking")?.getClientRects()[0], view = editor.getBoundingClientRect();
      return !!first && first.top >= view.top && first.bottom <= view.bottom; };
    editor.focus(); editor.setSelectionRange(3, 3); editor.scrollTop = 0; editor.dispatchEvent(new Event("scroll"));
    // Earlier steps selected text, which holds following; Resume follow restores it.
    if (get("wb-follow").textContent === "Resume follow") click("wb-follow");
    await until("following", () => get("wb-follow").getAttribute("aria-pressed") === "true");
    await select(35); await until("followed", () => visible() && editor.scrollTop > 0);
    if (document.activeElement !== editor || editor.selectionStart !== 3 || editor.selectionEnd !== 3) throw new Error("Follow changed focus or caret");
    editor.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
    await until("held", () => get("wb-follow").textContent === "Resume follow" && get("wb-follow").getAttribute("aria-pressed") === "false");
    editor.scrollTop = 0; editor.dispatchEvent(new Event("scroll"));
    await select(20); await new Promise((resolve) => setTimeout(resolve, 200));
    if (editor.scrollTop !== 0) throw new Error("Following continued after manual scrolling");
    click("wb-follow"); await until("resumed", () => visible() && get("wb-follow").textContent === "Follow");
    editor.setSelectionRange(10, 30); editor.dispatchEvent(new Event("select", { bubbles: true }));
    await until("selection holds", () => get("wb-follow").textContent === "Resume follow");
    click("wb-follow"); editor.setSelectionRange(3, 3);
    step("Follow Playback keeps the reading range in view without moving focus or caret; scrolling or selecting holds it until Resume follow");
    const before = (await progressive()).context;
    await sync(long + " Edited.");
    await until("context replaced", async () => { const p = await progressive(); return p.context !== before && segments().length === 0 && !spoken() && !document.querySelector(".gen-marker") && !player().dataset.unit; });
    step("Editing the Script replaces the context: segments, played states, decoration and markers are cleared with the playback");
  }
  /** 055: Follow catch-up after returning to Script (054 F1) and the Chunk Navigation view controls on an overflowing bar. */
  async function navigationControls() {
    const player = () => get("audio-player");
    const playing = () => get("player-play").getAttribute("aria-label") === "Pause";
    const progressive = async () => (await snapshot()).workbench.progressive;
    const editor = get("wb-source") as HTMLTextAreaElement;
    const bar = () => document.querySelector<HTMLElement>("[data-testid=chunk-nav] .chunk-track")!;
    const segment = (unit: number) => document.querySelector<HTMLElement>(`[data-testid=chunk-nav] .chunk[data-unit="${unit}"]`)!;
    const centered = (unit: number) => { const box = segment(unit).getBoundingClientRect(), view = bar().getBoundingClientRect();
      return Math.abs(box.left + box.width / 2 - (view.left + view.width / 2)) <= 3; };
    const tracking = () => get("chunk-track").getAttribute("aria-pressed") === "true";
    const visible = () => { const first = document.querySelector(".annotation.speaking")?.getClientRects()[0], view = editor.getBoundingClientRect();
      return !!first && first.top >= view.top && first.bottom <= view.bottom; };
    const select = async (unit: number) => {
      segment(unit).click(); await until(`unit ${unit} starts`, () => playing()); click("player-play");
      await until(`unit ${unit} current`, () => player().dataset.unit === String(unit) && !playing());
    };
    const long = Array.from({ length: 300 }, (_, index) => `Paragraph ${index + 1} keeps going.`).join("\n\n");
    fill(long); await until("long source", async () => (await snapshot()).workbench.script.source.text === long);
    await until("Generate enabled", () => !(get("wb-generate") as HTMLButtonElement).disabled); click("wb-generate");
    await until("300 units", async () => { const p = await progressive(); return !p.active && p.generated === 300; });
    if (bar().scrollWidth <= bar().clientWidth * 1.5) throw new Error("A 300-unit bar should overflow");
    if (get("wb-follow").getAttribute("aria-pressed") !== "true") click("wb-follow");
    await until("following", () => get("wb-follow").getAttribute("aria-pressed") === "true");
    // 054 F1: the editor catches up with the reading range when Script is shown again, never while hidden.
    await select(10); await until("unit 10 in view", () => visible());
    click("nav-services"); await until("Services", () => get("wb-source").offsetHeight === 0);
    for (let at = 10; at < 150; at++) { click("player-next"); await until(`next ${at + 1}`, () => player().dataset.unit === String(at + 1)); }
    click("nav-script"); await until("Script again", () => get("wb-source").offsetHeight > 0);
    await until("Follow caught up after returning to Script", () => visible());
    step("054 F1: returning to Script brings the current reading range (moved from unit 10 to 150 while on Services) into view with Follow on");
    // Chunk Navigation view controls: they move the bar only, never playback.
    const before = { unit: player().dataset.unit, time: (get("audio") as HTMLAudioElement).currentTime, follow: get("wb-follow").textContent };
    await until("tracking centers the current unit", () => tracking() && centered(150));
    click("chunk-end"); await until("end", () => bar().scrollLeft + bar().clientWidth >= bar().scrollWidth - 1 && !tracking() && (get("chunk-end") as HTMLButtonElement).disabled);
    click("chunk-start"); await until("start", () => bar().scrollLeft === 0 && (get("chunk-start") as HTMLButtonElement).disabled && !tracking());
    click("chunk-track"); await until("centered again", () => tracking() && centered(150));
    const after = { unit: player().dataset.unit, time: (get("audio") as HTMLAudioElement).currentTime, follow: get("wb-follow").textContent };
    if (JSON.stringify(after) !== JSON.stringify(before) || playing()) throw new Error(`View controls changed playback: ${JSON.stringify([before, after])}`);
    step("Chunk Navigation end, beginning and center controls move only the bar; tracking is shown on the center dot; playback and Editor Follow untouched");
    await select(160); await until("160 centered", () => centered(160));
    click("player-play"); await until("natural transitions", () => Number(player().dataset.unit) >= 164); click("player-play");
    await until("paused", () => !playing());
    const now = Number(player().dataset.unit);
    await until("tracking follows natural playback", () => centered(now));
    bar().dispatchEvent(new WheelEvent("wheel", { deltaX: 30, bubbles: true }));
    await until("manual scroll suspends", () => !tracking());
    const left = bar().scrollLeft;
    for (let at = now; at < now + 10; at++) { click("player-next"); await until(`next ${at + 1}`, () => player().dataset.unit === String(at + 1)); }
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Tracking would move the bar by ten units (about 60 px); allow only sub-pixel layout rounding.
    if (Math.abs(bar().scrollLeft - left) > 3) throw new Error(`Suspended tracking still moved the bar: ${JSON.stringify({ left, now: bar().scrollLeft })}`);
    editor.dispatchEvent(new WheelEvent("wheel", { deltaY: 30, bubbles: true }));
    await until("editor follow held", () => get("wb-follow").textContent === "Resume follow");
    if (tracking()) throw new Error("Editor hold changed bar tracking");
    click("chunk-track"); await until("resumed", () => tracking() && centered(now + 10));
    if (get("wb-follow").textContent !== "Resume follow") throw new Error("Bar tracking changed Editor Follow");
    click("wb-follow"); click("player-stop");
    step("Tracking keeps the current unit centered through natural transitions; manual scrolling suspends it, the center dot resumes it; independent of Editor Follow");
  }
  /** 055: Director Casting Preview: reference playback and the standard sample through the SDK cache, in the Global Player. */
  async function castingPreview() {
    const player = () => get("audio-player");
    const audio = get("audio") as HTMLAudioElement;
    const playing = () => get("player-play").getAttribute("aria-label") === "Pause";
    const progressive = async () => (await snapshot()).workbench.progressive;
    const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
    // A reference voice made the way a user makes one, in the Voice Lab; a refusing service and a silent (never answering) one.
    rpc.send.smokeChoose({ fileName: "reference-source.wav" });
    await call("labOpen");
    await call("labPrepare", { trimStart: 0, trimEnd: 4, normalize: false, serviceId: "tts", model: base });
    const saved = await call("labSave", { voice: { name: "Clone", description: "", attributes: {}, serviceId: "tts", model: base, transcript: "这是一段参考录音。" }, replaceVoiceId: null });
    const cloneVoice = (saved.result as { id: string }).id;
    await call("savePreset", { originalId: null, preset: { id: "actor-clone", name: "Clone", voiceId: cloneVoice, description: "", prompt: "", attributes: {}, parameters: { language: "Chinese" } } });
    for (const [id, endpoint, timeoutMs] of [["dead", "http://127.0.0.1:9/v1", 2000], ["silent", "http://10.255.255.1/v1", 4000]] as const) {
      await call("saveService", { originalId: null, secret: null, service: { id, name: id, kind: "tts", implementation: "openai-speech", endpoint,
        model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", authentication: { mode: "none" }, timeoutMs, parameters: {} } });
      await call("importVoices", { serviceId: id, model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", speakers: ["Ryan"] });
      const voice = (await snapshot()).project!.document.voices.find((item) => item.serviceId === id)!;
      await call("savePreset", { originalId: null, preset: { id: `actor-${id}`, name: id, voiceId: voice.id, description: "", prompt: "", attributes: {}, parameters: {} } });
    }
    await call("updateDirector", { changes: { enabled: true } });
    await call("saveService", { originalId: "llm", secret: null, service: { id: "llm", name: "Deterministic Director fixture", kind: "llm",
      implementation: "openai-chat", endpoint: new URLSearchParams(location.search).get("llm")!, model: "fixture", authentication: { mode: "none" }, timeoutMs: 1000, parameters: {} } });
    await act052("text", { text: '约翰说：“马上就到。”\n\n小姑娘说：“我饿了。”' });
    await until("text", () => (get("wb-source") as HTMLTextAreaElement).value.startsWith("约翰"));
    await until("Director ready", () => /Ready/.test(get("wb-director").textContent ?? "")); click("wb-director");
    await until("analysis", async () => { const current = (await snapshot()).workbench; return !current.job && !!current.plan; });
    const proposal = (await snapshot()).workbench.plan!.characters.find((item) => item.status !== "existing");
    if (!proposal) throw new Error("No new Character proposal for Casting Preview");
    const id = `casting-listen-${proposal.ref}`;
    const resolve = async (presetId: string) => { await act052("resolve", { ref: proposal.ref, target: { presetId } });
      await until(`actor ${presetId}`, () => (document.querySelector(`[aria-label="Actor for ${proposal.name}"]`) as HTMLSelectElement | null)?.value === presetId); };
    await resolve("actor-0");
    const castingBefore = JSON.stringify((await snapshot()).workbench.characters), documentBefore = JSON.stringify((await snapshot()).project!.document);
    // Script audio exists and plays; a preview replaces the Player source but not the generation results.
    await until("Generate enabled", () => !(get("wb-generate") as HTMLButtonElement).disabled); click("wb-generate");
    await until("Script generated", async () => { const p = await progressive(); return !p.active && p.outcome === "completed"; });
    const generated = await progressive();
    if (!(get(`${id}-reference`) as HTMLButtonElement).disabled) throw new Error("A built-in speaker has no reference recording to play");
    click("player-play"); await until("Script playing", () => playing() && player().dataset.presentation === "chunk");
    click(`${id}-sample`);
    await until("sample plays in Continuous", () => player().dataset.presentation === "continuous" && !player().dataset.unit && audio.currentTime > 0);
    const script = await progressive();
    if (script.context !== generated.context || script.generated !== generated.generated) throw new Error("The preview disturbed Script generation results");
    const again = await call("castingPreview", { presetId: "actor-0" });
    if (!(again.result as { cached?: boolean }).cached) throw new Error("A repeated preview was not served from the SDK speech cache");
    step("Casting Preview: the sample replaces Script playback in the Continuous Global Player; Script results stay; a repeat comes from the SDK cache; built-in speakers have no reference");
    await resolve("actor-clone");
    await until("reference enabled", () => !(get(`${id}-reference`) as HTMLButtonElement).disabled);
    const previous = audio.src;
    click(`${id}-reference`); await until("reference plays", () => audio.src !== previous && player().dataset.presentation === "continuous");
    const reference = audio.src;
    click(`${id}-sample`); await until("reference Preset sample plays", () => audio.src !== reference && audio.currentTime > 0);
    step("A reference Preset plays its recording without synthesis and speaks the sample with its reference voice");
    await resolve("actor-dead");
    click(`${id}-sample`); await until("failure shown", () => !!get(`${id}-error`) && !get(`${id}-sample`).classList.contains("busy"));
    await resolve("actor-silent");
    const shown = audio.src;
    click(`${id}-sample`); await until("generating state", () => get(`${id}-sample`).classList.contains("busy"));
    await resolve("actor-0");
    await until("superseded request settles", () => !get(`${id}-sample`).classList.contains("busy"));
    await new Promise((resolve) => setTimeout(resolve, 4500));
    if (get(`${id}-error`) || audio.src !== shown) throw new Error("A superseded preview reported or played its late result");
    if (JSON.stringify((await snapshot()).workbench.characters) !== castingBefore || JSON.stringify((await snapshot()).project!.document) !== documentBefore) throw new Error("Previewing changed Casting or configuration");
    if ((await snapshot()).workbench.plan?.characters.find((item) => item.ref === proposal.ref)?.status === "existing") throw new Error("Previewing applied the Character");
    click("player-stop");
    step("Casting Preview failure is shown inline; a request overtaken by another Preset choice never plays or reports late; nothing is applied, cast or saved");
  }
  /** 057 (056 F2): a Casting Preview request lives only as long as its selection, proposal, Script and Project. */
  async function castingLifecycle() {
    const audio = get("audio") as HTMLAudioElement;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // Presets whose instructions contain “（慢）” are answered after 3 s by the smoke's fake (host.mjs); each is used once.
    const voiceId = (await snapshot()).project!.document.presets.find((item) => item.id === "actor-0")!.voiceId;
    for (let n = 1; n <= 8; n++) await call("savePreset", { originalId: null, preset: { id: `actor-slow-${n}`, name: `Slow ${n}`, voiceId, description: "", prompt: `（慢）${n}`, attributes: {}, parameters: {} } });
    for (const character of (await snapshot()).workbench.characters) await call("deleteCharacter", { id: character.id });
    const analyse = async (count: number) => {
      await until("Director ready", () => /Ready/.test(get("wb-director").textContent ?? "")); click("wb-director");
      await until(`${count} new proposals`, async () => { const current = (await snapshot()).workbench;
        return !current.job && current.plan?.characters.filter((item) => item.status !== "existing").length === count; });
      return (await snapshot()).workbench.plan!.characters.filter((item) => item.status !== "existing");
    };
    const proposals = await analyse(2), x = proposals[0]!, y = proposals[1]!;
    const sample = (c: { ref: string }) => `casting-listen-${c.ref}-sample`;
    const busy = (c: { ref: string }) => !!get(sample(c))?.classList.contains("busy");
    const resolve = async (c: { ref: string; name: string }, presetId: string) => { await act052("resolve", { ref: c.ref, target: { presetId } });
      await until(`${c.name} → ${presetId}`, () => (document.querySelector(`[aria-label="Actor for ${c.name}"]`) as HTMLSelectElement | null)?.value === presetId); };
    const start = async (c: { ref: string }) => { click(sample(c)); await until("pending", () => busy(c)); };
    let changes = 0;
    const watcher = new MutationObserver(() => changes++); watcher.observe(audio, { attributes: true, attributeFilter: ["src"] });
    /** Past the fake's 3 s answer: no source change, no inline error, no banner. */
    const quiet = async (label: string) => {
      const before = changes, source = audio.getAttribute("src"); await sleep(3800);
      if (changes !== before || audio.getAttribute("src") !== source || document.querySelector(".listen-error") || get("banner-error"))
        throw new Error(`${label}: an obsolete Casting Preview played or reported (${changes - before} source changes)`);
    };
    if (!(get("player-stop") as HTMLButtonElement).disabled) click("player-stop");
    // A valid delayed request still plays.
    await resolve(x, "actor-slow-1"); let before = changes; await start(x);
    await until("valid delayed sample plays", () => !busy(x) && changes === before + 1 && get("audio-player").dataset.presentation === "continuous");
    // A → B → A: the first A request is not the current A request.
    await resolve(x, "actor-slow-2"); await start(x); await resolve(x, "actor-0"); await resolve(x, "actor-slow-2");
    if (busy(x)) throw new Error("A → B → A showed the obsolete request as generating");
    await quiet("A → B → A");
    before = changes; click(sample(x)); await until("a fresh A request plays", () => !busy(x) && changes === before + 1);
    step("057: a delayed Casting sample plays when still valid; after A → B → A the first request neither plays nor shows busy; a fresh one plays");
    // Overlapping previews of two Characters: only the newer one plays.
    await resolve(x, "actor-slow-3"); await resolve(y, "actor-slow-4");
    before = changes; await start(x); await start(y);
    await until("both settled", () => !busy(x) && !busy(y)); await sleep(300);
    if (changes !== before + 1) throw new Error(`Overlapping previews set the source ${changes - before} times`);
    const shown = audio.getAttribute("src"); click(sample(y)); await until("y again", () => !busy(y)); await sleep(300);
    if (audio.getAttribute("src") !== shown) throw new Error("The older Character's preview, not the newer one, was playing");
    // Ordinary playback (another Character's reference recording) supersedes a pending sample.
    await resolve(x, "actor-slow-5"); await resolve(y, "actor-clone");
    await start(x); before = changes; click(`casting-listen-${y.ref}-reference`);
    await until("reference plays", () => changes === before + 1); await quiet("Newer playback");
    if (busy(x)) throw new Error("A superseded sample stayed busy");
    step("057: overlapping Character previews play only the newer request; newer playback is never replaced by a late sample");
    // 056 F2: Apply, then Dismiss, while a sample is pending.
    await resolve(x, "actor-slow-6"); await start(x);
    await act052("apply", { characters: [x.ref] }); await until("applied", () => !get(sample(x)));
    await quiet("Apply while pending");
    await resolve(y, "actor-slow-7"); await start(y);
    await act052("dismiss"); await until("dismissed", () => !get(sample(y)));
    await quiet("Dismiss while pending");
    step("056 F2: applying or dismissing a proposal while its sample is pending never plays or reports the obsolete sample");
    // Project (and with it Workspace) replacement while a sample is pending.
    const z = (await analyse(1))[0]!;
    await resolve(z, "actor-slow-8"); await start(z);
    await call("saveProject", { upgrade: false });
    await call("newProject", { name: "Casting replaced", description: "", fileName: "casting-replaced", discard: true });
    await until("new Project", async () => (await snapshot()).project?.document.presets.length === 0);
    await quiet("Project replacement");
    watcher.disconnect();
    step("057: replacing the Project while a sample is pending never plays or reports it");
  }
  const act052 = async (action: WorkbenchAction, data: Record<string, unknown> = {}) => {
    const current = (await snapshot()).workbench;
    return call("workbench", { action, opening: current.opening, digest: current.script.source.sha256, data });
  };
  /** S1 Global Player: presentations, unit navigation, seeking, settings, page navigation and source replacement. */
  async function globalPlayer() {
    const audio = get("audio") as HTMLAudioElement;
    const player = () => get("audio-player");
    const unit = () => player().dataset.unit;
    const playing = () => get("player-play").getAttribute("aria-label") === "Pause";
    const press = async (id: string) => { await until(`${id} enabled`, () => !!get(id) && !(get(id) as HTMLButtonElement).disabled); click(id); };
    const act = async (action: WorkbenchAction, data: Record<string, unknown> = {}) => {
      const current = (await snapshot()).workbench;
      return call("workbench", { action, opening: current.opening, digest: current.script.source.sha256, data });
    };
    const sync = async (text: string) => { fill(text); await until("source synced", async () => (await snapshot()).workbench.script.source.text === text); };
    if (!(get("player-stop") as HTMLButtonElement).disabled) click("player-stop");
    await sync("");
    const shows = async (method: string, expected: string) => {
      choose("wb-method", method);
      await until(`${method} shows ${expected}`, () => player().dataset.presentation === expected);
    };
    for (const [method, expected] of [["run", "continuous"], ["sentence", "chunk"], ["paragraph", "chunk"], ["technical", "chunk"], ["run", "continuous"], ["sentence", "chunk"]]) await shows(method!, expected!);
    if (!(get("player-play") as HTMLButtonElement).disabled || !(get("player-next") as HTMLButtonElement).disabled || player().querySelector(".ap-unit")?.textContent) throw new Error("Idle Chunk fabricated playback or enabled unavailable controls");
    step("Empty Script: Method alone switches the idle Player between Chunk and Continuous; no units are invented and unavailable controls are disabled");
    await sync("The first sentence is spoken here. The second sentence follows it. The third sentence ends the paragraph.\n\nA fourth sentence starts again. The fifth sentence closes the Script.");
    await act("update", { pacing: { sentenceMs: 1500 } });
    choose("wb-method", "run"); await press("wb-generate");
    await until("run", async () => { const current = (await snapshot()).workbench; return !current.job && !!current.run?.output; });
    await press("player-play"); await until("run playback", () => audio.currentTime > 0 || audio.ended);
    click("player-speed"); await until("speed menu", () => !!document.querySelector('.ap-speed-menu'));
    [...document.querySelectorAll<HTMLButtonElement>(".ap-speed-menu button")].find((button) => button.textContent === "1.5×")!.click();
    await until("speed menu closed", () => !document.querySelector(".ap-speed-menu") && get("player-speed").textContent === "1.5×");
    if (audio.playbackRate !== 1.5) throw new Error(`Speed menu did not apply 1.5× (${audio.playbackRate})`);
    click("player-mute"); await until("muted", () => audio.muted && get("player-mute").getAttribute("aria-label") === "Unmute");
    click("player-mute"); await until("unmuted", () => !audio.muted);
    step("Continuous run playback: speed menu 1.5× and mute/unmute act on the one audio element");
    choose("wb-method", "sentence");
    await until("method replaces context", async () => (await snapshot()).workbench.progressive.method === "sentence" && !audio.getAttribute("src"));
    if (!(await snapshot()).workbench.run?.output) throw new Error("Changing method discarded the completed run");
    await press("wb-generate");
    try { await until("progressive audio", async () => { const p = (await snapshot()).workbench.progressive; return p.outcome === "completed" && p.units.every((item) => item.ready); }); }
    catch { throw new Error(`Progressive generation: ${JSON.stringify({ ...(await snapshot()).workbench.progressive, units: (await snapshot()).workbench.progressive.units.map((item) => [item.state, item.ready]) })}`); }
    const count = (await snapshot()).workbench.progressive.units.length;
    if (count < 4) throw new Error(`Expected at least four speech units, got ${count}`);
    await until("chunk presentation", () => player().dataset.presentation === "chunk" && player().getBoundingClientRect().width < 300);
    if (!get("player-previous") || !get("player-next")) throw new Error("Chunk presentation lacks unit navigation");
    step("Method change stops run playback and keeps the run; progressive Script audio uses the compact Chunk presentation");
    click("player-play"); await until("listening", () => unit() !== undefined && playing());
    click("player-play"); await until("paused", () => !playing() && audio.paused);
    for (let i = 0; i < 6 && unit() !== "0"; i++) { const before = unit(); click("player-previous"); await until("previous", () => unit() !== before); }
    click("player-next"); await until("next unit", () => unit() === "1");
    if (playing() || !audio.paused) throw new Error("Next while paused started playback");
    const manifest = (await snapshot()).workbench.progressive.units[1]!;
    const editorUnit = document.querySelector<HTMLElement>(".unified-editor")!;
    if (editorUnit.dataset.playbackUnit !== "1" || editorUnit.dataset.playbackSource !== `${manifest.source!.start}-${manifest.source!.end}`) throw new Error("The Editor does not observe the current unit and its SDK source range");
    click("player-next"); await until("unit 2", () => unit() === "2");
    click("player-previous"); await until("back to unit 1", () => unit() === "1");
    if (get("audio-player").querySelector(".ap-unit")?.textContent !== `2 / ${count}`) throw new Error(`Unit text: ${get("audio-player").querySelector(".ap-unit")?.textContent}`);
    step("Previous/Next move at speech-unit boundaries while paused; the Editor observes unit identity and SDK source range");
    for (const page of ["nav-services", "nav-voices"]) {
      click(page); await new Promise((resolve) => setTimeout(resolve, 350));
      if (player().dataset.presentation !== "chunk" || player().getBoundingClientRect().width > 300 || unit() !== "1" || playing()) throw new Error(`Paused Script audio changed on ${page}`);
    }
    if (get("audio") !== audio) throw new Error("Navigation replaced the audio element");
    const units = (await snapshot()).workbench.progressive.units;
    const total = units.reduce((sum, item) => sum + item.duration + item.pauseMs / 1000, 0);
    const range = player().querySelector<HTMLInputElement>(".ap-range")!;
    if (Math.abs(Number(range.max) - total) > 0.02) throw new Error(`Engine timeline ${range.max} is not the logical duration ${total}`);
    const target = units.slice(0, 3).reduce((sum, item) => sum + item.duration + item.pauseMs / 1000, 0) + units[3]!.duration / 2;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(range, String(target));
    range.dispatchEvent(new Event("input", { bubbles: true })); range.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
    await until("cross-chunk seek", () => unit() === "3");
    if (playing()) throw new Error("Seeking while paused started playback");
    step("Paused Script audio keeps Chunk, unit and position on Services and Voices; the hidden logical timeline still seeks across chunks while paused");
    click("player-play"); await until("playing", () => playing());
    for (const page of ["nav-services", "nav-voices", "nav-script", "nav-voices"]) {
      click(page); await new Promise((resolve) => setTimeout(resolve, 150));
      if (player().dataset.presentation !== "chunk" || !playing() || get("audio") !== audio) throw new Error(`Playing Script audio changed on ${page}`);
    }
    step("Playing Script audio keeps Chunk and keeps playing across Services, Voices and Script");
    await until("played to the end", () => !playing() && unit() === String(count - 1));
    if (audio.playbackRate !== 1.5) throw new Error(`Speed was lost across unit transitions (${audio.playbackRate})`);
    step("Playback crosses unit transitions to the end at the retained 1.5× speed");
    click("nav-script"); await until("chunk again", () => player().dataset.presentation === "chunk");
    click("player-play"); await until("listening again", () => playing());
    await call("generate", { target: { presetId: "actor-0" }, text: "预览。", label: "Smoke preview" });
    await until("preview take", async () => (await snapshot()).takes[0]?.state === "succeeded");
    click("nav-voices"); await until("take row", () => !!get("take-play"));
    click("take-play"); await until("preview replaces Script audio", () => player().dataset.presentation === "continuous" && !get("player-previous") && audio.currentTime > 0);
    if (audio.playbackRate !== 1.5) throw new Error("Speed was lost on source replacement");
    click("player-stop"); await until("stopped", () => !audio.getAttribute("src") && (get("player-stop") as HTMLButtonElement).disabled);
    if (player().dataset.presentation !== "continuous") throw new Error("Stopped on Voices should be Continuous");
    click("nav-script"); await until("Script", () => get("wb-source")?.offsetHeight > 0);
    await until("stopped on Script follows Method", () => player().dataset.presentation === "chunk");
    step("A Voice preview replaces Script playback (Continuous); after Stop the presentation follows the page and Method");
    const long = Array.from({ length: 120 }, (_, index) => `Sentence number ${index + 1} is read aloud now.`).join(" ");
    await sync(long);
    await press("wb-generate");
    await until("first unit", async () => (await snapshot()).workbench.progressive.units.some((item) => item.ready));
    click("player-play"); await until("listening while generating", () => playing());
    const runBefore = (await snapshot()).workbench.run;
    const streaming = (await snapshot()).workbench.progressive.active;
    choose("wb-method", "paragraph");
    await until("context replaced", async () => { const p = (await snapshot()).workbench.progressive; return p.method === "paragraph" && p.total === 0 && !p.active && !playing() && !audio.getAttribute("src"); });
    if (player().dataset.presentation !== "chunk") throw new Error("Paragraph should stay Chunk");
    await shows("run", "continuous");
    step(`Method change during progressive ${streaming ? "generation and " : ""}playback cancels it, stops audio and clears the timeline; Complete run turns the idle Player Continuous at once`);
    await press("wb-generate");
    await until("complete run started", async () => { const current = (await snapshot()).workbench; return !!current.job || !!current.run?.output; });
    const running = !!(await snapshot()).workbench.job;
    await shows("sentence", "chunk");
    await until("complete run cancelled", async () => !(await snapshot()).workbench.job);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const after = (await snapshot()).workbench;
    if (after.progressive.total !== 0 || after.progressive.active || audio.getAttribute("src") || playing() || after.error) throw new Error(`A stale operation restored state: ${JSON.stringify({ total: after.progressive.total, active: after.progressive.active, error: after.error })}`);
    if (running && after.run?.id !== runBefore?.id) throw new Error("A cancelled complete run replaced the previous run");
    step(`Method change during ${running ? "an active" : "a finished"} Complete run: no new inference, no stale playback, timeline or run restored; Chunk at once`);
  }
  try {
    await until("Project Manager", () => !!get("project-manager"));
    if (get("wb-source")) throw new Error("Editor appeared outside a Project");
    step("Startup uses the Project Manager");
    await call("newProject", { name: "Workbench Smoke", description: "Disposable M8 smoke", fileName: "workbench-smoke", discard: false });
    await call("saveService", { originalId: null, secret: null, service: { id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: tts,
      model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", authentication: { mode: "none" }, timeoutMs: 900000, parameters: { maxInputCharacters: 1000 } } });
    await call("importVoices", { serviceId: "tts", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", speakers: ["Serena", "Ryan"] });
    const voices = (await snapshot()).project!.document.voices;
    for (const [index, voice] of voices.entries()) await call("savePreset", { originalId: null, preset: { id: `actor-${index}`, name: String(voice.name), voiceId: voice.id, description: "", prompt: "", attributes: {}, parameters: {} } });
    await until("Script default", () => !!get("wb-source") && get("nav-script")?.classList.contains("selected"));
    if ((await snapshot()).workbench.workspace) throw new Error("Startup created a permanent Workspace");
    step("Script is the default page in the Project shell with no Workspace");
    const chapter = "你好😀。Hello, world.\n\nSecond paragraph. 第三句。\n".repeat(50);
    fill(chapter);
    await until("large source", async () => (await snapshot()).workbench.script.source.text === chapter);
    const mirror = get("wb-annotations");
    if (mirror.textContent !== chapter + "\n") throw new Error("Annotation rendering altered source whitespace");
    const editor = get("wb-source") as HTMLTextAreaElement;
    editor.scrollTop = 800; editor.dispatchEvent(new Event("scroll", { bubbles: true }));
    if (Math.abs(mirror.scrollTop - editor.scrollTop) > 1) throw new Error("Annotation scroll drift");
    step("Large Chinese/English/emoji source, exact line breaks, scroll synchronization");
    const text = "你好😀。Hello, world.\n\nSecond paragraph. 第三句。";
    fill(text); await until("bounded source", async () => (await snapshot()).workbench.script.source.text === text);
    editor.scrollTop = 0; editor.dispatchEvent(new Event("scroll", { bubbles: true }));
    await call("workbench", { action: "update", opening: (await snapshot()).workbench.opening, digest: (await snapshot()).workbench.script.source.sha256, data: { narrator: { presetId: "actor-0" } } });
    const hoverRect = editor.getBoundingClientRect();
    editor.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: hoverRect.left + 30, clientY: hoverRect.top + 25 }));
    await until("sentence hover", () => !!mirror.querySelector(".sentence.hovered"));
    step("Sentence hover is distinct from actor backgrounds in the native editor");
    // M10: a native range selection shows its scope; an actor click applies to it directly (no extra button).
    const select = (start: number, end: number, backward = false) => {
      editor.focus(); editor.setSelectionRange(start, end, backward ? "backward" : "forward");
      editor.dispatchEvent(new Event("select", { bubbles: true })); editor.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    };
    const chip = (index: number) => [...document.querySelectorAll<HTMLButtonElement>(".actor-strip .actor-chip")][index]!;
    const settled = () => until("assignment settled", () => !document.querySelector(".actor-popover") && !(get("wb-generate") as HTMLButtonElement).disabled);
    const caret = (at: number) => { editor.focus(); editor.setSelectionRange(at, at); editor.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); };
    caret(3);
    await until("active sentence", () => !!mirror.querySelector(".sentence.active") && /Active sentence/.test(get("wb-scope").textContent ?? ""));
    editor.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: hoverRect.left + 30, clientY: hoverRect.bottom - 10 }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    if (!mirror.querySelector(".sentence.active")) throw new Error("Active sentence did not persist when the pointer moved");
    if (mirror.querySelectorAll(".sentence.active").length !== 1) throw new Error("More than one active sentence");
    step("Caret activates its sentence; the active sentence stays highlighted after the pointer leaves");
    select(2, 5);
    await until("scope indicator", () => /^2 characters selected · 1 sentence$/.test(get("wb-scope").textContent ?? ""));
    chip(1).click();
    await until("partial assignment", async () => (await snapshot()).workbench.script.ranges.some((range) => range.start === 2 && range.end === 5));
    if (!mirror.querySelector(".annotation.assigned")) throw new Error("No inline actor color");
    await settled();
    step("Native selection shows its scope; an actor click assigns exactly that UTF-16 range and colors it");
    select(0, text.indexOf("第三"), true);
    await until("multi-sentence scope", () => /sentences/.test(get("wb-scope").textContent ?? ""));
    chip(1).click();
    await until("cross paragraph assignment", async () => (await snapshot()).workbench.script.ranges.some((range) => range.start === 0 && range.end === text.indexOf("第三")));
    await settled();
    step("Backward selection crosses actor spans and multiple paragraphs");
    const third = text.indexOf("第三");
    caret(third + 1);
    await until("active third sentence", () => /Active sentence/.test(get("wb-scope").textContent ?? ""));
    chip(0).click();
    await until("active sentence assignment", async () => (await snapshot()).workbench.script.ranges.some((range) => range.start === third && range.target && "presetId" in range.target && range.target.presetId === "actor-0"));
    await settled();
    step("With no selection, an actor click assigns the active sentence");
    editor.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: hoverRect.left + 30, clientY: hoverRect.top + 25 }));
    await until("context actor menu", () => !!document.querySelector('[aria-label="Assign selected text"]'));
    (document.querySelector('[aria-label="Close actor selection"]') as HTMLButtonElement).click();
    await until("context menu closed", () => !document.querySelector(".actor-popover"));
    if (document.querySelector('[data-testid="wb-sentence"]')) throw new Error("The retired Assign sentence control is still present");
    step("Right-click opens the actor menu for the sentence under the pointer; no Assign sentence button");
    const edited = "新" + text;
    fill(edited); await until("source edit", async () => (await snapshot()).workbench.script.source.text === edited);
    if ((await snapshot()).workbench.script.ranges[0]?.start !== 1) throw new Error("SDK did not rebase annotation");
    step("Previously annotated text remains editable; source edits use SDK rebasing");
    click("nav-services"); await until("management", () => !!get("service-add")); click("nav-script");
    await until("return Script", () => get("wb-source")?.offsetHeight > 0);
    if ((get("wb-source") as HTMLTextAreaElement).value !== edited) throw new Error("Navigation lost the draft");
    step("Management navigation retains the same native editor and annotations");
    choose("wb-method", "run");
    await until("Complete run method", async () => (await snapshot()).workbench.progressive.method === "run");
    click("wb-generate"); await until("generated", async () => !(await snapshot()).workbench.job && !!(await snapshot()).workbench.run);
    const generated = (await snapshot()).workbench;
    if (!generated.run?.output) throw new Error(JSON.stringify(generated));
    if (get("audio-player").dataset.presentation !== "continuous") throw new Error("A completed run should use the Continuous Player");
    click("player-play");
    await until("playback", () => (get("audio") as HTMLAudioElement).duration > 0 && (get("audio") as HTMLAudioElement).currentTime > 0);
    if (get("banner-error")) throw new Error(`Playback raised an error: ${get("banner-error").textContent}`);
    step("Complete run from the method selector; the Global Player plays the assembled audio without LLM or persistent Workspace");
    click("wb-save"); await until("save dialog", () => !!document.querySelector('[aria-label="Save Script to Workspace"]'));
    [...document.querySelectorAll<HTMLButtonElement>(".modal button")].find((button) => button.textContent === "Cancel")!.click();
    if (!(await snapshot()).workbench.run?.output) throw new Error("Cancelled first save lost audio");
    rpc.send.smokeChoose({ fileName: "m8-workspace" });
    const current = (await snapshot()).workbench;
    await call("workbenchSave", { opening: current.opening, create: true, decisions: {} });
    const saved = (await snapshot()).workbench;
    if (!saved.run?.saved || saved.dirty) throw new Error("First save lost preview or dirty state");
    step("First-save Cancel preserves draft; explicit Workspace save preserves audio");
    const act = async (action: WorkbenchAction, data: Record<string, unknown> = {}) => {
      const current = (await snapshot()).workbench;
      return call("workbench", { action, opening: current.opening, digest: current.script.source.sha256, data });
    };
    const directorState = () => get("wb-director")?.querySelector(".director-state")?.textContent ?? "";
    if (directorState() !== "Off") throw new Error(`Director should start Off, not ${directorState()}`);
    click("wb-director");
    await until("Director settings", () => get("nav-director")?.classList.contains("selected") && !!get("director-advanced"));
    click("nav-script"); await until("return Script", () => get("wb-source")?.offsetHeight > 0);
    step("Director Off: the one-click button opens Director settings instead of failing");
    await call("updateDirector", { changes: { enabled: true } });
    await until("not configured", () => directorState() === "Not configured");
    step("Director without an LLM service reads Not configured, derived locally");
    const llm = new URLSearchParams(location.search).get("llm")!;
    await call("saveService", { originalId: null, secret: null, service: { id: "llm", name: "Deterministic Director fixture", kind: "llm",
      implementation: "openai-chat", endpoint: llm, model: "fixture", authentication: { mode: "none" }, timeoutMs: 1000, parameters: {} } });
    await call("updateDirector", { changes: { serviceId: "llm", settings: { maxTokens: 2048 } } });
    await until("ready", () => directorState() === "Ready");
    if ((await snapshot()).project!.document.modules && Object.keys((await snapshot()).project!.document.modules).some((slot) => slot !== "technicalSegmentation")) throw new Error("Smoke configured modules explicitly");
    step("Service and model alone make Director Ready; every module uses its built-in default");
    await act("text", { text: '约翰说：“马上就到。”\n\n小姑娘说：“我饿了。”' });
    await until("text synced", () => (get("wb-source") as HTMLTextAreaElement).value.startsWith("约翰"));
    click("wb-director");
    await until("fixture Director", async () => { const current = (await snapshot()).workbench; return !current.job && !!current.plan; });
    const proposal = (await snapshot()).workbench.plan?.characters.find((item) => item.status !== "existing");
    if (!proposal) throw new Error("Fixture Director returned no Character proposal");
    await until("attention panel", () => get("wb-director-menu")?.getAttribute("aria-expanded") === "true" && !!document.querySelector(`[aria-label="Actor for ${proposal.name}"]`));
    step("One click analyses at once; new Characters open the Director panel because they need attention");
    await act("resolve", { ref: proposal.ref, target: { presetId: "actor-1" } });
    await until("resolved actor selector", () => (document.querySelector(`[aria-label="Actor for ${proposal.name}"]`) as HTMLSelectElement | null)?.value === "actor-1");
    await act("apply", { characters: [proposal.ref] });
    if (!(await snapshot()).workbench.characters.some((item) => item.name === proposal.name)) throw new Error("Applied Character missing from Casting");
    step("Applying a Character adds it to persistent Casting with the resolved actor");
    await act("dismiss");
    const beforeFailure = (await snapshot()).workbench.script;
    await call("saveService", { originalId: "llm", secret: null, service: { id: "llm", name: "Unavailable fixture", kind: "llm",
      implementation: "openai-chat", endpoint: "http://127.0.0.1:9/v1", model: "fixture", authentication: { mode: "none" }, timeoutMs: 1000, parameters: {} } });
    click("wb-director");
    await until("fixture failure", async () => !(await snapshot()).workbench.job && directorState() === "Failed");
    if (!(await snapshot()).workbench.error || JSON.stringify((await snapshot()).workbench.script) !== JSON.stringify(beforeFailure)) throw new Error("Failed analysis lost the current Script");
    await call("updateDirector", { changes: { enabled: false } });
    await act("generate");
    await until("manual recovery", async () => !(await snapshot()).workbench.job);
    if (!(await snapshot()).workbench.run?.output) throw new Error("Manual generation failed after Director failure");
    if (directorState() === "Failed") throw new Error("Failed stayed after a later successful operation");
    step("Unreachable Director reads Failed and preserves the Script; manual generation still works and clears Failed");
    // M10 follow-up: a missing narrator is a generation prerequisite, shown at the narrator selector, never a Director failure.
    await act("update", { narrator: null });
    await until("narrator needed", () => !!get("wb-narrator-needed") && !!document.querySelector(".narrator-picker.needs-narrator"));
    click("wb-generate");
    await until("generation refused", async () => !(await snapshot()).workbench.job && !!get("wb-error"));
    const refusal = get("wb-error").textContent ?? "";
    if (!/^Could not generate: The plan is not ready: No default narration target.* — part 1 “/.test(refusal)) throw new Error(`Unattributed or context-free error: ${refusal}`);
    if (directorState() === "Failed") throw new Error("A generation prerequisite was shown as a Director failure");
    const picker = get("wb-narrator") as HTMLSelectElement;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(picker, "actor-0");
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await until("narrator chosen", async () => !get("wb-narrator-needed") && !get("wb-error") && !!(await snapshot()).workbench.script.narrator);
    step("Without a narrator the selector asks for one; Generate explains which part needs it; choosing one clears it");
    const voiceId = String((await snapshot()).project!.document.voices[1]!.id);
    await act("update", { narrator: { voiceId } });
    await until("voice narrator shown", () => picker.value === `voice:${voiceId}` && /^Voice · /.test(picker.selectedOptions[0]?.textContent ?? ""));
    await act("update", { narrator: { presetId: "actor-0" } });
    step("A Voice narrator set through the SDK is displayed, not shown as unselected");
    const ttsService = (await snapshot()).project!.document.services.find((item) => item.id === "tts")!;
    await call("saveService", { originalId: "tts", secret: null, service: { ...ttsService, endpoint: "http://127.0.0.1:9/v1", timeoutMs: 2000 } });
    await act("text", { text: "全新的第一句。\n\n全新的第二句。" });
    await act("generate");
    await until("run problem", () => !!get("wb-run-problem"));
    if (!/of \d+ parts generated/.test(get("wb-run-problem").textContent ?? "")) throw new Error("Partial run summary missing");
    await call("saveService", { originalId: "tts", secret: null, service: ttsService });
    click("wb-retry");
    await until("retried", async () => { const current = (await snapshot()).workbench; return !current.job && !!current.run?.output; });
    if (get("wb-run-problem")) throw new Error("Run problem stayed after a successful retry");
    step("Failed parts show an X of Y summary with Retry; Retry after the service recovers completes the run");
    await globalPlayer();
    await previewThenGenerate();
    await scriptVisualization();
    await navigationControls();
    await castingPreview();
    await castingLifecycle();
    rpc.send.smokeComplete({ passed: true, detail: `${steps} Workbench checks passed` });
  } catch (cause) {
    const audio = get("audio") as HTMLAudioElement | null, player = get("audio-player");
    const state = audio ? ` [banner: ${get("banner-error")?.textContent ?? "none"}; audio src=${audio.getAttribute("src") ? "set" : "none"} paused=${audio.paused} t=${audio.currentTime.toFixed(2)}/${audio.duration} rate=${audio.playbackRate}; player ${player?.dataset.presentation} unit=${player?.dataset.unit} play=${get("player-play")?.getAttribute("aria-label")}]` : "";
    rpc.send.smokeComplete({ passed: false, detail: `${steps} checks before failure: ${cause instanceof Error ? cause.message : String(cause)}${state}` });
  }
}

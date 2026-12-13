import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createVoxSpindle } from "@voxspindle/library";
import { createEditorHost } from "../src/host/editor.ts";
import { createProjectIndex } from "../src/host/projects.ts";
import { actorColor, documentSpans, fragments, readableWeight } from "../src/renderer/annotations.ts";
import { startFakeSpeechServer, wav } from "../../library/tests/fixtures/fake-speech-server.mjs";
import { scriptedDirector } from "../../library/tests/fixtures/fake-director.mjs";
import { version } from "../src/bridge/protocol.ts";
import { neighbours, timeline } from "../src/renderer/playback.ts";

async function setup(t) {
  const folder = await mkdtemp(join(tmpdir(), "vox-workbench-"));
  const vox = await createVoxSpindle();
  let destination;
  const confirm = { value: true };
  const host = createEditorHost({ createLibrary: async () => vox, send() {}, index: createProjectIndex(join(folder, "recents.json")),
    platform: { chooseFolder: async () => destination, chooseConfigurationFile: async () => join(folder, "config.vox"), confirm: async () => confirm.value, reveal() {}, copyText() {} } });
  t.after(async () => { await host.dispose(); await rm(folder, { recursive: true, force: true }); });
  const connected = await host.dispatch({ version, op: "connect" });
  const call = async (op, data = {}) => {
    const response = await host.dispatch({ version, op, session: connected.session, ...data });
    return response;
  };
  const wb = async () => (await call("snapshot")).snapshot.workbench;
  const act = async (action, data = {}) => {
    const current = await wb(); return call("workbench", { action, opening: current.opening, digest: current.script.source.sha256, data });
  };
  const wait = async () => {
    for (let index = 0; index < 500; index++) { const current = await wb(); if (!current.job) return current; await new Promise((resolve) => setTimeout(resolve, 10)); }
    throw new Error("workbench did not settle");
  };
  const initial = vox.configurations.create({ name: "Workbench project" });
  await initial.save(join(folder, "config.vox")); initial.close();
  await call("openProject", { discard: false });
  return { folder, vox, host, call, wb, act, wait, confirm, choose: (path) => { destination = path; } };
}

test("continuous presentation preserves whitespace and UTF-16 source offsets; stable pastel actors", async () => {
  const vox = await createVoxSpindle();
  try {
    const text = "  你好😀。 Hello world.\n\n第二段。\n ";
    const units = documentSpans(text.length, vox.scripts.sentences(text));
    assert.equal(units.map((item) => text.slice(item.start, item.end)).join(""), text);
    const split = fragments(0, text.length, [{ start: 2, end: 6 }, { start: 8, end: 23 }]);
    assert.equal(split.map((item) => text.slice(item.start, item.end)).join(""), text);
    assert.equal(actorColor("voice-a"), actorColor("voice-a"));
    assert.notEqual(actorColor("voice-a"), actorColor("voice-b"));
  } finally { await vox.close(); }
});

test("Project-scoped editing without Workspace, overlapping assignments, omissions, pacing, undo, cancel first save and stale ranges", async (t) => {
  const { host, call, wb, act, choose, folder } = await setup(t);
  const text = "你好😀。 Hello world.\n\n第二段。";
  for (const [action, data] of [["text", { text: 42 }], ["assign", { range: "not offsets", assignment: {} }], ["openRun", { path: "/tmp/private" }]]) {
    const malformed = await act(action, data); assert.equal(malformed.error.code, "VALIDATION");
  }
  assert.equal((await wb()).workspace, null);
  assert.equal((await act("text", { text })).ok, true);
  assert.equal((await wb()).script.source.text, text);
  assert(host.unsavedLabel());
  await act("assign", { range: { start: 0, end: 6 }, assignment: { target: { presetId: "a" } } });
  await act("assign", { range: { start: 2, end: 9 }, assignment: { target: { presetId: "b" } } });
  assert.deepEqual((await wb()).script.ranges.map((item) => [item.start, item.end]), [[0, 2], [2, 9]]);
  await act("omit", { range: { start: 2, end: 4 } }); await act("restore", { range: { start: 2, end: 4 } });
  await act("pause", { at: 6, ms: 800 }); await act("update", { pacing: { sentenceMs: 30 } });
  await act("undo"); assert.equal((await wb()).script.pacing.sentenceMs, undefined);
  await act("redo"); assert.equal((await wb()).script.pacing.sentenceMs, 30);
  // Restore defaults (M10) clears every Script pacing override at once; undo brings them back.
  await act("update", { pacing: { sentenceMs: null, speakerMs: null, paragraphMs: null, technicalMs: null } });
  assert.deepEqual(Object.values((await wb()).script.pacing).filter((value) => value !== undefined), []);
  await act("undo"); assert.equal((await wb()).script.pacing.sentenceMs, 30);
  const old = await wb(); await act("text", { text: "前缀" + text });
  assert.equal((await call("workbench", { action: "clear", opening: old.opening, digest: old.script.source.sha256, data: { range: { start: 0, end: 2 } } })).error.code, "CONFLICT");
  const before = await wb();
  const cancelled = await call("workbenchSave", { opening: before.opening, create: true, decisions: {} });
  assert.equal(cancelled.result.kind, "cancelled"); assert.deepEqual((await wb()).script, before.script);
  choose(join(folder, "book"));
  const saved = await call("workbenchSave", { opening: before.opening, create: true, decisions: {} });
  assert(saved.ok, JSON.stringify(saved)); assert.equal(saved.snapshot.workbench.dirty, false);
  await act("new"); await act("open", { id: before.script.id });
  assert.equal((await wb()).script.source.text, "前缀" + text);
  assert.equal((await wb()).script.pacing.sentenceMs, 30);
  await act("delete", { id: before.script.id }); assert.equal((await wb()).scripts.length, 0);
  assert(!(await readdir(folder)).includes("audio"), "nothing implicit in the parent folder");
});

test("manual speech has no LLM, first save retains actual audio, Project switching protects drafts and drops late results", async (t) => {
  const { vox, folder, call, wb, act, choose, wait } = await setup(t);
  const server = await startFakeSpeechServer({ model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" }); t.after(() => server.close());
  const config = vox.configurations.create({ name: "Actors" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  for (const id of ["a", "b"]) { config.voices.create({ id, name: id, serviceId: "tts", source: { type: "native", speaker: id === "a" ? "Serena" : "Ryan" } }); config.presets.create({ id, name: id, voiceId: id }); }
  await config.save(join(folder, "config.vox"), { overwrite: true });
  const opened = await call("openProject", { discard: false }); assert(opened.ok, JSON.stringify(opened));
  await act("text", { text: "Hello.\n\n你好。" });
  await act("update", { narrator: { presetId: "a" } });
  await act("assign", { range: { start: 8, end: 11 }, assignment: { target: { presetId: "b" } } });
  await act("generate"); const generated = await wait(); assert.equal(generated.error, null); assert.equal(generated.run.output, true, JSON.stringify(generated));
  const audio = await call("workbenchAudio", { opening: generated.opening, run: generated.run.id, segmentId: null }); assert.equal(audio.result.kind, "audio");
  assert.equal(server.chatRequests().length, 0, "manual speech never invokes an LLM");
  const count = server.speechRequests().length;
  choose(join(folder, "book"));
  const saved = await call("workbenchSave", { opening: generated.opening, create: true, decisions: {} }); assert(saved.ok, JSON.stringify(saved));
  assert.equal(saved.snapshot.workbench.run.saved, true); assert.equal(server.speechRequests().length, count);
  const persisted = await call("workbenchAudio", { opening: saved.snapshot.workbench.opening, run: saved.snapshot.workbench.run.id, segmentId: null });
  assert.equal(persisted.result.data, audio.result.data);
  const savedRunId = saved.snapshot.workbench.run.id;
  assert.equal(saved.snapshot.workbench.run.matchesScript, true);
  const catalogue = saved.snapshot.project.workspace;
  assert.equal(catalogue.runs[0].id, savedRunId);
  assert.equal(catalogue.cache.entries, 0, "first save imports audio, not transient cache");
  assert.equal("speech" in catalogue, false, "obsolete plan state is absent from ordinary snapshots");
  const historical = await call("runAudio", { id: savedRunId });
  assert.equal(historical.result.data, audio.result.data);
  assert((await call("runOpen", { id: savedRunId })).ok);
  for (const op of ["speechPlan", "speechRevise", "speechApply", "speechExecute", "speechRegenerate", "speechCancel", "speechSave", "speechClear", "speechAudio"]) {
    assert.equal((await call(op)).ok, false, `${op} is retired`);
  }
  const pacingChanged = await act("update", { pacing: { paragraphMs: 123 } }); assert(pacingChanged.ok, JSON.stringify(pacingChanged));
  await act("openRun", { id: savedRunId });
  assert.equal((await wb()).run.matchesScript, false, "historical audio is labelled when pacing changes without a source change");
  await act("undo");
  await act("openRun", { id: savedRunId });
  assert.equal((await wb()).run.matchesScript, true, "restored composition matches its saved audio");
  await act("regenerate"); assert.equal((await wait()).run.output, true);
  server.state.mode = "slow"; server.state.delayMs = 100;
  await act("text", { text: "First fragment.\n\nSecond fragment.\n\nThird fragment." });
  const beforeCancel = server.speechRequests().length;
  await act("generate");
  for (let index = 0; index < 100 && server.speechRequests().length < beforeCancel + 2; index++) await new Promise((resolve) => setTimeout(resolve, 10));
  await act("cancel");
  const cancelled = await wait(); assert(cancelled.run.completed >= 1, "cancellation retains already generated parts");
  await act("generate"); assert.equal((await wait()).run.output, true, "Generate resumes the retained run");
  server.state.delayMs = 200;
  await act("text", { text: "A new uncached sentence." }); await act("generate");
  const guarded = await call("closeProject", { discard: false }); assert.equal(guarded.error.code, "UNSAVED");
  const closed = await call("closeProject", { discard: true }); assert(closed.ok, JSON.stringify(closed));
  assert.equal((await wb()).script.source.text, ""); assert.equal((await wb()).run, null);
  await new Promise((resolve) => setTimeout(resolve, 250)); assert.equal((await wb()).run, null, "late result cannot replace current playback");
  await call("openProject", { discard: true });
  choose(join(folder, "book")); await call("workspaceOpen");
  assert((await call("runOpen", { id: savedRunId })).ok, "saved-run reopen uses Workbench");
  assert.equal((await call("runAudio", { id: savedRunId })).result.data, audio.result.data);
  assert((await call("runDelete", { id: savedRunId })).ok);
  assert.equal((await call("snapshot")).snapshot.project.workspace.runs.length, 0);
  await call("closeProject", { discard: true });
  const refused = await act("generate"); assert.equal(refused.error.code, "VALIDATION");
});

test("progressive stream retains a playable prefix through stop, reuse and method replacement", async (t) => {
  const { vox, folder, call, wb, act } = await setup(t);
  const server = await startFakeSpeechServer({ model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" }); t.after(() => server.close());
  const config = vox.configurations.create({ name: "Progressive" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint,
    model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.voices.create({ id: "voice", name: "Voice", serviceId: "tts", source: { type: "native", speaker: "Serena" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "voice" });
  await config.save(join(folder, "config.vox"), { overwrite: true });
  await call("openProject", { discard: false });
  await act("text", { text: "The first sentence is available soon. The second sentence arrives later. The third sentence follows at the end." });
  await act("update", { narrator: { presetId: "narrator" } });
  server.state.mode = "slow"; server.state.delayMs = 80;
  assert((await act("stream")).ok);
  let current;
  for (let i = 0; i < 300; i++) {
    current = await wb();
    if (current.progressive.units.some((unit) => unit.ready)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert(current.progressive.units.some((unit) => unit.ready), JSON.stringify(current.progressive));
  const ready = current.progressive.units.find((unit) => unit.ready);
  const context = current.progressive.context;
  const playable = await call("workbenchUnitAudio", { opening: current.opening, context, unit: ready.unit });
  assert.equal(playable.result.kind, "audio"); assert(playable.result.data.length > 0);
  await act("streamStop");
  assert.equal((await wb()).progressive.active, false);
  assert.equal((await call("workbenchUnitAudio", { opening: current.opening, context, unit: ready.unit })).result.data, playable.result.data);
  await act("stream");
  assert.equal((await wb()).progressive.context, context, "compatible restart retains its playback context");
  for (let i = 0; i < 300 && (await wb()).progressive.active; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert((await wb()).progressive.reused >= 1, "a compatible restart reports the SDK cache reuse instead of a silent no-op");
  await act("method", { method: "paragraph" });
  const replaced = await wb();
  assert.notEqual(replaced.progressive.context, context); assert.equal(replaced.progressive.total, 0);
  assert.equal((await call("workbenchUnitAudio", { opening: current.opening, context, unit: ready.unit })).ok, false);
  const paragraph = (await wb()).progressive.context;
  await act("method", { method: "run" });
  const run = await wb();
  assert.equal(run.progressive.method, "run"); assert.notEqual(run.progressive.context, paragraph);
  const refused = await act("stream");
  assert.equal(refused.error.code, "VALIDATION", "Complete run is not a progressive stream");
  assert.equal((await wb()).progressive.active, false);
  assert.equal((await act("method", { method: "whole" })).error.code, "VALIDATION");
});

test("changing method during a complete run cancels it, rejects its late result and keeps the previous run", async (t) => {
  const { vox, folder, call, wb, act } = await setup(t);
  const server = await startFakeSpeechServer({ model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" }); t.after(() => server.close());
  const config = vox.configurations.create({ name: "Method change" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint,
    model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.voices.create({ id: "voice", name: "Voice", serviceId: "tts", source: { type: "native", speaker: "Serena" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "voice" });
  await config.save(join(folder, "config.vox"), { overwrite: true });
  await call("openProject", { discard: false });
  await act("text", { text: "The first sentence is available soon. The second sentence arrives later." });
  await act("update", { narrator: { presetId: "narrator" } });
  await act("method", { method: "run" });
  await act("generate");
  for (let i = 0; i < 300 && (await wb()).job; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const previous = (await wb()).run;
  assert(previous?.output, "complete run finished");
  server.state.mode = "slow"; server.state.delayMs = 300;
  await act("regenerate");
  assert.equal((await wb()).job?.kind, "regenerate");
  const context = (await wb()).progressive.context;
  assert((await act("method", { method: "sentence" })).ok);
  const changed = await wb();
  assert.equal(changed.job, null, "the obsolete generation is cancelled at once");
  assert.equal(changed.progressive.method, "sentence"); assert.notEqual(changed.progressive.context, context);
  assert.equal(changed.progressive.active, false, "no new inference starts");
  await new Promise((resolve) => setTimeout(resolve, 900));
  const late = await wb();
  assert.equal(late.job, null); assert.equal(late.error, null);
  assert.equal(late.run?.id, previous.id, "the cancelled run never replaces the previous run");
  assert.equal(late.run?.updatedAt, previous.updatedAt);
});

test("Global Player timeline and unit navigation use only contiguous ready units and actual boundaries", () => {
  const unit = (index, ready, state = ready ? "completed" : "active") => ({ unit: index, key: `k${index}`, state, ready, duration: 2, pauseMs: 500,
    source: { start: index * 10, end: index * 10 + 9, ranges: [{ start: index * 10, end: index * 10 + 9 }] } });
  const units = [unit(0, true), unit(1, true), unit(2, false), unit(3, true)];
  const { parts, duration } = timeline(units);
  assert.deepEqual(parts.map((part) => part.unit), [0, 1], "a ready unit behind a gap is not on the timeline");
  assert.equal(duration, 5); assert.deepEqual(parts[1], { unit: 1, start: 2.5, audioEnd: 4.5, end: 5 });
  assert.deepEqual(neighbours(units, parts, 0, 0.2), { index: 0, previous: 0, next: 2.5, blocked: undefined });
  assert.equal(neighbours(units, parts, 1, 2.9).previous, 0, "early in a unit, Previous goes to the unit before");
  assert.equal(neighbours(units, parts, 1, 4.2).previous, 2.5, "later in a unit, Previous restarts it");
  assert.deepEqual(neighbours(units, parts, 1, 3).next, undefined);
  assert.equal(neighbours(units, parts, 1, 3).blocked, "pending", "the next unit is still generating");
  units[2] = unit(2, false, "failed");
  assert.equal(neighbours(units, parts, 1, 3).blocked, "failed", "a failed required unit is reported, not skipped");
  assert.equal(neighbours(units.slice(0, 2), parts, 1, 3).blocked, undefined, "the last unit has no next");
  assert.equal(neighbours(units, parts, 7, 0).index, -1);
});

test("out-of-order progressive completion exposes only an ordered playable prefix", async (t) => {
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString()).input;
    await new Promise((resolve) => setTimeout(resolve, input.includes("first") ? 350 : 20));
    response.writeHead(200, { "content-type": "audio/wav" }); response.end(wav(24000));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { vox, folder, wb, act, call } = await setup(t);
  const config = vox.configurations.create({ name: "Out of order" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech",
    endpoint: `http://127.0.0.1:${server.address().port}/v1`, model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.voices.create({ id: "voice", name: "Voice", serviceId: "tts", source: { type: "native", speaker: "Serena" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "voice" });
  await config.save(join(folder, "config.vox"), { overwrite: true });
  await call("openProject", { discard: false });
  await act("text", { text: "The first sentence takes longer to synthesize. The second sentence finishes quickly." });
  await act("update", { narrator: { presetId: "narrator" } });
  await act("stream");
  let observed = false;
  for (let i = 0; i < 50; i++) {
    const state = (await wb()).progressive;
    if (state.units[1]?.ready && !state.units[0]?.ready) { observed = true; break; }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert(observed, "the later unit arrived first and cannot extend the contiguous timeline");
  for (let i = 0; i < 50 && (await wb()).progressive.active; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert((await wb()).progressive.units.every((unit) => unit.ready));
});

test("progressive failure keeps earlier audio available and reports the gap", async (t) => {
  const { vox, folder, wb, act, call } = await setup(t);
  const server = await startFakeSpeechServer({ model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" }); t.after(() => server.close());
  server.state.failInputs = ["second"];
  const config = vox.configurations.create({ name: "Failure" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint,
    model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.voices.create({ id: "voice", name: "Voice", serviceId: "tts", source: { type: "native", speaker: "Serena" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "voice" });
  await config.save(join(folder, "config.vox"), { overwrite: true });
  await call("openProject", { discard: false });
  await act("text", { text: "The first sentence produces audio normally. The second sentence fails deliberately. The third sentence may succeed later." });
  await act("update", { narrator: { presetId: "narrator" } });
  await act("stream");
  for (let i = 0; i < 100 && (await wb()).progressive.active; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const state = (await wb()).progressive;
  assert.equal(state.outcome, "failed"); assert(state.failed > 0); assert(state.error);
  assert.equal(state.units[0].ready, true); assert.equal(state.units[1].ready, false);
  assert.equal((await call("workbenchUnitAudio", { opening: (await wb()).opening, context: state.context, unit: 0 })).result.kind, "audio");
  // S2: each unit carries the SDK's prepared text, speaker and its own failure reason for Chunk Navigation and the Editor.
  assert.equal(state.units[1].text, "The second sentence fails deliberately.");
  assert.deepEqual(state.units[0].target, { presetId: "narrator" }); assert.equal(state.units[0].characterId, null);
  assert.equal(state.units[1].state, "failed"); assert(state.units[1].error, JSON.stringify(state.units[1]));
  assert.equal(state.units[0].error, null);
  const source = (await wb()).script.source.text;
  assert.deepEqual(state.units[1].source.ranges.map((range) => source.slice(range.start, range.end)), ["The second sentence fails deliberately."]);
});

test("S2 Chunk Navigation weight counts readable characters only", () => {
  assert.equal(readableWeight("Hello, world."), 10);
  assert.equal(readableWeight("你好😀。"), 3);
  assert.equal(readableWeight("……"), 0); assert.equal(readableWeight("......"), 0); assert.equal(readableWeight("  \n "), 0);
  assert.equal(readableWeight("第2页"), 3);
});

test("M10 partial run: completed parts are kept, failed parts are listed, Retry generates only the failed parts", async (t) => {
  const { vox, folder, call, act, wait } = await setup(t);
  const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
  const server = await startFakeSpeechServer({ model }); t.after(() => server.close());
  const config = vox.configurations.create({ name: "Recovery" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model });
  config.voices.create({ id: "voice", name: "Serena", serviceId: "tts", source: { type: "native", speaker: "Serena" } });
  config.presets.create({ id: "actor", name: "Actor", voiceId: "voice" });
  await config.save(join(folder, "config.vox"), { overwrite: true }); await call("openProject", { discard: false });
  const paragraphs = Array.from({ length: 6 }, (_, index) => `Paragraph number ${index + 1}.`);
  await act("text", { text: paragraphs.join("\n\n") });
  await act("update", { narrator: { presetId: "actor" } });
  server.state.failInputs = ["number 2", "number 5"];
  await act("generate"); const partial = await wait();
  assert.equal(partial.run.output, false);
  assert.deepEqual([partial.run.completed, partial.run.total], [4, 6]);
  assert.deepEqual(partial.run.failed.map((item) => [item.status, item.text]), [["failed", "Paragraph number 2."], ["failed", "Paragraph number 5."]]);
  assert(partial.run.failed.every((item) => item.message && !/authorization|bearer/i.test(item.message)), "each failure has a readable message");
  assert.equal(partial.run.matchesScript, true);
  const before = server.speechRequests().length;
  server.state.failInputs = undefined;
  await act("generate"); const recovered = await wait();
  assert.equal(recovered.run.output, true);
  assert.deepEqual(recovered.run.failed, []);
  assert.deepEqual(server.speechRequests().slice(before).map((item) => item.body.input).sort(), ["Paragraph number 2.", "Paragraph number 5."], "Retry requests only the failed parts");
  assert.equal(server.speechRequests().length - before, 2);
  // A partial run whose Script has since changed is not resumed as-is: Generate starts a fresh run (cached parts are reused).
  server.state.failInputs = ["brand new"];
  await act("text", { text: paragraphs.slice(0, 4).join("\n\n") + "\n\nA brand new ending." });
  await act("generate"); const stale = await wait();
  assert.deepEqual(stale.run.failed.map((item) => item.text), ["A brand new ending."]);
  server.state.failInputs = undefined;
  await act("text", { text: paragraphs.slice(0, 4).join("\n\n") + "\n\nA different ending." });
  const edited = await wait(); assert(!edited.run || !edited.run.matchesScript, "the partial run is never presented as the edited Script's audio");
  const mark = server.speechRequests().length;
  await act("generate"); const fresh = await wait();
  assert.equal(fresh.run.output, true);
  assert.notEqual(fresh.run.id, stale.run.id);
  assert(fresh.run.parts.some((item) => item.text === "A different ending.") && !fresh.run.parts.some((item) => item.text.includes("brand new")));
  assert.deepEqual(server.speechRequests().slice(mark).map((item) => item.body.input), ["A different ending."], "unchanged parts come from the cache");
});

test("Director proposals, manual correction, explicit Character apply and Context acceptance use the same Script", async (t) => {
  const { vox, folder, call, wb, act, wait } = await setup(t);
  const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
  const server = await startFakeSpeechServer({ model }); t.after(() => server.close());
  const config = vox.configurations.create({ name: "Directed" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model });
  config.services.create({ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: server.endpoint, model: "test" });
  config.voices.create({ id: "serena", name: "Serena", serviceId: "tts", source: { type: "native", speaker: "Serena" } });
  config.presets.create({ id: "actor", name: "Actor", voiceId: "serena" });
  config.director.update({ enabled: true, serviceId: "llm", instructions: "Keep source content unless omission is authorized." });
  config.modules.set("semanticSegmentation", { implementation: "llm-segmentation" });
  config.modules.set("characterAnalysis", { implementation: "llm-character-analysis" });
  config.modules.set("voiceSelection", { implementation: "attribute-matching" });
  const director = scriptedDirector({ speakers: [[/Good morning/, "John"]], characters: { John: { name: "John" } } });
  server.state.chat = (body) => {
    const answer = JSON.parse(director(body));
    if (answer.characters) answer.context = "John is in the kitchen.";
    return JSON.stringify(answer);
  };
  await config.save(join(folder, "config.vox"), { overwrite: true }); await call("openProject", { discard: false });
  await act("text", { text: 'John entered. "Good morning," he said.' });
  await act("update", { narrator: { presetId: "actor" } });
  await act("context", { content: "The scene is a kitchen." });
  await act("analyse", { omissions: true, replaceManual: false });
  let current = await wait(); assert.equal(current.error, null, JSON.stringify(current));
  assert(current.plan.characters.length); assert(current.proposal.length);
  const blocked = await act("generate"); assert.equal(blocked.error.code, "VALIDATION", "unapplied Characters cannot silently fall back");
  await act("assign", { range: { start: 0, end: 4 }, assignment: { target: { presetId: "actor" } } });
  current = await wb(); assert(current.plan); assert(current.proposal, "manual correction retains Context proposals");
  const ref = current.plan.characters[0].ref;
  await act("resolve", { ref, target: { presetId: "actor" } });
  const applied = await act("apply", { characters: [ref] }); assert(applied.ok, JSON.stringify(applied));
  current = await wb(); assert.equal(current.characters.length, 1, "synthetic Narrator is never applied");
  assert.deepEqual(current.plan.characters[0].actor, { presetId: "actor", name: "Actor" }, "resolved Casting remains visible in the Director controls");
  assert.equal(current.script.ranges[0].origin, "manual");
  await act("proposal", { accept: true, content: "John is in the kitchen." });
  assert.equal((await wb()).context, "John is in the kitchen.");
  const count = server.chatRequests().length;
  await act("generate"); assert.equal((await wait()).run.output, true);
  await act("regenerate"); assert.equal((await wait()).run.output, true);
  assert.equal(server.chatRequests().length, count, "generate and regenerate never reanalyse");
  await act("new"); assert.equal((await wb()).characters.length, 1); assert.equal((await wb()).context, "John is in the kitchen.");
});

test("failed analysis preserves manual composition and Context; Director-off generation remains available", async (t) => {
  const { vox, folder, call, wb, act, wait } = await setup(t);
  const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
  const server = await startFakeSpeechServer({ model }); t.after(() => server.close());
  const config = vox.configurations.create({ name: "Failure recovery" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model });
  config.services.create({ id: "llm", name: "Fixture", kind: "llm", implementation: "openai-chat", endpoint: server.endpoint, model: "fixture" });
  config.voices.create({ id: "voice", name: "Serena", serviceId: "tts", source: { type: "native", speaker: "Serena" } });
  config.presets.create({ id: "actor", name: "Actor", voiceId: "voice" });
  config.director.update({ enabled: true, serviceId: "llm" });
  config.modules.set("semanticSegmentation", { implementation: "llm-segmentation", parameters: { retries: 0 } });
  config.modules.set("characterAnalysis", { implementation: "llm-character-analysis", parameters: { retries: 0 } });
  const scripted = scriptedDirector({ speakers: [[/Good morning/, "John"]], characters: { John: { name: "John" } } });
  server.state.chat = (body) => body.messages.at(-1).content.includes("Speakers to identify") ? '{"characters":[]}' : scripted(body);
  await config.save(join(folder, "config.vox"), { overwrite: true }); await call("openProject", { discard: false });
  await act("text", { text: 'John said, "Good morning."' });
  await act("update", { narrator: { presetId: "actor" } });
  await act("assign", { range: { start: 0, end: 4 }, assignment: { target: { presetId: "actor" } } });
  await act("context", { content: "Established story context" });
  const before = await wb();
  await act("analyse", { omissions: false, replaceManual: true });
  const failed = await wait(); assert.match(failed.error, /not in any character/);
  assert.deepEqual(failed.script, before.script); assert.equal(failed.context, before.context); assert.equal(failed.characters.length, 0);
  assert.equal(server.chatRequests().length, 2, "no repair retry or later stage after invalid Character output");
  const off = await call("updateDirector", { changes: { enabled: false } }); assert(off.ok, JSON.stringify(off));
  await act("generate"); const generated = await wait(); assert.equal(generated.error, null); assert.equal(generated.run.output, true);
  assert.equal(server.chatRequests().length, 2, "manual generation after failure does not reanalyse");
});

test("M10 follow-up: Director analyses a Script without a narrator; generation failure is attributed and choosing the narrator needs no reanalysis", async (t) => {
  const { vox, folder, call, wb, act, wait } = await setup(t);
  const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
  const server = await startFakeSpeechServer({ model }); t.after(() => server.close());
  const config = vox.configurations.create({ name: "Schema 3 project" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model });
  config.services.create({ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: server.endpoint, model: "test" });
  for (const speaker of ["Vivian", "Serena", "Uncle_Fu"]) {
    config.voices.create({ id: speaker.toLowerCase(), name: speaker, serviceId: "tts", source: { type: "native", speaker } });
    config.presets.create({ id: speaker.toLowerCase(), name: speaker, voiceId: speaker.toLowerCase() });
  }
  config.director.update({ enabled: true, serviceId: "llm" });
  assert.equal(config.schemaVersion, 3);
  server.state.chat = scriptedDirector({ speakers: [[/师父/, "小明"], [/回来就好/, "师父"]], characters: { 小明: { name: "小明" }, 师父: { name: "师父" } } });
  await config.save(join(folder, "config.vox"), { overwrite: true }); await call("openProject", { discard: false });
  await act("text", { text: "山门外下着小雨。\n“师父，我回来了。”\n老人看了他一眼。\n“回来就好。”" });
  assert.equal((await wb()).narratorNeeded, true, "the missing narrator is known before any request");
  await act("analyse", { replaceManual: false, omissions: false });
  let current = await wait();
  assert.deepEqual([current.error, current.failed, current.narratorNeeded], [null, null, true], "analysis does not need a narrator");
  const analysed = server.chatRequests().length;
  const refs = current.plan.characters.map((item) => item.ref);
  for (const ref of refs) await act("resolve", { ref, target: { presetId: "serena" } });
  assert((await act("apply", { characters: refs })).ok);
  await act("generate"); current = await wait();
  assert.equal(current.failed, "generate", "a generation error is not a Director failure");
  assert.match(current.error, /No default narration target.*part 1 “山门外下着小雨。”, and 1 more part$/);
  assert.equal(current.script.ranges.length, 2, "the arrangement is kept");
  await act("update", { narrator: { presetId: "vivian" } });
  current = await wb();
  assert.deepEqual([current.error, current.failed, current.narratorNeeded], [null, null, false]);
  await act("generate"); current = await wait();
  assert.equal(current.run.output, true);
  assert.equal(server.chatRequests().length, analysed, "choosing the narrator and generating need no reanalysis");
  // A failed analysis is Failed only until another operation starts.
  server.state.chat = () => "not json";
  await act("analyse", { replaceManual: false, omissions: false }); current = await wait();
  assert.equal(current.failed, "analyse");
  await act("generate"); current = await wait();
  assert.deepEqual([current.error, current.failed, current.run.output], [null, null, true]);
});

test("Director Casting Preview speaks the standard sample through the SDK speech cache and changes nothing", async (t) => {
  const { vox, folder, call } = await setup(t);
  const custom = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
  const server = await startFakeSpeechServer({ models: [custom, base] }); t.after(() => server.close());
  const config = vox.configurations.create({ name: "Casting" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model: custom });
  config.services.create({ id: "offline", name: "Offline", kind: "tts", implementation: "openai-speech", endpoint: "http://127.0.0.1:9/v1", model: custom, timeoutMs: 2000 });
  config.voices.create({ id: "serena", name: "Serena", serviceId: "tts", source: { type: "native", speaker: "Serena" } });
  config.voices.create({ id: "clone", name: "Clone", serviceId: "tts", model: base, source: { type: "reference", audio: wav(96000), transcript: "这是一段参考录音。" } });
  config.voices.create({ id: "away", name: "Away", serviceId: "offline", source: { type: "native", speaker: "Ryan" } });
  config.presets.create({ id: "lin", name: "林", voiceId: "serena" });
  config.presets.create({ id: "chen", name: "陈", voiceId: "serena" }); // the same effective settings under another Preset
  config.presets.create({ id: "cloned", name: "Cloned", voiceId: "clone", parameters: { language: "Chinese" } });
  config.presets.create({ id: "broken", name: "Broken", voiceId: "away" });
  await config.save(join(folder, "config.vox"), { overwrite: true });
  await call("openProject", { discard: false });
  const before = (await call("snapshot")).snapshot;
  const first = await call("castingPreview", { presetId: "lin" });
  assert.equal(first.result.kind, "audio"); assert.equal(first.result.cached, false);
  assert.equal(Buffer.from(first.result.data, "base64").subarray(0, 4).toString(), "RIFF");
  const sent = server.speechRequests().at(-1).body;
  assert.deepEqual([sent.input, sent.voice, sent.model], ["使用这一个声线播放。", "Serena", custom]);
  const requests = server.speechRequests().length;
  assert.equal((await call("castingPreview", { presetId: "lin" })).result.cached, true, "a repeat reuses the SDK speech cache");
  assert.equal((await call("castingPreview", { presetId: "chen" })).result.cached, true, "an equivalent Preset shares the cached audio");
  assert.equal(server.speechRequests().length, requests);
  const cloned = await call("castingPreview", { presetId: "cloned" });
  assert.equal(cloned.result.cached, false);
  const reference = server.speechRequests().at(-1).body;
  assert.deepEqual([reference.model, reference.ref_text, reference.input, reference.voice], [base, "这是一段参考录音。", "使用这一个声线播放。", undefined]);
  assert(reference.ref_audio, "the reference Preset sends its reference audio");
  const failed = await call("castingPreview", { presetId: "broken" });
  assert.equal(failed.ok, false); assert(failed.error.message, JSON.stringify(failed.error));
  const after = (await call("snapshot")).snapshot;
  assert.deepEqual(after.project.document, before.project.document, "previewing changes no configuration");
  assert.equal(after.project.dirty, before.project.dirty);
  assert.deepEqual(after.workbench.characters, before.workbench.characters, "previewing casts nothing");
  // A configuration change gives a new identity: the next preview is generated with the new instructions.
  await call("savePreset", { originalId: "lin", preset: { id: "lin", name: "林", voiceId: "serena", prompt: "温柔地说。" } });
  assert.equal((await call("castingPreview", { presetId: "lin" })).result.cached, false);
  assert.equal(server.speechRequests().at(-1).body.instructions, "温柔地说。");
});

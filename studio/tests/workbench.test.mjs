import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVoxSpindle } from "@voxspindle/library";
import { createEditorHost } from "../src/host/editor.ts";
import { createProjectIndex } from "../src/host/projects.ts";
import { actorColor, documentSpans, fragments } from "../src/renderer/annotations.ts";
import { startFakeSpeechServer } from "../../library/tests/fixtures/fake-speech-server.mjs";
import { scriptedDirector } from "../../library/tests/fixtures/fake-director.mjs";
import { version } from "../src/bridge/protocol.ts";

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

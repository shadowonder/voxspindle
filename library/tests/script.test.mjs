// M7 Scripts: deterministic composition (ranges, omissions, pauses, edits), compilation into a Speech Plan, direct
// execution without any LLM, pacing precedence, the transient runtime, persistence, Director Context and import.
// No network beyond 127.0.0.1.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";

async function setup(t) {
  const server = await startFakeSpeechServer({ model });
  const folder = await mkdtemp(join(tmpdir(), "vox-m7-"));
  const vox = await createVoxSpindle();
  t.after(async () => { await vox.close(); await server.close(); await rm(folder, { recursive: true, force: true }); });
  const config = vox.configurations.create({ name: "Scripts" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model });
  config.attributes.create({ id: "gender", name: "Gender", type: "select", options: ["male", "female"], voiceAttribute: "gender" });
  for (const [id, speaker] of [["ryan", "Ryan"], ["vivian", "Vivian"], ["serena", "Serena"]]) {
    config.voices.create({ id, name: speaker, serviceId: "tts", source: { type: "native", speaker } });
  }
  config.presets.create({ id: "calm", name: "Calm narrator", voiceId: "serena", parameters: {} });
  return { server, folder, vox, config };
}
const spoken = (server) => server.speechRequests().map((item) => [item.body.voice, item.body.input]);
const at = (text, part, from = 0) => {
  const start = text.indexOf(part, from);
  assert.ok(start >= 0, `"${part}" in text`);
  return { start, end: start + part.length };
};

test("composition: create, assign, replace overlaps, clear and edit in Chinese, English and mixed text without a configuration", async () => {
  const vox = await createVoxSpindle();
  try {
    const text = "李凡说：“你好，世界。”Hello there. 😀 Mixed 文本 ends.";
    let script = vox.scripts.create({ name: "Mixed", text, narrator: { presetId: "calm" } });
    assert.deepEqual([script.format, script.version, script.revision, script.ranges, script.omissions, script.pauses],
      ["voxspindle.script", 1, 0, [], [], []]);
    assert.match(script.source.sha256, /^[0-9a-f]{64}$/);

    // A Chinese quotation for a Character, then an English range for a voice.
    const quote = at(text, "你好，世界。");
    let result = vox.scripts.assign(script, quote, { characterId: "li-fan", delivery: { instructions: "Warmly." } });
    script = result.script;
    assert.deepEqual(result.changes, []);
    const hello = at(text, "Hello there.");
    script = vox.scripts.assign(script, hello, { target: { voiceId: "ryan" } }).script;
    assert.deepEqual(script.ranges.map((range) => [text.slice(range.start, range.end), range.origin]),
      [["你好，世界。", "manual"], ["Hello there.", "manual"]]);

    // An overlapping assignment replaces only the overlapped part; the unaffected parts keep their annotation.
    const middle = { start: quote.start + 2, end: hello.start + 5 };
    result = vox.scripts.assign(script, middle, { target: { voiceId: "vivian" } });
    script = result.script;
    assert.deepEqual(script.ranges.map((range) => [text.slice(range.start, range.end), range.characterId ?? range.target?.voiceId]),
      [["你好", "li-fan"], [text.slice(middle.start, middle.end), "vivian"], [" there.", "ryan"]]);
    assert.deepEqual(result.changes.map((change) => [change.kind, change.action]), [["range", "trimmed"], ["range", "trimmed"]]);

    // Clearing restores default narration in that part only.
    script = vox.scripts.clear(script, middle).script;
    assert.deepEqual(script.ranges.map((range) => text.slice(range.start, range.end)), ["你好", " there."]);

    // Ranges must not split a surrogate pair (the emoji) and must stay inside the text.
    const emoji = text.indexOf("😀");
    assert.throws(() => vox.scripts.assign(script, { start: emoji + 1, end: emoji + 2 }, { target: { voiceId: "ryan" } }), { code: "VALIDATION" });
    assert.throws(() => vox.scripts.assign(script, { start: 0, end: text.length + 1 }, { target: { voiceId: "ryan" } }), { code: "VALIDATION" });
    assert.throws(() => vox.scripts.assign(script, { start: 3, end: 3 }, { target: { voiceId: "ryan" } }), { code: "VALIDATION" });
    assert.throws(() => vox.scripts.assign(script, hello, { target: { voiceId: "ryan", presetId: "calm" } }), { code: "VALIDATION" });

    // Inputs are never mutated; load validates and rejects damaged values.
    const loaded = vox.scripts.load(JSON.parse(JSON.stringify(script)));
    assert.deepEqual(loaded, script);
    assert.throws(() => vox.scripts.load({ ...script, source: { ...script.source, text: "changed" } }), { code: "VALIDATION" });
    assert.throws(() => vox.scripts.load({ ...script, version: 3 }), { code: "VERSION" });
    assert.throws(() => vox.scripts.load({ ...script, ranges: [{ start: 0, end: 2, origin: "manual" }, { start: 1, end: 3, origin: "manual" }] }),
      { code: "VALIDATION" });

    // Sentences come from the platform segmenter, for Chinese and English alike.
    assert.deepEqual(vox.scripts.sentences("你好。今天下雨。 It rains. Yes!").map(({ start, end }) => "你好。今天下雨。 It rains. Yes!".slice(start, end)),
      ["你好。", "今天下雨。", "It rains.", "Yes!"]);
  } finally { await vox.close(); }
});

test("edits: annotations before are kept, after are shifted, inside are resized, trimmed or removed, and each change is reported", async () => {
  const vox = await createVoxSpindle();
  try {
    const text = "Alpha beta. Gamma delta. Epsilon zeta.";
    let script = vox.scripts.create({ text });
    script = vox.scripts.assign(script, at(text, "Alpha beta."), { target: { voiceId: "ryan" } }).script;
    script = vox.scripts.assign(script, at(text, "Gamma delta."), { target: { voiceId: "vivian" } }).script;
    script = vox.scripts.assign(script, at(text, "Epsilon zeta."), { target: { voiceId: "serena" } }).script;
    script = vox.scripts.omit(script, at(text, "zeta")).script;
    script = vox.scripts.pause(script, at(text, "Epsilon").start, 900);

    // Inside "Gamma delta.": the range keeps its own text and grows.
    let result = vox.scripts.edit(script, { ...at(text, "delta"), text: "δέλτα and more" });
    let next = result.script.source.text;
    assert.equal(next, "Alpha beta. Gamma δέλτα and more. Epsilon zeta.");
    assert.deepEqual(result.script.ranges.map((range) => next.slice(range.start, range.end)), ["Alpha beta.", "Gamma δέλτα and more.", "Epsilon zeta."]);
    assert.equal(next.slice(result.script.omissions[0].start, result.script.omissions[0].end), "zeta");
    assert.equal(result.script.pauses[0].at, next.indexOf("Epsilon"));
    assert.deepEqual(result.changes.map((change) => [change.kind, change.action]), [["range", "resized"]]);
    assert.equal(result.script.source.sha256 === script.source.sha256, false);

    // Across two ranges: both lose the replaced part (trimmed).
    result = vox.scripts.edit(script, { start: text.indexOf("beta"), end: text.indexOf("delta"), text: "X " });
    next = result.script.source.text;
    assert.equal(next, "Alpha X delta. Epsilon zeta.");
    assert.deepEqual(result.script.ranges.map((range) => next.slice(range.start, range.end)), ["Alpha ", "delta.", "Epsilon zeta."]);
    assert.deepEqual(result.changes.map((change) => [change.kind, change.action]), [["range", "trimmed"], ["range", "trimmed"]]);

    // Replacing a whole range removes it, with its omission and the pause inside the replaced text.
    result = vox.scripts.edit(script, { start: text.indexOf(" Epsilon"), end: text.length, text: "" });
    next = result.script.source.text;
    assert.equal(next, "Alpha beta. Gamma delta.");
    assert.equal(result.script.ranges.length, 2);
    assert.deepEqual([result.script.omissions, result.script.pauses], [[], []]);
    assert.deepEqual(result.changes.map((change) => [change.kind, change.action]).sort(),
      [["omission", "removed"], ["pause", "removed"], ["range", "removed"]]);
  } finally { await vox.close(); }
});

test("omissions are explicit and reversible: merged, restored in part, the source kept, and never spoken", async (t) => {
  const { server, vox, config } = await setup(t);
  const text = "Keep this. [Chapter note: skip me] Keep that.";
  let script = vox.scripts.create({ text, narrator: { voiceId: "ryan" } });
  const note = at(text, "[Chapter note: skip me]");
  script = vox.scripts.omit(script, { start: note.start, end: note.start + 10 }).script;
  script = vox.scripts.omit(script, { start: note.start + 8, end: note.end }).script;
  assert.deepEqual(script.omissions.map((item) => [text.slice(item.start, item.end), item.origin]), [["[Chapter note: skip me]", "manual"]]);
  const partly = vox.scripts.restore(script, at(text, "skip me")).script;
  assert.deepEqual(partly.omissions.map((item) => text.slice(item.start, item.end)), ["[Chapter note: ", "]"]);
  assert.equal(partly.source.text, text);

  const ws = vox.workspaces.transient({ configuration: config });
  const plan = ws.scripts.plan(script);
  assert.deepEqual(plan.segments.map((segment) => [segment.text, !!segment.omitted]),
    [["Keep this.", false], ["[Chapter note: skip me]", true], ["Keep that.", false]]);
  const run = await ws.scripts.execute(script);
  assert.equal(run.status, "completed");
  assert.equal(run.segments.length, 2, "omitted segments are not part of the run");
  assert.deepEqual(spoken(server).map(([, input]) => input).join(" ").includes("skip"), false);
  assert.equal(vox.scripts.restore(script, note).script.omissions.length, 0);
  // Omitting everything leaves nothing to speak.
  assert.deepEqual(ws.scripts.check(vox.scripts.omit(script, { start: 0, end: text.length }).script).ready, false);
});

test("direct execution: default narration, per-range voices and Casting resolve without Director or any LLM request", async (t) => {
  const { server, vox, config } = await setup(t);
  const ws = vox.workspaces.transient({ configuration: config, name: "Draft" });
  await ws.characters.create({ id: "li-fan", name: "李凡", attributes: { gender: "male" }, voice: { voiceId: "ryan" } });
  const text = "旁白开始。\n“我来了。”李凡说。\nThe end, said Vivian.";
  let script = vox.scripts.create({ name: "Scene", text, narrator: { presetId: "calm" } });
  script = vox.scripts.assign(script, at(text, "“我来了。”"), { characterId: "li-fan" }).script;
  script = vox.scripts.assign(script, at(text, "The end,"), { target: { voiceId: "vivian" } }).script;

  const plan = ws.scripts.plan(script);
  assert.deepEqual([plan.version, plan.script.id, plan.ready, plan.narration], [2, script.id, true, { type: "preset", presetId: "calm" }]);
  assert.deepEqual(plan.segments.map((segment) => [segment.text, segment.character, segment.target ?? null]), [
    ["旁白开始。", null, null], ["我来了。", "li-fan", null], ["李凡说。", null, null],
    ["The end,", null, { type: "voice", voiceId: "vivian" }], ["said Vivian.", null, null]]);

  const run = await ws.scripts.execute(script);
  assert.equal(run.status, "completed");
  assert.equal(run.name, "Scene");
  assert.deepEqual(spoken(server), [["Serena", "旁白开始。"], ["Ryan", "我来了。"], ["Serena", "李凡说。"], ["Vivian", "The end,"], ["Serena", "said Vivian."]]);
  assert.equal(server.chatRequests().length, 0, "no LLM request");
  assert.deepEqual(run.output.parts.slice(0, -1).map((part) => part.pause.rule), ["paragraph", "speaker", "paragraph", "speaker"]);
  assert.deepEqual(run.output.parts.slice(0, -1).map((part) => part.pause.ms), [700, 400, 700, 400]);

  // Re-executing reuses the speech cache: no request is repeated, and no analysis exists to repeat.
  const again = await ws.scripts.execute(script);
  assert.equal(again.status, "completed");
  assert.equal(server.speechRequests().length, 5);
  // Executing a range speaks only the overlapping spoken segments.
  const part = await ws.scripts.execute(script, { range: at(text, "李凡说。"), cache: "refresh" });
  assert.deepEqual(part.segments.filter((segment) => segment.status === "completed").length, 1);
  assert.deepEqual(spoken(server).at(-1), ["Serena", "李凡说。"]);
});

test("unresolved references are preserved and reported, never replaced by an invented voice", async (t) => {
  const { server, vox, config } = await setup(t);
  const ws = vox.workspaces.transient({ configuration: config });
  const text = "Narration. Hero line. Ghost line.";
  let script = vox.scripts.create({ text, narrator: { presetId: "gone" } });
  script = vox.scripts.assign(script, at(text, "Hero line."), { characterId: "nobody" }).script;
  script = vox.scripts.assign(script, at(text, "Ghost line."), { target: { voiceId: "missing" } }).script;
  const check = ws.scripts.check(script);
  assert.equal(check.ready, false);
  const plan = ws.scripts.plan(script);
  assert.deepEqual(plan.narration, { type: "preset", presetId: "gone" });
  assert.deepEqual(plan.segments.map((segment) => segment.target ?? null), [null, null, { type: "voice", voiceId: "missing" }]);
  assert.ok(check.issues.some((issue) => issue.severity === "error"));
  await assert.rejects(ws.scripts.execute(script), { code: "VALIDATION" });
  assert.equal(server.speechRequests().length, 0);
  // Without a narration target, unassigned text has no voice and is reported.
  const bare = vox.scripts.create({ text: "Nobody narrates." });
  assert.equal(ws.scripts.check(bare).ready, false);
  assert.ok(ws.scripts.check(bare).issues.some((issue) => /narration/i.test(issue.message)));
});

test("pacing: precedence override > paragraph > speaker > sentence > technical, never summed; zero sentence pause adds no request", async (t) => {
  const { server, vox, config } = await setup(t);
  const ws = vox.workspaces.transient({ configuration: config });
  const text = "One sentence. Two sentence. Three sentence.";
  let script = vox.scripts.create({ text, narrator: { voiceId: "ryan" } });

  // Defaults: sentence pause 0 keeps one request for one voice.
  let run = await ws.scripts.execute(script);
  assert.deepEqual(spoken(server), [["Ryan", text]]);
  assert.equal(run.output.parts.length, 1);

  // An explicit pause is a real boundary and is executed at exactly its length.
  script = vox.scripts.pause(script, at(text, "Two").start, 1500);
  run = await ws.scripts.execute(script);
  assert.deepEqual(spoken(server).slice(1), [["Ryan", "One sentence."], ["Ryan", "Two sentence. Three sentence."]]);
  assert.deepEqual(run.output.parts[0].pause, { ms: 1500, rule: "override" });
  const total = (item) => item.output.durationSeconds;
  const withPause = total(run);

  // A configured sentence pause splits by sentence; an override at a sentence start still wins, not added.
  script = vox.scripts.update(script, { pacing: { sentenceMs: 250 } });
  run = await ws.scripts.execute(script);
  assert.deepEqual(run.output.parts.slice(0, -1).map((part) => part.pause), [{ ms: 1500, rule: "override" }, { ms: 250, rule: "sentence" }]);
  assert.ok(Math.abs(total(run) - (withPause + 0.25 + run.output.parts[2].durationSeconds)) < 0.05);

  // Paragraph beats speaker beats sentence; same-voice paragraphs are still separate parts.
  const story = "Hello.\nWorld.";
  let both = vox.scripts.create({ text: story, narrator: { voiceId: "ryan" }, pacing: { paragraphMs: 600, speakerMs: 300 } });
  both = vox.scripts.assign(both, at(story, "World."), { target: { voiceId: "vivian" } }).script;
  run = await ws.scripts.execute(both);
  assert.deepEqual(run.output.parts[0].pause, { ms: 600, rule: "paragraph" });
  // A long single-voice text is split technically; its joins use the technical pause, not a speaker pause.
  const long = Array.from({ length: 8 }, (_, index) => `Sentence number ${index + 1} is long enough to count.`).join(" ");
  run = await ws.scripts.execute(vox.scripts.create({ text: long, narrator: { voiceId: "ryan" } }));
  assert.equal(run.output.parts.length, 1, "one segment; its chunks are joined inside it");
  assert.ok(run.segments[0].chunks.length > 1);
  assert.equal(server.chatRequests().length, 0);
  // Invalid pacing and pauses are refused.
  assert.throws(() => vox.scripts.update(script, { pacing: { sentenceMs: -1 } }), { code: "VALIDATION" });
  assert.throws(() => vox.scripts.pause(script, text.length + 1, 10), { code: "VALIDATION" });
  assert.throws(() => vox.scripts.pause(script, 3, 10_001), { code: "VALIDATION" });
});

test("transient runtime: nothing is written, runs cannot be saved, configuration is needed only to compile, and close releases it", async (t) => {
  const { folder, vox, config } = await setup(t);
  const before = await readdir(folder);
  const ws = vox.workspaces.transient({ name: "Scratch" });
  assert.deepEqual([ws.transient, ws.directory, ws.info().transient, ws.configuration], [true, undefined, true, undefined]);
  const script = vox.scripts.create({ text: "Hi.", narrator: { voiceId: "ryan" } });
  assert.throws(() => ws.scripts.plan(script), { code: "VALIDATION", message: /configuration/ });
  await assert.rejects(ws.scripts.list(), { code: "VALIDATION", message: /transient/ });
  await ws.context.update("Setting: a rainy city.");
  ws.useConfiguration(config);
  const run = await ws.scripts.execute(script);
  assert.equal(run.status, "completed");
  await assert.rejects(ws.scripts.execute(script, { save: true }), { code: "VALIDATION" });
  assert.deepEqual(await ws.runs.list(), []);
  assert.deepEqual(await readdir(folder), before, "no file or folder was created");
  await ws.close();
  await assert.rejects(ws.context.get(), { code: "CLOSED" });
});

test("persistence: save, list, reopen, rename and delete Scripts; stale revisions and damaged files fail closed", async (t) => {
  const { folder, vox, config } = await setup(t);
  const directory = join(folder, "book");
  await mkdir(directory);
  const ws = await vox.workspaces.create(directory, { name: "Book" });
  let one = vox.scripts.create({ name: "Chapter 1", text: "第一章。", narrator: { voiceId: "ryan" } });
  let two = vox.scripts.create({ name: "Chapter 2", text: "Chapter two." });
  one = await ws.scripts.save(one);
  two = await ws.scripts.save(two);
  assert.deepEqual([one.revision, two.revision], [1, 1]);
  // A stale copy cannot overwrite a newer save.
  const edited = await ws.scripts.save(vox.scripts.update(one, { name: "Chapter One" }));
  assert.equal(edited.revision, 2);
  await assert.rejects(ws.scripts.save(vox.scripts.update(one, { name: "Stale" })), { code: "CONFLICT" });
  // A new Script with an existing ID is refused unless overwriting is explicit.
  await assert.rejects(ws.scripts.save({ ...two, revision: 0 }), { code: "CONFLICT" });
  assert.equal((await ws.scripts.rename(two.id, "Chapter Two")).name, "Chapter Two");
  await ws.close();

  // The Script files sit beside workspace.json; the workspace file is unchanged in format.
  assert.deepEqual((await readdir(join(directory, "scripts"))).sort(), [`${one.id}.json`, `${two.id}.json`].sort());
  assert.equal(JSON.parse(await readFile(join(directory, "workspace.json"), "utf8")).version, 1);
  await writeFile(join(directory, "scripts", "broken.json"), "{ not json");

  const reopened = await vox.workspaces.open(directory, { configuration: config });
  const list = await reopened.scripts.list();
  assert.deepEqual(list.filter((item) => !item.problem).map((item) => item.name).sort(), ["Chapter One", "Chapter Two"]);
  assert.ok(list.some((item) => item.problem));
  const loaded = await reopened.scripts.get(one.id);
  assert.deepEqual([loaded.name, loaded.revision, loaded.source.text], ["Chapter One", 2, "第一章。"]);
  assert.equal(reopened.scripts.check(loaded).ready, true);
  await assert.rejects(reopened.scripts.get("broken"), { code: "VALIDATION" });
  await reopened.scripts.delete(two.id);
  await assert.rejects(reopened.scripts.get(two.id), { code: "VALIDATION", message: /does not exist/ });
  // Saved runs are separate records and name their Script.
  const run = await reopened.scripts.execute(loaded, { save: true });
  assert.deepEqual(run.plan.script, { id: one.id, name: "Chapter One", revision: 2 });
  assert.deepEqual((await reopened.runs.list({ scriptId: one.id })).map((item) => item.id), [run.id]);
});

test("Director Context: bounded text or JSON, read, updated and cleared independently, persisted only in a workspace folder", async (t) => {
  const { folder, vox } = await setup(t);
  const directory = join(folder, "ctx");
  await mkdir(directory);
  const ws = await vox.workspaces.create(directory, {});
  assert.equal(await ws.context.get(), undefined);
  const saved = await ws.context.update({ setting: "临安城", tone: "quiet" });
  assert.deepEqual([saved.format, saved.version, saved.content], ["voxspindle.director-context", 1, { setting: "临安城", tone: "quiet" }]);
  await ws.context.update("The narrator is older Li Fan, remembering.");
  assert.equal((await ws.context.get()).content, "The narrator is older Li Fan, remembering.");
  await assert.rejects(ws.context.update("x".repeat(33 * 1024)), { code: "VALIDATION" });
  await assert.rejects(ws.context.update(""), { code: "VALIDATION" });
  await ws.close();
  const reopened = await vox.workspaces.open(directory, {});
  assert.equal((await reopened.context.get()).content, "The narrator is older Li Fan, remembering.");
  assert.deepEqual(await reopened.context.clear(), { cleared: true });
  assert.deepEqual(await reopened.context.clear(), { cleared: false });
  assert.equal(await reopened.context.get(), undefined);
});

test("import: a transient draft is persisted with Characters, Casting, Context and Scripts; every conflict needs a decision", async (t) => {
  const { folder, vox, config } = await setup(t);
  const draft = vox.workspaces.transient({ configuration: config });
  await draft.characters.create({ id: "hero", name: "Hero", voice: { voiceId: "ryan" } });
  await draft.context.update("A short story.");
  const text = "Narration. Hero speaks.";
  let script = vox.scripts.create({ name: "Draft", text, narrator: { voiceId: "serena" } });
  script = vox.scripts.assign(script, at(text, "Hero speaks."), { characterId: "hero" }).script;

  // A new, empty workspace: nothing conflicts.
  const empty = join(folder, "new");
  await mkdir(empty);
  const fresh = await vox.workspaces.create(empty, { configuration: config });
  assert.deepEqual(await fresh.checkImport(draft, { scripts: [script] }), { conflicts: [] });
  const done = await fresh.import(draft, { scripts: [script] });
  assert.deepEqual([done.created, done.context, done.scripts.map((item) => item.revision)], [["hero"], "added", [1]]);
  assert.equal(fresh.characters.get("hero").voice.voiceId, "ryan");

  // An existing workspace with a different "Hero", another context and the same Script: conflicts, nothing written.
  const busy = join(folder, "busy");
  await mkdir(busy);
  const target = await vox.workspaces.create(busy, { configuration: config });
  await target.characters.create({ id: "hero", name: "Hero", voice: { voiceId: "vivian" } });
  await target.characters.create({ id: "the-hero", name: "The Hero", aliases: ["hero"] });
  await target.context.update("A long novel.");
  await target.scripts.save(script);
  const { conflicts } = await target.checkImport(draft, { scripts: [script] });
  assert.deepEqual(conflicts.map((item) => item.code).sort(), ["character.exists", "context.exists", "script.exists"]);
  await assert.rejects(target.import(draft, { scripts: [script] }), { code: "CONFLICT" });
  assert.equal(target.characters.get("hero").voice.voiceId, "vivian", "nothing was written");
  assert.equal((await target.context.get()).content, "A long novel.");

  // Explicit decisions: copy the Character (new ID, Script remapped), append the context, copy the Script.
  const result = await target.import(draft, { scripts: [script], decisions: { characters: { hero: "copy" }, context: "append", scripts: { [script.id]: "copy" } } });
  const copied = result.characters.hero;
  assert.notEqual(copied, "hero");
  assert.equal(target.characters.get(copied).voice.voiceId, "ryan");
  assert.equal(result.context, "appended");
  assert.equal((await target.context.get()).content, "A long novel.\n\nA short story.");
  const stored = await target.scripts.get(result.scripts[0].id);
  assert.notEqual(stored.id, script.id);
  assert.equal(stored.ranges[0].characterId, copied);
  // The draft is unchanged and still usable.
  assert.equal(draft.characters.get("hero").voice.voiceId, "ryan");
  assert.equal((await draft.context.get()).content, "A short story.");
  // { use } maps onto an existing Character without copying.
  const reuse = await target.import(draft, { scripts: [], context: false, decisions: { characters: { hero: { use: "the-hero" } } } });
  assert.deepEqual([reuse.characters, reuse.created], [{ hero: "the-hero" }, []]);
});

test("M8 first save transfers transient preview audio through the run store without another TTS call", async (t) => {
  const { vox, config, folder, server } = await setup(t);
  const source = vox.workspaces.transient({ configuration: config });
  const script = vox.scripts.create({ text: "你好。Hello world.", narrator: { presetId: "calm" } });
  const run = await source.scripts.execute(script);
  const count = server.speechRequests().length;
  const destination = await vox.workspaces.create(join(folder, "first-save"), { configuration: config });
  await destination.import(source, { scripts: [script] });
  const transferred = await destination.runs.import(source, run);
  assert.equal(transferred.saved, true);
  assert.notEqual(transferred.id, run.id);
  assert.equal(transferred.plan.workspaceId, destination.id);
  assert.equal(run.plan.workspaceId, source.id, "source provenance is untouched");
  assert.deepEqual((await destination.runs.audio(transferred.id)).bytes, run.output.bytes);
  assert.equal(server.speechRequests().length, count, "saving never calls TTS");
  await assert.rejects(destination.runs.import(destination, transferred), { code: "VALIDATION" });
  await source.close();
  await destination.close();
  const reopened = await vox.workspaces.open(join(folder, "first-save"), {});
  assert.deepEqual((await reopened.runs.audio(transferred.id)).bytes, run.output.bytes);
  await reopened.close();
});

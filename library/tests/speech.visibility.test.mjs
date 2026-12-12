// 040 speech execution visibility: manifests, exact Script source mapping, unit lifecycle independent of delivery,
// cache and shared-request states, source snapshots, result retention, generation-only consumption, Script runs from
// streams, operation defaults, account isolation of shared requests and pre-generation retention. The deterministic
// in-process TTS controls each request; nothing leaves the process.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sentences, setup, sleep } from "./fixtures/controlled-tts.mjs";

const until = async (condition, timeout = 3000) => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeout) throw new Error("condition not reached");
    await sleep(2);
  }
};
const settledWithin = (promise, ms) => Promise.race([promise.then(() => true), sleep(ms).then(() => false)]);
const sha = (text) => createHash("sha256").update(text).digest("hex");
const pieces = (text, mapping) => mapping.ranges.map((range) => text.slice(range.start, range.end)).join("");

test("A: the manifest lists the units before they are generated; delivered results carry the same identities", async (t) => {
  const { config, hold, log } = await setup(t);
  const text = sentences(4);
  const release = hold("Sentence number 1 is long enough.");
  const stream = config.speech.stream({ presetId: "narrator", text });
  const events = [];
  stream.watch((event) => events.push(event));
  const manifest = await stream.manifest;
  assert.equal(manifest.operation, stream.id);
  assert.equal(manifest.name, "speech.stream");
  assert.equal(manifest.units.length, 4);
  assert.equal(manifest.results.length, 4);
  assert.deepEqual(manifest.source, { kind: "text", text, sha256: sha(text) });
  assert.ok(Object.isFrozen(manifest) && Object.isFrozen(manifest.units[0]) && Object.isFrozen(manifest.units[0].sourceRange.ranges[0]));
  for (const [index, unit] of manifest.units.entries()) {
    assert.equal(unit.unit, index);
    assert.equal(unit.result, index);
    assert.deepEqual(manifest.results[index].units, { first: index, count: 1 });
    assert.equal(text.slice(unit.sourceRange.start, unit.sourceRange.end), unit.text);
    assert.equal(unit.key, config.speech.identity({ presetId: "narrator", text: unit.text }).key);
    assert.equal(unit.settings.presetId, "narrator");
  }
  assert.equal(manifest.units[3].pause.rule, "end");
  await until(() => log.calls.length === 1);
  assert.deepEqual(stream.snapshot().units.map((unit) => unit.state), ["active", "waiting", "waiting", "waiting"], "submitted is not generating");
  release();
  const segments = await stream.collect();
  for (const [index, segment] of segments.entries()) {
    const planned = manifest.units[index];
    assert.equal(segment.operation, stream.id);
    assert.equal(segment.unit, planned.unit);
    assert.equal(segment.key, planned.key);
    assert.equal(segment.text, planned.text);
    assert.deepEqual(segment.sourceRange, planned.sourceRange);
    assert.ok(!Object.isFrozen(segment.sourceRange), "a consumer's own copy");
  }
  assert.equal(events[0].type, "prepared");
  assert.equal(events.at(-1).type, "finished");
  assert.deepEqual(events.map((event) => event.sequence), events.map((_, index) => index + 1));
  assert.ok(events.every((event) => event.operation === stream.id));
  assert.ok(events.filter((event) => event.type === "unit").every((event) => !("bytes" in event)), "no audio in events");
  // A text with nothing to speak: the manifest rejects, `done` reports the failure, nothing is requested.
  const empty = config.speech.stream({ presetId: "narrator", text: "  ……  " });
  await assert.rejects(empty.manifest, { code: "VALIDATION" });
  const summary = await empty.done;
  assert.equal(summary.status, "failed");
  assert.equal(summary.error.code, "VALIDATION");
  // Cancelled before it was prepared: the manifest rejects as cancelled.
  const early = config.speech.stream({ presetId: "narrator", text });
  early.cancel();
  await assert.rejects(early.manifest, { code: "CANCELLED" });
  assert.equal((await early.done).status, "cancelled");
  // A batch: per item results, units numbered across items, mappings in each item's own text, an invalid item planned as failed.
  const batch = config.speech.batch([{ id: "a", presetId: "narrator", text: "First item sentence one. And its second sentence here." },
    { id: "bad", presetId: "missing", text: "Never spoken." }, { id: "c", voiceId: "cal", text: "Third item." }], { cache: "bypass" });
  const planned = await batch.manifest;
  assert.deepEqual(planned.results.map((result) => [result.id, result.units.count]), [["a", 2], ["bad", 0], ["c", 1]]);
  assert.equal(planned.results[1].error.code, "VALIDATION");
  assert.equal(planned.results[0].source.text, "First item sentence one. And its second sentence here.");
  assert.deepEqual(planned.units.map((unit) => [unit.unit, unit.result, unit.id]), [[0, 0, "a"], [1, 0, "a"], [2, 2, "c"]]);
  const items = await batch.collect();
  assert.deepEqual(items[0].units.map((unit) => unit.unit), [0, 1]);
  assert.equal(pieces(planned.results[0].source.text, items[0].units[1].sourceRange), "And its second sentence here.");
  assert.equal(items[2].units[0].unit, 2);
});

test("B: Script units map exactly to the original Script through quotes, merging, splitting, actors, omissions and partial ranges", async (t) => {
  const { config, vox } = await setup(t);
  const workspace = vox.workspaces.transient({ configuration: config });
  const hero = await workspace.characters.create({ name: "Hero", voice: { presetId: "calm" } });
  const lines = [
    "第一句话很短。第二句话也不长。Then an English sentence follows here. 🎉 Emoji 😀 inside a sentence works too!",
    "「好的」。她说。“Hello there,” he replied. Repeat this. Repeat this. Repeat this. Go. Now we wait a while.",
    "A very long sentence " + "that keeps going and going, ".repeat(10) + "until it ends.",
    "Omitted part here. Spoken after the omission. 最后一句。",
  ];
  const text = lines.join("\n");
  let script = vox.scripts.create({ text, narrator: { presetId: "narrator" } });
  const at = (part) => { const start = text.indexOf(part); return { start, end: start + part.length }; };
  script = vox.scripts.assign(script, at("「好的」。"), { target: { voiceId: "cal" } }).script;
  script = vox.scripts.assign(script, at("“Hello there,”"), { characterId: hero.id }).script;
  script = vox.scripts.omit(script, at("Omitted part here.")).script;
  const stream = workspace.scripts.stream(script, { cache: "bypass", maxCharacters: 60, retain: true });
  const manifest = await stream.manifest;
  assert.equal(manifest.source.kind, "script");
  assert.equal(manifest.source.text, text);
  assert.equal(manifest.source.sha256, sha(text));
  assert.deepEqual(manifest.source.script, { id: script.id, name: script.name, revision: script.revision });
  const segmentsById = new Map(manifest.plan.segments.map((segment) => [segment.id, segment]));
  const omitted = at("Omitted part here.");
  const covered = new Array(text.length).fill(0);
  for (const unit of manifest.units) {
    const mapping = unit.sourceRange;
    assert.ok(mapping, `unit ${unit.unit} is mapped`);
    assert.equal(pieces(text, mapping), unit.text, `unit ${unit.unit}: its source pieces are exactly its text`);
    assert.equal(mapping.start, mapping.ranges[0].start);
    assert.equal(mapping.end, mapping.ranges.at(-1).end);
    const segment = segmentsById.get(unit.segmentId);
    assert.ok(mapping.start >= segment.start && mapping.end <= segment.end, "inside its plan segment");
    assert.equal(segment.text.slice(unit.start, unit.end).trim(), unit.text, "start/end keep their speech-text meaning");
    assert.ok(mapping.end <= omitted.start || mapping.start >= omitted.end, "nothing omitted is spoken");
    for (const range of mapping.ranges) for (let index = range.start; index < range.end; index++) covered[index]++;
  }
  // Every letter and digit outside the omission is spoken exactly once; quotation marks are not spoken.
  for (let index = 0; index < text.length; index++) {
    const inOmission = index >= omitted.start && index < omitted.end;
    if (/[\p{L}\p{N}]/u.test(text[index])) assert.equal(covered[index], inOmission ? 0 : 1, `character ${index} (${text[index]})`);
  }
  const quoted = manifest.units.find((unit) => unit.text === "好的。");
  assert.deepEqual(quoted.sourceRange.ranges, [{ start: at("好的").start, end: at("好的").end }, { start: at("」。").start + 1, end: at("」。").end }],
    "the closing quotation mark is left out, so two pieces");
  assert.equal(quoted.start, 0, "speech-text offset, not a Script offset");
  assert.equal(quoted.settings.voiceId, "cal");
  const hello = manifest.units.find((unit) => unit.text.startsWith("Hello there"));
  assert.equal(hello.characterId, hero.id);
  assert.equal(hello.settings.presetId, "calm");
  // "he replied." is shorter than 12 characters, so it joins the first "Repeat this."; each repetition keeps its own range.
  const repeats = manifest.units.filter((unit) => unit.text.endsWith("Repeat this."));
  assert.deepEqual(repeats.map((unit) => unit.text), ["he replied. Repeat this.", "Repeat this.", "Repeat this."]);
  assert.equal(new Set(repeats.map((unit) => unit.sourceRange.end)).size, 3, "repeated sentences keep their own ranges");
  assert.ok(manifest.units.some((unit) => unit.text === "Go. Now we wait a while."), "a short sentence joins the next one");
  const long = manifest.units.filter((unit) => unit.text.startsWith("A very long") || unit.text.includes("keeps going"));
  assert.ok(long.length >= 3 && long.some((unit) => unit.pause.rule === "technical"), "a long sentence is split technically");
  const emoji = manifest.units.find((unit) => unit.text.includes("😀"));
  assert.equal(text.slice(emoji.sourceRange.start, emoji.sourceRange.end), emoji.text);
  // Delivered segments carry the same mappings.
  const delivered = await stream.collect();
  assert.deepEqual(delivered.map((segment) => segment.sourceRange), manifest.units.map((unit) => unit.sourceRange));
  // A partial range executes only the overlapping segments, with identical mappings.
  const partial = workspace.scripts.stream(script, { cache: "bypass", maxCharacters: 60, range: { start: text.indexOf("Repeat"), end: text.indexOf("Go.") } });
  const partialManifest = await partial.manifest;
  assert.ok(partialManifest.units.length > 0 && partialManifest.units.length < manifest.units.length);
  for (const unit of partialManifest.units) {
    const same = manifest.units.find((item) => item.segmentId === unit.segmentId && item.text === unit.text && item.sourceRange.start === unit.sourceRange.start);
    assert.ok(same, `unit "${unit.text}" maps as in the full stream`);
  }
  await partial.drain();
});

test("C: unit states are observable independently of ordered delivery: waiting, queued, active, completed, failed, cancelled", async (t) => {
  const { config, hold, control } = await setup(t);
  const text = sentences(3);
  const release = hold("Sentence number 1 is long enough.");
  const stream = config.speech.stream({ presetId: "narrator", text, concurrency: 3, order: "input" });
  const events = [];
  stream.watch((event) => events.push(event));
  const iterator = stream[Symbol.asyncIterator]();
  const first = iterator.next();
  await until(() => stream.snapshot().units.filter((unit) => unit.state === "completed").length === 2);
  const snapshot = stream.snapshot();
  assert.deepEqual(snapshot.units.map((unit) => unit.state), ["active", "completed", "completed"]);
  assert.ok(snapshot.units.every((unit) => !unit.delivered), "ready, but held for input order");
  assert.equal(snapshot.progress.delivered, 0);
  assert.equal(events.filter((event) => event.type === "delivered").length, 0);
  assert.deepEqual(events.filter((event) => event.type === "unit" && event.state === "completed").map((event) => event.unit).sort(), [1, 2]);
  release();
  assert.equal((await first).value.unit, 0);
  assert.equal((await iterator.next()).value.unit, 1);
  assert.equal((await iterator.next()).value.unit, 2);
  assert.ok((await iterator.next()).done);
  assert.deepEqual(events.filter((event) => event.type === "delivered").map((event) => event.result), [0, 1, 2]);

  // Under a context limit of one request: one active, the next queued, the rest of a concurrency-1 operation waiting.
  const limited = await setup(t, { speech: { concurrency: 1 } });
  const blocker = limited.hold("Blocker sentence is long enough.");
  const busy = limited.config.speech.stream({ presetId: "narrator", text: "Blocker sentence is long enough." });
  const queuedStream = limited.config.speech.stream({ presetId: "narrator", text: sentences(3, "Queued"), concurrency: 2 });
  await until(() => queuedStream.snapshot().units.filter((unit) => unit.state === "queued").length === 2);
  assert.deepEqual(queuedStream.snapshot().units.map((unit) => unit.state), ["queued", "queued", "waiting"]);
  assert.equal(queuedStream.snapshot().progress.units.queued, 2);
  // Failure and individual cancellation are identifiable, with machine-readable errors.
  limited.control.fail = (value) => value.includes("number 1 ");
  queuedStream.cancel(2);
  blocker();
  await busy.drain();
  const summary = await queuedStream.drain();
  const states = queuedStream.snapshot().units;
  assert.equal(states[0].state, "failed");
  assert.equal(states[0].error.code, "PROVIDER");
  assert.equal(states[1].state, "completed");
  assert.equal(states[2].state, "cancelled");
  assert.equal(summary.status, "partial");
  assert.equal(queuedStream.snapshot().phase, "finished");
  control.fail = () => false;
});

test("D: stored audio is never reported as generating; a shared request shows its real state and is generated once", async (t) => {
  const { config, vox, hold, log } = await setup(t);
  const store = vox.speech.stores.memory();
  const text = sentences(2);
  await config.speech.stream({ presetId: "narrator", text, store }).drain();
  const calls = log.calls.length;
  const cached = config.speech.stream({ presetId: "narrator", text, store });
  const seen = [];
  cached.watch((event) => { if (event.type === "unit") seen.push([event.unit, event.state, event.source]); });
  await cached.drain();
  assert.deepEqual(seen, [[0, "completed", "cache"], [1, "completed", "cache"]], "no queued or active state for stored audio");
  assert.equal(log.calls.length, calls);

  // Two operations ask for the same unit while it is generating: one request, both observe it.
  const line = "A shared line for two readers.";
  const release = hold(line);
  const first = config.speech.stream({ presetId: "narrator", text: line });
  await until(() => first.snapshot().units[0]?.state === "active");
  const second = config.speech.stream({ presetId: "narrator", text: line });
  const states = [];
  second.watch((event) => { if (event.type === "unit") states.push([event.state, event.source]); });
  await until(() => second.snapshot().units[0]?.state === "active");
  assert.deepEqual(states, [["queued", "shared"], ["active", "shared"]], "joined a running request: shown as active, not a new one");
  // One consumer cancels: the request continues for the other.
  first.cancel();
  await sleep(10);
  assert.equal(log.aborted, 0);
  release();
  const [segment] = await second.collect();
  assert.equal(segment.source, "shared");
  assert.equal(states.at(-1)[0], "completed");
  assert.equal(log.calls.filter((call) => call.text === line).length, 1, "generated once");
  // Every consumer cancels: the request itself is aborted.
  const other = "Both readers give up on this line.";
  hold(other);
  const a = config.speech.stream({ presetId: "narrator", text: other });
  const b = config.speech.stream({ presetId: "narrator", text: other });
  await until(() => b.snapshot().units[0]?.state === "active");
  a.cancel();
  b.cancel();
  await Promise.all([a.done, b.done]);
  await until(() => log.aborted === 1);
  assert.equal(log.calls.filter((call) => call.text === other).length, 1);
});

test("E: mappings stay bound to the source snapshot they were prepared from; operations are told apart", async (t) => {
  const { config, vox, hold } = await setup(t);
  const workspace = vox.workspaces.transient({ configuration: config });
  const original = "Ava speaks first here. Then more narration follows.";
  const v1 = vox.scripts.create({ text: original, narrator: { presetId: "narrator" } });
  const release = hold("Ava speaks first here.");
  const old = workspace.scripts.stream(v1, { cache: "bypass" });
  const seen = [];
  old.watch((event) => seen.push(event.operation));
  const before = await old.manifest;
  const v2 = vox.scripts.edit(v1, { start: 0, end: 0, text: "A new opening line. " }).script;
  const replacement = workspace.scripts.stream(v2, { cache: "bypass" });
  replacement.watch((event) => seen.push(event.operation));
  const after = await replacement.manifest;
  assert.notEqual(old.id, replacement.id);
  assert.equal(before.source.text, original);
  assert.equal(after.source.text, v2.source.text);
  assert.notEqual(before.source.sha256, after.source.sha256);
  const unit = before.units.find((item) => item.text === "Ava speaks first here.");
  assert.equal(before.source.text.slice(unit.sourceRange.start, unit.sourceRange.end), unit.text);
  assert.notEqual(v2.source.text.slice(unit.sourceRange.start, unit.sourceRange.end), unit.text, "the old range is wrong for the edited Script");
  assert.notEqual(after.source.sha256, sha(original), "a consumer comparing digests rejects the stale mapping");
  const moved = after.units.find((item) => item.text === "Ava speaks first here.");
  assert.equal(moved.sourceRange.start, unit.sourceRange.start + "A new opening line. ".length);
  old.cancel();
  release();
  await old.done;
  await replacement.drain();
  assert.ok(seen.every((id) => id === old.id || id === replacement.id));
  assert.ok(seen.includes(old.id) && seen.includes(replacement.id));
});

test("H: consumption contracts: retained results, generation-only drain, waiting for done, cancellation with a full buffer", async (t) => {
  const { config, vox, log, hold } = await setup(t);
  const text = sentences(4);
  // Retained: consume incrementally, then collect and assemble as often as needed, without generating again.
  const retained = config.speech.stream({ presetId: "narrator", text, retain: true, cache: "bypass" });
  let count = 0;
  for await (const segment of retained) { assert.ok(segment.bytes); count++; }
  assert.equal(count, 4);
  const calls = log.calls.length;
  const one = await retained.assemble();
  const two = await retained.assemble();
  assert.deepEqual(one.bytes, two.bytes);
  assert.equal(one.segments, 4);
  assert.equal((await retained.collect()).length, 4);
  assert.equal(log.calls.length, calls, "no synthesis after the stream");
  // Not retained: collecting after iterating is refused at once, never a silent wait.
  const plain = config.speech.stream({ presetId: "narrator", text: sentences(2), cache: "bypass" });
  for await (const segment of plain) void segment;
  await assert.rejects(plain.collect(), { code: "VALIDATION", message: /retain/ });
  await assert.rejects(plain.assemble(), { code: "VALIDATION" });
  // Retained results never wait for a consumer: `done` settles without iteration.
  const ahead = config.speech.stream({ presetId: "narrator", text: sentences(5, "Ahead"), retain: true, buffer: 1, cache: "bypass" });
  assert.equal((await ahead.done).status, "completed");
  assert.equal((await ahead.collect()).length, 5);
  // Not retained and not consumed: generation pauses at the buffer, so `done` alone waits; drain finishes it.
  const idle = config.speech.stream({ presetId: "narrator", text: sentences(4, "Idle"), buffer: 1, cache: "bypass" });
  assert.equal(await settledWithin(idle.done, 150), false);
  assert.equal(idle.progress().units.completed, 1, "one result waits for the consumer");
  const drained = await idle.drain();
  assert.equal(drained.status, "completed");
  assert.equal(drained.delivered, 4);
  await assert.rejects(idle.drain(), { code: "VALIDATION" });
  // Pre-generation needs no consumer.
  const store = vox.speech.stores.memory();
  const pre = config.speech.pregenerate([{ presetId: "narrator", text: sentences(3, "Later") }], { store });
  assert.equal((await pre.done).status, "completed");
  // Partial consumption, then assembly of a retained stream: the rest is generated without a consumer.
  const half = config.speech.stream({ presetId: "narrator", text: sentences(4, "Half"), retain: true, buffer: 1, cache: "bypass" });
  const iterator = half[Symbol.asyncIterator]();
  await iterator.next();
  await iterator.next();
  assert.equal((await half.assemble()).segments, 4);
  // Cancelled while its buffer is full: it ends at once.
  const full = config.speech.stream({ presetId: "narrator", text: sentences(4, "Full"), buffer: 1, cache: "bypass" });
  await until(() => full.progress().units.completed === 1);
  full.cancel();
  assert.equal((await full.done).status, "cancelled");
  // A retained stream that was cancelled is never assembled as if it were complete.
  const release = hold("Stop number 2 is long enough.");
  const stopped = config.speech.stream({ presetId: "narrator", text: sentences(3, "Stop"), retain: true, cache: "bypass" });
  await until(() => stopped.snapshot().units[0]?.state === "completed");
  stopped.cancel();
  release();
  await assert.rejects(stopped.assemble(), { code: "VALIDATION", message: /did not complete/ });
  assert.equal((await stopped.collect()).filter((segment) => segment.status === "completed").length, 1);
});

test("G: a Script stream builds a run that is assembled, saved, reopened and resumed without generating its audio again", async (t) => {
  const { config, vox, log, control } = await setup(t);
  const folder = await mkdtemp(join(tmpdir(), "vox-040-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const workspace = await vox.workspaces.create(join(folder, "ws"), { configuration: config });
  const text = "Ava speaks first here. Then more narration follows.\nCal answers from the other server. And adds a second sentence.";
  let script = vox.scripts.create({ text, narrator: { presetId: "narrator" } });
  script = vox.scripts.assign(script, { start: text.indexOf("Cal answers"), end: text.length }, { target: { voiceId: "cal" } }).script;
  const stream = workspace.scripts.stream(script, { run: true, cache: "bypass", retain: true });
  const manifest = await stream.manifest;
  for await (const segment of stream) void segment;
  const run = await stream.run();
  assert.equal(run.status, "completed");
  assert.equal(run.saved, false);
  assert.ok(run.output.bytes.length > 44);
  assert.equal(log.calls.length, manifest.units.length, "one request per unit, nothing more");
  for (const segment of run.segments) {
    const units = manifest.units.filter((unit) => unit.segmentId === segment.id);
    assert.deepEqual(segment.chunks.map((chunk) => chunk.key), units.map((unit) => unit.key), "the run's chunks are the stream's units");
    assert.deepEqual(segment.chunks.map((chunk) => [chunk.start, chunk.end]), units.map((unit) => [unit.start, unit.end]));
  }
  const assembled = await stream.assemble();
  assert.ok(Math.abs(assembled.durationSeconds - run.output.durationSeconds) < 0.002, "same audio and pauses as the stream");
  assert.deepEqual(run.output.parts.map((part) => part.pause?.rule), ["paragraph", undefined]);
  const saved = await workspace.runs.save(run, { name: "Heard once" });
  assert.equal((await workspace.runs.audio(saved.id)).bytes.length, run.output.bytes.length);
  assert.equal(log.calls.length, manifest.units.length, "saving generated nothing");

  // Saved as it plays: segments written to disk, not kept in memory; reopened from the workspace.
  const live = workspace.scripts.stream(script, { run: { save: true, name: "Live take" }, cache: "bypass" });
  await live.drain();
  const persisted = await live.run();
  assert.equal(persisted.saved, true);
  assert.ok(persisted.segments.every((segment) => segment.audio.path && !segment.audio.bytes));
  const reopened = await vox.workspaces.open(join(folder, "ws"), { configuration: config });
  const read = await reopened.runs.get(persisted.id);
  assert.equal(read.status, "completed");
  assert.equal(read.name, "Live take");
  assert.ok((await reopened.runs.audio(read.id)).bytes.length > 44);
  await reopened.close();

  // A failed unit leaves its run segment failed (never partly voiced) and the run partial; resuming generates only that segment.
  control.fail = (value) => value === "Cal answers from the other server.";
  const failing = workspace.scripts.stream(script, { run: true, cache: "bypass" });
  await failing.drain();
  const partial = await failing.run();
  assert.equal(partial.status, "partial");
  assert.equal(partial.output, undefined);
  const failedSegment = partial.segments.find((segment) => segment.status === "failed");
  assert.equal(failedSegment.error.code, "PROVIDER");
  assert.equal(failedSegment.error.stage, "speech");
  control.fail = () => false;
  const before = log.calls.length;
  const resumed = await workspace.director.execute({ run: partial, cache: "bypass" });
  assert.equal(resumed.status, "completed");
  assert.ok(log.calls.slice(before).every((call) => call.text.startsWith("Cal answers")), "only the failed segment was generated");

  // A partial range: the other segments stay pending.
  const ranged = workspace.scripts.stream(script, { run: true, cache: "bypass", range: { start: 0, end: 10 } });
  await ranged.drain();
  const rangedRun = await ranged.run();
  assert.equal(rangedRun.status, "partial");
  assert.deepEqual(rangedRun.segments.map((segment) => segment.status), ["completed", "pending"]);
  // Without the option there is no run; a transient workspace cannot save one while it plays.
  await assert.rejects(workspace.scripts.stream(script, { cache: "bypass" }).run(), { code: "VALIDATION", message: /run: true/ });
  const transient = vox.workspaces.transient({ configuration: config });
  assert.throws(() => transient.scripts.stream(script, { run: { save: true } }), { code: "VALIDATION", message: /transient/ });
  assert.throws(() => workspace.scripts.stream(script, { run: "yes" }), { code: "VALIDATION" });
  await workspace.close();
});

test("events: ordered sequences, snapshot plus watch misses nothing, listeners are released, faulty listeners are ignored", async (t) => {
  const { config, hold } = await setup(t);
  const release = hold("Sentence number 2 is long enough.");
  const stream = config.speech.stream({ presetId: "narrator", text: sentences(3), concurrency: 3 });
  await until(() => stream.snapshot().units.filter((unit) => unit.state === "completed").length === 2);
  const snapshot = stream.snapshot();
  const later = [];
  stream.watch((event) => later.push(event));
  const stop = stream.watch(() => { throw new Error("listener bug"); });
  stop();
  release();
  await stream.drain();
  assert.equal(later[0].sequence, snapshot.sequence + 1, "nothing between the snapshot and the first event");
  assert.deepEqual(later.map((event) => event.sequence), later.map((_, index) => snapshot.sequence + 1 + index));
  const finished = later.findIndex((event) => event.type === "finished");
  assert.equal(later[finished].summary.status, "completed");
  assert.ok(later.slice(finished + 1).every((event) => event.type === "delivered"), "only deliveries of waiting results follow finished");
  assert.equal(later.filter((event) => event.type === "delivered").length, 3);
  const afterwards = [];
  const noop = stream.watch((event) => afterwards.push(event));
  noop();
  assert.equal(afterwards.length, 0);
  assert.throws(() => stream.watch("not a function"), { code: "VALIDATION" });
});

test("defaults: context operation defaults apply under explicit options and are validated", async (t) => {
  const { config, vox } = await setup(t);
  const text = "First sentence of one. Second sentence of one.\nFirst sentence of two. Second sentence of two.";
  vox.speech.configure({ defaults: { segmentation: "paragraph", cache: "bypass" } });
  assert.equal((await config.speech.stream({ presetId: "narrator", text }).manifest).units.length, 2);
  assert.equal((await config.speech.stream({ presetId: "narrator", text, segmentation: "sentence" }).manifest).units.length, 4);
  assert.throws(() => vox.speech.configure({ defaults: { priority: "realtime" } }), { code: "VALIDATION", message: /cannot be a default/ });
  assert.throws(() => vox.speech.configure({ defaults: { concurrency: 99 } }), { code: "VALIDATION" });
  assert.throws(() => vox.speech.configure({ defaults: { store: {} } }), { code: "VALIDATION" });
  // A default store serves configuration operations; a Workspace keeps its own cache.
  const store = vox.speech.stores.memory();
  vox.speech.configure({ concurrency: 4, defaults: { store } });
  assert.equal((await config.speech.pregenerate([{ presetId: "narrator", text: "Prepared into the default store." }]).done).status, "completed");
  assert.equal((await store.stats()).entries, 1);
  const workspace = vox.workspaces.transient({ configuration: config });
  await workspace.speech.stream({ presetId: "narrator", text: "Kept in the workspace cache." }).drain();
  assert.equal((await store.stats()).entries, 1);
  assert.equal((await workspace.cache.stats()).entries, 1);
  vox.speech.configure({});
  assert.throws(() => config.speech.pregenerate([{ presetId: "narrator", text: "No store now." }]), { code: "VALIDATION", message: /needs a store/ });
});

test("isolation: requests of different accounts on one endpoint are never shared; a pre-generation reports evicted audio", async (t) => {
  const { config, vox, hold, log } = await setup(t);
  config.credentials.set("key-a", "sk-account-a-secret");
  config.credentials.set("key-b", "sk-account-b-secret");
  for (const id of ["acct-a", "acct-b"]) {
    config.services.create({ id, name: id, kind: "tts", implementation: "controlled", endpoint: "http://shared/v1", model: "m1",
      authentication: { mode: "bearer", credentialRef: `stored:key-${id.at(-1)}` } });
    config.voices.create({ id: `v-${id}`, name: id, serviceId: id, source: { type: "native", speaker: "Ava" } });
  }
  const line = "One line for two accounts.";
  const release = hold(line);
  const a = config.speech.stream({ voiceId: "v-acct-a", text: line });
  const b = config.speech.stream({ voiceId: "v-acct-b", text: line });
  await until(() => log.calls.filter((call) => call.text === line).length === 2);
  release();
  const [first] = await a.collect();
  const [second] = await b.collect();
  assert.equal(first.source, "generated");
  assert.equal(second.source, "generated", "not shared across accounts");
  assert.notEqual(first.key, second.key, "authenticated cache identities are isolated by account");
  assert.ok(!JSON.stringify(await a.manifest).includes("sk-account"));
  // Same account: shared.
  const again = "Same account, same line.";
  const hold2 = hold(again);
  const c = config.speech.stream({ voiceId: "v-acct-a", text: again });
  const d = config.speech.stream({ voiceId: "v-acct-a", text: again });
  await until(() => d.snapshot().units[0]?.state === "active");
  hold2();
  await Promise.all([c.drain(), d.drain()]);
  assert.equal(log.calls.filter((call) => call.text === again).length, 1);
  // A pre-generation into a store too small for it reports what the store no longer holds.
  const small = vox.speech.stores.memory({ maxEntries: 2 });
  const summary = await config.speech.pregenerate([{ presetId: "narrator", text: sentences(5, "Kept") }], { store: small }).done;
  assert.equal(summary.status, "completed");
  assert.equal(summary.missing, 3);
  const roomy = vox.speech.stores.memory();
  assert.equal((await config.speech.pregenerate([{ presetId: "narrator", text: sentences(3, "Fits") }], { store: roomy }).done).missing, undefined);
});

test("a directory store enforces its bounds by least recent use without listing the folder on every write", async (t) => {
  const { config, vox } = await setup(t);
  const folder = await mkdtemp(join(tmpdir(), "vox-040-store-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const store = await vox.speech.stores.open(join(folder, "s"), { maxEntries: 3 });
  const identities = Array.from({ length: 5 }, (_, index) => config.speech.identity({ presetId: "narrator", text: `Entry ${index}.` }));
  const { wav } = await import("./fixtures/fake-speech-server.mjs");
  const audio = { bytes: new Uint8Array(wav(800)), format: "wav" };
  for (const identity of identities.slice(0, 3)) { await store.put(identity, audio); await sleep(5); }
  assert.ok(await store.get(identities[0].key), "reading an entry makes it recent");
  await sleep(5);
  await store.put(identities[3], audio);
  await store.put(identities[4], audio);
  assert.deepEqual(await Promise.all(identities.map((identity) => store.has(identity.key))), [true, false, false, true, true]);
  assert.equal((await store.stats()).entries, 3);
  // Another handle on the same folder (another program) adds entries; the bounds still hold after its writes are seen.
  const other = await vox.speech.stores.open(join(folder, "s"), { maxEntries: 3 });
  for (const index of [5, 6, 7]) await other.put(config.speech.identity({ presetId: "narrator", text: `Entry ${index}.` }), audio);
  assert.equal((await other.stats()).entries, 3);
  assert.equal((await store.prune()).removed, 0);
});

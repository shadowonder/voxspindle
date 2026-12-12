// 038 speech runtime: incremental streams, ordered and completion delivery, configurable and shared concurrency,
// priorities, batches, speech stores, in-flight sharing, pre-generation, cancellation and lifecycle. A deterministic
// in-process TTS provider controls each request's duration and failure; nothing leaves the process.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { wav } from "./fixtures/fake-speech-server.mjs";
import { controlledTts, sentences, setup, sleep } from "./fixtures/controlled-tts.mjs";

test("a stream delivers the first segment before the rest is generated, in input order, with pauses and progress", async (t) => {
  const { config, log, control } = await setup(t);
  control.delay = (text) => text.includes("number 1 ") ? 5 : 40;
  const text = `${sentences(3)}\nA second paragraph starts here. It has two sentences.`;
  const stream = config.speech.stream({ presetId: "narrator", text, concurrency: 2 });
  const seen = [];
  for await (const segment of stream) {
    if (!seen.length) {
      const progress = stream.progress();
      assert.ok(progress.units.completed + progress.units.active + progress.units.queued + progress.units.waiting > 1);
      assert.ok(progress.delivered === 1 && progress.completed < progress.total, "first audio arrives before the operation finishes");
      assert.ok(progress.firstAudioMs !== undefined);
    }
    seen.push(segment);
  }
  assert.deepEqual(seen.map((segment) => segment.index), [0, 1, 2, 3, 4]);
  assert.ok(seen.every((segment) => segment.status === "completed" && segment.bytes instanceof Uint8Array && segment.format === "wav"));
  assert.deepEqual(seen.map((segment) => segment.pause.rule), ["sentence", "sentence", "paragraph", "sentence", "end"]);
  assert.deepEqual(seen.map((segment) => segment.pause.ms), [0, 0, 700, 0, 0]);
  assert.equal(text.slice(seen[3].start, seen[3].end), "A second paragraph starts here.");
  assert.equal(log.max, 2, "two units ran at the same time");
  const summary = await stream.done;
  assert.equal(summary.status, "completed");
  assert.equal(summary.units.generated, 5);
  assert.ok(summary.audioSeconds > 0 && summary.realTimeFactor > 0);
});

test("completion order delivers what finishes first; input order waits for earlier results", async (t) => {
  const { config, control } = await setup(t);
  control.delay = (text) => text.includes("number 1 ") ? 80 : 5;
  const text = sentences(3);
  const completion = await config.speech.stream({ presetId: "narrator", text, concurrency: 3, order: "completion" }).collect();
  assert.notEqual(completion[0].index, 0, "a later sentence arrived first");
  assert.deepEqual(completion.map((segment) => segment.index).sort(), [0, 1, 2]);
  const ordered = await config.speech.stream({ presetId: "narrator", text, concurrency: 3, cache: "bypass" }).collect();
  assert.deepEqual(ordered.map((segment) => segment.index), [0, 1, 2]);
});

test("concurrency 1, 2 and 4 are honored, and context limits hold across simultaneous operations", async (t) => {
  for (const concurrency of [1, 2, 4]) {
    const { config, log } = await setup(t);
    await config.speech.stream({ presetId: "narrator", text: sentences(8), concurrency }).collect();
    assert.equal(log.max, concurrency, `concurrency ${concurrency}`);
  }
  // A context-wide hard limit applies to every operation together, whatever each asks for.
  const limited = await setup(t, { speech: { concurrency: 2 } });
  await Promise.all([limited.config.speech.stream({ presetId: "narrator", text: sentences(6), concurrency: 4 }).collect(),
    limited.config.speech.stream({ presetId: "other", text: sentences(6, "Other"), concurrency: 4 }).collect(),
    limited.config.speech.generate({ presetId: "narrator", text: "A direct request." })]);
  assert.equal(limited.log.max, 2);
  // A resource limit (one inference server) leaves another server free to run in parallel.
  const shared = await setup(t, { speech: { resources: [{ id: "gpu", concurrency: 1, endpoints: ["http://gpu-a/v1/"] }] } });
  await Promise.all([shared.config.speech.stream({ presetId: "narrator", text: sentences(4), concurrency: 4 }).collect(),
    shared.config.speech.stream({ presetId: "calm", text: sentences(4, "Calm"), concurrency: 4 }).collect(),
    shared.config.speech.stream({ presetId: "other", text: sentences(4, "Other"), concurrency: 4 }).collect()]);
  assert.equal(shared.log.maxByEndpoint["http://gpu-a/v1"], 1, "the shared resource ran one request at a time");
  assert.equal(shared.log.maxByEndpoint["http://gpu-b/v1"], 4, "the other server was not blocked");
  const stats = shared.vox.speech.stats();
  assert.deepEqual(stats.limits.resources, [{ id: "gpu", concurrency: 1, endpoints: ["http://gpu-a/v1/"] }]);
  assert.equal(stats.active, 0);
  assert.equal(stats.queued, 0);
  assert.ok(stats.totals.requests >= 12 && stats.totals.completed === stats.totals.requests);
  assert.ok(stats.totals.maxQueuedMs > 0);
  // Configuration is validated; limits can be changed at run time.
  assert.throws(() => shared.vox.speech.configure({ concurrency: 0 }), { code: "VALIDATION" });
  await assert.rejects(createVoxSpindle({ speech: { resources: [{ id: "x" }] } }), { code: "VALIDATION" });
  shared.vox.speech.configure({ concurrency: 3 });
  assert.equal(shared.vox.speech.stats().limits.concurrency, 3);
});

test("realtime work takes the next free capacity ahead of queued background work; a running request is not interrupted", async (t) => {
  const { config, log, control, vox } = await setup(t, { speech: { resources: [{ id: "gpu", concurrency: 1, services: ["gpu-a"] }] } });
  const store = vox.speech.stores.memory();
  control.delay = () => 25;
  const items = Array.from({ length: 5 }, (_, index) => ({ id: `line-${index}`, presetId: "narrator", text: `Background line ${index} is prepared.` }));
  const background = config.speech.pregenerate(items, { store, concurrency: 4 });
  await sleep(10);
  assert.equal(vox.speech.stats().queuedByPriority.background >= 1, true);
  const realtime = config.speech.stream({ presetId: "narrator", text: "The player is waiting for this line.", priority: "realtime" });
  const [segment] = await realtime.collect();
  assert.equal(segment.status, "completed");
  assert.equal(log.calls[0].text, "Background line 0 is prepared.", "the running background request finished normally");
  assert.equal(log.calls[1].text, "The player is waiting for this line.", "realtime got the next free capacity");
  const summary = await background.done;
  assert.equal(summary.status, "completed");
  assert.equal(log.aborted, 0);
  assert.deepEqual(summary.results.map((result) => result.id), items.map((item) => item.id));
});

test("failed and cancelled results are delivered in place; a slow consumer bounds generation without deadlock", async (t) => {
  const { config, control, log } = await setup(t);
  control.fail = (text) => text.includes("number 1 ");
  const failed = await config.speech.stream({ presetId: "narrator", text: sentences(3), concurrency: 2 }).collect();
  assert.deepEqual(failed.map((segment) => segment.status), ["failed", "completed", "completed"]);
  assert.equal(failed[0].error.code, "PROVIDER");
  control.fail = () => false;
  // Cancel one result while it waits: it is delivered as cancelled and the others continue.
  control.delay = () => 15;
  const stream = config.speech.stream({ presetId: "narrator", text: sentences(4, "Cancel"), cache: "bypass" });
  stream.cancel(2);
  const results = await stream.collect();
  assert.deepEqual(results.map((segment) => segment.status), ["completed", "completed", "cancelled", "completed"]);
  assert.equal((await stream.done).status, "partial");
  // At most `buffer` results with audio wait for the consumer.
  log.calls.length = 0;
  control.delay = () => 1;
  const slow = config.speech.stream({ presetId: "narrator", text: sentences(10, "Slow"), buffer: 2, cache: "bypass" });
  await sleep(80);
  assert.equal(log.calls.length, 2, "generation paused at the buffer");
  const all = await slow.collect();
  assert.equal(all.length, 10);
  assert.equal(log.calls.length, 10);
});

test("a mixed batch keeps item identity, settings and failure isolation without a Script or Director", async (t) => {
  const { config, log } = await setup(t);
  const reference = new Uint8Array(wav(24000 * 4));
  config.services.create({ id: "cloner", name: "Cloner", kind: "tts", implementation: "controlled", endpoint: "http://gpu-c/v1", model: "clone" });
  const items = [
    { id: "a", presetId: "narrator", text: "Narration of the first line." },
    { id: "b", voiceId: "cal", text: "Spoken on another server." },
    { id: "c", presetId: "calm", text: "First sentence of c. Second sentence of c is here too." },
    { id: "d", presetId: "missing", text: "This preset does not exist." },
    { id: "e", voice: { serviceId: "cloner", source: { type: "reference", audio: reference, transcript: "Hello." } }, text: "An unsaved cloned voice." },
    { id: "f", voiceId: "ava2", text: "The same speaker on another model." },
  ];
  const results = await config.speech.batch(items, { concurrency: 3 }).collect();
  assert.deepEqual(results.map((result) => [result.id, result.status]),
    [["a", "completed"], ["b", "completed"], ["c", "completed"], ["d", "failed"], ["e", "completed"], ["f", "completed"]]);
  assert.equal(results[3].error.code, "VALIDATION");
  assert.equal(results[1].settings.serviceId, "gpu-b");
  assert.equal(results[2].settings.instructions, "Calm and slow.");
  assert.equal(results[2].units.length, 2, "two sentences joined into one item audio");
  assert.equal(results[2].format, "wav");
  assert.equal(results[4].settings.source, "reference");
  assert.equal(results[5].settings.model, "m2");
  assert.equal(log.calls.filter((call) => call.text.includes("does not exist")).length, 0, "the invalid item sent no request");
  assert.equal(log.calls.find((call) => call.text === "An unsaved cloned voice.").reference, true);
  assert.throws(() => config.speech.batch("nope"), { code: "VALIDATION" });
});

test("stores: reuse without another request, isolation by every synthesis input, refresh and bypass, persistence after reopening", async (t) => {
  const { config, log, vox } = await setup(t);
  const store = vox.speech.stores.memory();
  const line = "The gate opens at dawn.";
  await config.speech.stream({ presetId: "narrator", text: line, store }).collect();
  assert.equal(log.calls.length, 1);
  const [again] = await config.speech.stream({ presetId: "narrator", text: line, store }).collect();
  assert.equal(again.source, "cache");
  assert.equal(log.calls.length, 1, "no second TTS request");
  const identity = config.speech.identity({ presetId: "narrator", text: ` ${line} ` });
  assert.equal(identity.key, again.key);
  assert.equal(await store.has(identity.key), true);
  assert.deepEqual((await store.get(identity.key)).settings.voice, "Ava");
  assert.equal((await config.speech.lookup({ presetId: "narrator", text: line, store })).complete, true);
  // Every synthesis input changes the identity: voice, model, instructions, parameters, reference audio and transcript.
  const keys = new Set([identity.key,
    config.speech.identity({ voiceId: "ben", text: line }).key,
    config.speech.identity({ voiceId: "ava2", text: line }).key,
    config.speech.identity({ presetId: "calm", text: line }).key,
    config.speech.identity({ voiceId: "ava", parameters: { speed: 1.2 }, text: line }).key,
    config.speech.identity({ voiceId: "ava", text: line, delivery: { instructions: "Whisper." } }).key]);
  config.services.create({ id: "cloner", name: "Cloner", kind: "tts", implementation: "controlled", endpoint: "http://gpu-c/v1", model: "clone" });
  const ref = (seconds, transcript) => config.speech.identity({ voice: { serviceId: "cloner", source: { type: "reference",
    audio: new Uint8Array(wav(24000 * seconds)), transcript } }, text: line }).key;
  keys.add(ref(3, "Hello.")); keys.add(ref(4, "Hello.")); keys.add(ref(3, "Hi."));
  assert.equal(keys.size, 9);
  assert.equal(JSON.stringify(config.speech.identity({ presetId: "narrator", text: line })).includes("secret"), false);
  // A changed voice assignment misses the store; refresh regenerates; bypass neither reads nor writes.
  await config.speech.stream({ presetId: "calm", text: line, store }).collect();
  assert.equal(log.calls.length, 2);
  await config.speech.stream({ presetId: "narrator", text: line, store, cache: "refresh" }).collect();
  assert.equal(log.calls.length, 3);
  const before = (await store.stats()).entries;
  const [bypassed] = await config.speech.stream({ presetId: "narrator", text: "Bypassed line.", store, cache: "bypass" }).collect();
  assert.equal(bypassed.source, "generated");
  assert.equal((await store.stats()).entries, before);
  assert.deepEqual(await store.delete(identity.key), { removed: 1 });
  assert.equal(await store.has(identity.key), false);
  // A folder store survives closing and reopening the Library.
  const directory = await mkdtemp(join(tmpdir(), "voxspindle-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const disk = await vox.speech.stores.open(directory);
  const summary = await config.speech.pregenerate([{ presetId: "narrator", text: "Prepared line one." }, { presetId: "other", text: "Prepared line two." }],
    { store: disk }).done;
  assert.equal(summary.status, "completed");
  const document = config.toJSON();
  await vox.close();
  const reopened = await setup(t);
  const config2 = reopened.vox.configurations.load(document);
  const disk2 = await reopened.vox.speech.stores.open(directory);
  const reused = await config2.speech.batch([{ presetId: "narrator", text: "Prepared line one." }, { presetId: "other", text: "Prepared line two." }],
    { store: disk2 }).collect();
  assert.deepEqual(reused.map((result) => result.units[0].source), ["cache", "cache"]);
  assert.equal(reopened.log.calls.length, 0);
});

test("equivalent requests in flight run once; one consumer's cancellation keeps shared work; failures clean up", async (t) => {
  const { config, log, hold, vox } = await setup(t);
  const line = "Everyone wants this sentence.";
  let release = hold(line);
  const a = config.speech.stream({ presetId: "narrator", text: line });
  const b = config.speech.stream({ presetId: "narrator", text: line, priority: "realtime" });
  const cancelled = config.speech.stream({ presetId: "narrator", text: line });
  await sleep(10);
  assert.equal(vox.speech.stats().inFlight, 1);
  cancelled.cancel();
  release();
  const [first] = await a.collect();
  const [second] = await b.collect();
  assert.equal(log.calls.length, 1, "one request for three consumers");
  assert.deepEqual([first.source, second.source].sort(), ["generated", "shared"]);
  assert.equal((await cancelled.done).status, "cancelled");
  assert.equal(log.aborted, 0, "the shared request was not cancelled");
  // When every consumer leaves, the request itself is aborted.
  const lonely = "Nobody waits for this one.";
  release = hold(lonely);
  const left = config.speech.stream({ presetId: "narrator", text: lonely });
  await sleep(10);
  left.cancel();
  await left.done;
  await sleep(5);
  assert.equal(log.aborted, 1);
  release();
  // Two later consumers of a new sentence still share one request.
  const later = "Two listeners for this one.";
  release = hold(later);
  const original = log.calls.length;
  const first2 = config.speech.stream({ presetId: "narrator", text: later });
  const second2 = config.speech.stream({ presetId: "narrator", text: later });
  await sleep(5);
  release();
  assert.deepEqual([(await first2.collect())[0].status, (await second2.collect())[0].status], ["completed", "completed"]);
  assert.equal(log.calls.length, original + 1);
  assert.equal(vox.speech.stats().inFlight, 0);
  // Direct speech is never shared: each call is its own request, exactly as before.
  await Promise.all([config.speech.generate({ presetId: "narrator", text: line }), config.speech.generate({ presetId: "narrator", text: line })]);
  assert.equal(log.calls.length, original + 3);
});

test("a failed shared request fails each consumer and is not kept; a later request generates it again", async (t) => {
  const { config, log, control, hold, vox } = await setup(t);
  const line = "This request fails once.";
  control.fail = (text) => text === line;
  const release = hold(line);
  const a = config.speech.stream({ presetId: "narrator", text: line });
  const b = config.speech.stream({ presetId: "narrator", text: line });
  await sleep(5);
  release();
  assert.deepEqual([(await a.collect())[0].status, (await b.collect())[0].status], ["failed", "failed"]);
  assert.equal(log.calls.length, 1);
  assert.equal(vox.speech.stats().inFlight, 0);
  control.fail = () => false;
  control.holds.clear();
  assert.equal((await config.speech.stream({ presetId: "narrator", text: line }).collect())[0].status, "completed");
  assert.equal(log.calls.length, 2);
});

test("a queued request raises its priority when a realtime consumer joins it", async (t) => {
  const { config, log, hold } = await setup(t, { speech: { resources: [{ id: "gpu", concurrency: 1, services: ["gpu-a"] }] } });
  const release = hold("Blocking request.");
  const blocking = config.speech.generate({ presetId: "narrator", text: "Blocking request." });
  await sleep(5);
  const normal = config.speech.generate({ presetId: "narrator", text: "Normal request." });
  const background = config.speech.stream({ presetId: "narrator", text: "Background request.", priority: "background" });
  await sleep(5);
  const joined = config.speech.stream({ presetId: "narrator", text: "Background request.", priority: "realtime" });
  await sleep(5);
  release();
  await Promise.all([blocking, normal, background.collect(), joined.collect()]);
  assert.deepEqual(log.calls.map((call) => call.text), ["Blocking request.", "Background request.", "Normal request."]);
});

test("switching passages: the old stream stops, its results never leak, shared sentences keep generating", async (t) => {
  const { config, log, control, vox } = await setup(t);
  control.delay = () => 15;
  const store = vox.speech.stores.memory();
  const first = config.speech.stream({ presetId: "narrator", text: `Shared opening line is here. ${sentences(5, "Old")}`, store, priority: "realtime" });
  const iterator = first[Symbol.asyncIterator]();
  const opening = await iterator.next();
  assert.equal(opening.value.index, 0);
  // Start the new passage first, then cancel the old one.
  const second = config.speech.stream({ presetId: "narrator", text: `New passage first line. Shared opening line is here.`, store, priority: "realtime" });
  first.cancel();
  assert.equal((await iterator.next()).done, true, "nothing more from the old passage");
  const delivered = await second.collect();
  assert.deepEqual(delivered.map((segment) => segment.text), ["New passage first line.", "Shared opening line is here."]);
  assert.equal(delivered[1].source, "cache");
  assert.equal((await first.done).status, "cancelled");
  await sleep(30);
  const stats = vox.speech.stats();
  assert.equal(stats.active, 0);
  assert.equal(stats.queued, 0);
  assert.equal(stats.operations, 0);
  assert.ok(log.calls.filter((call) => call.text.includes("Old")).length < 5, "most of the old passage was never requested");
});

test("leaving the loop cancels; closing the Library cancels queued and running work and refuses new work", async (t) => {
  const { config, control, vox, log } = await setup(t, { speech: { concurrency: 1 } });
  control.delay = () => 30;
  const stream = config.speech.stream({ presetId: "narrator", text: sentences(5) });
  for await (const _segment of stream) break;
  assert.equal((await stream.done).status, "cancelled");
  const running = config.speech.stream({ presetId: "narrator", text: sentences(4, "Closing"), concurrency: 2 });
  await sleep(10);
  const direct = config.speech.generate({ presetId: "narrator", text: "Queued direct request." });
  await sleep(5);
  assert.equal(vox.speech.stats().queued >= 2, true, "a stream unit and the direct request wait");
  await vox.close();
  assert.equal((await running.done).status, "cancelled");
  await assert.rejects(direct, { code: "CLOSED" });
  await sleep(20);
  assert.equal(vox.speech.stats().queued, 0);
  assert.equal(vox.speech.stats().active, 0);
  assert.throws(() => vox.speech.stores.memory(), { code: "CLOSED" });
  assert.ok(log.calls.length <= 3);
});

test("Director and Script execution share the scheduler; Script streams deliver parts with voices and speaker pauses", async (t) => {
  const { config, log, vox } = await setup(t, { speech: { concurrency: 1 } });
  const workspace = vox.workspaces.transient({ configuration: config });
  const text = "Ava speaks first here. Then more narration follows.\nCal answers from the other server.";
  let script = vox.scripts.create({ text, narrator: { presetId: "narrator" } });
  const cal = text.indexOf("Cal answers");
  script = vox.scripts.assign(script, { start: cal, end: text.length }, { target: { voiceId: "cal" } }).script;
  const run = await workspace.scripts.execute(script, { concurrency: 4 });
  assert.equal(run.status, "completed");
  assert.equal(log.max, 1, "the context limit applied to Script execution");
  log.calls.length = 0;
  const segments = await workspace.scripts.stream(script, { cache: "bypass" }).collect();
  assert.deepEqual(segments.map((segment) => segment.text), ["Ava speaks first here.", "Then more narration follows.", "Cal answers from the other server."]);
  assert.deepEqual(segments.map((segment) => segment.pause.rule), ["sentence", "paragraph", "end"]);
  assert.equal(segments[2].settings.serviceId, "gpu-b");
  assert.ok(segments.every((segment) => segment.segmentId));
  const joined = await workspace.scripts.stream(script).assemble();
  assert.equal(joined.format, "wav");
  assert.equal(joined.segments, 3);
  // Character speech streams through the workspace with its cache by default.
  const hero = await workspace.characters.create({ name: "Hero", voice: { presetId: "calm" } });
  const [line] = await workspace.speech.stream({ characterId: hero.id, text: "A line for the hero." }).collect();
  assert.equal(line.settings.presetId, "calm");
  assert.equal(line.characterId, hero.id);
  const [again] = await workspace.speech.stream({ characterId: hero.id, text: "A line for the hero." }).collect();
  assert.equal(again.source, "cache");
  assert.equal(workspace.cache.kind, "workspace");
  const items = await workspace.speech.batch([{ characterId: hero.id, text: "Batch line." }, { characterId: "nobody", text: "Unknown." }]).collect();
  assert.deepEqual(items.map((item) => item.status), ["completed", "failed"]);
});

test("segmentation modes: sentences in Chinese, English and mixed text, short sentences joined, paragraphs, technical and none", async (t) => {
  const { config, log } = await setup(t);
  const mixed = "你好。今天的天气很好，我们去公园散步吧！Then we go home. OK.\n第二段只有一句话。";
  const sentence = await config.speech.segment({ text: mixed, mode: "sentence" });
  assert.deepEqual(sentence.chunks.map((chunk) => chunk.text), ["你好。今天的天气很好，我们去公园散步吧！", "Then we go home. OK.", "第二段只有一句话。"]);
  assert.deepEqual(sentence.chunks.map((chunk) => chunk.after), ["sentence", "paragraph", "end"]);
  assert.ok(sentence.chunks.every((chunk) => mixed.slice(chunk.start, chunk.end) === chunk.text), "ranges of the unchanged source");
  const unmerged = await config.speech.segment({ text: mixed, mode: "sentence", minCharacters: 0 });
  assert.equal(unmerged.chunks.length, 5);
  assert.equal((await config.speech.segment({ text: mixed, mode: "paragraph" })).chunks.length, 2);
  assert.equal((await config.speech.segment({ text: mixed, mode: "none" })).chunks.length, 1);
  assert.deepEqual(await config.speech.segment({ text: mixed }), await config.speech.segment({ text: mixed }), "the default is unchanged");
  assert.equal((await config.speech.segment({ text: mixed })).chunks[0].after, undefined);
  const long = "这是一个很长的句子，".repeat(40) + "结束。";
  const pieces = await config.speech.segment({ text: long, mode: "sentence", maxCharacters: 100 });
  assert.ok(pieces.chunks.length > 1 && pieces.chunks.slice(0, -1).every((chunk) => chunk.after === "technical"));
  // Caller-supplied units are spoken as given (only split when too long).
  const supplied = await config.speech.stream({ presetId: "narrator", text: ["First unit.", { text: "Second unit.", after: "paragraph" }, "……", "Third."] }).collect();
  assert.deepEqual(supplied.map((segment) => [segment.text, segment.pause.rule]), [["First unit.", "sentence"], ["Second unit.", "paragraph"], ["Third.", "end"]]);
  assert.deepEqual(log.calls.map((call) => call.text), ["First unit.", "Second unit.", "Third."]);
  const empty = config.speech.stream({ presetId: "narrator", text: "……" });
  await assert.rejects(empty.collect(), { code: "VALIDATION" });
  assert.equal((await empty.done).status, "failed");
  assert.throws(() => config.speech.stream({ presetId: "nope", text: "Hello." }), { code: "VALIDATION" });
  assert.throws(() => config.speech.stream({ presetId: "narrator", text: "Hello.", concurrency: 0 }), { code: "VALIDATION" });
  assert.throws(() => config.speech.stream({ presetId: "narrator", text: "Hello.", wrong: 1 }), { code: "VALIDATION" });
});

test("direct speech keeps its behavior without limits and reports queue waits with them", async (t) => {
  const { config } = await setup(t);
  const audio = await config.speech.generate({ presetId: "narrator", text: "Immediate." });
  assert.equal(audio.queuedMs, undefined);
  await assert.rejects(config.speech.generate({ presetId: "narrator", text: "x", priority: "urgent" }), { code: "VALIDATION" });
  const limited = await setup(t, { speech: { concurrency: 1 } });
  limited.control.delay = () => 30;
  const [, second] = await Promise.all([limited.config.speech.generate({ presetId: "narrator", text: "One." }),
    limited.config.speech.generate({ presetId: "narrator", text: "Two.", priority: "realtime" })]);
  assert.ok(second.queuedMs > 0);
});

test("credentials never reach identities, results, store entries, progress or statistics", async (t) => {
  const { config, vox } = await setup(t);
  config.credentials.set("gpu-key", "sk-very-secret-value-038");
  config.services.update("gpu-a", { authentication: { mode: "bearer", credentialRef: "stored:gpu-key" } });
  const directory = await mkdtemp(join(tmpdir(), "voxspindle-secret-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await vox.speech.stores.open(directory);
  const stream = config.speech.stream({ presetId: "narrator", text: "A line spoken with a credential.", store });
  const segments = await stream.collect();
  const identity = config.speech.identity({ presetId: "narrator", text: "A line spoken with a credential." });
  const entry = await store.get(identity.key);
  const { readdir, readFile } = await import("node:fs/promises");
  const files = await Promise.all((await readdir(directory)).filter((name) => name.endsWith(".json")).map((name) => readFile(join(directory, name), "utf8")));
  const visible = JSON.stringify([identity, segments.map(({ bytes: _bytes, ...rest }) => rest), { ...entry, bytes: undefined }, files,
    stream.progress(), await stream.done, vox.speech.stats(), await store.stats()]);
  assert.equal(segments[0].status, "completed");
  assert.equal(visible.includes("sk-very-secret-value-038"), false);
  assert.equal(visible.includes("gpu-key"), false);
});

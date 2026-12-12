// Speech execution visibility acceptance: an independent TypeScript consumer inspects what an operation will execute
// before any audio exists, maps every unit to the exact Script text, watches unit states independently of delivery, tells
// stored and shared audio from new requests, rejects mappings of an older text, reuses generated audio without
// generating it again, and checks the consumption contracts. Packaged Library only; offline and deterministic: an
// in-process TTS function controls each request and counts them.
import {
  createVoxSpindle, FrameworkError, type ProviderRegistration, type SpeechOperationEvent, type SpeechSourceMapping, type TtsProvider,
} from "@voxspindle/library";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const sentences = (count: number, word: string) =>
  Array.from({ length: count }, (_, index) => `${word} sentence number ${index + 1} is long enough.`).join(" ");
const pieces = (text: string, mapping: SpeechSourceMapping) => mapping.ranges.map((range) => text.slice(range.start, range.end)).join("");
async function until(condition: () => boolean): Promise<void> {
  for (const started = Date.now(); !condition(); await sleep(2)) if (Date.now() - started > 3000) throw new Error("condition not reached");
}

/** The in-process TTS: `held` texts wait until released; `fail` texts are refused; every request is counted. */
const requests: string[] = [];
const control = { fail: (_text: string) => false, held: new Map<string, Promise<void>>() };
function hold(text: string): () => void {
  let release!: () => void;
  control.held.set(text, new Promise<void>((resolve) => { release = resolve; }));
  return () => release();
}
const tts: ProviderRegistration<TtsProvider> = {
  implementationId: "controlled", version: "1", validateConfig() {},
  async create({ instanceId }) {
    return {
      id: instanceId, capabilities: { operations: ["synthesize"], abort: "best-effort" },
      async test() { return { available: true, diagnostics: [] }; },
      async close() {},
      async synthesize(request, ctx) {
        requests.push(request.text);
        await new Promise<void>((resolve, reject) => {
          ctx.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          void (control.held.get(request.text) ?? Promise.resolve()).then(() => setTimeout(resolve, 10));
        });
        if (control.fail(request.text)) throw new Error(`refused: ${request.text}`);
        const rate = 16_000, frames = Math.round(rate * (0.1 + request.text.length / 100));
        const bytes = new Uint8Array(44 + frames * 2), view = new DataView(bytes.buffer);
        const tag = (at: number, value: string) => [...value].forEach((char, index) => { bytes[at + index] = char.charCodeAt(0); });
        tag(0, "RIFF"); view.setUint32(4, 36 + frames * 2, true); tag(8, "WAVE"); tag(12, "fmt "); view.setUint32(16, 16, true);
        view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
        view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, frames * 2, true);
        return { bytes, format: "wav", mimeType: "audio/wav" };
      },
    };
  },
};

const folder = await mkdtemp(join(tmpdir(), "voxspindle-visibility-"));
const vox = await createVoxSpindle({ implementations: { tts: [tts] }, speech: { concurrency: 4 } });
try {
  const config = vox.configurations.create({ name: "Visibility acceptance" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "controlled", model: "m1" });
  config.voices.create({ id: "ava", name: "Ava", serviceId: "tts", source: { type: "native", speaker: "Ava" } });
  config.voices.create({ id: "ben", name: "Ben", serviceId: "tts", source: { type: "native", speaker: "Ben" } });
  config.presets.create({ id: "ava", name: "Ava", voiceId: "ava" });
  config.presets.create({ id: "ben", name: "Ben", voiceId: "ben" });

  // A. The manifest: the units that will run, before synthesis completes, with the same identities as their results.
  {
    const text = sentences(3, "Manifest");
    const release = hold("Manifest sentence number 1 is long enough.");
    const stream = config.speech.stream({ presetId: "ava", text, retain: true });
    const manifest = await stream.manifest;
    assert.equal(manifest.operation, stream.id);
    assert.equal(manifest.units.length, 3);
    assert.equal(manifest.source?.sha256, sha256(text));
    for (const unit of manifest.units) assert.equal(text.slice(unit.sourceRange!.start, unit.sourceRange!.end), unit.text);
    assert.equal(stream.snapshot().progress.units.completed < 3, true, "the manifest came first");
    release();
    const segments = await stream.collect();
    assert.deepEqual(segments.map((segment) => [segment.operation, segment.unit, segment.key]),
      manifest.units.map((unit) => [manifest.operation, unit.unit, unit.key]));
    const batch = config.speech.batch([{ id: "menu", presetId: "ava", text: "Start game." }, { id: "quit", presetId: "ben", text: "Quit." }]);
    const plan = await batch.manifest;
    assert.deepEqual(plan.results.map((result) => [result.id, result.units.count]), [["menu", 1], ["quit", 1]]);
    assert.deepEqual(plan.units.map((unit) => unit.settings.voiceId), ["ava", "ben"]);
    await batch.collect();
    // Nothing to speak: the manifest rejects, `done` reports it, nothing is requested.
    const requested = requests.length;
    const empty = config.speech.stream({ presetId: "ava", text: "   " });
    await assert.rejects(empty.manifest, { code: "VALIDATION" });
    assert.equal((await empty.done).status, "failed");
    // An invalid request is refused at the call: no operation exists to observe.
    assert.throws(() => config.speech.stream({ presetId: "missing", text: "Hello there." }),
      (error: unknown) => error instanceof FrameworkError && error.code === "VALIDATION");
    // In a batch, an item that cannot be prepared fails alone and is visible in the manifest.
    const mixed = config.speech.batch([{ presetId: "ava", text: "Continue." }, { presetId: "missing", text: "Hello there." }]);
    assert.deepEqual((await mixed.manifest).results.map((result) => result.error?.code), [undefined, "VALIDATION"]);
    assert.equal((await mixed.drain()).status, "partial");
    assert.equal(requests.length, requested + 1, "only the valid item was requested");
    console.log(`A  manifest of ${manifest.units.length} units before synthesis; batch, empty and failed preparation`);
  }

  // B. Script mapping: every unit's pieces of the Script are exactly its spoken text, through quotes, voices and omissions.
  const workspace = await vox.workspaces.create(join(folder, "workspace"), { configuration: config });
  {
    const text = "Ava opens the door. “Who is there?” she asks. 你好！Repeat. Repeat. Repeat.\nNot this part. Ben answers 🎉 at last.";
    let script = vox.scripts.create({ text, narrator: { presetId: "ava" } });
    const quote = { start: text.indexOf("“"), end: text.indexOf("”") + 1 };
    script = vox.scripts.assign(script, quote, { target: { presetId: "ben" } }).script;
    script = vox.scripts.omit(script, { start: text.indexOf("Not this"), end: text.indexOf("Ben answers") }).script;
    const stream = workspace.scripts.stream(script, { retain: true, cache: "bypass" });
    const manifest = await stream.manifest;
    assert.equal(manifest.source?.kind, "script");
    assert.equal(manifest.source?.script?.revision, script.revision);
    for (const unit of manifest.units) assert.equal(pieces(text, unit.sourceRange!), unit.text, `unit ${unit.unit}`);
    const asked = manifest.units.find((unit) => unit.text === "Who is there?")!;
    assert.deepEqual(asked.sourceRange!.ranges, [{ start: quote.start + 1, end: quote.end - 1 }]);
    assert.equal(asked.settings.presetId, "ben");
    assert.ok(manifest.units.every((unit) => !unit.text.includes("Not this")));
    assert.equal(new Set(manifest.units.filter((unit) => unit.text.includes("Repeat")).map((unit) => unit.sourceRange!.start)).size,
      manifest.units.filter((unit) => unit.text.includes("Repeat")).length, "repeated sentences keep their own positions");
    await stream.drain();
    console.log(`B  ${manifest.units.length} Script units mapped exactly (quotes, a second voice, an omission, repetitions, emoji)`);
  }

  // C. Unit states independent of delivery: later units complete while the first is still generating.
  {
    const release = hold("Order sentence number 1 is long enough.");
    const stream = config.speech.stream({ presetId: "ava", text: sentences(3, "Order"), concurrency: 3, order: "input" });
    const events: SpeechOperationEvent[] = [];
    stream.watch((event) => events.push(event));
    await stream.manifest;
    await until(() => stream.snapshot().units.filter((unit) => unit.state === "completed").length === 2);
    assert.deepEqual(stream.snapshot().units.map((unit) => [unit.state, unit.delivered]), [["active", false], ["completed", false], ["completed", false]]);
    release();
    const delivered: number[] = [];
    for await (const segment of stream) delivered.push(segment.unit);
    assert.deepEqual(delivered, [0, 1, 2]);
    const sequences = events.map((event) => event.sequence);
    assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));
    control.fail = (text) => text.startsWith("Broken");
    const failing = config.speech.stream({ presetId: "ava", text: `${sentences(1, "Broken")} ${sentences(1, "Fine")}` });
    const summary = await failing.drain();
    assert.equal(summary.status, "partial");
    assert.equal(failing.snapshot().units[0]!.state, "failed");
    assert.equal(failing.snapshot().units[0]!.error?.code, "PROVIDER");
    control.fail = () => false;
    console.log("C  units 1 and 2 completed before unit 0, delivered in order; a failure is identified with its code");
  }

  // D. Stored audio is never shown as generating; a request shared by two operations is generated once.
  {
    const store = vox.speech.stores.memory();
    await config.speech.pregenerate([{ presetId: "ava", text: "Stored line one. Stored line two." }], { store }).done;
    const before = requests.length;
    const cached = config.speech.stream({ presetId: "ava", text: "Stored line one. Stored line two.", store });
    const states: string[] = [];
    cached.watch((event) => { if (event.type === "unit") states.push(`${event.state}:${event.source}`); });
    await cached.drain();
    assert.deepEqual(states, ["completed:cache", "completed:cache"]);
    const line = "One line, two readers.";
    const release = hold(line);
    const first = config.speech.stream({ presetId: "ava", text: line });
    await until(() => first.snapshot().units[0]?.state === "active");
    const second = config.speech.stream({ presetId: "ava", text: line });
    await until(() => second.snapshot().units[0]?.state === "active");
    assert.equal(second.snapshot().units[0]!.source, "shared");
    release();
    await Promise.all([first.drain(), second.drain()]);
    assert.equal(requests.length - before, 1, "one request for the shared line, none for the stored lines");
    console.log("D  stored units completed from the store; a shared request showed active in both operations, generated once");
  }

  // E. A mapping is bound to the text it was prepared from; a consumer rejects one from an older text.
  {
    const original = "First line of the page. Second line of the page.";
    const v1 = vox.scripts.create({ text: original, narrator: { presetId: "ava" } });
    const old = workspace.scripts.stream(v1, { cache: "bypass" });
    const stale = await old.manifest;
    old.cancel();
    const v2 = vox.scripts.edit(v1, { start: 0, end: 0, text: "A new heading. " }).script;
    const replacement = workspace.scripts.stream(v2, { cache: "bypass" });
    const fresh = await replacement.manifest;
    const screen = v2.source.text;
    assert.notEqual(stale.source?.sha256, sha256(screen), "the old manifest is recognisably stale");
    assert.equal(fresh.source?.sha256, sha256(screen));
    assert.notEqual(old.id, replacement.id);
    for (const unit of fresh.units) assert.equal(pieces(screen, unit.sourceRange!), unit.text);
    await replacement.drain();
    const recast = vox.scripts.assign(v2, { start: 0, end: screen.length }, { target: { presetId: "ben" } }).script;
    const next = workspace.scripts.stream(recast, { cache: "bypass" });
    const castManifest = await next.manifest;
    assert.equal(castManifest.source?.sha256, fresh.source?.sha256, "text alone cannot identify the execution");
    assert.equal(castManifest.source?.script?.revision, fresh.source?.script?.revision);
    assert.notEqual(castManifest.operation, fresh.operation);
    assert.notEqual(castManifest.units[0]?.fingerprint, fresh.units[0]?.fingerprint);
    await next.drain();
    console.log("E  source hash identifies text; operation and effective settings reject a stale same-text casting");
  }

  // G. Generate once, then play, assemble, export and save as a Script run, reopen it: no request is repeated.
  {
    const text = "Ava starts the scene.\nBen replies from across the room. Then the scene ends.";
    let script = vox.scripts.create({ text, narrator: { presetId: "ava" } });
    script = vox.scripts.assign(script, { start: text.indexOf("Ben"), end: text.length }, { target: { presetId: "ben" } }).script;
    const before = requests.length;
    const stream = workspace.scripts.stream(script, { retain: true, run: true, cache: "bypass" });
    const units = (await stream.manifest).units.length;
    for await (const segment of stream) assert.ok(segment.bytes);
    const assembled = await stream.assemble();
    await writeFile(join(folder, "scene.wav"), assembled.bytes);
    const run = await stream.run();
    assert.equal(run.status, "completed");
    const saved = await workspace.runs.save(run, { name: "Scene" });
    await workspace.close();
    const reopened = await vox.workspaces.open(join(folder, "workspace"), { configuration: config });
    const audio = await reopened.runs.audio(saved.id);
    assert.ok(audio.bytes.length > 44 && (await readFile(join(folder, "scene.wav"))).length > 44);
    assert.equal(requests.length - before, units, "one request per unit; playing, assembling, exporting and saving generated nothing");
    await reopened.close();
    console.log(`G  ${units} units generated once; played, assembled, exported and saved as run ${saved.id}`);
  }

  // H. Consumption: retained results can be collected again; without retain, a second consumer is refused at once;
  //    an operation nobody reads pauses at its buffer until it is drained.
  {
    const retained = config.speech.stream({ presetId: "ava", text: sentences(3, "Kept"), retain: true, cache: "bypass" });
    for await (const segment of retained) void segment;
    assert.equal((await retained.collect()).length, 3);
    assert.equal((await retained.assemble()).segments, 3);
    const plain = config.speech.stream({ presetId: "ava", text: sentences(2, "Once"), cache: "bypass" });
    for await (const segment of plain) void segment;
    await assert.rejects(plain.collect(), { code: "VALIDATION" });
    const idle = config.speech.stream({ presetId: "ava", text: sentences(4, "Idle"), buffer: 1, cache: "bypass" });
    await sleep(100);
    assert.equal(idle.progress().units.completed, 1, "generation waits for the consumer");
    assert.equal((await idle.drain()).status, "completed");
    console.log("H  retained results reused, second consumer refused, unread operation paused at its buffer and drained");
  }

  const stats = vox.speech.stats();
  assert.deepEqual([stats.active, stats.queued, stats.inFlight, stats.operations], [0, 0, 0, 0]);
  console.log(`speech visibility acceptance passed: ${requests.length} provider requests in total`);
} finally {
  await vox.close();
  await rm(folder, { recursive: true, force: true });
}

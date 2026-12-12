// Speech runtime acceptance: an independent TypeScript consumer checks parallel generation, shared limits, delivery
// order, mixed batches, priorities, store identity, shared requests in flight and clean shutdown through the packaged
// Library only. Offline and deterministic: an in-process TTS function controls how long each request takes.
import {
  createVoxSpindle, FrameworkError, type ProviderRegistration, type SpeechRuntimeOptions, type TtsProvider,
} from "@voxspindle/library";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sentences = (count: number, word: string) =>
  Array.from({ length: count }, (_, index) => `${word} sentence number ${index + 1} is long enough.`).join(" ");

function wav(text: string): Uint8Array {
  const rate = 16_000, frames = Math.round(rate * (0.1 + text.length / 100));
  const bytes = new Uint8Array(44 + frames * 2), view = new DataView(bytes.buffer);
  const tag = (at: number, value: string) => [...value].forEach((char, index) => { bytes[at + index] = char.charCodeAt(0); });
  tag(0, "RIFF"); view.setUint32(4, 36 + frames * 2, true); tag(8, "WAVE"); tag(12, "fmt "); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, frames * 2, true);
  return bytes;
}

/** A context with two "servers" (endpoints a and b) whose requests last `delay(text)` ms and fail for `fail(text)`. */
async function context(speech?: SpeechRuntimeOptions) {
  const log = { texts: [] as string[], active: new Map<string, number>(), max: new Map<string, number>(), total: 0, maxTotal: 0, aborted: 0 };
  const control = { delay: (_text: string) => 20, fail: (_text: string) => false };
  const tts: ProviderRegistration<TtsProvider> = {
    implementationId: "controlled", version: "1", validateConfig() {},
    async create({ instanceId, config }) {
      const endpoint = String((config as { endpoint?: string }).endpoint);
      return {
        id: instanceId, capabilities: { operations: ["synthesize"], abort: "best-effort", presentationInstructions: true },
        async test() { return { available: true, diagnostics: [] }; },
        async close() {},
        async synthesize(request, ctx) {
          log.texts.push(request.text);
          const running = (log.active.get(endpoint) ?? 0) + 1;
          log.active.set(endpoint, running); log.max.set(endpoint, Math.max(log.max.get(endpoint) ?? 0, running));
          log.total++; log.maxTotal = Math.max(log.maxTotal, log.total);
          try {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, control.delay(request.text));
              ctx.signal?.addEventListener("abort", () => { clearTimeout(timer); log.aborted++; reject(new Error("aborted")); }, { once: true });
            });
            if (control.fail(request.text)) throw new Error(`refused: ${request.text}`);
            return { bytes: wav(request.text), format: "wav", mimeType: "audio/wav" };
          } finally { log.active.set(endpoint, log.active.get(endpoint)! - 1); log.total--; }
        },
      };
    },
  };
  const vox = await createVoxSpindle({ implementations: { tts: [tts] }, ...(speech && { speech }) });
  const config = vox.configurations.create({ name: "Runtime acceptance" });
  config.services.create({ id: "a", name: "A", kind: "tts", implementation: "controlled", endpoint: "http://a/v1", model: "m1" });
  config.services.create({ id: "b", name: "B", kind: "tts", implementation: "controlled", endpoint: "http://b/v1", model: "m1" });
  config.voices.create({ id: "ava", name: "Ava", serviceId: "a", source: { type: "native", speaker: "Ava" } });
  config.voices.create({ id: "ben", name: "Ben", serviceId: "b", source: { type: "native", speaker: "Ben" } });
  config.presets.create({ id: "ava", name: "Ava", voiceId: "ava" });
  config.presets.create({ id: "ava-calm", name: "Ava calm", voiceId: "ava", prompt: "Calm." });
  config.presets.create({ id: "ben", name: "Ben", voiceId: "ben" });
  return { vox, config, log, control };
}

// C. Concurrency 1, 2 and 4; one hard limit across simultaneous operations; a resource limit leaves other servers free.
for (const concurrency of [1, 2, 4]) {
  const { vox, config, log } = await context();
  const started = performance.now();
  await config.speech.stream({ presetId: "ava", text: sentences(8, "Parallel"), concurrency }).collect();
  assert.equal(log.max.get("http://a/v1"), concurrency);
  console.log(`C  concurrency ${concurrency}: 8 requests in ${Math.round(performance.now() - started)} ms`);
  await vox.close();
}
{
  const { vox, config, log } = await context({ resources: [{ id: "gpu-a", concurrency: 1, endpoints: ["http://a/v1"] }] });
  await Promise.all([
    config.speech.stream({ presetId: "ava", text: sentences(4, "First"), concurrency: 4 }).collect(),
    config.speech.stream({ presetId: "ava-calm", text: sentences(4, "Second"), concurrency: 4 }).collect(),
    config.speech.batch([{ presetId: "ben", text: sentences(4, "Other") }], { concurrency: 4 }).collect(),
    config.speech.generate({ presetId: "ava", text: "A direct request also waits its turn." }),
  ]);
  assert.equal(log.max.get("http://a/v1"), 1, "resource limit across operations and settings");
  assert.equal(log.max.get("http://b/v1"), 4, "the other server was not limited");
  await vox.close();
  const capped = await context({ concurrency: 2 });
  await Promise.all([capped.config.speech.stream({ presetId: "ava", text: sentences(6, "Capped"), concurrency: 4 }).collect(),
    capped.config.speech.stream({ presetId: "ben", text: sentences(6, "Capped"), concurrency: 4 }).collect()]);
  assert.equal(capped.log.maxTotal, 2, "context limit across services");
  await capped.vox.close();
  console.log("C  shared limits hold across simultaneous operations, services and settings");
}

// D. Out-of-order completion; ordered and completion delivery; failure, cancellation, a late first item; a slow consumer.
{
  const { vox, config, control, log } = await context();
  control.delay = (text) => text.includes("number 1 ") ? 150 : 10;
  const text = sentences(4, "Order");
  const ordered = await config.speech.stream({ presetId: "ava", text, concurrency: 4, cache: "bypass" }).collect();
  assert.deepEqual(ordered.map((segment) => segment.index), [0, 1, 2, 3]);
  const completion = await config.speech.stream({ presetId: "ava", text, concurrency: 4, order: "completion", cache: "bypass" }).collect();
  assert.equal(completion.at(-1)!.index, 0, "the slow first sentence arrived last");
  control.delay = () => 10;
  control.fail = (value) => value.includes("number 1 ");
  const failed = await config.speech.stream({ presetId: "ava", text, concurrency: 2 }).collect();
  assert.deepEqual(failed.map((segment) => segment.status), ["failed", "completed", "completed", "completed"]);
  control.fail = () => false;
  const cancelling = config.speech.stream({ presetId: "ava", text, cache: "bypass" });
  cancelling.cancel(1);
  assert.deepEqual((await cancelling.collect()).map((segment) => segment.status), ["completed", "cancelled", "completed", "completed"]);
  log.texts.length = 0;
  const slow = config.speech.stream({ presetId: "ava", text: sentences(12, "Slow"), buffer: 3, concurrency: 2, cache: "bypass" });
  let consumed = 0;
  for await (const _segment of slow) {
    await sleep(30);
    consumed++;
    assert.ok(log.texts.length <= consumed + 3 + 2, "generation stays within the buffer");
  }
  assert.equal(consumed, 12);
  await vox.close();
  console.log("D  input and completion order; failures and cancellations in place; bounded buffer with a slow consumer");
}

// E. A mixed batch: presets, voices, an unsaved draft, two services; identity, settings, failure isolation.
{
  const { vox, config } = await context();
  const results = await config.speech.batch([
    { id: "1", presetId: "ava", text: "One line from a preset." },
    { id: "2", voiceId: "ben", text: "One line from a voice on another server.", parameters: {} },
    { id: "3", voice: { serviceId: "b", source: { type: "native", speaker: "Cara" } }, text: "An unsaved voice." },
    { id: "4", presetId: "missing", text: "An unknown preset." },
    { id: "5", presetId: "ava-calm", text: "Two sentences here. They become one audio." },
  ], { concurrency: 3 }).collect();
  assert.deepEqual(results.map((result) => [result.id, result.status]), [["1", "completed"], ["2", "completed"], ["3", "completed"],
    ["4", "failed"], ["5", "completed"]]);
  assert.deepEqual(results.map((result) => result.settings?.serviceId), ["a", "b", "b", undefined, "a"]);
  assert.equal(results[4]!.settings?.instructions, "Calm.");
  assert.ok(results[4]!.bytes && results[4]!.format === "wav");
  await vox.close();
  console.log("E  mixed batch: item identity, effective settings, failure isolation; no Script or Director");
}

// F. Background preparation, then a realtime request for the same limited server; the other server is not blocked.
{
  const { vox, config, log, control } = await context({ resources: [{ id: "gpu-a", concurrency: 1, services: ["a"] }] });
  control.delay = () => 30;
  const store = vox.speech.stores.memory();
  const background = config.speech.pregenerate(Array.from({ length: 6 }, (_, index) => ({ presetId: "ava", text: `Background line ${index} to prepare.` })),
    { store, concurrency: 4 });
  await sleep(10);
  const unrelated = config.speech.stream({ presetId: "ben", text: "Another server is free.", priority: "background" }).collect();
  const [now] = await config.speech.stream({ presetId: "ava", text: "The player waits for this.", priority: "realtime" }).collect();
  assert.equal(now!.status, "completed");
  assert.equal(log.texts.indexOf("The player waits for this."), 2, "after the running request and the free server's request");
  assert.ok(now!.readyMs < 80, "served by the next free capacity");
  await unrelated;
  assert.equal((await background.done).status, "completed");
  assert.equal(log.aborted, 0, "running requests are never interrupted for priority");
  await vox.close();
  console.log(`F  realtime ready after ${now!.readyMs} ms ahead of 5 queued background requests; running request not interrupted`);
}

// G. Store reuse and isolation by voice, model, instructions and parameters; refresh and bypass.
{
  const { vox, config, log } = await context();
  const store = vox.speech.stores.memory();
  const line = "The bridge is out.";
  await config.speech.stream({ presetId: "ava", text: line, store }).collect();
  const [reused] = await config.speech.stream({ presetId: "ava", text: line, store }).collect();
  assert.equal(reused!.source, "cache");
  assert.equal(log.texts.length, 1);
  const keys = new Set([config.speech.identity({ presetId: "ava", text: line }).key, config.speech.identity({ presetId: "ben", text: line }).key,
    config.speech.identity({ presetId: "ava-calm", text: line }).key, config.speech.identity({ voiceId: "ava", parameters: { speed: 1.1 }, text: line }).key,
    config.speech.identity({ voice: { serviceId: "a", model: "m2", source: { type: "native", speaker: "Ava" } }, text: line }).key]);
  assert.equal(keys.size, 5);
  await config.speech.stream({ presetId: "ava", text: line, store, cache: "refresh" }).collect();
  await config.speech.stream({ presetId: "ava", text: line, store, cache: "bypass" }).collect();
  assert.equal(log.texts.length, 3);
  await vox.close();
  console.log("G  store reuse without a request; identities differ by voice, model, instructions and parameters; refresh and bypass");
}

// H. Equivalent requests in flight run once; one consumer leaving keeps the work; a failure cleans up.
{
  const { vox, config, log, control } = await context();
  control.delay = () => 60;
  const line = "Three listeners, one request.";
  const a = config.speech.stream({ presetId: "ava", text: line });
  const b = config.speech.stream({ presetId: "ava", text: line });
  const c = config.speech.stream({ presetId: "ava", text: line });
  await sleep(10);
  c.cancel();
  const [first, second] = [(await a.collect())[0]!, (await b.collect())[0]!];
  assert.deepEqual([first.status, second.status, log.texts.length, log.aborted], ["completed", "completed", 1, 0]);
  assert.deepEqual([first.source, second.source].sort(), ["generated", "shared"]);
  control.fail = () => true;
  const failing = await Promise.all([config.speech.stream({ presetId: "ava", text: "Fails once." }).collect(),
    config.speech.stream({ presetId: "ava", text: "Fails once." }).collect()]);
  assert.deepEqual(failing.map(([segment]) => segment!.status), ["failed", "failed"]);
  control.fail = () => false;
  assert.equal((await config.speech.stream({ presetId: "ava", text: "Fails once." }).collect())[0]!.status, "completed");
  assert.equal(log.texts.length, 3);
  assert.equal(vox.speech.stats().inFlight, 0);
  await vox.close();
  console.log("H  one request for equivalent consumers; cancelling one keeps the work; failures are not kept");
}

// K. Closing with queued and running work; abandoned loops; repeated runs; nothing left behind; no use after close.
{
  const { vox, config, control } = await context({ concurrency: 1 });
  control.delay = () => 25;
  for (let run = 0; run < 3; run++) {
    const stream = config.speech.stream({ presetId: "ava", text: sentences(5, `Run ${run}`) });
    for await (const _segment of stream) break;
    assert.equal((await stream.done).status, "cancelled");
  }
  // A store that cannot be written (here: a read-only folder) does not lose the generated audio.
  const folder = await mkdtemp(join(tmpdir(), "voxspindle-readonly-"));
  try {
    const readOnly = await vox.speech.stores.open(join(folder, "store"));
    await chmod(join(folder, "store"), 0o500);
    const [stored] = await config.speech.stream({ presetId: "ava", text: "The store cannot write this.", store: readOnly }).collect();
    assert.equal(stored!.status, "completed");
    assert.ok(stored!.bytes && stored!.storeError, "audio delivered, store failure reported");
  } finally {
    await chmod(join(folder, "store"), 0o700).catch(() => {});
    await rm(folder, { recursive: true, force: true });
  }
  const running = config.speech.batch([{ presetId: "ava", text: sentences(4, "Closing") }], { concurrency: 2 });
  await sleep(5);
  const queued = config.speech.generate({ presetId: "ava", text: "Waiting when the context closes." });
  await sleep(5);
  await vox.close();
  assert.equal((await running.done).status, "cancelled");
  await assert.rejects(queued, (error: unknown) => error instanceof FrameworkError && error.code === "CLOSED");
  await sleep(40);
  const stats = vox.speech.stats();
  assert.deepEqual([stats.active, stats.queued, stats.inFlight, stats.operations], [0, 0, 0, 0]);
  assert.throws(() => config.speech.stream({ presetId: "ava", text: "After close." }), (error: unknown) => error instanceof FrameworkError);
  console.log("K  abandoned loops, a failing store, closing with queued and running work; nothing left behind");
}
console.log("speech runtime example passed");

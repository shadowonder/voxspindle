// Headless document reader: an independent TypeScript consumer reads a document aloud, shows which part of the document
// each sound belongs to, and starts over from the edit when the document changes. It uses only the packaged Library and
// never searches the document for the spoken text: every position comes from the execution manifest.
//
//   node document-reader.ts      offline: an in-process TTS function stands in for a speech server
//
// What a reader with a screen would add: an audio player for `segment.bytes`, and highlighting of `segment.sourceRange`.
import {
  createVoxSpindle, type ProviderRegistration, type Script, type ScriptStream, type SpeechManifest, type SpeechSegment,
  type SpeechUnitState, type TtsProvider,
} from "@voxspindle/library";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Offline stand-in for a TTS server: about 40 ms per request; it counts its requests. */
let requests = 0;
const offlineTts: ProviderRegistration<TtsProvider> = {
  implementationId: "offline-tts", version: "1", validateConfig() {},
  async create({ instanceId }) {
    return {
      id: instanceId, capabilities: { operations: ["synthesize"], abort: "best-effort" },
      async test() { return { available: true, diagnostics: [] }; },
      async close() {},
      async synthesize(request, context) {
        requests++;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 40);
          context.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
        });
        const rate = 16_000, frames = Math.round(rate * (0.1 + [...request.text].length / 40));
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

const vox = await createVoxSpindle({ implementations: { tts: [offlineTts] }, speech: { concurrency: 2 } });
try {
  const config = vox.configurations.create({ name: "Document reader" });
  config.services.create({ id: "tts", name: "Offline TTS", kind: "tts", implementation: "offline-tts", model: "v1" });
  config.voices.create({ id: "narrator", name: "Narrator", serviceId: "tts", source: { type: "native", speaker: "narrator" } });
  config.voices.create({ id: "guide", name: "Guide", serviceId: "tts", source: { type: "native", speaker: "guide" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "narrator" });
  config.presets.create({ id: "guide", name: "Guide", voiceId: "guide" });
  // A transient workspace: nothing is written to disk. Characters give quoted lines their own voice.
  const workspace = vox.workspaces.transient({ configuration: config });
  const guide = await workspace.characters.create({ name: "Guide", voice: { presetId: "guide" } });

  // 1. The document on screen. A Script keeps its text and who speaks which part.
  const text = [
    "The museum opens at nine. Visitors gather in the hall, under the whale skeleton.",
    "“Welcome, everyone,” the guide says. “Please stay together.” 大家好，欢迎光临。",
    "The tour lasts an hour and ends in the garden.",
  ].join("\n");
  let document: Script = vox.scripts.create({ text, narrator: { presetId: "narrator" } });
  for (const line of ["“Welcome, everyone,”", "“Please stay together.”"]) {
    const start = text.indexOf(line); // Setting up the example document only; the reader below never searches.
    document = vox.scripts.assign(document, { start, end: start + line.length }, { characterId: guide.id }).script;
  }

  // 2. The reader. It keeps the stream it is reading and the digest of the document text it was started from.
  interface Reading { stream: ScriptStream; manifest: SpeechManifest; states: SpeechUnitState[] }
  let current: Reading | undefined;
  const highlights: { operation: string; pieces: string; spoken: string }[] = [];
  const stale: number[] = [];

  /** Starts reading `script` from `from` (a document offset): the old reading is cancelled first. */
  async function read(script: Script, from = 0): Promise<Reading> {
    current?.stream.cancel();
    const stream = workspace.scripts.stream(script, { priority: "realtime", range: { start: from, end: script.source.text.length } });
    const states: SpeechUnitState[] = [];
    // Unit states arrive as they change, in any order, whether or not the audio has been taken yet.
    stream.watch((event) => { if (event.type === "unit") states[event.unit] = event.state; });
    const manifest = await stream.manifest; // Everything that will be spoken, before any audio exists.
    for (const unit of manifest.units) states[unit.unit] ??= stream.snapshot().units[unit.unit]!.state;
    current = { stream, manifest, states };
    return current;
  }

  /** Plays the audio of one reading; each segment is shown only if it belongs to what is on screen now. */
  async function play(reading: Reading, onScreen: () => string): Promise<void> {
    for await (const segment of reading.stream) {
      if (!belongsToScreen(segment, reading, onScreen())) { stale.push(segment.unit); continue; }
      const mapping = segment.sourceRange!;
      // A unit can be made of several pieces of the document (a quotation mark is not spoken); highlight each piece.
      const pieces = mapping.ranges.map((range) => onScreen().slice(range.start, range.end)).join("");
      highlights.push({ operation: segment.operation, pieces, spoken: segment.text });
      await sleep(segment.durationSeconds! * 30); // A real reader waits for its audio player here (30× faster in this example).
    }
  }

  /** The two checks a reader makes before using a mapping: the operation it reads now, and the text it was prepared from. */
  function belongsToScreen(segment: SpeechSegment, reading: Reading, screen: string): boolean {
    return segment.operation === current?.stream.id && reading.manifest.source?.sha256 === sha256(screen) && segment.status === "completed";
  }

  // 3. Inspect before any audio: units, voices and exact document ranges.
  let screen = document.source.text;
  const first = await read(document);
  console.log(`manifest: ${first.manifest.units.length} units from ${first.manifest.results.length} plan segments`);
  for (const unit of first.manifest.units) {
    const where = unit.sourceRange!.ranges.map((range) => `${range.start}-${range.end}`).join("+");
    console.log(`  unit ${unit.unit} [${where}] ${unit.characterId ? "guide   " : "narrator"} ${unit.text}`);
  }
  assert.equal(first.manifest.source?.sha256, sha256(screen));
  const welcome = first.manifest.units.find((unit) => unit.characterId === guide.id)!;
  assert.equal(welcome.text, "Welcome, everyone,");
  assert.equal(welcome.settings.presetId, "guide");

  // 4. Read the whole document; every highlighted piece is exactly what was spoken.
  await play(first, () => screen);
  assert.equal(highlights.length, first.manifest.units.length);
  for (const highlight of highlights) assert.equal(highlight.pieces, highlight.spoken);
  assert.ok(first.states.every((state) => state === "completed"));
  const summary = await first.stream.done;
  console.log(`read ${summary.delivered} units: ${summary.status}, ${requests} requests`);

  // 5. Read again (the audio now comes from the workspace's store), and the document is edited while it is being read:
  //    stop at once and read on from the edit.
  highlights.length = 0;
  const generated = requests;
  const second = await read(document);
  const playing = play(second, () => screen);
  await sleep(60);
  const edit = document.source.text.indexOf("The tour"); // The editor knows where the user typed.
  document = vox.scripts.edit(document, { start: edit, end: edit, text: "Photographs are allowed without flash. " }).script;
  screen = document.source.text;
  const third = await read(document, edit);
  await Promise.all([playing, play(third, () => screen)]);
  const fromEdit = highlights.filter((highlight) => highlight.operation === third.stream.id);
  assert.deepEqual(fromEdit.map((highlight) => highlight.spoken), ["Photographs are allowed without flash.", "The tour lasts an hour and ends in the garden."]);
  for (const highlight of highlights) assert.equal(highlight.pieces, highlight.spoken, "no highlight from the old text on the new screen");
  // Stopped part-way: generation may well have finished (the audio was stored), but not everything was played.
  const stopped = await second.stream.done;
  assert.ok(stopped.delivered < stopped.total, "the old reading stopped part-way");
  assert.equal(requests - generated, 1, "only the new sentence was generated: the rest came from the store");
  console.log(`after the edit: ${fromEdit.length} units read from the edit (${requests - generated} generated), ` +
    `${stale.length} late units of the old reading ignored`);

  // 6. Nothing is left running or waiting.
  const stats = vox.speech.stats();
  assert.deepEqual([stats.active, stats.queued, stats.inFlight, stats.operations], [0, 0, 0, 0]);
  console.log("document reader example passed");
} finally {
  await vox.close();
}

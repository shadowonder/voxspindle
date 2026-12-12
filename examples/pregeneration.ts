// Pre-generation: an independent TypeScript consumer prepares speech for lines it knows in advance (dialogue, menus,
// a chapter), keeps it in a folder of its choice, and later plays those lines without asking the TTS service again,
// even after the application restarted. Only the packaged Library is used: no Workspace, Script or Director.
//
//   node pregeneration.ts            offline: an in-process TTS function stands in for a service
//   VOXSPINDLE_EXAMPLE_OUTPUT=folder keep the speech store there (default: a temporary folder, removed afterwards)
import { createVoxSpindle, type ProviderRegistration, type SpeechBatchItem, type TtsProvider } from "@voxspindle/library";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Offline stand-in for a TTS server that counts its requests. It refuses text containing "#". */
let requests = 0;
const offlineTts: ProviderRegistration<TtsProvider> = {
  implementationId: "offline-tts", version: "1", validateConfig() {},
  async create({ instanceId }) {
    return {
      id: instanceId, capabilities: { operations: ["synthesize"], abort: "none" },
      async test() { return { available: true, diagnostics: [] }; },
      async close() {},
      async synthesize(request) {
        requests++;
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (request.text.includes("#")) throw new Error("The service refused this text");
        const rate = 16_000, frames = Math.round(rate * (0.2 + [...request.text].length / 15));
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

const keep = process.env.VOXSPINDLE_EXAMPLE_OUTPUT;
const folder = keep ? join(keep, "speech-store") : await mkdtemp(join(tmpdir(), "voxspindle-pregeneration-"));
await mkdir(folder, { recursive: true });

/** The consumer's own project: two voices and their presets (an application would load its saved `.vox` file). */
function project(vox: Awaited<ReturnType<typeof createVoxSpindle>>) {
  const config = vox.configurations.create({ name: "Prepared speech" });
  config.services.create({ id: "tts", name: "Offline TTS", kind: "tts", implementation: "offline-tts", model: "v1" });
  config.voices.create({ id: "guard", name: "Guard", serviceId: "tts", source: { type: "native", speaker: "guard" } });
  config.voices.create({ id: "merchant", name: "Merchant", serviceId: "tts", source: { type: "native", speaker: "merchant" } });
  config.presets.create({ id: "guard", name: "Guard", voiceId: "guard" });
  config.presets.create({ id: "merchant", name: "Merchant", voiceId: "merchant", prompt: "Friendly and quick." });
  return config;
}

const lines: SpeechBatchItem[] = [
  { id: "guard-1", presetId: "guard", text: "Halt! Who goes there? State your business at the gate." },
  { id: "guard-2", presetId: "guard", text: "The city is closed after dark. Come back at dawn." },
  { id: "merchant-1", presetId: "merchant", text: "Welcome, traveller! Fresh bread, cheap rope, and maps of the hills." },
  { id: "merchant-2", presetId: "merchant", text: "欢迎光临！今天的面包刚出炉，还热着呢。" },
  { id: "broken", presetId: "merchant", text: "This line # cannot be generated." },
];

try {
  // 1. Prepare: background priority by default, so a waiting player is always served first. Progress is reported
  //    as units complete; one refused line does not stop the others.
  const vox = await createVoxSpindle({ implementations: { tts: [offlineTts] }, speech: { concurrency: 2 } });
  try {
    const config = project(vox);
    const store = await vox.speech.stores.open(folder);
    let reports = 0;
    const preparing = config.speech.pregenerate(lines, { store, concurrency: 2, onProgress: () => { reports++; } });
    for await (const item of preparing) {
      console.log(`prepared ${item.id}: ${item.status}${item.error ? ` (${item.error.message})` : ""}, ${item.units.length} unit(s)`);
      assert.equal(item.bytes, undefined, "pre-generation keeps audio in the store, not in memory");
    }
    const summary = await preparing.done;
    assert.equal(summary.status, "partial");
    assert.deepEqual(summary.results.map((result) => result.status), ["completed", "completed", "completed", "completed", "failed"]);
    assert.ok(reports > 0);
    console.log(`pre-generation: ${summary.units.generated} units generated in ${summary.elapsedMs} ms, ` +
      `${summary.audioSeconds.toFixed(1)} s of audio; ${(await store.stats()).entries} stored in ${folder}`);
    // Running it again generates nothing: every completed unit is already stored. The refused line is tried again.
    const again = await config.speech.pregenerate(lines, { store }).done;
    assert.deepEqual([again.units.cached, again.units.generated, again.units.failed], [summary.units.generated, 0, 1]);
  } finally {
    await vox.close();
  }

  // 2. Later (here: a new Library context, as after restarting the application), check and play prepared lines.
  const before = requests;
  const vox2 = await createVoxSpindle({ implementations: { tts: [offlineTts] } });
  try {
    const config = project(vox2);
    const store = await vox2.speech.stores.open(folder);
    const lookup = await config.speech.lookup({ presetId: "guard", text: lines[0]!.text, store });
    assert.equal(lookup.complete, true);
    // The same lines, read the way a real-time reader reads them: sentence by sentence, as soon as they are needed.
    for (const line of [lines[0]!, lines[3]!] as { presetId: string; text: string }[]) {
      const stream = config.speech.stream({ presetId: line.presetId, text: line.text, store, priority: "realtime" });
      for await (const segment of stream) {
        assert.equal(segment.source, "cache");
        console.log(`played "${segment.text}" from the store after ${segment.readyMs} ms`);
      }
    }
    assert.equal(requests, before, "no TTS request for prepared lines");
    // A changed voice setting is a different identity: it is generated, not taken from the store.
    config.presets.update("guard", { prompt: "Tired and bored." });
    const [changed] = await config.speech.stream({ presetId: "guard", text: "The city is closed after dark.", store }).collect();
    assert.equal(changed!.source, "generated");
    assert.equal(requests, before + 1);
    console.log("pre-generation example passed");
  } finally {
    await vox2.close();
  }
} finally {
  if (!keep) await rm(folder, { recursive: true, force: true });
}

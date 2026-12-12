// External reader: an independent TypeScript consumer speaks a long passage while it is being generated, and replaces
// it at once when the text on screen changes. Only the packaged Library is used: no Workspace, Script or Director.
//
//   node reader.ts                                    offline: an in-process TTS function stands in for a service
//   VOXSPINDLE_CONSUMER_TTS=http://127.0.0.1:8000/v1 node reader.ts
//                                                     against a local OpenAI-compatible speech server (Qwen3-TTS)
//   VOXSPINDLE_EXAMPLE_OUTPUT=folder                  also save each played segment there
import { createVoxSpindle, type ProviderRegistration, type SpeechSegment, type SpeechStream, type TtsProvider } from "@voxspindle/library";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const live = process.env.VOXSPINDLE_CONSUMER_TTS;
const output = process.env.VOXSPINDLE_EXAMPLE_OUTPUT;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Offline stand-in for a TTS server: about 0.3 s per request, WAV audio whose length follows the text. */
const offlineTts: ProviderRegistration<TtsProvider> = {
  implementationId: "offline-tts", version: "1", validateConfig() {},
  async create({ instanceId }) {
    return {
      id: instanceId, capabilities: { operations: ["synthesize"], abort: "best-effort" },
      async test() { return { available: true, diagnostics: [] }; },
      async close() {},
      async synthesize(request, context) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 300);
          context.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
        });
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

// 1. One Library context. `speech.concurrency` is a hard limit for every request this context makes; a local GPU
//    server usually runs one or two requests at a time.
const vox = await createVoxSpindle({ ...(!live && { implementations: { tts: [offlineTts] } }), speech: { concurrency: 2 } });
try {
  const config = vox.configurations.create({ name: "Reader" });
  if (live) {
    config.services.create({ id: "tts", name: "Local TTS", kind: "tts", implementation: "openai-speech", endpoint: live,
      model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", timeoutMs: 300_000 });
    const voices = await config.services.discoverVoices("tts");
    const speaker = voices.voices.find((voice) => /vivian/i.test(voice.voice))?.voice ?? voices.voices[0]?.voice;
    if (!speaker) throw new Error(`No speaker listed by ${live}: ${voices.diagnostics.join(" ")}`);
    config.voices.create({ id: "narrator", name: "Narrator", serviceId: "tts", source: { type: "native", speaker } });
  } else {
    config.services.create({ id: "tts", name: "Offline TTS", kind: "tts", implementation: "offline-tts", model: "v1" });
    config.voices.create({ id: "narrator", name: "Narrator", serviceId: "tts", source: { type: "native", speaker: "narrator" } });
  }
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "narrator" });
  // Lines the player sees again (menus, repeated dialogue) come from this store instead of the server.
  const store = vox.speech.stores.memory();
  if (output) await mkdir(output, { recursive: true });

  /** Plays one segment: here it only waits as long as the audio lasts (a real reader hands `bytes` to its audio player). */
  async function play(segment: SpeechSegment): Promise<void> {
    if (output) await writeFile(join(output, `reader-${segment.index}.${segment.format}`), segment.bytes!);
    await sleep((segment.durationSeconds ?? 0) * 1000 + segment.pause.ms);
  }

  // 2. The reader: every new passage replaces the current one. Cancelling the old stream stops its queued requests;
  //    its loop then ends, so nothing from the old passage is played after the new one starts.
  let current: SpeechStream | undefined;
  const played: { passage: string; text: string; firstAudioMs?: number }[] = [];
  function read(passage: string, text: string): Promise<void> {
    current?.cancel();
    const stream = config.speech.stream({ presetId: "narrator", text, priority: "realtime", concurrency: 2, store });
    current = stream;
    return (async () => {
      for await (const segment of stream) {
        if (segment.status !== "completed") { console.warn(`skipped "${segment.text}": ${segment.error?.message ?? segment.status}`); continue; }
        played.push({ passage, text: segment.text, ...(segment.index === 0 && { firstAudioMs: segment.readyMs }) });
        if (segment.index === 0) {
          const progress = stream.progress();
          console.log(`${passage}: first audio after ${segment.readyMs} ms (${progress.completed} of ${progress.total} segments ready)`);
        }
        await play(segment);
      }
      const summary = await stream.done;
      console.log(`${passage}: ${summary.status}, ${summary.units.generated} generated, ${summary.units.cached} from the store, ` +
        `${summary.elapsedMs} ms for ${summary.audioSeconds.toFixed(1)} s of audio`);
    })();
  }

  const chapter = [
    "The lighthouse keeper climbed the stairs one last time before the storm.",
    "Below, the harbour lights flickered like fireflies caught in a jar.",
    "She counted the ships still at sea, and there were three.",
    "Then the radio crackled, and a voice she had not heard in years said her name.",
  ].join(" ");
  const nextPage = "Morning came grey and quiet. The sea had taken the jetty, but the light was still burning. Nobody knew who had kept it lit.";
  const dialogue = "Who is there? Answer me. The storm is getting worse.";

  // 3. Read a passage: the first segment plays while the rest is generated.
  await read("chapter", chapter);
  const firstChapter = played.filter((line) => line.passage === "chapter");
  assert.equal(firstChapter.length, 4);
  assert.deepEqual(firstChapter.map((line) => line.text), chapter.match(/[^.]+\./g)!.map((sentence) => sentence.trim()));

  // 4. The player moves on while the chapter is still being read: switch to the dialogue at once.
  played.length = 0;
  const reading = read("next page", nextPage);
  await sleep(live ? 4000 : 450);
  const switched = read("dialogue", dialogue);
  await Promise.all([reading, switched]);
  const afterSwitch = played.slice(played.findIndex((line) => line.passage === "dialogue"));
  assert.ok(afterSwitch.every((line) => line.passage === "dialogue"), "nothing from the old passage after the switch");
  assert.equal(played.filter((line) => line.passage === "dialogue").length, 2, "the dialogue was read in full");

  // 5. Nothing is left running or waiting.
  const stats = vox.speech.stats();
  assert.deepEqual([stats.active, stats.queued, stats.inFlight, stats.operations], [0, 0, 0, 0]);
  console.log(`requests ${stats.totals.requests}, store hits ${stats.totals.cacheHits}, longest queue wait ${stats.totals.maxQueuedMs} ms`);
  console.log("reader example passed");
} finally {
  await vox.close();
}

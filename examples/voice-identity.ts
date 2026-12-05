// An independent TypeScript consumer builds a reference voice end to end with the packaged Library
// and a live OpenAI-style TTS server that serves Qwen3-TTS CustomVoice and Base. No Studio involved.
//
//   VOXSPINDLE_CONSUMER_TTS      endpoint (default http://127.0.0.1:8000/v1)
//   VOXSPINDLE_REFERENCE         optional reference recording (any format the Library can decode)
//   VOXSPINDLE_REFERENCE_TEXT    its exact transcript (required with VOXSPINDLE_REFERENCE)
//   VOXSPINDLE_EXAMPLE_OUTPUT    folder for the generated files (default: a temporary folder)
//
// Without VOXSPINDLE_REFERENCE the consumer makes its own reference: a built-in speaker reads a fixed sentence (so
// the transcript is exactly that sentence), then it is converted to 44.1 kHz stereo so preparation has work to do.
import { createVoxSpindle, FrameworkError, type ModelCapabilities, type VoiceDraft } from "@voxspindle/library";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const endpoint = process.env.VOXSPINDLE_CONSUMER_TTS ?? "http://127.0.0.1:8000/v1";
const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const demoText = "远方的群山之中，沉睡着一位古老的神明。";
const output = process.env.VOXSPINDLE_EXAMPLE_OUTPUT ?? await mkdtemp(join(tmpdir(), "voxspindle-voices-"));
await mkdir(join(output, "moved"), { recursive: true });
const log = (step: number, text: string) => console.log(`${String(step).padStart(2)}. ${text}`);

const vox = await createVoxSpindle();
try {
  // 1. Create a project configuration.
  const config = vox.configurations.create({ name: "Consumer voices", description: "Built without Studio" });
  config.services.create({ id: "tts", name: "Local Qwen3-TTS", kind: "tts", implementation: "openai-speech", endpoint, model: customVoice,
    timeoutMs: 900_000 });
  log(1, `created "${config.metadata.name}" (schema ${config.schemaVersion})`);

  // 2–3. Discover models and native voices, and resolve each model's capabilities.
  const discovery = await config.services.discover("tts");
  if (!discovery.reachable) throw new Error(`The TTS server is not reachable: ${discovery.diagnostics.join(" ")}`);
  const capabilities = new Map<string, ModelCapabilities>(discovery.models.map((item) => [item.model, item.capabilities]));
  for (const item of discovery.models) {
    const c = item.capabilities;
    log(2, `${item.model}: native ${c.voiceSources.native}, reference ${c.voiceSources.reference}, instructions ${c.instructions}, ` +
      `${c.voices?.length ?? 0} known speakers (${c.sources.join(" + ")})`);
  }
  const clone = capabilities.get(base);
  assert(clone?.voiceSources.reference === "supported" && clone.referenceAudio, "the server must list the Base model");
  assert.equal(capabilities.get(customVoice)?.voiceSources.native, "supported");
  log(3, `reference requirements of ${base}: ${JSON.stringify(clone.referenceAudio)}`);

  // 4. Import native Voice Identities (repeatable without duplicates).
  const imported = config.voices.import("tts", { model: customVoice });
  assert.equal(config.voices.import("tts").created.length, 0);
  log(4, `imported ${imported.created.length} native voices: ${imported.created.map((voice) => voice.name).join(", ")}`);

  // 5. Inspect and prepare reference audio.
  let source: Uint8Array | string;
  let transcript: string;
  if (process.env.VOXSPINDLE_REFERENCE) {
    source = process.env.VOXSPINDLE_REFERENCE;
    transcript = process.env.VOXSPINDLE_REFERENCE_TEXT ?? "";
    assert(transcript.trim(), "Set VOXSPINDLE_REFERENCE_TEXT to the exact transcript of the reference recording");
  } else {
    transcript = "今天的天气很好，我们一起去公园散步吧。路边的花都开了，空气里有淡淡的香味。";
    const read = await config.speech.generate({ voiceId: "serena", text: transcript, parameters: { language: "Chinese" } });
    const pcm = vox.audio.transform(await vox.audio.decode(read.bytes), { channels: 2, sampleRate: 44100 });
    source = vox.audio.encodeWav(pcm);
  }
  const info = await vox.audio.inspect(source);
  log(5, `source: ${info.format} ${info.codec ?? ""} ${info.sampleRate} Hz × ${info.channels}, ${info.durationSeconds} s (decoder: ${info.decoder})`);
  const before = await vox.audio.validate(source, clone.referenceAudio);
  const prepared = await vox.audio.prepare(source, { requirements: clone.referenceAudio, normalize: true,
    trim: { start: 0, end: Math.min(info.durationSeconds ?? 30, (clone.referenceAudio.maxSeconds ?? 30) - 0.5) } });
  assert(prepared.validation.valid, JSON.stringify(prepared.validation.issues));
  log(5, `prepared (${prepared.steps.join(" → ")}): ${prepared.info.sampleRate} Hz mono ${prepared.info.codec}, ` +
    `${prepared.info.durationSeconds} s; before: ${before.issues.map((issue) => issue.code).join(", ") || "already valid"}`);

  // 6. A demo from the unsaved reference voice. Nothing is persisted.
  const draft: VoiceDraft = { serviceId: "tts", model: base, source: { type: "reference", audio: prepared.bytes, transcript } };
  const unchanged = JSON.stringify(config.toJSON());
  const demo = await config.speech.generate({ voice: draft, text: demoText, parameters: { language: "Chinese" } });
  await vox.audio.save(demo, join(output, "draft-demo.wav"), { overwrite: true });
  assert.equal(JSON.stringify(config.toJSON()), unchanged);
  log(6, `unsaved demo: ${demo.audio?.durationSeconds} s in ${demo.elapsedMs} ms; configuration unchanged`);

  // 7. A persistent reference Voice Identity: the audio is imported with it, atomically.
  const narrator = config.voices.create({ name: "Narrator", serviceId: "tts", model: base, attributes: { gender: "female" },
    source: { type: "reference", audio: prepared.bytes, transcript, audioName: "narrator.wav" } });
  log(7, `voice "${narrator.id}" with asset ${config.assets.list()[0]!.id} (${config.assets.list()[0]!.bytes} bytes)`);

  // 8. A Voice Preset (and an automatic one for a native speaker).
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: narrator.id, parameters: { language: "Chinese" } });
  const automatic = config.presets.generate({ serviceId: "tts" });
  log(8, `presets: narrator, ${automatic.id} (${automatic.attributes.delivery ?? "plain"})`);

  // 9–10. Save with the embedded audio, close, reopen.
  const file = join(output, "voices.vox");
  await config.save(file, { overwrite: true });
  config.close();
  const reopened = await vox.configurations.open(file);
  const facts = await vox.configurations.inspect(file);
  log(9, `saved ${file}: ${facts.counts.voices} voices, ${facts.counts.assets} asset(s), ${facts.assetBytes} bytes of audio`);
  log(10, `reopened; assets verified: ${reopened.assets.verify().every((item) => item.ok)}`);

  // 11. Speech from the saved preset.
  const spoken = await reopened.speech.generate({ presetId: "narrator", text: demoText });
  await vox.audio.save(spoken, join(output, "saved-preset.wav"), { overwrite: true });
  log(11, `saved preset: ${spoken.audio?.durationSeconds} s, ${spoken.settings.source} voice`);
  reopened.close();

  // 12. Copy the file elsewhere; no original recording is involved any more.
  const moved = join(output, "moved", "voices.vox");
  await copyFile(file, moved);
  await rm(file);
  const portable = await vox.configurations.open(moved);
  const copied = await portable.speech.generate({ presetId: "narrator", text: "换了一个地方，声音还在。" });
  await vox.audio.save(copied, join(output, "moved-preset.wav"), { overwrite: true });
  log(12, `copied project spoke: ${copied.audio?.durationSeconds} s`);

  // 13. Native speaker presets keep working.
  const native = await portable.speech.generate({ presetId: automatic.id, text: demoText });
  await vox.audio.save(native, join(output, "native-preset.wav"), { overwrite: true });
  log(13, `native preset ${automatic.id}: ${native.audio?.durationSeconds} s, speaker ${native.settings.voice}`);

  // 14. Unsupported capabilities and invalid input are refused with reasons, before any request.
  const refusals: string[] = [];
  const expect = async (code: string, work: () => unknown) => {
    try { await work(); } catch (error) {
      if (error instanceof FrameworkError && error.code === code) { refusals.push(`${code}: ${error.message}`); return; }
      throw error;
    }
    throw new Error(`expected ${code}`);
  };
  await expect("CAPABILITY", () => portable.voices.create({ name: "x", serviceId: "tts", model: customVoice, source: draft.source as never }));
  await expect("CAPABILITY", () => portable.speech.generate({ voiceId: narrator.id, text: "x", prompt: "用愤怒的语气说话。" }));
  await expect("VALIDATION", () => portable.speech.generate({ voice: { ...draft, source: { type: "reference", audio: prepared.bytes, transcript: "" } }, text: "x" }));
  await expect("VALIDATION", () => portable.speech.generate({ voice: { ...draft, source: { type: "reference", audio: new Uint8Array(64), transcript } }, text: "x" }));
  await expect("CONFLICT", () => portable.voices.delete(narrator.id));
  const readiness = portable.speech.check({ voice: { serviceId: "tts", model: base, source: { type: "native", speaker: "Vivian" } } });
  assert.equal(readiness.ready, false);
  refusals.push(`readiness: ${readiness.issues.map((issue) => `${issue.code} (${issue.kind})`).join(", ")}`);
  log(14, `refused as expected:\n    ${refusals.join("\n    ")}`);
} finally {
  assert.equal((await vox.close()).released, true);
}
console.log(`Voice identity example complete. Audio and project files: ${output}`);

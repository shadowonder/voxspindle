// Live M4 integration: discovery, native identities, reference voice preparation, unsaved demo, persistent reference
// identity, portable project file and speech from it. Run with `pnpm test:live`. Requires the Human-managed local
// Qwen3-TTS server with the CustomVoice and Base models; anything unavailable is reported as SKIPPED, never as a pass.
//
// Reference fixture: speech synthesized by the CustomVoice model from a fixed sentence, so its transcript is the
// exact input text (no personal recording is used). It is converted to 44.1 kHz stereo MP3 when FFmpeg exists, so
// the full preparation path (decode, mixdown, resample, normalize, PCM16 WAV) runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createVoxSpindle } from "../../dist/index.js";

const endpoint = process.env.VOXSPINDLE_LIVE_TTS_ENDPOINT ?? "http://127.0.0.1:8000/v1";
const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(process.env.VOXSPINDLE_LIVE_OUTPUT ?? join(root, "workspace/m4-live"), "voices");
const transcript = "今天的天气很好，我们一起去公园散步吧。路边的花都开了，空气里有淡淡的香味。";
const demoText = "远方的群山之中，沉睡着一位古老的神明。没有人知道，他究竟何时会再次苏醒。";
const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(existsSync);

async function blocker() {
  try {
    const response = await fetch(`${endpoint}/models`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return `GET ${endpoint}/models answered HTTP ${response.status}`;
    const ids = ((await response.json()).data ?? []).map((item) => item.id);
    const missing = [customVoice, base].filter((id) => !ids.includes(id));
    return missing.length ? `the server does not list ${missing.join(" and ")}` : undefined;
  } catch (cause) { return `${endpoint} is unreachable (${cause.cause?.code ?? cause.message})`; }
}
const unavailable = await blocker();

test("live M4: discovery, native identities, reference preparation, unsaved demo, portable reference voice",
  { skip: unavailable ? `SKIPPED — ${unavailable}` : false, timeout: 3_600_000 }, async () => {
    await rm(output, { recursive: true, force: true });
    await mkdir(join(output, "elsewhere"), { recursive: true });
    const results = { endpoint, startedAt: new Date().toISOString(), ffmpeg: ffmpeg ?? null, steps: [], samples: [] };
    const step = (name, detail = {}) => { results.steps.push({ step: name, ...detail }); console.log(`  ${name}`); };
    results.health = await fetch(new URL("/health", endpoint)).then((response) => response.json()).catch(() => null);
    const vox = await createVoxSpindle();
    const save = async (label, audio) => {
      const path = join(output, `${label}.wav`);
      await vox.audio.save(audio, path);
      results.samples.push({ label, path, durationSeconds: audio.audio?.durationSeconds, generationMs: audio.elapsedMs, settings: { ...audio.settings,
        ...(audio.settings.reference && { reference: { ...audio.settings.reference } }) } });
      console.log(`    ${label}: ${audio.audio?.durationSeconds}s in ${audio.elapsedMs} ms`);
      return path;
    };
    try {
      const config = vox.configurations.create({ name: "M4 live voices", description: "Live acceptance" });
      config.services.create({ id: "local-tts", name: "Local Qwen3-TTS", kind: "tts", implementation: "openai-speech", endpoint,
        model: customVoice, timeoutMs: 900_000 });
      const discovery = await config.services.discover("local-tts");
      assert.equal(discovery.reachable, true, discovery.diagnostics.join(" "));
      const byModel = Object.fromEntries(discovery.models.map((item) => [item.model, item.capabilities]));
      assert.deepEqual(byModel[customVoice].voiceSources, { native: "supported", reference: "unsupported" });
      assert.deepEqual(byModel[base].voiceSources, { native: "unsupported", reference: "supported" });
      step("discovery", { models: discovery.models.map((item) => ({ model: item.model, listed: item.listed, sources: item.capabilities.sources,
        voiceSources: item.capabilities.voiceSources, instructions: item.capabilities.instructions })) });
      const imported = config.voices.import("local-tts");
      assert.equal(imported.created.length, 9);
      assert.equal(config.voices.import("local-tts").created.length, 0, "no duplicates");
      step("native speakers imported", { voices: imported.created.map((voice) => voice.id) });

      // The reference fixture: synthesized speech with a known transcript, saved as a source file.
      const source = await config.speech.generate({ voiceId: "serena", text: transcript, parameters: { language: "Chinese" } });
      const sourceWav = await save("reference-source-customvoice", source);
      let sourcePath = sourceWav;
      if (ffmpeg) {
        sourcePath = join(output, "reference-source.mp3");
        execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-i", sourceWav, "-ar", "44100", "-ac", "2", "-c:a", "libmp3lame", "-b:a", "160k", sourcePath]);
      }
      const inspected = await vox.audio.inspect(sourcePath);
      step("source inspected", { info: inspected });
      const requirements = config.services.capabilities("local-tts", { model: base }).referenceAudio;
      const duration = inspected.durationSeconds;
      const prepared = await vox.audio.prepare(sourcePath, { requirements, trim: { start: 0, end: Math.min(duration, 29) }, normalize: true });
      assert.equal(prepared.validation.valid, true, JSON.stringify(prepared.validation.issues));
      await writeFile(join(output, "reference-prepared.wav"), prepared.bytes);
      step("reference prepared", { steps: prepared.steps, info: prepared.info, source: prepared.source });
      const waveform = await vox.audio.waveform(prepared.bytes, { points: 64 });
      assert.equal(waveform.max.length, 64);

      // Scenario C: unsaved demo, nothing persisted.
      const before = JSON.stringify(config.toJSON());
      const draft = { serviceId: "local-tts", model: base, source: { type: "reference", audio: prepared.bytes, transcript } };
      assert.equal(config.speech.check({ voice: draft }).ready, true);
      await save("draft-demo", await config.speech.generate({ voice: draft, text: demoText, parameters: { language: "Chinese" } }));
      assert.equal(JSON.stringify(config.toJSON()), before);
      assert.equal(config.assets.list().length, 0);
      step("unsaved demo generated; configuration unchanged");

      // Persistent reference identity and preset; save, close, reopen.
      const voice = config.voices.create({ name: "Park narrator", serviceId: "local-tts", model: base,
        source: { type: "reference", audio: prepared.bytes, transcript, audioName: "reference-prepared.wav" }, attributes: { gender: "female" } });
      config.presets.create({ id: "park-narrator-zh", name: "Park narrator (Chinese)", voiceId: voice.id, parameters: { language: "Chinese" } });
      config.presets.generate({ voiceId: "dylan" });
      const file = join(output, "m4-voices.vox");
      await config.save(file);
      config.close();
      const reopened = await vox.configurations.open(file);
      assert.equal(reopened.assets.list().length, 1);
      await save("reference-preset", await reopened.speech.generate({ presetId: "park-narrator-zh", text: demoText }));
      reopened.close();
      step("saved, closed, reopened and spoken from the reference preset", { file });

      // Portable: copy the file elsewhere and remove every source recording before speaking from the copy.
      const copied = join(output, "elsewhere", "m4-voices-copy.vox");
      await copyFile(file, copied);
      for (const path of [sourceWav, sourcePath, join(output, "reference-prepared.wav")]) await rm(path, { force: true });
      const portable = await vox.configurations.open(copied);
      await save("copied-reference", await portable.speech.generate({ presetId: "park-narrator-zh", text: "复制以后，声音还在。" }));
      const native = portable.presets.list().find((preset) => preset.voiceId === "dylan");
      await save("native-preset", await portable.speech.generate({ presetId: native.id, text: demoText }));
      step("copied project spoke without any source recording; native preset still works");

      // Unsupported capabilities and invalid inputs are refused before any request.
      assert.throws(() => portable.voices.create({ name: "x", serviceId: "local-tts", source: { type: "reference", audio: prepared.bytes, transcript } }),
        { code: "CAPABILITY" });
      assert.throws(() => portable.voices.create({ name: "x", serviceId: "local-tts", model: base, source: { type: "native", speaker: "Vivian" } }),
        { code: "CAPABILITY" });
      await assert.rejects(portable.speech.generate({ voiceId: voice.id, text: "x", prompt: "用愤怒的语气说话。" }), { code: "CAPABILITY" });
      await assert.rejects(portable.speech.generate({ voice: { ...draft, source: { ...draft.source, audio: (await readFile(copied)).subarray(0, 10) } }, text: "x" }),
        { code: "VALIDATION" });
      step("unsupported capabilities and invalid inputs refused locally");
    } finally {
      await vox.close();
      results.finishedAt = new Date().toISOString();
      await writeFile(join(output, "results.json"), `${JSON.stringify(results, null, 2)}\n`).catch(() => {});
    }
  });

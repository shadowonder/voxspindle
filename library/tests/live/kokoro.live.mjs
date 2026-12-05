// Live provider integration with the Human-managed official MLX Audio server running Kokoro (Service B). Run alone
// with `pnpm test:live:kokoro`. Steps follow the M4 extension acceptance list: identification, explicit selection,
// model and voice discovery, import, identities and presets, English and Mandarin speech, speed, refusal of reference
// voices, refusal of a model the server has not loaded, save and reopen. Speech subtests report their own outcome: a
// failed generation is a failure, never a pass.
// The server is never asked to load a model: only the model it lists is used, and the listing is compared after.
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createVoxSpindle } from "../../dist/index.js";

const endpoint = process.env.VOXSPINDLE_LIVE_MLX_AUDIO ?? "http://127.0.0.1:8001/v1";
const kokoro = "mlx-community/Kokoro-82M-bf16";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(process.env.VOXSPINDLE_LIVE_OUTPUT ?? join(root, "workspace/m4-live"), "kokoro");
const english = "The weather is lovely today; let us take a walk in the park.";
const mandarin = "今天的天气很好，我们一起去公园散步吧。";

async function loaded() {
  const response = await fetch(`${endpoint}/models`, { signal: AbortSignal.timeout(3000) });
  return ((await response.json()).data ?? []).map((item) => item.id);
}
async function blocker() {
  try {
    const ids = await loaded();
    return ids.includes(kokoro) ? undefined : `the server does not list ${kokoro} (loaded: ${ids.join(", ") || "none"})`;
  } catch (cause) { return `${endpoint} is unreachable (${cause.cause?.code ?? cause.message})`; }
}
const unavailable = await blocker();

test("live mlx-audio (Kokoro): identification, discovery, import, presets, speech, speed, refusals, save and reopen",
  { skip: unavailable ? `SKIPPED — ${unavailable}` : false, timeout: 1_800_000 }, async (t) => {
    await rm(output, { recursive: true, force: true });
    await mkdir(output, { recursive: true });
    const results = { endpoint, startedAt: new Date().toISOString(), steps: [], samples: [], failures: [] };
    const step = (name, detail = {}) => { results.steps.push({ step: name, ...detail }); console.log(`  ${name}`); };
    const before = await loaded();
    const vox = await createVoxSpindle();
    const config = vox.configurations.create({ name: "Kokoro live" });
    const speak = (name, run) => t.test(name, async () => {
      try {
        const audio = await run();
        const file = join(output, `${name}.wav`);
        await vox.audio.save(audio, file, { overwrite: true });
        results.samples.push({ name, file, seconds: audio.audio?.durationSeconds, sampleRate: audio.audio?.sampleRate, elapsedMs: audio.elapsedMs });
        console.log(`    ${name}: ${audio.audio?.durationSeconds} s, ${audio.audio?.sampleRate} Hz in ${audio.elapsedMs} ms`);
        return audio;
      } catch (error) {
        results.failures.push({ name, code: error.code, message: error.message });
        throw error;
      }
    });
    try {
      // 1. Identification from read-only metadata.
      const detected = await vox.services.detect({ endpoint });
      assert.deepEqual([detected.status, detected.recommended], ["recognized", "mlx-audio"]);
      step("1 identification", { status: detected.status, recommended: detected.recommended, candidates: detected.candidates });
      // 2. Explicit selection.
      config.services.create({ id: "kokoro", name: "Kokoro", kind: "tts", implementation: "mlx-audio", endpoint, model: kokoro, timeoutMs: 600_000 });
      assert.equal(config.validate().valid, true);
      step("2 explicit selection");
      // 3. Remote model discovery.
      const discovery = await config.services.discover("kokoro");
      assert.deepEqual(discovery.models.map((item) => [item.model, item.listed, item.capabilities.profile]), [[kokoro, true, "kokoro-82m"]]);
      step("3 model discovery", { models: discovery.models.map((item) => item.model) });
      // 4. Remote voice discovery.
      const voices = await config.services.discoverVoices("kokoro");
      assert.equal(voices.source, "remote");
      assert(["af_heart", "am_adam", "bf_emma", "zf_xiaoxiao", "zm_yunjian", "zm_yunxi"].every((id) => voices.voices.some((item) => item.voice === id)));
      step("4 voice discovery", { count: voices.voices.length, voices: voices.voices.map((item) => item.voice) });
      // 4b. The same server as a service without a default model: discovery and voice discovery name the model, and
      // readiness with that evidence refuses a stale Qwen model and a speaker Kokoro does not list (acceptance 2026-12-03-013).
      config.services.create({ id: "nodefault", name: "No default", kind: "tts", implementation: "mlx-audio", endpoint });
      const bare = await config.services.discover("nodefault");
      assert.deepEqual(bare.models.map((item) => [item.model, item.listed, item.isDefault]), [[kokoro, true, false]]);
      const bareVoices = await config.services.discoverVoices("nodefault", { model: kokoro });
      assert.deepEqual([bareVoices.source, bareVoices.voices.length], ["remote", voices.voices.length]);
      const evidence = { services: [bare], voices: [bareVoices] };
      const codes = (model, speaker) => config.speech.check({ voice: { serviceId: "nodefault", model, source: { type: "native", speaker } } },
        { evidence }).issues.map((issue) => issue.code);
      assert.deepEqual([codes("Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", "Sohee"), codes(kokoro, "Sohee"), codes(kokoro, "af_heart")],
        [["model.unlisted"], ["speaker.unlisted"], []]);
      config.services.delete("nodefault");
      step("4b no default model: discovery and voices by model; stale model and speaker refused by evidence", { voices: bareVoices.voices.length });
      // 5–6. Import selected voices, identities and presets.
      const imported = config.voices.import("kokoro", { voices: voices.voices, speakers: ["af_heart", "am_adam", "zf_xiaoxiao", "zm_yunxi"] });
      assert.equal(imported.created.length, 4);
      const id = (speaker) => imported.created.find((item) => item.source.speaker === speaker).id;
      config.presets.create({ id: "heart-en", name: "Heart", voiceId: id("af_heart"), parameters: { language: "English" } });
      config.presets.create({ id: "heart-fast", name: "Heart fast", voiceId: id("af_heart"), parameters: { language: "English", speed: 1.5 } });
      config.presets.create({ id: "xiaoxiao-zh", name: "Xiaoxiao", voiceId: id("zf_xiaoxiao"), parameters: { language: "Chinese" } });
      config.presets.create({ id: "yunxi-zh", name: "Yunxi", voiceId: id("zm_yunxi") });
      assert(["heart-en", "heart-fast", "xiaoxiao-zh", "yunxi-zh"].every((presetId) => config.speech.check({ presetId }).ready));
      step("5–6 import, identities and presets", { identities: imported.created.map((item) => item.id) });
      // 10. Reference voices are refused before any request (no speech request is sent).
      const draft = { serviceId: "kokoro", source: { type: "reference", audio: new Uint8Array(64), transcript: "x" } };
      assert.deepEqual(config.speech.check({ voice: draft }).issues.map((issue) => issue.code), ["voice.reference.unsupported"]);
      await assert.rejects(config.speech.generate({ voice: draft, text: english }), { code: "CAPABILITY" });
      step("10 reference voice refused");
      // 12. A model the server does not list is refused after one read-only listing; no speech request is sent, so
      // the server is not asked to load it (loadedAfter is compared with loadedBefore below).
      const unlisted = "voxspindle/not-a-loaded-model";
      await assert.rejects(config.speech.generate({ voice: { serviceId: "kokoro", model: unlisted, source: { type: "native", speaker: "af_heart" } },
        text: english }), (error) => error.code === "DEPENDENCY" && /is not loaded/.test(error.message));
      step("12 unloaded model refused without a speech request");
      // 11. Save and reopen.
      const path = join(output, "kokoro.vox");
      await config.save(path, { overwrite: true });
      const reopenedContext = await createVoxSpindle();
      const reopened = await reopenedContext.configurations.open(path);
      assert.equal(JSON.stringify(reopened.toJSON()), JSON.stringify(config.toJSON()));
      step("11 save and reopen", { path });

      // 7–9. Speech (each its own outcome).
      const plain = await speak("7-english", () => config.speech.generate({ presetId: "heart-en", text: english })).then(() => true, () => false);
      await speak("8-mandarin-xiaoxiao", () => config.speech.generate({ presetId: "xiaoxiao-zh", text: mandarin })).catch(() => {});
      await speak("8-mandarin-yunxi-prefix", () => config.speech.generate({ presetId: "yunxi-zh", text: mandarin })).catch(() => {});
      await t.test("9-speed", { skip: plain ? false : "English speech failed; the speed comparison cannot run" }, async () => {
        const fast = await config.speech.generate({ presetId: "heart-fast", text: english });
        const normal = results.samples.find((item) => item.name === "7-english").seconds;
        await vox.audio.save(fast, join(output, "9-speed-1.5.wav"), { overwrite: true });
        results.samples.push({ name: "9-speed-1.5", seconds: fast.audio?.durationSeconds });
        assert(fast.audio.durationSeconds < normal * 0.85, `speed 1.5 gave ${fast.audio.durationSeconds} s versus ${normal} s`);
      });
      await speak("11-reopened-english", () => reopened.speech.generate({ presetId: "heart-en", text: english })).catch(() => {});
      await reopenedContext.close();
    } finally {
      await vox.close();
      results.loadedBefore = before;
      results.loadedAfter = await loaded().catch(() => null);
      results.finishedAt = new Date().toISOString();
      await writeFile(join(output, "results.json"), JSON.stringify(results, null, 2));
    }
    assert.deepEqual(results.loadedAfter, before, "no additional model was loaded into the server");
  });

// Live provider integration with the Human-managed Qwen3-TTS MLX server (Service A). Run alone with
// `pnpm test:live:qwen`. Covers detection, explicit qwen-mlx services, native and reference speech, an unsaved draft
// preview, and existing openai-speech projects (M2 and M4 files, opened from copies) through the legacy path.
// Anything unavailable is reported as SKIPPED, never as a pass.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createVoxSpindle } from "../../dist/index.js";

const endpoint = process.env.VOXSPINDLE_LIVE_TTS_ENDPOINT ?? "http://127.0.0.1:8000/v1";
const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(process.env.VOXSPINDLE_LIVE_OUTPUT ?? join(root, "workspace/m4-live"), "qwen-mlx");
// Earlier milestones' live projects (openai-speech services), used only through copies.
const legacyFiles = [join(root, "workspace/m2-live-samples/studio/studio-m2-smoke.vox"), join(root, "workspace/m4-followup-live/voices/m4-voices.vox")];
const referenceText = "今天的天气很好，我们一起去公园散步吧。路边的花都开了，空气里有淡淡的香味。";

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

test("live qwen-mlx: detection, explicit provider, native and reference speech, draft preview, legacy projects",
  { skip: unavailable ? `SKIPPED — ${unavailable}` : false, timeout: 3_600_000 }, async () => {
    await rm(output, { recursive: true, force: true });
    await mkdir(output, { recursive: true });
    const results = { endpoint, startedAt: new Date().toISOString(), steps: [], samples: [] };
    const step = (name, detail = {}) => { results.steps.push({ step: name, ...detail }); console.log(`  ${name}`); };
    const vox = await createVoxSpindle();
    const keep = async (label, audio) => {
      const file = join(output, `${label}.wav`);
      await vox.audio.save(audio, file, { overwrite: true });
      results.samples.push({ label, file, seconds: audio.audio?.durationSeconds, sampleRate: audio.audio?.sampleRate, elapsedMs: audio.elapsedMs });
      console.log(`    ${label}: ${audio.audio?.durationSeconds} s in ${audio.elapsedMs} ms`);
    };
    try {
      const detected = await vox.services.detect({ endpoint });
      assert.deepEqual([detected.status, detected.recommended], ["recognized", "qwen-mlx"]);
      step("detection", { status: detected.status, recommended: detected.recommended, candidates: detected.candidates });

      const config = vox.configurations.create({ name: "Qwen MLX live" });
      config.services.create({ id: "qwen", name: "Qwen", kind: "tts", implementation: "qwen-mlx", endpoint, model: customVoice, timeoutMs: 900_000 });
      const discovery = await config.services.discover("qwen");
      assert.deepEqual(discovery.models.map((item) => [item.model, item.listed]).sort(), [[base, true], [customVoice, true]]);
      const voices = await config.services.discoverVoices("qwen");
      assert.deepEqual([voices.source, voices.voices.length], ["profile", 9]);
      step("discovery", { models: discovery.models.map((item) => item.model), voices: voices.voices.map((item) => item.voice) });

      config.voices.import("qwen", { speakers: ["Vivian", "Ryan"] });
      config.presets.create({ id: "vivian-zh", name: "Vivian", voiceId: "vivian", prompt: "语气温柔。", parameters: { language: "Chinese" } });
      config.presets.create({ id: "ryan-en", name: "Ryan", voiceId: "ryan", parameters: { language: "English" } });
      const native = await config.speech.generate({ presetId: "vivian-zh", text: referenceText });
      await keep("native-vivian-zh", native);
      await keep("native-ryan-en", await config.speech.generate({ presetId: "ryan-en", text: "The weather is lovely today." }));
      step("native speech");

      // A reference voice from the CustomVoice sample (its transcript is the input text), prepared for Base.
      const requirements = config.services.capabilities("qwen", { model: base }).referenceAudio;
      const prepared = await vox.audio.prepare(native.bytes, { requirements, normalize: true });
      assert.equal(prepared.validation.valid, true, JSON.stringify(prepared.validation.issues));
      const draft = { serviceId: "qwen", model: base, source: { type: "reference", audio: prepared.bytes, transcript: referenceText } };
      assert.equal(config.speech.check({ voice: draft }).ready, true);
      await keep("draft-preview", await config.speech.generate({ voice: draft, text: "远方的群山之中，沉睡着一位古老的神明。" }));
      assert.equal(config.voices.list().length, 2, "a draft preview never changes the configuration");
      const clone = config.voices.create({ name: "Clone", serviceId: "qwen", model: base, source: draft.source });
      config.presets.create({ id: "clone", name: "Clone", voiceId: clone.id, parameters: { language: "Chinese" } });
      await keep("reference-clone", await config.speech.generate({ presetId: "clone", text: "没有人知道，他究竟何时会再次苏醒。" }));
      step("reference speech and draft preview");

      // Existing openai-speech projects open from copies and still speak; detection only advises qwen-mlx.
      for (const source of legacyFiles.filter(existsSync)) {
        const copy = join(output, `legacy-${source.split("/").pop()}`);
        await copyFile(source, copy);
        const legacy = await vox.configurations.open(copy);
        const service = legacy.services.list().find((item) => item.kind === "tts");
        const advice = await legacy.services.detect(service.id);
        const preset = legacy.presets.list().find((item) => legacy.speech.check({ presetId: item.id }).ready);
        assert(preset, `${source}: no ready preset`);
        await keep(`legacy-${preset.id}`, await legacy.speech.generate({ presetId: preset.id, text: "旧项目依然可以正常生成语音。" }));
        step("legacy project", { file: source, schemaVersion: legacy.schemaVersion, migratedFrom: legacy.migratedFrom ?? null,
          implementation: service.implementation, configured: advice.configured, recommended: advice.recommended, preset: preset.id,
          dirty: legacy.dirty });
        await legacy.close();
      }
    } finally {
      await vox.close();
      results.finishedAt = new Date().toISOString();
      await writeFile(join(output, "results.json"), JSON.stringify(results, null, 2));
    }
  });

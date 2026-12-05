// Live M3 TTS integration: automatic presets, persistence and model isolation. Run with `pnpm test:live`.
// Requires the Human-managed TTS server; an unreachable service is reported as SKIPPED, never as a pass.
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createVoxSpindle } from "../../dist/index.js";
import { refusedEndpoint } from "../fixtures/fake-speech-server.mjs";

const endpoint = process.env.VOXSPINDLE_LIVE_TTS_ENDPOINT ?? "http://localhost:8000/v1";
const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(process.env.VOXSPINDLE_LIVE_OUTPUT ?? join(root, "workspace/m4-live"), "auto-presets");
const text = "你为什么现在才回来？我已经等了你很久了。";

async function reachable() {
  try {
    const response = await fetch(`${endpoint}/models`, { signal: AbortSignal.timeout(3000) });
    return response.ok ? undefined : `GET ${endpoint}/models answered HTTP ${response.status}`;
  } catch (cause) { return `${endpoint} is unreachable (${cause.cause?.code ?? cause.message})`; }
}
const blocker = await reachable();

test("live TTS: ten automatic presets, save and reopen without duplicates, real audio, Director and LLM isolation",
  { skip: blocker ? `SKIPPED — live TTS unavailable: ${blocker}` : false, timeout: 3_600_000 }, async () => {
    await rm(output, { recursive: true, force: true });
    await mkdir(output, { recursive: true });
    const results = { endpoint, startedAt: new Date().toISOString(), health: undefined, presets: [], samples: [], checks: [] };
    results.health = await fetch(new URL("/health", endpoint)).then((response) => response.json()).catch(() => null);
    const vox = await createVoxSpindle();
    try {
      const config = vox.configurations.create({ name: "M3 automatic presets", description: "Live acceptance" });
      config.services.create({ id: "local-tts", name: "Local Qwen3-TTS", kind: "tts", implementation: "openai-speech", endpoint, model,
        timeoutMs: 900_000, parameters: { maxInputCharacters: 1000 } });
      const probe = await config.services.test("local-tts");
      assert.equal(probe.available, true, probe.diagnostics.join(" "));
      assert((await config.services.models("local-tts")).includes(model));
      const created = Array.from({ length: 10 }, () => config.presets.generate());
      const effective = (preset) => JSON.stringify(config.speech.resolve({ presetId: preset.id }));
      assert.equal(new Set(created.map(effective)).size, 10);
      results.presets = created;

      const file = join(output, "auto-presets.vox");
      await config.save(file);
      const reopened = await vox.configurations.open(file);
      assert.deepEqual(reopened.toJSON(), config.toJSON());
      const eleventh = reopened.presets.generate();
      const synthesis = (preset) => { const settings = reopened.speech.resolve({ presetId: preset.id });
        return JSON.stringify([settings.voice.toLowerCase(), settings.instructions]); };
      assert(!created.some((preset) => synthesis(preset) === synthesis(eleventh)));
      assert.equal(reopened.voices.list().length, 9, "delivery styles are not separate voices");
      results.checks.push({ check: "reopen and generate again", eleventh });

      // Representative real audio from generated presets: different voices, and one voice with two instructions.
      const representative = [created[0], created[1], created[2], created[5], created[9]];
      for (const preset of representative) {
        const audio = await reopened.speech.generate({ presetId: preset.id, text });
        assert.equal(audio.format, "wav");
        assert(audio.audio.durationSeconds > 0.3);
        const path = join(output, `${preset.id}.wav`);
        await vox.audio.save(audio, path);
        results.samples.push({ preset: preset.id, name: preset.name, voice: audio.settings.voice, prompt: preset.prompt, parameters: preset.parameters,
          path, ...audio.audio, generationMs: audio.elapsedMs });
        console.log(`  ${preset.id}: ${audio.audio.durationSeconds}s in ${audio.elapsedMs} ms`);
      }

      // Model service isolation on the real TTS service.
      const isolation = vox.configurations.load(reopened.toJSON());
      const isolated = async (label) => {
        const audio = await isolation.speech.generate({ presetId: created[0].id, text: "测试。" });
        assert.equal(audio.format, "wav");
        results.checks.push({ check: `direct speech: ${label}`, durationSeconds: audio.audio.durationSeconds, elapsedMs: audio.elapsedMs });
      };
      await isolated("no LLM service, Director disabled");
      isolation.services.create({ id: "llm", name: "Unavailable LLM", kind: "llm", implementation: "openai-chat",
        endpoint: await refusedEndpoint(), model: "qwen3:8b" });
      isolation.director.update({ enabled: true, serviceId: "llm" });
      isolation.modules.set("speechDirection", { implementation: "llm-speech-direction" });
      assert.equal(isolation.validate().valid, false, "Director is incomplete");
      await isolated("unavailable LLM configured, Director enabled but incomplete");
      isolation.director.update({ enabled: false });
      await isolated("unavailable LLM configured, Director disabled");
    } finally {
      await vox.close();
      results.finishedAt = new Date().toISOString();
      await writeFile(join(output, "results.json"), `${JSON.stringify(results, null, 2)}\n`).catch(() => {});
    }
  });

// Cross-provider acceptance through the public SDK: one portable project, several provider APIs, one unavailable
// service, save and reopen without Studio. Plus the smallest possible custom provider.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { referenceWav } from "./fixtures/audio.mjs";
import { refusedEndpoint, startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";
import { qwenMlxOpenApi } from "./fixtures/openapi.mjs";
import { startCosyVoice, startElevenLabs, startMlxAudio } from "./fixtures/provider-servers.mjs";

const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const kokoro = "mlx-community/Kokoro-82M-bf16";

test("one portable project speaks through four provider APIs; each preset keeps its own service, voice and parameters", async (t) => {
  const qwen = await startFakeSpeechServer({ model: customVoice, models: [customVoice, base], openapi: qwenMlxOpenApi });
  const mlx = await startMlxAudio();
  const cosy = await startCosyVoice({ sampleRate: 24000 });
  const eleven = await startElevenLabs({ key: "eleven-secret" });
  const folder = await mkdtemp(join(tmpdir(), "voxspindle-cross-"));
  t.after(async () => { await Promise.all([qwen.close(), mlx.close(), cosy.close(), eleven.close()]); await rm(folder, { recursive: true, force: true }); });
  const path = join(folder, "cast.vox");

  const vox = await createVoxSpindle();
  const config = vox.configurations.create({ name: "Cast" });
  // Each service is selected explicitly after detection recommended it; detection itself changed nothing.
  for (const [id, endpoint, model] of [["qwen", qwen.endpoint, customVoice], ["kokoro", mlx.endpoint, kokoro], ["cosy", cosy.endpoint, "CosyVoice-300M-SFT"]]) {
    const detected = await vox.services.detect({ endpoint });
    config.services.create({ id, name: id, kind: "tts", implementation: detected.recommended, endpoint, model,
      ...(id === "cosy" && { parameters: { voices: ["中文女"] } }) });
  }
  config.credentials.set("eleven", "eleven-secret");
  config.services.create({ id: "eleven", name: "ElevenLabs", kind: "tts", implementation: "elevenlabs", endpoint: eleven.endpoint,
    model: "eleven_flash_v2_5", authentication: { mode: "header", header: "xi-api-key", credentialRef: "stored:eleven" } });
  config.services.create({ id: "down", name: "Down", kind: "tts", implementation: "mlx-audio", endpoint: await refusedEndpoint(), model: kokoro });
  assert.deepEqual(config.services.list().map((item) => item.implementation), ["qwen-mlx", "mlx-audio", "cosyvoice", "elevenlabs", "mlx-audio"]);

  config.voices.create({ id: "vivian", name: "Vivian", serviceId: "qwen", source: { type: "native", speaker: "Vivian" } });
  config.voices.create({ id: "clone", name: "Clone", serviceId: "qwen", model: base, source: { type: "reference", audio: referenceWav(4), transcript: "参考。" } });
  config.voices.import("kokoro", { voices: (await config.services.discoverVoices("kokoro")).voices, speakers: ["zf_xiaoxiao"] });
  config.voices.import("cosy");
  config.voices.import("eleven", { voices: (await config.services.discoverVoices("eleven")).voices, speakers: ["voice001"] });
  config.voices.create({ id: "offline", name: "Offline", serviceId: "down", source: { type: "native", speaker: "af_heart" } });
  const voiceOf = (service) => config.voices.list({ serviceId: service })[0].id;
  const presets = { vivian: "vivian", clone: "clone", kokoro: voiceOf("kokoro"), cosy: voiceOf("cosy"), eleven: voiceOf("eleven"), offline: "offline" };
  for (const [id, voiceId] of Object.entries(presets)) {
    config.presets.create({ id, name: id, voiceId, parameters: id === "cosy" ? {} : { language: "Chinese" } });
  }
  assert.equal(config.validate().valid, true);

  async function speakAll(project, label) {
    // The unavailable service fails on its own; every other preset still speaks.
    await assert.rejects(project.speech.generate({ presetId: "offline", text: label }), { code: "UNAVAILABLE" });
    const results = {};
    for (const id of ["vivian", "clone", "kokoro", "cosy", "eleven"]) results[id] = await project.speech.generate({ presetId: id, text: label });
    return results;
  }
  const first = await speakAll(config, "一");
  assert(Object.values(first).every((audio) => audio.format === "wav" && audio.bytes.length > 44));

  const qwenBodies = qwen.speechRequests().map((item) => item.body);
  assert.deepEqual(qwenBodies.map((body) => [body.voice ?? "ref", body.language, body.lang_code, body.ref_text]),
    [["Vivian", "Chinese", undefined, undefined], ["ref", "Chinese", undefined, "参考。"]]);
  assert.deepEqual(mlx.speech().map((item) => item.body), [{ model: kokoro, input: "一", voice: "zf_xiaoxiao", response_format: "wav", lang_code: "z" }]);
  assert.deepEqual(eleven.speech().map((item) => [item.path, item.body]),
    [["/v1/text-to-speech/voice001", { text: "一", model_id: "eleven_flash_v2_5", language_code: "zh" }]]);
  assert.deepEqual(cosy.speech().map((item) => [item.path, item.form]), [["/inference_sft", { tts_text: "一", spk_id: "中文女" }]]);
  assert.equal(eleven.speech()[0].headers["xi-api-key"], "eleven-secret");
  assert(!JSON.stringify([qwen.state.requests, mlx.requests, cosy.requests].map((list) => list.map((item) => item.headers))).includes("eleven-secret"),
    "a credential never reaches another provider's server");

  await config.setPassword("cast password");
  await config.save(path);
  const document = JSON.stringify(config.toJSON());
  await vox.close();

  // Reopen in a fresh context, as an independent consumer would; nothing from Studio is involved.
  const again = await createVoxSpindle();
  t.after(() => again.close());
  const reopened = await again.configurations.open(path, { password: "cast password" });
  assert.equal(JSON.stringify(reopened.toJSON()), document);
  const second = await speakAll(reopened, "二");
  assert.deepEqual(Object.keys(second), ["vivian", "clone", "kokoro", "cosy", "eleven"]);
  assert.equal(qwen.speechRequests()[3].body.ref_audio, qwenBodies[1].ref_audio, "the reference audio travelled in the file");
  assert.deepEqual([mlx.speech().length, eleven.speech().length, cosy.speech().length], [2, 2, 2]);
});

test("a minimal custom provider needs only synthesize; optional discovery and detection fall back predictably", async (t) => {
  const spoken = [];
  const minimal = {
    implementationId: "my-tts", version: "1", validateConfig() {},
    async create({ instanceId }) {
      return { id: instanceId, capabilities: { operations: ["synthesize"], abort: "none" },
        async test() { return { available: true, diagnostics: [] }; }, async close() {},
        async synthesize(request) { spoken.push(request); return { bytes: new TextEncoder().encode(request.text), format: "raw" }; } };
    },
  };
  const vox = await createVoxSpindle({ implementations: { tts: [minimal] } });
  t.after(() => vox.close());
  assert.deepEqual(vox.services.info("tts", "my-tts"), { kind: "tts", implementationId: "my-tts", version: "1", detection: false });
  const config = vox.configurations.create();
  config.services.create({ id: "mine", name: "Mine", kind: "tts", implementation: "my-tts", model: "m1" });

  const capabilities = config.services.capabilities("mine");
  assert.deepEqual([capabilities.voiceSources, capabilities.instructions, capabilities.sources], [{ native: "supported", reference: "unknown" }, "unknown", []]);
  const models = await config.services.discover("mine");
  assert.deepEqual([models.listing, models.reachable, models.models.map((item) => item.model)], [false, false, ["m1"]]);
  const voices = await config.services.discoverVoices("mine");
  assert.deepEqual([voices.source, voices.listing, voices.voices], ["none", false, []]);
  await assert.rejects(config.services.detect("mine"), { code: "VALIDATION" }, "no endpoint, nothing to probe");

  config.voices.create({ id: "anna", name: "Anna", serviceId: "mine", source: { type: "native", speaker: "anna" } });
  const audio = await config.speech.generate({ voiceId: "anna", text: "hello" });
  assert.deepEqual([audio.format, spoken[0].voice, spoken[0].model], ["raw", "anna", "m1"]);
  // Unknown reference support is never treated as supported.
  const draft = { serviceId: "mine", source: { type: "reference", audio: referenceWav(4), transcript: "x" } };
  assert.deepEqual(config.speech.check({ voice: draft }).issues.map((item) => item.code), ["voice.reference.unknown"]);
});

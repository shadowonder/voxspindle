import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { referenceWav, tone } from "./fixtures/audio.mjs";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const transcript = "这是一段用于测试的参考录音。";
async function setup(t) {
  const server = await startFakeSpeechServer({ models: [customVoice, base] });
  t.after(() => server.close());
  const vox = await createVoxSpindle();
  t.after(() => vox.close());
  const config = vox.configurations.create({ name: "Voices" });
  config.services.create({ id: "local", name: "Local", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model: customVoice });
  return { server, vox, config };
}
const draft = (audio, extra = {}) => ({ serviceId: "local", model: base, source: { type: "reference", audio, transcript, ...extra } });

test("Scenario C: an unsaved reference voice is tested repeatedly without touching the project", async (t) => {
  const { server, config } = await setup(t);
  const before = JSON.stringify(config.toJSON());
  const revision = config.revision;
  const audio = referenceWav(4);
  const demo = await config.speech.generate({ voice: draft(audio), text: "远方的群山之中，沉睡着一位古老的神明。", parameters: { language: "Chinese" } });
  assert.equal(demo.format, "wav");
  assert.deepEqual(demo.settings, { serviceId: "local", implementation: "openai-speech", model: base, source: "reference", voice: "",
    reference: { sha256: demo.settings.reference.sha256, durationSeconds: 4, transcript }, instructions: "", parameters: { language: "Chinese" } });
  // The reference extension of the model profile, never `voice` or `instructions`.
  assert.deepEqual(server.speechRequests()[0].body, { model: base, input: "远方的群山之中，沉睡着一位古老的神明。", response_format: "wav",
    ref_audio: Buffer.from(audio).toString("base64"), ref_text: transcript, language: "Chinese" });
  // Adjust the audio and transcript and test again: still nothing persisted.
  await config.speech.generate({ voice: draft(referenceWav(5), { transcript: "新的参考文本。" }), text: "再来一次。" });
  assert.equal(server.speechRequests()[1].body.ref_text, "新的参考文本。");
  assert.equal(JSON.stringify(config.toJSON()), before);
  assert.equal(config.revision, revision);
  assert.deepEqual([config.assets.list(), config.voices.list(), config.presets.list()], [[], [], []]);
  // Unprepared audio is refused before any request, with the reason and what to do.
  const sent = server.speechRequests().length;
  const raw = tone({ seconds: 4, sampleRate: 48000, channels: 2 });
  const refused = await config.speech.generate({ voice: draft(raw), text: "x" }).catch((error) => error);
  assert.equal(refused.code, "VALIDATION");
  assert.match(refused.message, /Reference audio: The model needs 24000 Hz audio/);
  assert.equal(server.speechRequests().length, sent);
});

test("Scenarios A and B: saved presets and identities resolve native and reference voices through one path", async (t) => {
  const { server, config } = await setup(t);
  const voice = config.voices.create({ id: "narrator", name: "Narrator", serviceId: "local", model: base,
    source: { type: "reference", audio: referenceWav(4), transcript }, attributes: { gender: "female" } });
  config.voices.import("local", { speakers: ["Vivian"] });
  config.presets.create({ id: "narrator-zh", name: "Narrator (Chinese)", voiceId: voice.id, parameters: { language: "Chinese" } });
  config.presets.create({ id: "vivian-sad", name: "Vivian sad", voiceId: "vivian", prompt: "用伤感的语气说话。" });
  // A: the consumer does not need to know which kind of voice a preset uses.
  await config.speech.generate({ presetId: "narrator-zh", text: "你好。" });
  await config.speech.generate({ presetId: "vivian-sad", text: "你好。" });
  const [reference, native] = server.speechRequests().map((request) => request.body);
  assert.deepEqual(Object.keys(reference).sort(), ["input", "language", "model", "ref_audio", "ref_text", "response_format"]);
  assert.deepEqual(native, { model: customVoice, input: "你好。", voice: "Vivian", response_format: "wav", instructions: "用伤感的语气说话。" });
  // B: test an identity directly, and an unsaved preset (identity + prompt + parameters), without saving anything.
  await config.speech.generate({ voiceId: "narrator", text: "测试。" });
  await config.speech.generate({ voiceId: "vivian", text: "测试。", prompt: "用开心的语气说话。", parameters: { language: "Chinese" } });
  assert.deepEqual(server.speechRequests()[3].body, { model: customVoice, input: "测试。", voice: "Vivian", response_format: "wav",
    instructions: "用开心的语气说话。", language: "Chinese" });
  // An unsaved Voice Prompt the model cannot use is refused, not dropped.
  await assert.rejects(config.speech.generate({ voiceId: "narrator", text: "x", prompt: "用愤怒的语气说话。" }),
    { code: "CAPABILITY", message: /does not accept a Voice Prompt/ });
  await assert.rejects(config.speech.generate({ presetId: "narrator-zh", voiceId: "narrator", text: "x" }), { code: "VALIDATION" });
  await assert.rejects(config.speech.generate({ presetId: "narrator-zh", text: "x", prompt: "y" }), { code: "VALIDATION" });
});

test("readiness explains unsupported, unknown, missing and invalid prerequisites without contacting the service", async (t) => {
  const { server, config } = await setup(t);
  const reasons = (target) => config.speech.check(target).issues.map((issue) => [issue.code, issue.kind, issue.field]);
  assert.deepEqual(config.speech.check({ voice: draft(referenceWav(4)) }).ready, true);
  assert.deepEqual(reasons({ voice: draft(referenceWav(4), { transcript: " " }) }),
    [["reference.transcript.missing", "missing", "reference.transcript"]]);
  assert.deepEqual(reasons({ voice: { serviceId: "local", model: base, source: { type: "reference", transcript } } }),
    [["reference.audio.missing", "missing", "reference.audio"]]);
  assert.deepEqual(reasons({ voice: draft(tone({ seconds: 1 })) }), [["reference.audio.tooShort", "invalid", "reference.audio"]]);
  assert.deepEqual(reasons({ voice: { serviceId: "local", source: { type: "reference", audio: referenceWav(4), transcript } } }),
    [["voice.reference.unsupported", "unsupported", "voice"]], "CustomVoice does not clone");
  assert.deepEqual(reasons({ voice: { serviceId: "local", model: base, source: { type: "native", speaker: "Vivian" } } }),
    [["voice.native.unsupported", "unsupported", "voice"]], "Base has no speakers");
  assert.deepEqual(reasons({ voice: { serviceId: "local", model: "vendor/unknown", source: { type: "reference", audio: referenceWav(4), transcript } } }),
    [["voice.reference.unknown", "unknown", "voice"]], "unknown support is not assumed");
  assert.deepEqual(reasons({ voice: { serviceId: "local", source: { type: "native", speaker: "" } } }), [["speaker.missing", "missing", "speaker"]]);
  assert.deepEqual(reasons({ voice: draft(referenceWav(4)), prompt: "用伤感的语气说话。", parameters: { pitch: 3 } }),
    [["instructions.unsupported", "unsupported", "prompt"], ["parameter.unsupported", "unsupported", "parameters/pitch"]]);
  assert.deepEqual(reasons({ voice: { serviceId: "missing", source: { type: "native", speaker: "Vivian" } } }), [["service.missing", "missing", "service"]]);
  assert.deepEqual(reasons({ presetId: "nope" }), [["target.missing", "missing", "voice"]]);
  const ready = config.speech.check({ voice: { serviceId: "local", source: { type: "native", speaker: "Vivian" } }, prompt: "开心。" });
  assert.deepEqual([ready.ready, ready.settings.voice, ready.capabilities.profile], [true, "Vivian", "qwen3-tts-customvoice"]);
  assert.equal(server.state.requests.length, 0);
  // A saved reference voice without its transcript can exist (completeness), but is reported and not ready.
  config.voices.create({ id: "draft", name: "Draft", serviceId: "local", model: base, source: { type: "reference", audio: referenceWav(4), transcript: "" } });
  assert.deepEqual(config.validate().issues.map((issue) => [issue.code, issue.path]),
    [["reference.transcript.missing", "voices/draft/source/transcript"]]);
  await assert.rejects(config.speech.generate({ voiceId: "draft", text: "x" }), { code: "VALIDATION", message: /exact transcript/ });
});

test("draft generation can be cancelled and custom TTS implementations never receive reference requests by assumption", async (t) => {
  const { server, vox, config } = await setup(t);
  server.state.mode = "hang";
  const controller = new AbortController();
  const pending = config.speech.generate({ voice: draft(referenceWav(4)), text: "x", signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 30));
  controller.abort();
  await assert.rejects(pending, { code: "CANCELLED" });
  assert.deepEqual(config.assets.list(), []);

  const calls = [];
  const custom = await createVoxSpindle({ implementations: { tts: [{ implementationId: "engine", version: "1", validateConfig() {},
    async create({ instanceId }) {
      return { id: instanceId, capabilities: { operations: ["synthesize"], abort: "none" }, async test() { return { available: true, diagnostics: [] }; },
        async synthesize(request) { calls.push(request); return { bytes: new Uint8Array([1]), format: "raw" }; }, async close() {} };
    } }] } });
  t.after(() => custom.close());
  const project = custom.configurations.create();
  project.services.create({ id: "e", name: "Engine", kind: "tts", implementation: "engine", model: "m" });
  const check = project.speech.check({ voice: { serviceId: "e", source: { type: "reference", audio: referenceWav(4), transcript } } });
  assert.deepEqual(check.issues.map((issue) => issue.code), ["voice.reference.unknown"]);
  await assert.rejects(project.speech.generate({ voice: { serviceId: "e", source: { type: "reference", audio: referenceWav(4), transcript } }, text: "x" }),
    { code: "CAPABILITY" });
  await project.speech.generate({ voice: { serviceId: "e", source: { type: "native", speaker: "any" } }, text: "x" });
  assert.deepEqual(calls, [{ text: "x", model: "m", voice: "any", settings: {} }]);
  void vox;
});

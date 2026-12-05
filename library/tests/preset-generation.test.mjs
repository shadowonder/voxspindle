import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { referenceWav } from "./fixtures/audio.mjs";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const qwenVoices = ["Vivian", "Serena", "Uncle_Fu", "Dylan", "Eric", "Ryan", "Aiden", "Ono_Anna", "Sohee"];
async function context(t) {
  const vox = await createVoxSpindle();
  t.after(() => vox.close());
  return vox;
}
const service = (extra = {}) => ({ id: "qwen", name: "Qwen3-TTS", kind: "tts", implementation: "openai-speech",
  endpoint: "http://127.0.0.1:9/v1", model, ...extra });
/** What the TTS service would actually receive. */
const effective = (config, preset) => {
  const settings = config.speech.resolve({ presetId: preset.id });
  return JSON.stringify([settings.model, settings.voice.toLowerCase(), settings.reference?.sha256, settings.instructions, settings.parameters]);
};
const speakerOf = (config, preset) => config.voices.get(preset.voiceId).source.speaker;

test("New Preset ten times: ten complete, distinct presets; every speaker becomes one Voice Identity before any repeats", async (t) => {
  const server = await startFakeSpeechServer({ model });
  t.after(() => server.close());
  const vox = await context(t);
  const config = vox.configurations.create({ name: "Auto" });
  config.services.create(service({ endpoint: server.endpoint }));
  const created = Array.from({ length: 10 }, () => config.presets.generate());
  assert.equal(server.state.requests.length, 0, "creating presets makes no network request");
  assert.equal(config.presets.list().length, 10);
  for (const preset of created) {
    assert(preset.id && preset.name && preset.description && preset.voiceId, JSON.stringify(preset));
    assert(preset.prompt.length > 5, "a Voice Prompt is generated because the model accepts instructions");
    assert.deepEqual(preset.parameters, { language: "Auto" });
    // Delivery is usage metadata on the preset; intrinsic attributes live on the identity, from the documented profile.
    assert.deepEqual(Object.keys(preset.attributes), ["delivery"]);
    assert.doesNotThrow(() => config.speech.resolve({ presetId: preset.id }));
  }
  assert.equal(new Set(created.map((preset) => preset.id)).size, 10);
  assert.equal(new Set(created.map((preset) => preset.name.toLowerCase())).size, 10);
  assert.equal(new Set(created.map((preset) => effective(config, preset))).size, 10);
  // The first nine use nine different speakers (each imported once); the tenth reuses one with another style.
  assert.deepEqual(created.slice(0, 9).map((preset) => speakerOf(config, preset)).sort(), [...qwenVoices].sort());
  assert.equal(config.voices.list().length, 9, "delivery styles never become separate voices");
  const repeated = created[9];
  const first = created.find((preset) => preset.voiceId === repeated.voiceId);
  assert.notEqual(first, repeated);
  assert.notEqual(repeated.prompt, first.prompt);
  for (const voice of config.voices.list()) {
    assert.equal(voice.source.type, "native");
    assert.equal(voice.model, model);
    assert(voice.attributes.gender && voice.attributes.timbre, "documented profile metadata");
  }
  assert.equal(config.validate().valid, true);
  // The real request for a generated preset carries exactly its bindings.
  await config.speech.generate({ presetId: created[1].id, text: "你好" });
  assert.deepEqual(server.speechRequests()[0].body, { model, input: "你好", voice: speakerOf(config, created[1]), response_format: "wav",
    instructions: created[1].prompt, language: "Auto" });

  // Save, reopen, and keep going: no duplicate of anything already in the file.
  const root = await mkdtemp(join(tmpdir(), "vox-auto-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await config.save(join(root, "auto.vox"));
  const reopened = await vox.configurations.open(join(root, "auto.vox"));
  const next = reopened.presets.generate();
  const keys = new Set(reopened.presets.list().slice(0, 10).map((preset) => effective(reopened, preset)));
  assert(!keys.has(effective(reopened, next)));
  assert(!created.some((preset) => preset.id === next.id || preset.name === next.name));
});

test("unused Voice Identities are preferred, chosen among the unused ones, and a pinned voice gets new styles", async (t) => {
  const vox = await context(t);
  const config = vox.configurations.create();
  config.services.create(service());
  config.voices.import("qwen", { speakers: ["Ryan", "Sohee"] });
  config.presets.create({ name: "Ryan plain", voiceId: "ryan" });
  const picked = config.presets.generate();
  assert.equal(picked.voiceId, "sohee", "the only identity without presets comes first");
  const third = config.presets.generate();
  assert(!["ryan", "sohee"].includes(third.voiceId), "then a catalog speaker not imported yet");
  // Pinning an identity varies the delivery style and never repeats one.
  const pinned = Array.from({ length: 3 }, () => config.presets.generate({ voiceId: "ryan" }));
  assert(pinned.every((preset) => preset.voiceId === "ryan"));
  assert.equal(new Set(pinned.map((preset) => preset.prompt)).size, 3);
});

test("duplicate prevention uses the effective synthesis configuration, not names or descriptive attributes", async (t) => {
  const vox = await context(t);
  const config = vox.configurations.create();
  config.services.create(service());
  config.voices.import("qwen", { speakers: ["Serena"] });
  // A manual preset with a different name and attributes but exactly what the generator would make first for Serena.
  config.presets.create({ id: "manual", name: "My own", voiceId: "serena", attributes: { mood: "anything" },
    prompt: "用自然、清晰、平稳的语气说话。", parameters: { language: "Auto" } });
  const created = Array.from({ length: 30 }, () => config.presets.generate());
  const keys = config.presets.list().map((preset) => effective(config, preset));
  assert.equal(new Set(keys).size, keys.length, "no two presets synthesize the same way");
  assert(created.every((preset) => preset.id !== "manual"));
  // A second service pointing at the same endpoint is the same synthesizer.
  config.services.create(service({ id: "qwen-copy", name: "Same server" }));
  const copy = config.presets.generate({ serviceId: "qwen-copy" });
  const all = config.presets.list().map((preset) => effective(config, preset));
  assert.equal(new Set(all).size, all.length, JSON.stringify(copy));
});

test("reference voices get plain presets with accepted parameters only; exhaustion and prerequisites are explicit", async (t) => {
  const vox = await context(t);
  const config = vox.configurations.create();
  assert.throws(() => config.presets.generate(), { code: "VALIDATION", message: /Add a TTS service first/ });
  config.services.create(service({ id: "unknown", name: "Unknown model", model: "some/other-model" }));
  assert.throws(() => config.presets.generate(), { code: "VALIDATION", message: /no known speaker list for model "some\/other-model"/ });
  // Base: a reference identity; the model accepts no Voice Prompt, so exactly one plain preset exists for it.
  config.services.create(service({ id: "clone", name: "Clone", model: base }));
  config.voices.create({ id: "narrator", name: "Narrator", serviceId: "clone",
    source: { type: "reference", audio: referenceWav(4), transcript: "这是一段参考录音。" } });
  const plain = config.presets.generate({ serviceId: "clone" });
  assert.deepEqual([plain.voiceId, plain.prompt, plain.parameters, plain.attributes], ["narrator", "", { language: "Auto" }, {}]);
  assert.throws(() => config.presets.generate({ serviceId: "clone" }), { code: "CONFLICT", message: /Every voice and delivery style/ });
  // Explicitly configured voices on a service without Voice Prompt support.
  config.services.create(service({ id: "plain", name: "Plain", parameters: { supportsInstructions: false,
    voices: ["alpha", { voice: "beta", label: "Beta", attributes: { gender: "female" }, parameters: { language: "English" }, promptLanguage: "en" }] } }));
  assert.throws(() => config.presets.generate(), { code: "VALIDATION", message: /several TTS services/ });
  config.updateDefaults({ ttsServiceId: "plain" });
  const a = config.presets.generate();
  const b = config.presets.generate();
  const pair = [a, b].map((preset) => [speakerOf(config, preset), preset.prompt]).sort();
  assert.deepEqual(pair, [["alpha", ""], ["beta", ""]]);
  assert.deepEqual(config.voices.get(b.voiceId === "beta" ? b.voiceId : a.voiceId).attributes, { gender: "female" });
  assert.throws(() => config.presets.generate(), { code: "CONFLICT" });
  assert.equal(config.presets.list().length, 3, "exhaustion adds nothing");
  assert.throws(() => config.services.delete("plain"), { code: "CONFLICT", message: /default TTS service/ });
  assert.throws(() => config.services.update("plain", { parameters: { voices: [{ voice: "x", parameters: { pitch: 2 } }] } }),
    { code: "VALIDATION", message: /Unsupported generation parameter "pitch"/ });
  // Explicit service wins over the default.
  assert.throws(() => config.presets.generate({ serviceId: "unknown" }), { code: "VALIDATION", message: /no known speaker list/ });
});

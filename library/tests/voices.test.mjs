import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { referenceWav } from "./fixtures/audio.mjs";

const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
async function context(t) {
  const vox = await createVoxSpindle();
  t.after(() => vox.close());
  return vox;
}
function project(vox) {
  const config = vox.configurations.create();
  config.services.create({ id: "qwen", name: "Qwen", kind: "tts", implementation: "openai-speech", endpoint: "http://127.0.0.1:9/v1", model: customVoice });
  return config;
}

test("Voice Identities: lifecycle, optional attributes, filtering, duplication and reference protection", async (t) => {
  const vox = await context(t);
  const config = project(vox);
  const plain = config.voices.create({ name: "Plain Serena", serviceId: "qwen", source: { type: "native", speaker: "Serena" } });
  assert.deepEqual(plain, { id: "plain-serena", name: "Plain Serena", description: "", serviceId: "qwen",
    source: { type: "native", speaker: "Serena" }, attributes: {} }, "attributes are optional");
  // A voice without attributes is usable for direct speech.
  assert.equal(config.speech.resolve({ voiceId: "plain-serena" }).voice, "Serena");
  config.voices.create({ id: "boss", name: "Boss", serviceId: "qwen", model: customVoice, source: { type: "native", speaker: "Uncle_Fu" },
    attributes: { gender: "male", age: "elderly", pitch: "low" } });
  assert.deepEqual(config.voices.list({ attributes: { gender: "male" } }).map((voice) => voice.id), ["boss"]);
  assert.deepEqual(config.voices.list({ model: customVoice }).map((voice) => voice.id), ["plain-serena", "boss"], "effective model");
  assert.deepEqual(config.voices.list({ source: "reference" }), []);
  // Descriptive attributes never become generation instructions or parameters.
  const settings = config.speech.resolve({ voiceId: "boss" });
  assert.deepEqual([settings.voice, settings.instructions, settings.parameters], ["Uncle_Fu", "", {}]);

  assert.throws(() => config.voices.create({ name: "Bad", serviceId: "qwen", source: { type: "native", speaker: "Nobody" } }),
    { code: "VALIDATION", message: /"Nobody" is not a voice of/ });
  assert.throws(() => config.voices.create({ name: "Clone", serviceId: "qwen", source: { type: "reference", audio: referenceWav(), transcript: "x" } }),
    { code: "CAPABILITY", message: /does not support reference voices/ });
  assert.equal(config.assets.list().length, 0, "a refused reference identity leaves no orphan asset");
  assert.throws(() => config.voices.create({ id: "boss", name: "Again", serviceId: "qwen", source: { type: "native", speaker: "Eric" } }),
    { code: "CONFLICT" });

  const copy = config.voices.duplicate("boss");
  assert.deepEqual([copy.id, copy.name, copy.attributes], ["boss-copy", "Boss (copy)", { gender: "male", age: "elderly", pitch: "low" }]);
  config.presets.create({ id: "angry-boss", name: "Angry boss", voiceId: "boss", prompt: "用愤怒的语气说话。", attributes: { delivery: "angry" } });
  assert.deepEqual(config.voices.references("boss"), ["angry-boss"]);
  assert.throws(() => config.voices.delete("boss"), { code: "CONFLICT", message: /preset angry-boss/ });
  assert.throws(() => config.services.delete("qwen"), { code: "CONFLICT", message: /voices plain-serena, boss, boss-copy/ });
  // Effective descriptive attributes: identity, overridden by the preset.
  assert.deepEqual({ ...config.voices.get("boss").attributes, ...config.presets.get("angry-boss").attributes },
    { gender: "male", age: "elderly", pitch: "low", delivery: "angry" });
  assert.deepEqual(config.voices.delete("boss-copy"), { removedAssets: [] });
});

test("changing a voice applies to its presets and is refused when a dependent preset would break", async (t) => {
  const vox = await context(t);
  const config = project(vox);
  config.voices.create({ id: "lead", name: "Lead", serviceId: "qwen", source: { type: "native", speaker: "Vivian" } });
  config.presets.create({ id: "lead-sad", name: "Lead sad", voiceId: "lead", prompt: "用伤感的语气说话。" });
  config.voices.update("lead", { source: { type: "native", speaker: "Serena" } });
  assert.equal(config.speech.resolve({ presetId: "lead-sad" }).voice, "Serena", "presets follow their identity");
  // Moving the identity to Base would orphan the preset's Voice Prompt: refused, nothing changes.
  const refused = (() => { try {
    config.voices.update("lead", { model: base, source: { type: "reference", audio: referenceWav(), transcript: "参考。" } });
  } catch (error) { return error; } })();
  assert.equal(refused.code, "CAPABILITY");
  assert(refused.issues.some((issue) => issue.path === "presets/lead-sad/prompt"), JSON.stringify(refused.issues));
  assert.equal(config.voices.get("lead").source.speaker, "Serena");
  assert.equal(config.assets.list().length, 0, "the refused change left no asset behind");
  config.presets.update("lead-sad", { prompt: "" });
  config.voices.update("lead", { model: base, source: { type: "reference", audio: referenceWav(5), transcript: "这是参考。" } });
  assert.equal(config.speech.resolve({ presetId: "lead-sad" }).source, "reference");
  assert.equal(config.assets.list().length, 1);
  // Replacing the reference audio removes the previous asset once nothing uses it.
  const previous = config.assets.list()[0].id;
  config.voices.update("lead", { source: { type: "reference", audio: referenceWav(6), transcript: "这是新的参考。" } });
  assert.deepEqual(config.assets.list().map((asset) => [asset.id === previous, asset.audio.durationSeconds]), [[false, 6]]);
  // Back to a native speaker on CustomVoice: the reference asset goes away with its last user.
  config.voices.update("lead", { model: null, source: { type: "native", speaker: "Vivian" } });
  assert.deepEqual(config.assets.list(), []);
});

test("M3 schema 2 presets migrate into consolidated identities without changing effective speech", async (t) => {
  const vox = await context(t);
  const service = { id: "qwen", name: "Qwen", kind: "tts", implementation: "openai-speech", endpoint: "http://127.0.0.1:9/v1",
    model: customVoice, authentication: { mode: "none" }, parameters: {} };
  const m3 = { format: "voxspindle.configuration", version: 2, metadata: { name: "M3", description: "" }, defaults: { ttsServiceId: "qwen" },
    services: [service, { ...service, id: "qwen2", name: "Second" }],
    presets: [
      { id: "vivian-natural", name: "Vivian · Natural", description: "d", serviceId: "qwen", model: customVoice, voice: "Vivian",
        attributes: { gender: "female", delivery: "natural" }, prompt: "用自然的语气说话。", parameters: { language: "Auto" } },
      { id: "vivian-sad", name: "Vivian · Sad", description: "", serviceId: "qwen", model: customVoice, voice: "Vivian",
        attributes: { gender: "female", delivery: "sad" }, prompt: "用伤感的语气说话。", parameters: { language: "Auto" } },
      { id: "vivian-default-model", name: "Vivian (service model)", description: "", serviceId: "qwen", voice: "Vivian",
        attributes: {}, prompt: "", parameters: {} },
      { id: "vivian-elsewhere", name: "Vivian elsewhere", description: "", serviceId: "qwen2", model: customVoice, voice: "Vivian",
        attributes: {}, prompt: "", parameters: {} },
    ],
    characterAttributes: [], modules: {}, director: { enabled: false, settings: {} }, prompts: [] };
  const before = vox.configurations.load({ ...m3, version: 2 });
  assert.equal(before.migratedFrom, 2);
  const document = before.toJSON();
  assert.deepEqual(document.voices.map((voice) => [voice.id, voice.serviceId, voice.model ?? null, voice.source.speaker]),
    [["vivian", "qwen", customVoice, "Vivian"], ["vivian-2", "qwen", null, "Vivian"], ["vivian-3", "qwen2", customVoice, "Vivian"]]);
  assert.deepEqual(document.presets.map((preset) => preset.voiceId), ["vivian", "vivian", "vivian-2", "vivian-3"]);
  for (const [index, preset] of document.presets.entries()) {
    const original = m3.presets[index];
    assert.deepEqual([preset.id, preset.name, preset.description, preset.attributes, preset.prompt, preset.parameters],
      [original.id, original.name, original.description, original.attributes, original.prompt, original.parameters]);
    const settings = before.speech.resolve({ presetId: preset.id });
    assert.deepEqual([settings.serviceId, settings.model, settings.voice, settings.instructions, settings.parameters],
      [original.serviceId, original.model ?? customVoice, original.voice, original.prompt, original.parameters]);
  }
  assert.equal(before.validate().valid, true);
});

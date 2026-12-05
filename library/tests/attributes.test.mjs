import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";

async function context(t) {
  const vox = await createVoxSpindle();
  t.after(() => vox.close());
  return vox;
}

test("character attribute definitions: project-specific schema with types, options, defaults, bounds and order", async (t) => {
  const vox = await context(t);
  const config = vox.configurations.create({ name: "Fantasy" });
  assert.deepEqual(config.attributes.list(), [], "no universal character model is imposed");
  const gender = config.attributes.create({ name: "Gender", type: "select", options: ["male", "female", "unknown"],
    default: "unknown", required: true, voiceAttribute: "gender" });
  assert.deepEqual(gender, { id: "gender", name: "Gender", description: "", type: "select", options: ["male", "female", "unknown"],
    required: true, default: "unknown", voiceAttribute: "gender" });
  config.attributes.create({ id: "age", name: "Age", type: "number", minimum: 0, maximum: 1000, default: 18 });
  config.attributes.create({ id: "race", name: "Race", type: "select", options: ["human", "elf", "dwarf"] });
  config.attributes.create({ id: "traits", name: "Personality", type: "multiselect", options: ["brave", "shy", "cunning"],
    default: ["brave"], voiceAttribute: "personality" });
  config.attributes.create({ id: "occupation", name: "Occupation", type: "text", description: "No TTS equivalent" });
  config.attributes.create({ id: "noble", name: "Noble", type: "boolean", default: false });

  for (const bad of [
    { name: "x", type: "colour" }, { name: "x", type: "select" }, { name: "x", type: "text", options: ["a"] },
    { name: "x", type: "select", options: ["a", "a"] }, { name: "x", type: "select", options: ["a"], default: "b" },
    { name: "x", type: "multiselect", options: ["a"], default: "a" }, { name: "x", type: "number", minimum: 5, maximum: 1 },
    { name: "x", type: "number", maximum: 10, default: 11 }, { name: "x", type: "boolean", default: "yes" },
    { name: "x", type: "text", minimum: 1 }, { name: "", type: "text" }, { name: "x", type: "text", color: "red" },
  ]) assert.throws(() => config.attributes.create(bad), { code: "VALIDATION" }, JSON.stringify(bad));
  assert.throws(() => config.attributes.create({ id: "age", name: "Age again", type: "text" }), { code: "CONFLICT" });

  const updated = config.attributes.update("race", { options: ["human", "elf", "dwarf", "orc"], description: "Ancestry", default: "human" });
  assert.equal(updated.options.length, 4);
  assert.throws(() => config.attributes.update("race", { options: ["elf"] }), { code: "VALIDATION", message: /Default value/ },
    "removing the default's option is rejected, not silently changed");
  assert.equal(config.attributes.update("race", { default: null }).default, undefined);
  assert.throws(() => config.attributes.update("race", { id: "ancestry" }), { code: "VALIDATION", message: /IDs cannot be changed/ });

  assert.deepEqual(config.attributes.reorder(["occupation", "gender", "age", "race", "traits", "noble"]).map((item) => item.id),
    ["occupation", "gender", "age", "race", "traits", "noble"]);
  assert.throws(() => config.attributes.reorder(["gender"]), { code: "VALIDATION" });
  config.attributes.delete("noble");
  assert.deepEqual(config.attributes.list().map((item) => item.id), ["occupation", "gender", "age", "race", "traits"]);
  assert.deepEqual(config.validate(), { valid: true, issues: [] });
  // Definitions are the schema only: no character values exist in a configuration.
  assert.deepEqual(Object.keys(config.toJSON()).sort(), ["assets", "characterAttributes", "defaults", "director", "format", "metadata",
    "modules", "presets", "services", "version", "voices"]);
});

test("M2 configurations migrate without losing or reinterpreting voice preset attributes", async (t) => {
  const vox = await context(t);
  const m2 = {
    format: "voxspindle.configuration", version: 1, metadata: { name: "M2 voices", description: "" },
    services: [{ id: "local-tts", name: "Local", kind: "tts", implementation: "openai-speech", endpoint: "http://localhost:8000/v1",
      model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", authentication: { mode: "none" }, parameters: {} }],
    presets: [{ id: "angry", name: "Angry", description: "", serviceId: "local-tts", voice: "Vivian",
      attributes: { gender: "female", personality: "angry", "口音": "普通话" }, prompt: "用愤怒的语气说话。", parameters: { language: "Chinese" } }],
  };
  const config = vox.configurations.load(m2);
  assert.equal(config.migratedFrom, 1);
  const document = config.toJSON();
  assert.equal(document.version, 3);
  // M4: the speaker becomes a Voice Identity; the preset keeps its own attributes verbatim (nothing moved or dropped).
  const [{ serviceId, voice, ...kept }] = m2.presets;
  assert.deepEqual(document.presets, [{ ...kept, voiceId: "vivian" }]);
  assert.deepEqual(document.voices, [{ id: "vivian", name: voice, description: "", serviceId, source: { type: "native", speaker: voice },
    attributes: {} }]);
  assert.deepEqual(document.services, m2.services);
  assert.deepEqual(document.characterAttributes, [], "voice attributes are not turned into character attributes");
  assert.deepEqual(document.director, { enabled: false, settings: {} });
  assert.deepEqual(config.validate(), { valid: true, issues: [] });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { refusedEndpoint, startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
async function context(t, options) {
  const vox = await createVoxSpindle(options);
  t.after(() => vox.close());
  return vox;
}
const characters = {
  id: "characters", name: "Character identification", purpose: "characterAnalysis",
  content: "列出文本中说话的角色，只输出 JSON。\n文本：{{text}}\n语言：{{language}}",
  variables: [{ name: "text", required: true }, { name: "language", required: false, default: "中文" }],
  output: { format: "json", schema: { type: "object", required: ["characters"], additionalProperties: false, properties: {
    characters: { type: "array", minItems: 1, items: { type: "object", required: ["name", "gender"], properties: {
      name: { type: "string", minLength: 1 }, gender: { enum: ["male", "female", "unknown"] }, age: { type: "string" } } } } } } },
  settings: { temperature: 0.1, maxTokens: 512 },
};

function setup(vox, endpoint) {
  const config = vox.configurations.create({ name: "Director" });
  config.services.create({ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint, model: "qwen3:8b" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint, model });
  config.presets.create({ id: "vivian", name: "Vivian", serviceId: "tts", voice: "Vivian", prompt: "用平静的语气说话。" });
  return config;
}

test("Director is optional: disabled by default, its settings are locked but preserved, and re-enabling restores them", async (t) => {
  const vox = await context(t);
  const config = setup(vox, "http://127.0.0.1:9/v1");
  assert.deepEqual(config.director.get(), { enabled: false, settings: {} });
  assert.deepEqual(config.validate(), { valid: true, issues: [] }, "a disabled Director adds no requirements");
  assert.equal(config.director.readiness().state, "off");
  // Locked while disabled: settings and Director modules. Independent modules stay editable.
  assert.throws(() => config.director.update({ serviceId: "llm" }), { code: "CONFLICT", message: /Director is disabled/ });
  assert.throws(() => config.modules.set("characterAnalysis", { implementation: "llm-character-analysis" }), { code: "CONFLICT" });
  config.modules.set("technicalSegmentation", { implementation: "sentence-chunking" });

  // Enabling is always possible and surfaces what is missing without blocking.
  config.director.update({ enabled: true });
  assert.deepEqual(config.validate().issues.filter((issue) => issue.severity === "error").map((issue) => issue.code),
    ["director.service.required"]);
  config.director.update({ serviceId: "llm", model: "qwen3:8b", settings: { temperature: 0.2 } });
  config.modules.set("voiceSelection", { implementation: "attribute-matching" });
  const enabled = config.toJSON();
  assert.equal(config.validate().valid, true);

  config.director.update({ enabled: false });
  const disabled = config.toJSON();
  assert.deepEqual({ ...disabled, director: { ...disabled.director, enabled: true } }, enabled, "disabling deletes nothing");
  assert.deepEqual(config.validate(), { valid: true, issues: [] });
  assert.throws(() => config.modules.delete("voiceSelection"), { code: "CONFLICT" });
  // References a disabled Director still holds cannot be broken.
  assert.throws(() => config.services.delete("llm"), { code: "CONFLICT", message: /Director/ });
  assert.throws(() => config.services.update("llm", { kind: "tts", implementation: "openai-speech" }), { code: "VALIDATION" });
  // Enable-and-edit in one call is allowed.
  config.director.update({ enabled: true, settings: { temperature: 0.3 } });
  assert.deepEqual(config.director.get(), { enabled: true, serviceId: "llm", model: "qwen3:8b", settings: { temperature: 0.3 } });
});

test("readiness (M10): enabled is not ready; an LLM service with a model completes the built-in pipeline without module bindings", async (t) => {
  const vox = await context(t);
  const config = vox.configurations.create();
  const slots = (readiness) => readiness.modules.map((item) => `${item.slot}:${item.implementation}:${item.source}`);
  const off = config.director.readiness();
  assert.deepEqual([off.state, off.issues.map((issue) => issue.code)], ["off", ["director.service.required"]], "off says what enabling still needs");
  config.director.update({ enabled: true });
  assert.deepEqual(config.director.readiness().state, "unavailable", "enabled without an LLM service is not On");
  config.services.create({ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: "http://127.0.0.1:9/v1" });
  config.director.update({ serviceId: "llm" });
  assert.deepEqual(config.director.readiness().issues.map((issue) => issue.code), ["director.model.required"]);
  config.services.update("llm", { model: "small-model" });
  const ready = config.director.readiness();
  assert.deepEqual([ready.state, ready.serviceId, ready.model, ready.issues], ["ready", "llm", "small-model", []], "the service's default model is enough");
  assert.deepEqual(slots(ready), ["semanticSegmentation:llm-segmentation:default", "characterAnalysis:llm-character-analysis:default",
    "voiceSelection:attribute-matching:default", "speechDirection:llm-speech-direction:default"]);
  assert.deepEqual(Object.keys(config.toJSON().modules), [], "defaults are effective, not written");
  // An explicit valid override is kept and named; an invalid one makes Director unavailable.
  config.modules.set("semanticSegmentation", { implementation: "quote-segmentation" });
  assert.equal(slots(config.director.readiness())[0], "semanticSegmentation:quote-segmentation:configured");
  config.services.update("llm", { model: null });
  assert.deepEqual([config.director.readiness().state, config.director.readiness().issues[0].code], ["unavailable", "director.model.required"]);
  config.director.update({ enabled: false });
  assert.equal(config.director.readiness().state, "off");
});

test("retired Prompt Templates (M10): an older file keeps them unchanged, never runs them, and migrates only on request", async (t) => {
  const vox = await context(t);
  const document = { format: "voxspindle.configuration", version: 2, metadata: { name: "", description: "" },
    services: [{ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: "http://127.0.0.1:9/v1", model: "m",
      authentication: { mode: "none" }, parameters: {} }],
    director: { enabled: false, serviceId: "gone" }, prompts: [characters],
    modules: { speechDirection: { implementation: "llm-speech-direction", version: "1", promptId: "characters" } } };
  const config = vox.configurations.load(document);
  const disabled = config.validate();
  assert.equal(disabled.valid, true);
  assert.deepEqual(disabled.issues.map((issue) => issue.code).sort(), ["director.service.missing", "module.prompt.retired", "prompts.retired"]);
  assert.deepEqual(config.toJSON().prompts.map((item) => [item.id, item.content, item.output]), [[characters.id, characters.content, characters.output]], "kept as read");
  assert.equal(config.toJSON().modules.speechDirection.promptId, "characters");
  assert.equal(config.prompts, undefined, "no Prompt Template API");
  config.director.update({ enabled: true, serviceId: "llm" });
  const codes = config.validate().issues.filter((issue) => issue.severity === "error").map((issue) => issue.code);
  assert.deepEqual(codes, ["module.prompt.retired"], "a module bound to a retired template cannot silently change its prompt");
  assert.equal(config.director.readiness().state, "unavailable");
  // New bindings cannot refer to a template.
  assert.throws(() => config.modules.set("characterAnalysis", { implementation: "llm-character-analysis", promptId: "characters" }),
    { code: "VALIDATION", message: /retired Prompt Template/ });
  // The explicit migration removes the templates and references; the module keeps its implementation.
  assert.deepEqual(config.retirePromptTemplates(), { templates: ["characters"], references: ["speechDirection"] });
  assert.equal(config.toJSON().prompts, undefined);
  assert.deepEqual(config.modules.get("speechDirection"), { implementation: "llm-speech-direction", version: "1", parameters: {} });
  assert.equal(config.director.readiness().state, "ready");
  assert.deepEqual(config.retirePromptTemplates(), { templates: [], references: [] });
});

test("direct speech is independent of Director and LLM services: disabled, absent or unavailable", async (t) => {
  const server = await startFakeSpeechServer({ model });
  t.after(() => server.close());
  const vox = await context(t);
  const config = vox.configurations.create();
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model });
  config.presets.create({ id: "vivian", name: "Vivian", serviceId: "tts", voice: "Vivian", prompt: "用平静的语气说话。" });
  // No LLM service at all.
  assert.equal((await config.speech.generate({ presetId: "vivian", text: "你好" })).format, "wav");
  // An unavailable LLM service, Director enabled with incomplete bindings, then disabled.
  config.services.create({ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: await refusedEndpoint(), model: "qwen3:8b" });
  // Director enabled without a service: its LLM modules cannot run, so validation fails; speech is unaffected.
  config.director.update({ enabled: true });
  config.modules.set("speechDirection", { implementation: "llm-speech-direction" });
  assert.equal(config.validate().valid, false);
  assert.equal((await config.speech.generate({ presetId: "vivian", text: "你好" })).format, "wav");
  config.director.update({ serviceId: "llm" });
  assert.equal((await config.speech.generate({ presetId: "vivian", text: "你好" })).format, "wav");
  config.director.update({ enabled: false });
  assert.equal((await config.speech.generate({ presetId: "vivian", text: "你好" })).format, "wav");
  assert.equal(server.chatRequests().length, 0, "no LLM request was made");
  assert.equal(server.speechRequests().length, 4);
});

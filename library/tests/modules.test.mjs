import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle, moduleSlots } from "../dist/index.js";

async function context(t, options) {
  const vox = await createVoxSpindle(options);
  t.after(() => vox.close());
  return vox;
}
const llm = { id: "local-llm", name: "Local LLM", kind: "llm", implementation: "openai-chat", endpoint: "http://127.0.0.1:9/v1", model: "qwen3:8b" };
test("module registry lists six slots with executable built-in implementations (M6)", async (t) => {
  const vox = await context(t);
  assert.deepEqual([...moduleSlots], ["semanticSegmentation", "characterAnalysis", "voiceSelection", "speechDirection",
    "technicalSegmentation", "audioProcessing"]);
  const modules = vox.modules.list();
  assert.deepEqual(modules.map((item) => `${item.module}:${item.implementationId}`).sort(), [
    "audioProcessing:wav-concatenation", "characterAnalysis:llm-character-analysis", "semanticSegmentation:llm-segmentation",
    "semanticSegmentation:quote-segmentation", "speechDirection:llm-speech-direction", "technicalSegmentation:sentence-chunking",
    "voiceSelection:attribute-matching", "voiceSelection:llm-voice-selection"]);
  assert(modules.every((item) => item.runtime === "available"), "every built-in module runs in M6");
  // LLM modules take an optional prompt and ship a default one; non-LLM modules have none.
  for (const item of modules) {
    assert.equal(item.prompt === "optional", item.service === "required", item.implementationId);
    assert.equal(!!item.defaultPrompt, item.prompt === "optional", item.implementationId);
  }
  assert.deepEqual(modules.find((item) => item.implementationId === "llm-segmentation").defaultPrompt.variables.map((item) => item.name),
    ["units", "context", "speakers"]);
  const matching = modules.find((item) => item.implementationId === "attribute-matching");
  assert.deepEqual([matching.director, matching.service, matching.prompt], [true, "none", "none"]);
  assert.equal(modules.find((item) => item.implementationId === "sentence-chunking").director, false);
});

test("modules: CRUD, version binding, parameters, service bindings, persistence", async (t) => {
  const vox = await context(t);
  const config = vox.configurations.create({ name: "Modules" });
  // Independent modules need no Director.
  const chunking = config.modules.set("technicalSegmentation", { implementation: "sentence-chunking", parameters: { maxCharacters: 400 } });
  assert.deepEqual(chunking, { implementation: "sentence-chunking", version: "1", parameters: { maxCharacters: 400 } });
  assert.throws(() => config.modules.set("technicalSegmentation", { implementation: "sentence-chunking", parameters: { maxCharacters: 5 } }),
    { code: "VALIDATION", message: /maxCharacters must be/ });
  assert.throws(() => config.modules.set("technicalSegmentation", { implementation: "sentence-chunking", parameters: { speed: 1 } }),
    { code: "VALIDATION", message: /Unsupported parameter "speed"/ });
  assert.throws(() => config.modules.set("technicalSegmentation", { implementation: "nope" }),
    { code: "VALIDATION", message: /not available/ }, "an unknown implementation has no version to default to");
  assert.throws(() => config.modules.set("technicalSegmentation", { implementation: "nope", version: "1" }),
    { code: "VALIDATION", message: /"nope" is not available/ });
  assert.throws(() => config.modules.set("lipSync", { implementation: "x" }), { code: "VALIDATION", message: /Unknown module/ });
  config.services.create(llm);
  assert.throws(() => config.modules.set("audioProcessing", { implementation: "wav-concatenation", serviceId: "local-llm" }),
    { code: "VALIDATION", message: /does not use an LLM service/ });
  config.modules.set("audioProcessing", { implementation: "wav-concatenation", parameters: { silenceMs: 250 } });

  // Director modules: enable Director, then bind service overrides. Prompt Templates are retired (M10): modules run
  // their built-in prompts, and a binding cannot name a template.
  config.director.update({ enabled: true, serviceId: "local-llm" });
  assert.throws(() => config.modules.set("semanticSegmentation", { implementation: "llm-segmentation", promptId: "seg" }),
    { code: "VALIDATION", message: /retired Prompt Template "seg"/ });
  config.modules.set("semanticSegmentation", { implementation: "llm-segmentation", serviceId: "local-llm" });
  config.modules.set("voiceSelection", { implementation: "attribute-matching", parameters: { minimumScore: 0.6 } });
  config.modules.set("characterAnalysis", { implementation: "llm-character-analysis" });
  const report = config.validate();
  assert.deepEqual(report.issues.filter((issue) => issue.severity === "error").map((issue) => issue.code), []);
  assert.equal(report.issues.some((issue) => issue.code === "director.module.unconfigured"), false, "an unbound slot uses its default");
  assert.deepEqual(config.modules.list().map((item) => [item.module, item.director, item.binding?.implementation ?? null]), [
    ["semanticSegmentation", true, "llm-segmentation"], ["characterAnalysis", true, "llm-character-analysis"],
    ["voiceSelection", true, "attribute-matching"], ["speechDirection", true, null],
    ["technicalSegmentation", false, "sentence-chunking"], ["audioProcessing", false, "wav-concatenation"]]);
  // References are protected.
  assert.throws(() => config.services.delete("local-llm"), { code: "CONFLICT", message: /Director, module semanticSegmentation/ });
  config.modules.delete("characterAnalysis");
  assert.equal(config.modules.get("characterAnalysis"), undefined);

  const root = await mkdtemp(join(tmpdir(), "vox-modules-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await config.save(join(root, "modules.vox"));
  const reopened = await vox.configurations.open(join(root, "modules.vox"));
  assert.deepEqual(reopened.toJSON().modules, config.toJSON().modules);
  assert.deepEqual(reopened.toJSON().modules.semanticSegmentation,
    { implementation: "llm-segmentation", version: "1", parameters: {}, serviceId: "local-llm" });
});

test("external consumers register their own module implementations; versions and availability are reported", async (t) => {
  const custom = { module: "voiceSelection", implementationId: "studio-casting", version: "3", runtime: "available",
    service: "optional", prompt: "optional", label: "Our casting",
    validateParameters(parameters) { if (parameters.pool !== undefined && typeof parameters.pool !== "string") throw new Error("pool must be text"); } };
  const vox = await context(t, { implementations: { modules: [custom] } });
  const info = vox.modules.list().find((item) => item.implementationId === "studio-casting");
  assert.deepEqual([info.runtime, info.director, info.version], ["available", true, "3"]);
  const config = vox.configurations.load({ format: "voxspindle.configuration", version: 2,
    director: { enabled: true }, modules: { voiceSelection: { implementation: "studio-casting", version: "2", parameters: { pool: 1 } },
      speechDirection: { implementation: "someone-elses", version: "1" } } });
  const issues = config.validate().issues;
  assert(issues.some((issue) => issue.code === "module.version" && issue.severity === "warning" && /version 2, available version is 3/.test(issue.message)));
  assert(issues.some((issue) => issue.code === "module.parameters" && /pool must be text/.test(issue.message)));
  assert(issues.some((issue) => issue.code === "module.implementation.unavailable" && issue.path === "modules/speechDirection/implementation"));
  // A context without that registration still opens the file and reports it.
  const plain = await context(t);
  assert(plain.configurations.load(config.toJSON()).validate().issues.some((issue) =>
    issue.code === "module.implementation.unavailable" && issue.path === "modules/voiceSelection/implementation"));
  await assert.rejects(createVoxSpindle({ implementations: { modules: [{ ...custom, runtime: "maybe" }] } }), { code: "VALIDATION" });
  await assert.rejects(createVoxSpindle({ implementations: { modules: [custom, custom] } }), { code: "CONFLICT" });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoxSpindle, FrameworkError } from "../dist/index.js";

/** A custom LLM implementation that logs when its instances open and close. */
function registration(log, create) {
  return { implementationId: "custom", version: "1", validateConfig() {},
    async create(input) {
      log.push(`open:${input.instanceId}`);
      if (create) await create(input);
      return { id: input.instanceId, capabilities: { operations: ["analyze"], abort: "none" },
        async analyze() { return input.config; },
        async test() { return { available: true, diagnostics: [] }; },
        async close() { log.push(`close:${input.instanceId}`); } };
    },
  };
}
/** A configuration of `vox` with one service of the custom implementation. */
function configured(vox, id, model = "m") {
  const config = vox.configurations.create();
  config.services.create({ id, name: id, kind: "llm", implementation: "custom", model });
  return config;
}

test("independent Engines register defaults lazily and isolate configurations", async () => {
  const log = [];
  const registr = registration(log);
  const a = await createVoxSpindle({ implementations: { llm: [registr] } });
  const b = await createVoxSpindle({ implementations: { llm: [registr] } });
  assert.equal(log.length, 0);
  assert(a.services.list().some((item) => item.kind === "tts" && item.implementationId === "mock"));
  const first = configured(a, "same", "a");
  const second = configured(b, "same", "b");
  assert.equal((await first.services.test("same")).available, true);
  await a.close();
  await assert.rejects(first.services.test("same"), { code: "CLOSED" });
  assert.equal((await second.services.test("same")).available, true);
  await b.close();
  // Each operation opens its own instance and releases it.
  assert.deepEqual(log, ["open:same", "close:same", "open:same", "close:same"]);
  // The retired M1 named-instance options are refused explicitly.
  await assert.rejects(createVoxSpindle({ instances: [] }), { code: "VALIDATION", message: /retired in M7/ });
  await assert.rejects(createVoxSpindle({ workspaceRoot: "." }), { code: "VALIDATION", message: /retired in M7/ });
  const c = await createVoxSpindle();
  assert.equal(c.services.create, undefined);
  assert.equal(c.services.get, undefined);
  await c.close();
});

test("validates duplicate registrations, purpose-specific strategies and capabilities", async () => {
  const log = [];
  const valid = registration(log);
  await assert.rejects(createVoxSpindle({ implementations: { llm: [valid, valid] } }), { code: "CONFLICT" });
  await assert.rejects(createVoxSpindle({ behaviors: { technicalSegmentation: {} } }), { code: "VALIDATION" });
  const engine = await createVoxSpindle({ implementations: { llm: [{ ...valid,
    async create(input) {
      const instance = await valid.create(input);
      return { ...instance, capabilities: { operations: ["synthesize"], abort: "none" } };
    },
  }] } });
  const result = await configured(engine, "invalid").services.test("invalid");
  assert.equal(result.available, false);
  assert.match(result.diagnostics[0], /capabilities are invalid/);
  assert.deepEqual(log, ["open:invalid", "close:invalid"]);
  await engine.close();
});

test("failed initialization rolls back owned resources", async () => {
  const log = [];
  const owned = { async close() { log.push("close:owned"); } };
  const borrowed = { async close() { log.push("close:borrowed"); } };
  await assert.rejects(createVoxSpindle({ resources: [{ resource: owned, ownership: "owned" }, { resource: borrowed }, { resource: owned }] }),
    { code: "CONFLICT" });
  assert.deepEqual(log, ["close:owned"]);
});

test("shutdown drains pending factories and shares the close result", async () => {
  const log = [];
  const gate = Promise.withResolvers();
  const engine = await createVoxSpindle({ implementations: { llm: [registration(log, () => gate.promise)] } });
  const config = configured(engine, "busy");
  const pending = config.services.test("busy");
  await new Promise((resolve) => setImmediate(resolve));
  const result = engine.close();
  assert.equal(engine.close(), result);
  await assert.rejects(config.services.test("busy"), { code: "CLOSED" });
  gate.resolve();
  const outcome = await pending.then((value) => value, (error) => error);
  assert.ok(outcome.code === "CLOSED" || outcome.available === false, "work started before close does not complete as usable");
  assert.deepEqual(await result, { released: true, failedResources: 0 });
  assert.throws(() => engine.services.list(), { code: "CLOSED" });
  assert.deepEqual(log, ["open:busy", "close:busy"]);
});

test("resource claims protect caller resources and cleanup continues after a failed disposer", async () => {
  const log = [];
  const owned = { async close() { log.push("owned"); } };
  const borrowed = { async close() { log.push("borrowed"); } };
  const failing = { async close() { throw Error("cleanup failed"); } };
  const first = await createVoxSpindle({ resources: [
    { resource: borrowed }, { resource: owned, ownership: "owned" }, { resource: failing, ownership: "owned" },
  ] });
  await assert.rejects(createVoxSpindle({ resources: [{ resource: owned, ownership: "owned" }] }), { code: "CONFLICT" });
  await assert.rejects(createVoxSpindle({ resources: [{ resource: borrowed, ownership: "owned" }] }), { code: "CONFLICT" });
  const other = await createVoxSpindle({ resources: [{ resource: borrowed }] });
  assert.deepEqual(await first.close(), { released: false, failedResources: 1 });
  assert.deepEqual(await other.close(), { released: true, failedResources: 0 });
  assert.deepEqual(log, ["owned"]);
});

test("default mocks are explicit, bounded and deterministic", async () => {
  const engine = await createVoxSpindle();
  try {
    const config = engine.configurations.create();
    config.services.create({ id: "voice", name: "Mock", kind: "tts", implementation: "mock", model: "mock" });
    config.voices.create({ id: "v", name: "V", serviceId: "voice", source: { type: "native", speaker: "x" } });
    assert.deepEqual((await config.services.test("voice")).diagnostics, ["Deterministic mock"]);
    const result = await config.speech.generate({ voiceId: "v", text: "abc" });
    assert.equal(result.format, "mock");
    assert.deepEqual([...result.bytes], [97, 98, 99]);
    await assert.rejects(config.speech.generate({ voiceId: "v", text: "é".repeat(600) }), { code: "VALIDATION" });
  } finally { await engine.close(); }
});

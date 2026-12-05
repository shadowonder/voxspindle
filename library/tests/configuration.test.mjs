import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";
import { readContainer } from "./fixtures/container.mjs";

async function context(t, options) {
  const vox = await createVoxSpindle(options);
  t.after(() => vox.close());
  return vox;
}
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "vox-config-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
const tts = (extra = {}) => ({ id: "local-tts", name: "Local TTS", kind: "tts", implementation: "openai-speech",
  endpoint: "http://localhost:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", ...extra });
const preset = (extra = {}) => ({ id: "young-female", name: "Young Female", serviceId: "local-tts", voice: "Serena",
  attributes: { gender: "female", age: "young" }, prompt: "用温柔、自然、清晰的少女声音说话。",
  parameters: { language: "Chinese" }, ...extra });

test("services: create, list, update, delete with generated IDs, immutable identity and validation", async (t) => {
  const vox = await context(t);
  const config = vox.configurations.create({ name: "Demo" });
  assert.equal(config.dirty, false);
  const service = config.services.create(tts());
  assert.deepEqual(service.authentication, { mode: "none" });
  assert.deepEqual(service.parameters, {});
  assert.equal(config.dirty, true);
  const generated = config.services.create({ name: "Ollama Local", kind: "llm", implementation: "openai-chat",
    endpoint: "http://localhost:11434/v1", model: "qwen3:4b-instruct" });
  assert.equal(generated.id, "ollama-local");
  assert.equal(config.services.create({ name: "Ollama Local", kind: "llm", implementation: "openai-chat",
    endpoint: "http://localhost:11434/v1" }).id, "ollama-local-2");
  assert.throws(() => config.services.create(tts()), { code: "CONFLICT" });
  assert.deepEqual(config.services.list().map((item) => item.id), ["local-tts", "ollama-local", "ollama-local-2"]);

  const updated = config.services.update("local-tts", { name: "Qwen", timeoutMs: 600000, model: null });
  assert.equal(updated.name, "Qwen");
  assert.equal(updated.timeoutMs, 600000);
  assert.equal("model" in updated, false);
  assert.throws(() => config.services.update("local-tts", { id: "other" }), { code: "VALIDATION" });
  assert.throws(() => config.services.update("missing", { name: "x" }), { code: "VALIDATION" });
  // Structural and implementation-specific validation leave the configuration unchanged.
  for (const bad of [{ kind: "audio" }, { endpoint: "ftp://host" }, { endpoint: "http://user:pw@host/v1" },
    { timeoutMs: 10 }, { parameters: { speeed: 1 } }, { implementation: "nope" }, { color: "red" }]) {
    assert.throws(() => config.services.update("local-tts", bad), { code: "VALIDATION" }, JSON.stringify(bad));
  }
  assert.equal(config.services.get("local-tts").name, "Qwen");
  // Returned objects are copies.
  config.services.get("local-tts").name = "mutated";
  assert.equal(config.services.get("local-tts").name, "Qwen");
  config.services.delete("ollama-local-2");
  assert.equal(config.services.get("ollama-local-2"), undefined);
  assert.deepEqual(config.validate(), { valid: true, issues: [] });
});

test("presets: CRUD, Voice Prompt, attributes and no silently broken references", async (t) => {
  const vox = await context(t);
  const config = vox.configurations.create();
  config.services.create(tts());
  config.services.create({ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: "http://localhost:11434/v1" });

  const created = config.presets.create(preset());
  assert.equal(created.prompt, "用温柔、自然、清晰的少女声音说话。");
  assert.equal(created.description, "");
  assert.deepEqual(created.attributes, { gender: "female", age: "young" });
  assert.equal(config.presets.create({ name: "Narrator", serviceId: "local-tts", voice: "Uncle_Fu" }).id, "narrator");
  assert.equal(config.presets.create({ name: "旁白", serviceId: "local-tts", voice: "Uncle_Fu" }).id, "preset");

  assert.throws(() => config.presets.create(preset({ id: "x", serviceId: "missing" })), { code: "VALIDATION", message: /does not exist/ });
  assert.throws(() => config.presets.create(preset({ id: "x", serviceId: "llm" })), { code: "VALIDATION", message: /not a TTS service/ });
  assert.throws(() => config.presets.create(preset({ id: "x", parameters: { emotion: "sad" } })),
    { code: "VALIDATION", message: /Unsupported generation parameter "emotion"/ });
  assert.throws(() => config.presets.create(preset({ id: "x", voice: "" })), { code: "VALIDATION" });
  assert.throws(() => config.presets.create(preset({ id: "x", attributes: { age: 12 } })), { code: "VALIDATION" });

  const edited = config.presets.update("young-female", { prompt: "用愤怒的语气说话。", model: "other/model" });
  assert.equal(edited.prompt, "用愤怒的语气说话。");
  assert.equal(config.speech.resolve({ presetId: "young-female" }).model, "other/model");
  config.presets.update("young-female", { model: null });
  assert.equal(config.speech.resolve({ presetId: "young-female" }).model, "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice");

  // Deleting or re-kinding a referenced service is refused; nothing changes.
  assert.throws(() => config.services.delete("local-tts"), { code: "CONFLICT", message: /young-female, narrator, preset/ });
  assert.throws(() => config.services.update("local-tts", { kind: "llm", implementation: "openai-chat" }), { code: "VALIDATION" });
  // Declaring the service without instruction support would silently orphan the prompt: refused.
  const refused = (() => { try { config.services.update("local-tts", { parameters: { supportsInstructions: false } }); } catch (e) { return e; } })();
  assert.equal(refused.code, "CAPABILITY");
  assert.equal(refused.issues[0].path, "presets/young-female/prompt");
  assert.equal(config.services.get("local-tts").parameters.supportsInstructions, undefined);
  // Removing the model the presets rely on is also caught.
  assert.throws(() => config.services.update("local-tts", { model: null }), { code: "VALIDATION", message: /model is required/ });

  // M4: presets refer to Voice Identities; the M3 fields resolved to (or created) native identities.
  assert.deepEqual(config.presets.list().map((item) => item.voiceId), ["serena", "uncle-fu", "uncle-fu"]);
  assert.deepEqual(config.voices.list().map((item) => [item.id, item.source.speaker, item.model ?? null]),
    [["serena", "Serena", null], ["uncle-fu", "Uncle_Fu", null], ["serena-2", "Serena", "other/model"]]);
  config.presets.delete("preset");
  config.presets.delete("narrator");
  config.presets.delete("young-female");
  // A service that still has Voice Identities cannot be deleted; delete (or move) the voices first.
  assert.throws(() => config.services.delete("local-tts"), { code: "CONFLICT", message: /voices serena, uncle-fu, serena-2/ });
  for (const voice of config.voices.list()) config.voices.delete(voice.id);
  config.services.delete("local-tts");
  assert.equal(config.validate().valid, true);
});

test("save, reopen and round-trip the exact configuration with an explicit format version", async (t) => {
  const vox = await context(t);
  const root = await directory(t);
  const config = vox.configurations.create({ name: "Live voices", description: "M2 fixtures" });
  config.services.create(tts({ timeoutMs: 600000, parameters: { maxInputCharacters: 1000 } }));
  config.presets.create(preset());
  await assert.rejects(config.save(), { code: "VALIDATION" });
  const path = join(root, "voices.vox");
  assert.deepEqual(await config.save(path), { path });
  assert.equal(config.dirty, false);
  assert.equal(config.path, path);

  // M4: the file is the version 2 container around a schema version 3 payload.
  const container = await readContainer(path);
  assert.equal(container.signature, "\x89VOX\r\n\x1a\n");
  assert.equal(container.containerVersion, 2);
  assert.equal(container.schemaVersion, 3);
  const saved = container.payload;
  assert.equal(saved.format, "voxspindle.configuration");
  assert.equal(saved.version, 3);
  assert.equal(saved.presets[0].prompt, "用温柔、自然、清晰的少女声音说话。");
  assert.deepEqual(saved, config.toJSON());

  const reopened = await vox.configurations.open(path);
  assert.deepEqual(reopened.toJSON(), saved);
  assert.equal(reopened.dirty, false);
  assert.equal(reopened.speech.resolve({ presetId: "young-female" }).instructions, "用温柔、自然、清晰的少女声音说话。");

  // Same-file save after an external change is a stale write.
  reopened.presets.update("young-female", { prompt: "新的提示。" });
  assert.equal(reopened.dirty, true);
  await writeFile(path, JSON.stringify({ ...saved, metadata: { name: "edited elsewhere", description: "" } }));
  await assert.rejects(reopened.save(), { code: "CONFLICT", message: /changed on disk/ });
  await reopened.save(undefined, { overwrite: true });
  assert.equal((await readContainer(path)).payload.presets[0].prompt, "新的提示。");
  // Save as never replaces another existing file implicitly.
  const other = join(root, "other.vox");
  await writeFile(other, "keep");
  await assert.rejects(config.save(other), { code: "CONFLICT", message: /already exists/ });
  assert.equal(await readFile(other, "utf8"), "keep");
  await config.save(other, { overwrite: true });
  assert.equal(config.path, other);
  // Concurrent saves are serialized and both complete.
  config.updateMetadata({ name: "A" });
  await Promise.all([config.save(), config.save()]);
  assert.equal((await readContainer(other)).payload.metadata.name, "A");
});

test("open fails closed on foreign, malformed, future-version and structurally invalid files", async (t) => {
  const vox = await context(t);
  const root = await directory(t);
  const write = async (name, value) => {
    const path = join(root, name);
    await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
    return path;
  };
  const base = { format: "voxspindle.configuration", version: 1, metadata: { name: "", description: "" }, services: [], presets: [] };
  await assert.rejects(vox.configurations.open(join(root, "missing.vox")), { code: "IO" });
  await assert.rejects(vox.configurations.open(await write("a.vox", "{ nope")), { code: "VALIDATION", message: /not valid JSON/ });
  await assert.rejects(vox.configurations.open(await write("b.vox", { hello: 1 })), { code: "VALIDATION" });
  await assert.rejects(vox.configurations.open(await write("c.vox", { ...base, version: 6 })), { code: "VERSION", message: /version 6/ });
  const invalid = await vox.configurations.open(await write("d.vox", { ...base, presets: [{ id: "p" }] })).catch((e) => e);
  assert.equal(invalid.code, "VALIDATION");
  assert(invalid.issues.some((issue) => issue.path === "presets/p/name"));
  await assert.rejects(vox.configurations.open(await write("e.vox", { ...base, extra: true })), { code: "VALIDATION" });
  const dup = { ...tts(), authentication: { mode: "none" }, parameters: {} };
  await assert.rejects(vox.configurations.open(await write("f.vox", { ...base, services: [dup, dup] })),
    { code: "VALIDATION", message: /more than once/ });
});

test("broken references open, are reported, block generation and do not block unrelated edits", async (t) => {
  const vox = await context(t);
  const document = {
    format: "voxspindle.configuration", version: 1, metadata: { name: "Shared", description: "" },
    services: [{ id: "custom", name: "Custom", kind: "tts", implementation: "not-installed", authentication: { mode: "none" }, parameters: {} }],
    presets: [{ ...preset(), serviceId: "gone" }, { ...preset({ id: "uses-custom", serviceId: "custom" }) }],
  };
  const config = vox.configurations.load(document);
  const report = config.validate();
  assert.equal(report.valid, false);
  // M4: the migrated presets' voices carry the service references.
  assert.deepEqual(report.issues.map((issue) => [issue.code, issue.path]).sort(),
    [["implementation.unavailable", "services/custom/implementation"], ["service.missing", "voices/serena/serviceId"]]);
  await assert.rejects(config.speech.generate({ presetId: "young-female", text: "hi" }), { message: /Service "gone" does not exist/ });
  await assert.rejects(config.speech.generate({ presetId: "uses-custom", text: "hi" }), { code: "DEPENDENCY", message: /not-installed/ });
  config.presets.update("young-female", { prompt: "still editable" });
  config.updateMetadata({ description: "edited" });
  // Fixing the reference is allowed and clears the issue.
  config.services.create(tts({ id: "gone" }));
  assert.deepEqual(config.validate().issues.map((issue) => issue.code), ["implementation.unavailable"]);
});

test("credentials stay external: references only, resolved per call, redacted and never persisted", async (t) => {
  const secret = "sk-live-0123456789abcdef";
  const server = await startFakeSpeechServer({ token: secret });
  t.after(() => server.close());
  const resolved = [];
  const vox = await context(t, { secretResolver: { async resolve(ref) { resolved.push(ref); return ref === "env:TTS_KEY" ? secret : undefined; } } });
  const root = await directory(t);
  const config = vox.configurations.create();
  // A pasted secret is not a reference.
  assert.throws(() => config.services.create(tts({ endpoint: server.endpoint, model: server.model,
    authentication: { mode: "bearer", credentialRef: secret } })), { code: "VALIDATION", message: /Never enter the secret/ });
  config.services.create(tts({ endpoint: server.endpoint, model: server.model,
    authentication: { mode: "bearer", credentialRef: "env:TTS_KEY" } }));
  config.presets.create(preset());
  assert.equal(resolved.length, 0, "editing never resolves credentials");
  const audio = await config.speech.generate({ presetId: "young-female", text: "你好" });
  assert.equal(audio.format, "wav");
  assert.equal(server.speechRequests()[0].headers.authorization, `Bearer ${secret}`);
  assert.deepEqual(resolved, ["env:TTS_KEY"]);
  await config.save(join(root, "secure.vox"));
  const file = await readFile(join(root, "secure.vox"), "utf8");
  assert(file.includes("env:TTS_KEY") && !file.includes(secret));
  assert(!JSON.stringify(config.toJSON()).includes(secret));
  assert(!JSON.stringify(audio.settings).includes(secret));

  // A wrong credential: the server echoes the bad key; the message must not contain any secret.
  config.services.update("local-tts", { authentication: { mode: "bearer", credentialRef: "env:OTHER" } });
  const missing = await config.speech.generate({ presetId: "young-female", text: "x" }).catch((e) => e);
  assert.equal(missing.code, "DEPENDENCY");
  assert.match(missing.message, /env:OTHER/);
  const wrong = await createVoxSpindle({ secretResolver: { resolve: async () => "sk-wrong-secret-value" } });
  t.after(() => wrong.close());
  const copy = wrong.configurations.load(config.toJSON());
  const rejected = await copy.speech.generate({ presetId: "young-female", text: "x" }).catch((e) => e);
  assert.equal(rejected.status, 401);
  assert(!rejected.message.includes("sk-wrong-secret-value"), rejected.message);
  assert.match(rejected.message, /\[redacted\]/);
  const probe = await copy.services.test("local-tts");
  assert.equal(probe.available, false);
  assert(!probe.diagnostics.join(" ").includes("sk-wrong-secret-value"));
});

test("custom Provider injection drives direct speech, receives the Voice Prompt and is released per operation", async (t) => {
  const calls = [];
  let open = 0;
  const customTts = {
    implementationId: "studio-voice", version: "1", label: "Custom voice engine",
    validateConfig(config) { if (config.parameters?.bad) throw new Error("bad option"); },
    validateSettings(request) { if (request.settings.pitch !== undefined && typeof request.settings.pitch !== "number") throw new Error("pitch must be a number"); },
    async create({ instanceId, config }) {
      open++;
      return { id: instanceId, capabilities: { operations: ["synthesize"], abort: "none", presentationInstructions: config.parameters.instructions !== false },
        async test() { return { available: true, diagnostics: ["custom ok"] }; },
        async synthesize(request) { calls.push(request); return { bytes: new Uint8Array([1, 2, 3]), format: "pcm" }; },
        async close() { open--; } };
    },
  };
  const vox = await context(t, { implementations: { tts: [customTts] } });
  assert(vox.services.list().some((item) => item.implementationId === "studio-voice" && item.label === "Custom voice engine"));
  const config = vox.configurations.create();
  config.services.create({ id: "mine", name: "Mine", kind: "tts", implementation: "studio-voice", model: "m1" });
  config.presets.create({ id: "p", name: "P", serviceId: "mine", voice: "v1", prompt: "calm", parameters: { pitch: 2 },
    attributes: { timbre: "soft" } });
  assert.throws(() => config.presets.update("p", { parameters: { pitch: "high" } }), { code: "VALIDATION", message: /pitch/ });
  const audio = await config.speech.generate({ presetId: "p", text: "Hello" });
  assert.deepEqual(calls[0], { text: "Hello", model: "m1", voice: "v1", instructions: "calm", settings: { pitch: 2 } });
  assert.equal(audio.mimeType, "application/octet-stream");
  assert.equal(audio.settings.voice, "v1");
  assert.equal("timbre" in calls[0].settings, false, "descriptive attributes are never sent");
  assert.equal(open, 0, "transient instance released");
  assert.deepEqual((await config.services.test("mine")).diagnostics, ["custom ok"]);
  await assert.rejects(config.services.models("mine"), { code: "CAPABILITY", message: /manually/ });
  // An explicitly unsupported prompt is never dropped silently, even when the static checks pass.
  const vox2 = await context(t, { implementations: { tts: [customTts] } });
  const other = vox2.configurations.load({ ...config.toJSON(),
    services: [{ ...config.services.get("mine"), parameters: { instructions: false } }] });
  await assert.rejects(other.speech.generate({ presetId: "p", text: "Hello" }), { code: "CAPABILITY", message: /not discarded/ });
  assert.equal(calls.length, 1);
  assert.equal(open, 0);
});

test("LLM services are configured, tested and discovered without affecting direct speech", async (t) => {
  const server = await startFakeSpeechServer({ model: "qwen3:4b-instruct" });
  t.after(() => server.close());
  const vox = await context(t);
  const config = vox.configurations.create();
  config.services.create({ id: "director-llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: server.endpoint,
    model: "qwen3:4b-instruct", parameters: { temperature: 0.2 } });
  config.services.create({ id: "offline-llm", name: "Offline", kind: "llm", implementation: "openai-chat", endpoint: "http://127.0.0.1:9/v1" });
  assert.throws(() => config.services.update("director-llm", { parameters: { top_k: 3 } }), { code: "VALIDATION" });
  const result = await config.services.test("director-llm");
  assert.equal(result.available, true);
  assert.match(result.diagnostics.join(" "), /"qwen3:4b-instruct" is available/);
  assert.deepEqual(await config.services.models("director-llm"), ["qwen3:4b-instruct"]);
  // An unavailable LLM never blocks TTS.
  config.services.create(tts({ endpoint: server.endpoint, model: "qwen3:4b-instruct" }));
  config.presets.create(preset());
  const audio = await config.speech.generate({ presetId: "young-female", text: "你好" });
  assert.equal(audio.format, "wav");
  assert(server.state.requests.every((request) => request.url !== "/v1/chat/completions" || request.body.messages.at(-1).content === "John"));
  const offline = await config.services.test("offline-llm");
  assert.equal(offline.available, false);
  assert.match(offline.diagnostics[0], /Cannot reach http:\/\/127\.0\.0\.1:9/);
});

test("closed contexts reject configuration work", async () => {
  const vox = await createVoxSpindle();
  const config = vox.configurations.create();
  await vox.close();
  assert.throws(() => config.services.create(tts()), { code: "CLOSED" });
  assert.throws(() => vox.configurations.create(), { code: "CLOSED" });
  await assert.rejects(config.save("/tmp/never.vox"), { code: "CLOSED" });
});

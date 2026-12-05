import { createVoxSpindle, FrameworkError, type LlmProvider, type ModuleRegistration, type ProviderRegistration,
  type TtsProvider } from "@voxspindle/library";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A caller-supplied TTS implementation, injected exactly like a production adapter. It resolves its credential
// reference through the context's secret resolver, as a real adapter does.
const requests: unknown[] = [];
let ttsOpen = 0;
let resolvedKey: string | undefined;
const customTts: ProviderRegistration<TtsProvider> = {
  implementationId: "example-tts",
  version: "1",
  label: "Example in-process TTS",
  validateConfig() {},
  voiceCatalog: () => ({ source: "configured", model: "demo", instructions: true, voices: [
    { voice: "Ava", label: "Ava", description: "Bright example voice.", attributes: { gender: "female" }, parameters: {}, promptLanguage: "en" },
    { voice: "Ben", label: "Ben", description: "Calm example voice.", attributes: { gender: "male" }, parameters: {}, promptLanguage: "en" }] }),
  // The implementation states what each model can do; "demo-clone" clones from 16 kHz mono WAV plus a transcript.
  modelCapabilities: (_config, model) => model === "demo-clone"
    ? { model, sources: ["configured"], voiceSources: { native: "unsupported", reference: "supported" }, instructions: "unsupported",
      parameters: [], referenceAudio: { formats: ["wav"], sampleFormat: "pcm16", sampleRate: 16000, channels: 1, minSeconds: 2, maxSeconds: 20,
        transcript: "required" } }
    : undefined,
  async create({ instanceId, config, secrets }) {
    const auth = (config as { authentication?: { mode: string; credentialRef?: string } }).authentication;
    if (auth?.credentialRef) resolvedKey = await secrets.resolve(auth.credentialRef);
    ttsOpen++;
    return {
      id: instanceId,
      capabilities: { operations: ["synthesize"], abort: "none", presentationInstructions: true, referenceVoice: true },
      async test() { return { available: true, diagnostics: ["Example TTS ready"] }; },
      async synthesize(request) {
        requests.push(request);
        const voice = request.reference ? `reference(${request.reference.audio.length} bytes, "${request.reference.transcript}")` : request.voice;
        return { bytes: new TextEncoder().encode(`${voice}:${request.text}`), format: "txt", mimeType: "text/plain" };
      },
      async close() { ttsOpen--; },
    };
  },
};
// A custom LLM implementation and typed behavior overrides compose with the built-ins.
let llmDisposed = false;
const customLlm: ProviderRegistration<LlmProvider> = {
  implementationId: "example-mock",
  version: "1",
  validateConfig() {},
  async create({ instanceId }) {
    return {
      id: instanceId,
      capabilities: { operations: ["analyze", "complete"], abort: "none" },
      async test() { return { available: true, diagnostics: ["Example mock"] }; },
      async analyze({ source }) { return { source }; },
      async complete({ messages }) { return { text: JSON.stringify({ characters: [{ name: messages[0]!.content.slice(-2) }] }) }; },
      async close() { llmDisposed = true; },
    };
  },
};
// The consumer's own module implementation, registered through the same extension mechanism.
const casting: ModuleRegistration = { module: "voiceSelection", implementationId: "game-casting", version: "2", runtime: "available",
  label: "Our game's casting table", service: "none", prompt: "none" };

process.env.EXAMPLE_TTS_KEY = "example-env-secret";
const directory = await mkdtemp(join(tmpdir(), "voxspindle-example-"));
const vox = await createVoxSpindle({
  implementations: { tts: [customTts], llm: [customLlm], modules: [casting] },
  behaviors: { technicalSegmentation: { split: ({ text }) => [{ start: 0, end: text.length }] } },
  secretResolver: { resolve: async (ref) => ref.startsWith("env:") ? process.env[ref.slice(4)] : undefined },
});
try {
  assert(vox.modules.list().some((item) => item.implementationId === "game-casting" && item.runtime === "available"));

  // ---- A complete project configuration, built headlessly.
  const config = vox.configurations.create({ name: "Headless example" });
  config.services.create({ id: "in-process", name: "In-process TTS", kind: "tts", implementation: "example-tts", model: "demo",
    authentication: { mode: "bearer", credentialRef: "env:EXAMPLE_TTS_KEY" } });
  config.services.create({ id: "llm", name: "Example LLM", kind: "llm", implementation: "example-mock", model: "m" });
  // The custom LLM runs through the configuration like any built-in service; closing the Library disposes it.
  assert.equal((await config.services.test("llm")).available, true);
  config.updateDefaults({ ttsServiceId: "in-process" });
  const auto = [config.presets.generate(), config.presets.generate()];
  assert.deepEqual(auto.map((preset) => config.speech.resolve({ presetId: preset.id }).voice).sort(), ["Ava", "Ben"]);
  config.presets.create({ id: "manual", name: "Manual", serviceId: "in-process", voice: "Ava", prompt: "Speak warmly." });
  config.attributes.create({ id: "gender", name: "Gender", type: "select", options: ["male", "female"], voiceAttribute: "gender" });
  config.attributes.create({ id: "occupation", name: "Occupation", type: "text" });
  config.modules.set("technicalSegmentation", { implementation: "sentence-chunking", parameters: { maxCharacters: 500 } });
  // Director: enabling it with an LLM service that has a model is enough; unbound modules use the built-in pipeline.
  assert.equal(config.director.readiness().state, "off");
  config.director.update({ enabled: true, serviceId: "llm" });
  assert.equal(config.director.readiness().state, "ready");
  config.modules.set("voiceSelection", { implementation: "game-casting" });
  assert.deepEqual(config.director.readiness().modules.map((item) => item.source), ["default", "default", "configured", "default"]);
  config.director.update({ enabled: false });
  assert.throws(() => config.modules.delete("voiceSelection"), { code: "CONFLICT" }, "a disabled Director is locked, not lost");
  assert.equal(config.validate().valid, true, JSON.stringify(config.validate().issues));

  // Stored credential + password: the container is protected.
  config.credentials.set("backup-key", "stored-example-secret");
  config.services.create({ id: "backup", name: "Backup TTS", kind: "tts", implementation: "example-tts", model: "demo",
    authentication: { mode: "bearer", credentialRef: "stored:backup-key" } });
  await config.setPassword("example password");
  const file = join(directory, "example.vox");
  await config.save(file);
  assert(!(await readFile(file)).includes(Buffer.from("stored-example-secret")));
  await assert.rejects(vox.configurations.open(file), { code: "LOCKED" });
  const reopened = await vox.configurations.open(file, { password: "example password" });
  assert.deepEqual(reopened.toJSON(), config.toJSON());
  assert.equal((await vox.configurations.inspect(file)).protected, true);

  const offline = await reopened.speech.generate({ presetId: "manual", text: "Hello" });
  assert.equal(new TextDecoder().decode(offline.bytes), "Ava:Hello");
  assert.deepEqual(requests[0], { text: "Hello", model: "demo", voice: "Ava", instructions: "Speak warmly.", settings: {} });
  assert.equal(resolvedKey, "example-env-secret", "the external credential reference resolved");
  assert.equal(ttsOpen, 0);
  const saved = await vox.audio.save(offline, join(directory, "offline.txt"));
  assert.equal(await readFile(saved.path, "utf8"), "Ava:Hello");
  console.log(`Configuration "${reopened.metadata.name}": ${reopened.presets.list().length} presets, ` +
    `${reopened.attributes.list().length} attributes, ${reopened.modules.list().filter((item) => item.binding).length} modules; ` +
    "saved protected, reopened with its password and spoke offline");

  // ---- An early (schema version 1) JSON file: read, then explicit migration to a new container.
  const early = join(directory, "early.vox");
  await writeFile(early, JSON.stringify({ format: "voxspindle.configuration", version: 1, metadata: { name: "Early", description: "" },
    services: [{ id: "in-process", name: "In-process", kind: "tts", implementation: "example-tts", model: "demo",
      authentication: { mode: "none" }, parameters: {} }],
    presets: [{ id: "old", name: "Old", description: "", serviceId: "in-process", voice: "Ben", attributes: { age: "adult" },
      prompt: "", parameters: {} }] }));
  const legacy = await vox.configurations.open(early);
  assert.deepEqual([legacy.origin, legacy.migratedFrom], ["json", 1]);
  await assert.rejects(legacy.save(), { code: "VERSION" });
  const migrated = await vox.configurations.migrate(early, join(directory, "early-migrated.vox"));
  assert.equal((await vox.configurations.open(migrated.path)).presets.get("old")?.attributes.age, "adult");
  console.log("Schema 1 configuration read in memory and migrated explicitly; the original file was not modified");

  // ---- Offline: a reference voice with a custom implementation, prepared audio and an embedded asset.
  const voices = vox.configurations.create({ name: "Offline voices" });
  voices.services.create({ id: "cloner", name: "In-process cloner", kind: "tts", implementation: "example-tts", model: "demo-clone",
    authentication: { mode: "bearer", credentialRef: "env:EXAMPLE_TTS_KEY" } });
  const requirements = voices.services.capabilities("cloner").referenceAudio!;
  // Any recording works; here a synthetic 44.1 kHz stereo tone stands in for one.
  const seconds = 3;
  const recording = vox.audio.encodeWav({ sampleRate: 44100, channels: [0, 1].map((phase) =>
    Float32Array.from({ length: 44100 * seconds }, (_, index) => 0.3 * Math.sin(2 * Math.PI * 220 * index / 44100 + phase))) });
  const prepared = await vox.audio.prepare(recording, { requirements, normalize: true });
  assert.deepEqual([prepared.info.sampleRate, prepared.info.channels, prepared.validation.valid], [16000, 1, true]);
  const transcript = "A steady tone.";
  const draft = await voices.speech.generate({ voice: { serviceId: "cloner", source: { type: "reference", audio: prepared.bytes, transcript } },
    text: "Testing" });
  assert.equal(new TextDecoder().decode(draft.bytes), `reference(${prepared.bytes.length} bytes, "${transcript}"):Testing`);
  assert.deepEqual([voices.assets.list(), voices.voices.list()], [[], []], "a draft test changes nothing");
  const voice = voices.voices.create({ name: "Tone", serviceId: "cloner", source: { type: "reference", audio: prepared.bytes, transcript } });
  voices.presets.create({ id: "tone", name: "Tone", voiceId: voice.id });
  await voices.save(join(directory, "voices.vox"));
  await mkdir(join(directory, "elsewhere"));
  await copyFile(join(directory, "voices.vox"), join(directory, "elsewhere", "voices.vox"));
  const carried = await vox.configurations.open(join(directory, "elsewhere", "voices.vox"));
  assert.equal(new TextDecoder().decode((await carried.speech.generate({ presetId: "tone", text: "Again" })).bytes),
    `reference(${prepared.bytes.length} bytes, "${transcript}"):Again`);
  assert.throws(() => carried.voices.create({ name: "Bad", serviceId: "cloner", source: { type: "native", speaker: "Ava" } }), { code: "CAPABILITY" });
  console.log(`Reference voice prepared (${prepared.steps.join(" → ")}), tested unsaved, saved with its audio and spoken from a copied file`);

  // ---- The exact configuration Studio saved, when provided, and real speech from it.
  if (process.env.VOXSPINDLE_CONFIG) {
    const studio = await vox.configurations.open(process.env.VOXSPINDLE_CONFIG,
      process.env.VOXSPINDLE_CONFIG_PASSWORD ? { password: process.env.VOXSPINDLE_CONFIG_PASSWORD } : {});
    const presets = studio.presets.list();
    console.log(`Opened Studio project "${studio.metadata.name}" (schema ${studio.schemaVersion}): ${presets.length} presets, ` +
      `${studio.attributes.list().length} attributes, Director ${studio.director.readiness().state}`);
    const target = presets.find((preset) => studio.services.get(studio.voices.get(preset.voiceId)?.serviceId ?? "")?.implementation === "openai-speech");
    if (target) {
      try {
        const live = await studio.speech.generate({ presetId: target.id, text: "哥，我们什么时候才能到家啊？" });
        const out = process.env.VOXSPINDLE_EXAMPLE_OUTPUT ?? join(directory, "studio-config.wav");
        await vox.audio.save(live, out, { overwrite: true });
        console.log(`Live TTS from the Studio project (${target.name}): ${live.audio?.durationSeconds}s ${live.format} in ${live.elapsedMs} ms → ${out}`);
      } catch (error) {
        if (!(error instanceof FrameworkError) || error.code !== "UNAVAILABLE") throw error;
        console.log(`Live TTS skipped: ${error.message}`);
      }
    }
  }
} finally {
  assert.equal((await vox.close()).released, true);
  await rm(directory, { recursive: true, force: true });
}
assert.equal(llmDisposed, true);
console.log("Independent consumer managed a complete configuration through the public Library and closed");

import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { refusedEndpoint, startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
async function context(t, options) {
  const vox = await createVoxSpindle(options);
  t.after(() => vox.close());
  return vox;
}
const tts = (endpoint, extra = {}) => ({ id: "local", name: "Local", kind: "tts", implementation: "openai-speech", endpoint,
  model: customVoice, ...extra });

test("known model profiles distinguish CustomVoice and Base; unknown models stay unknown", async (t) => {
  const vox = await context(t);
  const config = vox.configurations.create();
  config.services.create(tts("http://127.0.0.1:9/v1"));
  const custom = config.services.capabilities("local");
  assert.deepEqual([custom.profile, custom.voiceSources, custom.instructions, custom.sources],
    ["qwen3-tts-customvoice", { native: "supported", reference: "unsupported" }, "supported", ["profile"]]);
  assert.equal(custom.voices.length, 9);
  assert.equal(custom.referenceAudio, undefined);
  assert.deepEqual(custom.parameters, ["language", "responseFormat"]);
  assert(custom.languages.includes("Chinese") && custom.languages.includes("Auto"));

  const clone = config.services.capabilities("local", { model: base });
  assert.deepEqual([clone.profile, clone.voiceSources, clone.instructions, clone.voices],
    ["qwen3-tts-base", { native: "unsupported", reference: "supported" }, "unsupported", undefined]);
  assert.deepEqual(clone.referenceAudio, { formats: ["wav"], sampleFormat: "pcm16", sampleRate: 24000, channels: 1, minSeconds: 3,
    maxSeconds: 30, maxBytes: 2097152, transcript: "required" });
  // The model profile is matched case-insensitively; 0.6B instruction support is not documented and stays unknown.
  assert.equal(config.services.capabilities("local", { model: "qwen/qwen3-tts-12hz-0.6b-customvoice" }).instructions, "unknown");

  // A speech endpoint does not imply cloning: an unknown model has native speakers by the API contract, nothing else known.
  const unknown = config.services.capabilities("local", { model: "vendor/tts-x" });
  assert.deepEqual([unknown.voiceSources, unknown.instructions, unknown.voices, unknown.referenceAudio, unknown.sources],
    [{ native: "supported", reference: "unknown" }, "unknown", undefined, undefined, []]);
  assert.equal(config.services.voices("local", { model: base }), undefined);
  assert.equal(config.services.voices("local").source, "built-in");
});

test("explicit per-model configuration completes unknown models and overrides profiles for that service", async (t) => {
  const vox = await context(t);
  const config = vox.configurations.create();
  config.services.create(tts("http://127.0.0.1:9/v1", { parameters: { models: {
    "vendor/clone-1": { label: "Vendor Clone", native: false, reference: true, instructions: false, languages: ["English"],
      referenceAudio: { sampleRate: 16000, channels: 1, minSeconds: 1, maxSeconds: 20, transcript: "optional",
        audioField: "reference_audio", transcriptField: "reference_text" } },
    [customVoice]: { voices: ["Vivian", "Serena"] },
  } } }));
  const vendor = config.services.capabilities("local", { model: "vendor/clone-1" });
  assert.deepEqual([vendor.label, vendor.voiceSources, vendor.instructions, vendor.languages, vendor.sources],
    ["Vendor Clone", { native: "unsupported", reference: "supported" }, "unsupported", ["English"], ["configured"]]);
  assert.deepEqual(vendor.referenceAudio, { formats: ["wav"], sampleRate: 16000, channels: 1, minSeconds: 1, maxSeconds: 20, transcript: "optional" },
    "request field names stay inside the Provider");
  const custom = config.services.capabilities("local");
  assert.deepEqual(custom.voices.map((voice) => voice.voice), ["Vivian", "Serena"]);
  assert.deepEqual(custom.sources, ["profile", "configured"]);
  assert.throws(() => config.services.update("local", { parameters: { models: { x: { reference: "yes" } } } }), { code: "VALIDATION" });
  assert.throws(() => config.services.update("local", { parameters: { models: { x: { parameters: ["pitch"] } } } }), { code: "VALIDATION" });
  // The M2 service-wide flag is explicit configuration too.
  config.services.create(tts("http://127.0.0.1:9/v1", { id: "plain", name: "Plain", parameters: { supportsInstructions: false } }));
  assert.equal(config.services.capabilities("plain").instructions, "unsupported");
});

test("discovery lists models with their capabilities, never changes the configuration, and survives a failed listing", async (t) => {
  const server = await startFakeSpeechServer({ models: [customVoice, base] });
  t.after(() => server.close());
  const vox = await context(t);
  const config = vox.configurations.create();
  config.services.create(tts(server.endpoint));
  const before = JSON.stringify(config.toJSON());
  const revision = config.revision;
  const discovery = await config.services.discover("local");
  assert.deepEqual([discovery.reachable, discovery.listing], [true, true]);
  assert.deepEqual(discovery.models.map((item) => [item.model, item.listed, item.isDefault, item.capabilities.voiceSources]),
    [[customVoice, true, true, { native: "supported", reference: "unsupported" }], [base, true, false, { native: "unsupported", reference: "supported" }]]);
  assert.deepEqual(discovery.models[0].capabilities.sources, ["remote", "profile"]);
  assert.equal(JSON.stringify(config.toJSON()), before, "discovery is non-destructive");
  assert.equal(config.revision, revision);

  // Import selected or all native speakers; repeating an import creates no duplicates and overwrites nothing.
  const first = config.voices.import("local", { speakers: ["vivian", "Serena"] });
  assert.deepEqual(first.created.map((voice) => [voice.id, voice.name, voice.source.speaker, voice.model]),
    [["vivian", "Vivian", "Vivian", customVoice], ["serena", "Serena", "Serena", customVoice]]);
  assert.deepEqual(first.created[0].attributes, { gender: "female", age: "young", timbre: "bright, slightly edgy", nativeLanguage: "Chinese" });
  config.voices.update("vivian", { attributes: { gender: "female", note: "mine" } });
  const all = config.voices.import("local");
  assert.deepEqual(all.existing.map((voice) => voice.id), ["vivian", "serena"]);
  assert.equal(all.created.length, 7);
  assert.deepEqual(config.voices.get("vivian").attributes, { gender: "female", note: "mine" }, "user edits are kept");
  assert.equal(config.voices.import("local").created.length, 0);
  assert.throws(() => config.voices.import("local", { speakers: ["Nobody"] }), { code: "VALIDATION", message: /"Nobody" is not a speaker/ });
  assert.throws(() => config.voices.import("local", { model: base }), { code: "CAPABILITY", message: /no built-in speakers/ });
  assert.throws(() => config.voices.import("local", { model: "vendor/x" }), { code: "VALIDATION", message: /speakers .* are not known/ });

  // A failed listing reports why, still describes the configured model, and leaves the service untouched.
  config.services.create(tts(await refusedEndpoint(), { id: "down", name: "Down" }));
  const down = await config.services.discover("down");
  assert.equal(down.reachable, false);
  assert.match(down.diagnostics[0], /connection refused/);
  assert.deepEqual(down.models.map((item) => [item.model, item.listed]), [[customVoice, false]]);
  assert(config.services.get("down"));
  await assert.rejects(config.services.discover("nope"), { code: "VALIDATION" });
});

test("M4 follow-up: a migrated M2 project discovers Base next to its default CustomVoice without any change", async (t) => {
  const server = await startFakeSpeechServer({ models: [customVoice, base] });
  t.after(() => server.close());
  const vox = await context(t);
  const config = vox.configurations.load({ format: "voxspindle.configuration", version: 1, metadata: { name: "Old M2", description: "" },
    services: [{ ...tts(server.endpoint), authentication: { mode: "none" }, timeoutMs: 600000, parameters: { maxInputCharacters: 1000 } }],
    presets: [{ id: "gentle", name: "Gentle", description: "", serviceId: "local", voice: "Vivian", attributes: {}, prompt: "", parameters: {} }] });
  assert.equal(config.migratedFrom, 1);
  assert.equal(config.services.capabilities("local").voiceSources.reference, "unsupported", "the default model cannot clone");
  const before = JSON.stringify(config.toJSON());
  const discovery = await config.services.discover("local");
  const clone = discovery.models.find((item) => item.capabilities.voiceSources.reference === "supported");
  assert.deepEqual([clone?.model, clone?.isDefault, clone?.listed], [base, false, true]);
  assert.deepEqual(clone.capabilities.referenceAudio, { formats: ["wav"], sampleFormat: "pcm16", sampleRate: 24000, channels: 1, minSeconds: 3,
    maxSeconds: 30, maxBytes: 2097152, transcript: "required" });
  assert.deepEqual(config.services.capabilities("local", { model: clone.model }).referenceAudio, clone.capabilities.referenceAudio);
  assert.equal(JSON.stringify(config.toJSON()), before, "default model, identities and presets unchanged; nothing imported");
  assert.equal(config.dirty, false);
});

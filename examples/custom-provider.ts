// Custom provider integration: an independent TypeScript consumer adds its own TTS API to the packaged Library.
// The provider implements only speech generation; model and voice discovery, capability profiles and detection are
// optional and fall back predictably. Runs offline: the "service" is an in-process function.
import { createVoxSpindle, FrameworkError, type ProviderRegistration, type TtsProvider } from "@voxspindle/library";
import assert from "node:assert/strict";

/** A stand-in for some HTTP API: returns a short 16-bit mono WAV whose length depends on the text. */
function fakeApi(text: string, speaker: string): Uint8Array {
  const rate = 16_000;
  const frames = rate * Math.min(2, 0.1 + text.length / 40);
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, value: string) => [...value].forEach((char, index) => { bytes[at + index] = char.charCodeAt(0); });
  tag(0, "RIFF"); view.setUint32(4, 36 + frames * 2, true); tag(8, "WAVE"); tag(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, frames * 2, true);
  const pitch = speaker === "low" ? 110 : 220;
  for (let index = 0; index < frames; index++) view.setInt16(44 + index * 2, Math.round(Math.sin((2 * Math.PI * pitch * index) / rate) * 8000), true);
  return bytes;
}

// 1. The minimal registration: identity, config validation and an instance that can synthesize.
const myTts: ProviderRegistration<TtsProvider> = {
  implementationId: "my-tts",
  version: "1",
  label: "My TTS API",
  validateConfig(config) {
    if (typeof config !== "object" || config === null) throw new FrameworkError("VALIDATION", "my-tts.config", "Expected an object");
  },
  async create({ instanceId }) {
    return {
      id: instanceId,
      capabilities: { operations: ["synthesize"], abort: "none" },
      async test() { return { available: true, diagnostics: ["in-process"] }; },
      async close() {},
      async synthesize(request) {
        if (!request.voice) throw new FrameworkError("CAPABILITY", "my-tts.synthesize", "A speaker is required");
        return { bytes: fakeApi(request.text, request.voice), format: "wav", mimeType: "audio/wav" };
      },
    };
  },
};

const vox = await createVoxSpindle({ implementations: { tts: [myTts] } });
try {
  // 2. It is listed next to the built-in providers; it declares no discovery and takes no part in detection.
  const info = vox.services.info("tts", "my-tts");
  assert.deepEqual([info?.label, info?.discovery, info?.detection], ["My TTS API", undefined, false]);
  console.log(`providers: ${vox.services.list().filter((item) => item.kind === "tts" && item.implementationId !== "mock")
    .map((item) => item.implementationId).join(", ")}`);

  // 3. Explicit selection: a service uses it like any other implementation.
  const config = vox.configurations.create({ name: "Custom provider" });
  config.services.create({ id: "mine", name: "Mine", kind: "tts", implementation: "my-tts", model: "v1" });

  // 4. Optional operations fall back: no listing, no remote voices, honest unknowns.
  const discovery = await config.services.discover("mine");
  const voices = await config.services.discoverVoices("mine");
  const capabilities = config.services.capabilities("mine");
  assert.deepEqual([discovery.listing, voices.source, capabilities.voiceSources.reference], [false, "none", "unknown"]);

  // 5. Voices, a preset and speech through the same SDK calls as any built-in provider.
  config.voices.create({ id: "low", name: "Low", serviceId: "mine", source: { type: "native", speaker: "low" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "low" });
  assert.equal(config.speech.check({ presetId: "narrator" }).ready, true);
  const audio = await config.speech.generate({ presetId: "narrator", text: "Hello from a custom provider." });
  assert.equal(audio.format, "wav");
  // The provider reported no audio facts; the Library can establish them from the bytes.
  const facts = await vox.audio.inspect(audio.bytes);
  console.log(`custom provider: ${audio.bytes.length} bytes, ${facts.durationSeconds} s at ${facts.sampleRate} Hz`);

  // 6. Unknown reference support is never treated as supported.
  const reason = config.speech.check({ voice: { serviceId: "mine", source: { type: "reference", audio: audio.bytes, transcript: "Hello." } } });
  assert.deepEqual(reason.issues.map((issue) => issue.code), ["voice.reference.unknown"]);
  console.log("custom provider example passed");
} finally {
  await vox.close();
}

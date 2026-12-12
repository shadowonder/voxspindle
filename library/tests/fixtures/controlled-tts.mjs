// Deterministic in-process TTS for the speech runtime tests (038, 040): each request's duration, failure and release
// are controlled by the test; nothing leaves the process.
import { createVoxSpindle } from "../../dist/index.js";
import { wav } from "./fake-speech-server.mjs";

export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
});

/** A TTS implementation whose requests last `delay(text)` ms, fail for `fail(text)`, and can be held until released. */
export function controlledTts() {
  const log = { calls: [], active: 0, max: 0, byEndpoint: {}, maxByEndpoint: {}, aborted: 0 };
  const control = { delay: () => 20, fail: () => false, holds: new Map() };
  const hold = (text) => { let release; const promise = new Promise((resolve) => { release = resolve; }); control.holds.set(text, { promise, release }); return release; };
  const registration = {
    implementationId: "controlled", version: "1", validateConfig() {},
    modelCapabilities: (_config, model) => model === "clone"
      ? { model, sources: ["configured"], voiceSources: { native: "unsupported", reference: "supported" }, instructions: "unsupported", parameters: [],
        referenceAudio: { formats: ["wav"], transcript: "required" } }
      : { model, sources: ["configured"], voiceSources: { native: "supported", reference: "unsupported" }, instructions: "supported",
        parameters: ["speed", "language"] },
    async create({ instanceId, config }) {
      const endpoint = config.endpoint ?? "none";
      return {
        id: instanceId,
        capabilities: { operations: ["synthesize"], abort: "best-effort", presentationInstructions: true, referenceVoice: true },
        async test() { return { available: true, diagnostics: [] }; },
        async synthesize(request, ctx) {
          log.calls.push({ text: request.text, voice: request.voice, model: request.model, endpoint, instructions: request.instructions,
            settings: request.settings, reference: !!request.reference });
          log.active++; log.max = Math.max(log.max, log.active);
          log.byEndpoint[endpoint] = (log.byEndpoint[endpoint] ?? 0) + 1;
          log.maxByEndpoint[endpoint] = Math.max(log.maxByEndpoint[endpoint] ?? 0, log.byEndpoint[endpoint]);
          try {
            const held = control.holds.get(request.text);
            if (held) await Promise.race([held.promise, new Promise((_, reject) => ctx.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))]);
            await sleep(control.delay(request.text), ctx.signal);
            if (control.fail(request.text)) throw new Error(`refused: ${request.text}`);
            const bytes = new Uint8Array(wav(2400 + request.text.length * 10));
            return { bytes, format: "wav", mimeType: "audio/wav" };
          } catch (error) {
            if (ctx.signal?.aborted) log.aborted++;
            throw error;
          } finally { log.active--; log.byEndpoint[endpoint]--; }
        },
        async close() {},
      };
    },
  };
  return { registration, log, control, hold };
}

export async function setup(t, options = {}) {
  const tts = controlledTts();
  const vox = await createVoxSpindle({ implementations: { tts: [tts.registration] }, ...options });
  t.after(() => vox.close());
  const config = vox.configurations.create({ name: "Runtime" });
  config.services.create({ id: "gpu-a", name: "A", kind: "tts", implementation: "controlled", endpoint: "http://gpu-a/v1", model: "m1" });
  config.services.create({ id: "gpu-b", name: "B", kind: "tts", implementation: "controlled", endpoint: "http://gpu-b/v1", model: "m1" });
  config.voices.create({ id: "ava", name: "Ava", serviceId: "gpu-a", source: { type: "native", speaker: "Ava" } });
  config.voices.create({ id: "ben", name: "Ben", serviceId: "gpu-a", source: { type: "native", speaker: "Ben" } });
  config.voices.create({ id: "cal", name: "Cal", serviceId: "gpu-b", source: { type: "native", speaker: "Cal" } });
  config.voices.create({ id: "ava2", name: "Ava on m2", serviceId: "gpu-a", model: "m2", source: { type: "native", speaker: "Ava" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "ava" });
  config.presets.create({ id: "calm", name: "Calm", voiceId: "ava", prompt: "Calm and slow." });
  config.presets.create({ id: "other", name: "Other server", voiceId: "cal" });
  return { vox, config, ...tts };
}
export const sentences = (count, prefix = "Sentence") => Array.from({ length: count }, (_, index) => `${prefix} number ${index + 1} is long enough.`).join(" ");


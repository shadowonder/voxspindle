import { FrameworkError, isRecord } from "../contracts/index.js";
import type { Capabilities, OperationContext, ProviderInstance, Registrations } from "../contracts/index.js";
import { cosyVoice } from "./cosyvoice.js";
import { elevenLabs } from "./elevenlabs.js";
import { mlxAudio } from "./mlx-audio.js";
import { openAiChat, openAiSpeech } from "./openai.js";
import { qwenMlx } from "./qwen.js";

export { cosyVoice } from "./cosyvoice.js";
export { gatherEvidence } from "./detect.js";
export { elevenLabs } from "./elevenlabs.js";
export { mlxAudio } from "./mlx-audio.js";
export { openAiChat, openAiSpeech } from "./openai.js";
export { qwenMlx } from "./qwen.js";

function base(id: string, capabilities: Capabilities): ProviderInstance & { check(ctx?: OperationContext): void } {
  let closed = false;
  function check(ctx?: OperationContext) {
    if (closed) throw new FrameworkError("CLOSED", "mock", "Mock provider is closed");
    if (ctx?.signal?.aborted) throw new FrameworkError("CANCELLED", "mock", "Mock request cancelled");
  }
  return {
    id, capabilities: Object.freeze({ ...capabilities, operations: Object.freeze([...capabilities.operations]) }), check,
    async close() { closed = true; },
    async test(ctx) { check(ctx); return { available: true, diagnostics: ["Deterministic mock"] }; },
  };
}

// Mocks accept an optional label, plus the generic service-definition fields a project configuration passes.
const serviceFields = ["endpoint", "model", "authentication", "timeoutMs", "parameters"];
function validateConfig(value: unknown): void {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "label" && !serviceFields.includes(key)) ||
      (Object.hasOwn(value, "label") && (typeof value.label !== "string" || value.label.length > 128))) {
    throw new FrameworkError("VALIDATION", "mock.config", "Mock configuration accepts an optional short label");
  }
}

export function mockRegistrations(): Registrations {
  const common = { implementationId: "mock", version: "1", label: "Deterministic test mock", validateConfig };
  return {
    llm: [{ ...common, async create({ instanceId, config }) {
      const label = isRecord(config) ? config.label ?? "mock" : "mock";
      const mock = base(instanceId, { operations: ["analyze"], abort: "best-effort" });
      return { ...mock, async analyze({ source }, ctx) { mock.check(ctx); return { mock: true, label, source }; } };
    } }],
    tts: [{ ...common, async create({ instanceId }) {
      const mock = base(instanceId, { operations: ["synthesize"], abort: "best-effort",
        inputLimit: { max: 1024, unit: "utf8Bytes" }, outputFormats: ["mock"] });
      return { ...mock, async synthesize({ text }, ctx) {
        mock.check(ctx);
        // Fixture bytes deliberately use a distinct format and cannot be mistaken for playable audio.
        if (text.length > 1024) throw new FrameworkError("VALIDATION", "mock.tts", "Mock input is too large");
        const bytes = new TextEncoder().encode(text);
        if (bytes.length > 1024) throw new FrameworkError("VALIDATION", "mock.tts", "Mock input is too large");
        return { bytes, format: "mock" };
      } };
    } }],
    audio: [{ ...common, async create({ instanceId }) {
      const mock = base(instanceId, { operations: ["probe"], abort: "best-effort" });
      return { ...mock, async process({ kind, inputs }, ctx) {
        mock.check(ctx);
        if (kind !== "probe") throw new FrameworkError("CAPABILITY", "mock.audio", "Mock supports probe only");
        return { metadata: { mock: true, inputs: inputs.length } };
      } };
    } }],
  };
}

/** Library defaults: deterministic mocks for offline tests plus the built-in service adapters. */
export function defaultRegistrations(): Registrations {
  const mocks = mockRegistrations();
  return { ...mocks, llm: [...mocks.llm!, openAiChat], tts: [...mocks.tts!, openAiSpeech, qwenMlx, mlxAudio, cosyVoice, elevenLabs] };
}

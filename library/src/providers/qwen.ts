import type { ServiceEvidence } from "../contracts/index.js";
import { qwenProfile, qwenReference } from "./models.js";
import { openAiStyleSpeech } from "./openai.js";
import type { SpeechProtocol } from "./speech.js";

// qwen-mlx: the local Qwen3-TTS MLX server ("Qwen3-TTS MLX Server" 2.0.0). Same OpenAI-style request shape as
// openai-speech, plus the server's own contract: `language`, `instructions`, and reference voices as `ref_audio`
// (raw base64 of a 24 kHz mono PCM16 WAV, 3–30 s, ≤ 2 MiB) with `ref_text`. The request schema has no `speed`.
const protocol: SpeechProtocol = Object.freeze({
  id: "qwen-mlx", parameters: Object.freeze(["language", "responseFormat"] as const), unknownParameters: Object.freeze(["language", "responseFormat"] as const),
  unknown: Object.freeze({ native: "supported", reference: "unknown", instructions: "unknown" } as const),
  profile: qwenProfile, reference: qwenReference,
});

const qwenModel = (model: string) => /qwen3-tts/i.test(model);

export const qwenMlx = openAiStyleSpeech({
  implementationId: "qwen-mlx", version: "1", label: "Qwen3-TTS MLX server",
  description: "The local Qwen3-TTS MLX server: OpenAI-style /audio/speech with language, instructions and ref_audio/ref_text reference voices.",
  protocol,
  recognize(evidence: ServiceEvidence) {
    const { openapi, models } = evidence;
    if (openapi?.title === "Qwen3-TTS MLX Server") {
      return { match: "recognized", reasons: [`The server identifies itself as "Qwen3-TTS MLX Server" ${openapi.version ?? ""}`.trim() + "."] };
    }
    const fields = openapi?.speechFields ?? [];
    if (["ref_audio", "ref_text", "language", "instructions"].every((field) => fields.includes(field)) && !fields.includes("lang_code")) {
      return { match: "compatible", reasons: ["The speech request schema has language, instructions, ref_audio and ref_text, like the Qwen3-TTS server."] };
    }
    if (models?.some(qwenModel)) {
      return { match: "compatible", reasons: ["The service lists Qwen3-TTS models. A model ID identifies the model family, not the server's API."] };
    }
    return undefined;
  },
});

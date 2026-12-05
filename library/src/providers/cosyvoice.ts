import { FrameworkError, isRecord } from "../contracts/index.js";
import type { Json, ModelCapabilities, OperationContext, ProviderRegistration, TtsProvider, TtsRequest } from "../contracts/index.js";
import { pcm16Wav, wavFacts } from "./audio.js";
import { call, checkServiceConfig, readLimited, rejectStatus, resolveHttpConfig } from "./http.js";
import type { HttpServiceConfig } from "./http.js";
import { cosyVoiceProfile } from "./models.js";
import { checkSpeechRequest, checkText, interrupted, invalid, maxAudioBytes, resolveModel, speechOptions } from "./speech.js";
import type { SpeechProtocol, SpeechServiceOptions } from "./speech.js";

// cosyvoice: the official CosyVoice FastAPI server, FunAudioLLM/CosyVoice runtime/python/fastapi/server.py (verified
// against revision 3b449137, 2025-12-29). Form requests (multipart when prompt audio is attached):
//   /inference_sft           tts_text, spk_id                         native speaker
//   /inference_instruct      tts_text, spk_id, instruct_text          native speaker + Voice Prompt (CosyVoice-300M-Instruct)
//   /inference_zero_shot     tts_text, prompt_text, prompt_wav (file) reference voice with its transcript
//   /inference_cross_lingual tts_text, prompt_wav (file)              reference voice without a transcript
// The response is headerless 16-bit mono PCM at the model's sample rate; it is wrapped in WAV unchanged. The server
// has no model, voice or parameter listing and serves the one model it was started with (the service `model` names it).
const protocol: SpeechProtocol = Object.freeze({
  id: "cosyvoice", parameters: Object.freeze([] as const), unknownParameters: Object.freeze([] as const),
  unknown: Object.freeze({ native: "unknown", reference: "unknown", instructions: "unknown" } as const),
  profile: cosyVoiceProfile,
  reference: Object.freeze({ fixed: Object.freeze({ audioField: "prompt_wav", transcriptField: "prompt_text" }),
    requirements: cosyVoiceProfile("CosyVoice2-0.5B")!.referenceAudio! }),
});

interface CosyOptions extends SpeechServiceOptions { sampleRate?: number }

function cosyOptions(config: unknown): CosyOptions {
  const parameters = checkServiceConfig("cosyvoice.config", config);
  const options: CosyOptions = speechOptions(protocol, parameters, ["sampleRate"]);
  const { sampleRate } = parameters;
  if (sampleRate !== undefined) {
    if (typeof sampleRate !== "number" || !Number.isSafeInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 96_000) {
      throw invalid("cosyvoice.config", "sampleRate must be the server model's output sample rate in Hz, for example 24000");
    }
    options.sampleRate = sampleRate;
  }
  return options;
}

/** Output sample rate: explicit option, else the model profile; never guessed. */
function outputRate(options: CosyOptions, model: string): number {
  const rate = options.sampleRate ?? cosyVoiceProfile(model)?.outputSampleRate;
  if (!rate) {
    throw invalid("cosyvoice.settings", `The output sample rate of "${model}" is not known. Set the service option sampleRate ` +
      "(22050 for CosyVoice 1, 24000 for CosyVoice 2 and 3)");
  }
  return rate;
}

function check(request: Omit<TtsRequest, "text">, options: CosyOptions) {
  const checked = checkSpeechRequest(protocol, request, options);
  return { ...checked, sampleRate: outputRate(options, request.model) };
}

async function testServer(service: HttpServiceConfig, lifetime: AbortSignal, signal?: AbortSignal) {
  try {
    const { response } = await call({ service, operation: "cosyvoice.test", path: "/openapi.json", accept: "application/json",
      lifetime, timeoutMs: Math.min(service.timeoutMs, 15_000), ...(signal && { signal }) });
    const origin = new URL(service.endpoint).origin;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { available: false, diagnostics: [`${origin} answered HTTP ${response.status} for its API description.`] };
    }
    const body: unknown = await response.json().catch(() => undefined);
    const paths = isRecord(body) && isRecord(body.paths) ? Object.keys(body.paths) : [];
    return { available: true, diagnostics: [paths.includes("/inference_sft")
      ? `Connected to ${origin}; the CosyVoice FastAPI operations are documented.`
      : `Connected to ${origin}, but it does not document the CosyVoice FastAPI operations.`] };
  } catch (cause) {
    if (cause instanceof FrameworkError && (cause.code === "CANCELLED" || cause.code === "CLOSED")) throw cause;
    return { available: false, diagnostics: [cause instanceof Error ? cause.message : "Connection test failed"] };
  }
}

export const cosyVoice: ProviderRegistration<TtsProvider> = {
  implementationId: "cosyvoice",
  version: "1",
  label: "CosyVoice FastAPI server",
  description: "The official CosyVoice FastAPI server: sft, instruct, zero-shot and cross-lingual form requests returning raw PCM.",
  discovery: Object.freeze({ models: false, voices: false }),
  recognize(evidence) {
    const paths = evidence.openapi?.paths ?? [];
    if (paths.includes("/inference_sft") && paths.includes("/inference_zero_shot")) {
      return { match: "recognized", reasons: ["The server documents /inference_sft and /inference_zero_shot (CosyVoice FastAPI server)."] };
    }
    return undefined;
  },
  validateConfig(config: unknown) { cosyOptions(config); },
  validateSettings(request: Omit<TtsRequest, "text">, config: Json) { check(request, cosyOptions(config)); },
  modelCapabilities(config: Json, model: string): ModelCapabilities {
    return resolveModel(protocol, cosyOptions(config), model).capabilities;
  },
  async create({ instanceId, config, secrets }) {
    const service = await resolveHttpConfig("cosyvoice.config", config, secrets);
    const options = cosyOptions(config);
    const lifetime = new AbortController();
    const operation = "cosyvoice.synthesize";
    return {
      id: instanceId,
      capabilities: Object.freeze({
        operations: Object.freeze(["synthesize"]), abort: "best-effort" as const,
        presentationInstructions: false, referenceVoice: true, outputFormats: Object.freeze(["wav"]),
        ...(options.maxInputCharacters && { inputLimit: Object.freeze({ unit: "codePoints" as const, max: options.maxInputCharacters }) }),
      }),
      test: (ctx?: OperationContext) => testServer(service, lifetime.signal, ctx?.signal),
      async synthesize(request: TtsRequest, ctx: OperationContext) {
        if (lifetime.signal.aborted) throw new FrameworkError("CLOSED", operation, "The service connection was closed");
        const { sampleRate } = check(request, options);
        checkText(operation, request.text, options);
        const form = new FormData();
        form.append("tts_text", request.text);
        let path: string;
        if (request.reference) {
          const transcript = request.reference.transcript.trim();
          path = transcript ? "/inference_zero_shot" : "/inference_cross_lingual";
          if (transcript) form.append("prompt_text", transcript);
          form.append("prompt_wav", new Blob([request.reference.audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "prompt.wav");
        } else if (request.instructions) {
          path = "/inference_instruct";
          form.append("spk_id", request.voice!);
          form.append("instruct_text", request.instructions);
        } else {
          path = "/inference_sft";
          form.append("spk_id", request.voice!);
        }
        const { response, fail } = await call({ service, operation, path, method: "POST", body: form,
          lifetime: lifetime.signal, sideEffect: true, timeoutMs: service.timeoutMs, ...(ctx?.signal && { signal: ctx.signal }) });
        if (!response.ok) await rejectStatus(operation, "Speech generation failed", response, service.secret);
        const contentType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
        if (contentType === "application/json" || contentType.startsWith("text/html")) {
          await response.body?.cancel().catch(() => {});
          throw new FrameworkError("PROVIDER", operation, `The service answered with ${contentType} instead of PCM audio`);
        }
        const pcm = await readLimited(response, maxAudioBytes, interrupted(operation, fail));
        if (!pcm) throw new FrameworkError("PROVIDER", operation, "Audio response is too large");
        if (pcm.length < 2) {
          throw new FrameworkError("PROVIDER", operation,
            "The CosyVoice server answered without audio. It reports a failed generation this way; see the server log (for example an unknown spk_id)");
        }
        const bytes = pcm16Wav(pcm, sampleRate);
        return { bytes, format: "wav", mimeType: "audio/wav", audio: wavFacts(bytes)! };
      },
      async close() { lifetime.abort(); },
    } satisfies TtsProvider;
  },
};
Object.freeze(cosyVoice);

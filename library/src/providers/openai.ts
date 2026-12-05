import { FrameworkError, isRecord } from "../contracts/index.js";
import type { Json, LlmProvider, LlmRequest, LlmResult, ModelCapabilities, OperationContext, ProviderRecognition,
  ProviderRegistration, ServiceEvidence, TtsProvider, TtsRequest, VoiceCatalog } from "../contracts/index.js";
import { call, checkKnownKeys, checkServiceConfig, listModels, rejectStatus, resolveHttpConfig,
  testService } from "./http.js";
import { qwenProfile } from "./models.js";
import { base64, checkSpeechRequest, checkText, readSpeech, resolveModel, speechFormats, speechOptions } from "./speech.js";
import type { SpeechProtocol } from "./speech.js";

function invalid(operation: string, message: string) { return new FrameworkError("VALIDATION", operation, message); }

// ---------------------------------------------------------------------------------------------
// openai-speech: OpenAI-style POST {endpoint}/audio/speech
// ---------------------------------------------------------------------------------------------

/**
 * The generic adapter. It sends only documented OpenAI speech fields plus `language` when configured, and never
 * assumes reference audio or instructions for an unknown model. Legacy compatibility: the exact Qwen3-TTS 12Hz model
 * IDs keep the profiles they had in M4 (including the Base model's `ref_audio`/`ref_text` extension), so M2–M4
 * projects that reach the local Qwen3-TTS server through openai-speech keep working unchanged. New services for that
 * server should use `qwen-mlx`; detection recommends it.
 */
const openAiProtocol: SpeechProtocol = Object.freeze({
  id: "openai-speech", parameters: Object.freeze(["language", "responseFormat", "speed"] as const),
  unknown: Object.freeze({ native: "supported", reference: "unknown", instructions: "unknown" } as const),
  profile: qwenProfile, reference: "fields" as const,
});

/** Registration options of an adapter speaking the OpenAI-style `/audio/speech` JSON request. */
export interface OpenAiStyleSpeech {
  implementationId: string;
  version: string;
  label: string;
  description: string;
  protocol: SpeechProtocol;
  recognize(evidence: ServiceEvidence): ProviderRecognition | undefined;
}

/** An OpenAI-style speech adapter: POST {endpoint}/audio/speech with JSON, model listing through GET {endpoint}/models. */
export function openAiStyleSpeech(spec: OpenAiStyleSpeech): ProviderRegistration<TtsProvider> {
  const { protocol } = spec;
  const configOp = `${protocol.id}.config`;
  const options = (config: unknown) => speechOptions(protocol, checkServiceConfig(configOp, config));
  const registration: ProviderRegistration<TtsProvider> = {
    implementationId: spec.implementationId,
    version: spec.version,
    label: spec.label,
    description: spec.description,
    discovery: Object.freeze({ models: true, voices: false }),
    recognize: spec.recognize,
    validateConfig(config: unknown) { options(config); },
    validateSettings(request: Omit<TtsRequest, "text">, config: Json) { checkSpeechRequest(protocol, request, options(config)); },
    voiceCatalog(config: Json): VoiceCatalog | undefined {
      const parsed = options(config);
      const model = isRecord(config) && typeof config.model === "string" ? config.model : undefined;
      if (!model) return undefined;
      const { capabilities } = resolveModel(protocol, parsed, model);
      if (!capabilities.voices) return undefined;
      const configured = parsed.models[model.toLowerCase()]?.voices ?? parsed.voices;
      return { source: configured ? "configured" : "built-in", model, instructions: capabilities.instructions !== "unsupported",
        voices: capabilities.voices };
    },
    modelCapabilities(config: Json, model: string): ModelCapabilities {
      return resolveModel(protocol, options(config), model).capabilities;
    },
    async create({ instanceId, config, secrets }) {
      const service = await resolveHttpConfig(configOp, config, secrets);
      const parsed = speechOptions(protocol, service.parameters);
      const lifetime = new AbortController();
      const operation = `${protocol.id}.synthesize`;
      const model = service.model ? resolveModel(protocol, parsed, service.model).capabilities : undefined;
      return {
        id: instanceId,
        capabilities: Object.freeze({
          operations: Object.freeze(["synthesize"]), abort: "best-effort" as const,
          // Instance-level facts for the default model; per-model facts come from modelCapabilities.
          presentationInstructions: parsed.supportsInstructions ?? model?.instructions !== "unsupported",
          referenceVoice: true,
          outputFormats: Object.freeze([...speechFormats]),
          ...(parsed.maxInputCharacters && { inputLimit: Object.freeze({ unit: "codePoints" as const, max: parsed.maxInputCharacters }) }),
        }),
        test: (ctx?: OperationContext) => testService(service, `${protocol.id}.test`, lifetime.signal, ctx?.signal),
        listModels: (ctx?: OperationContext) => listModels(service, `${protocol.id}.models`, lifetime.signal, ctx?.signal),
        async synthesize(request: TtsRequest, ctx: OperationContext) {
          if (lifetime.signal.aborted) throw new FrameworkError("CLOSED", operation, "The service connection was closed");
          const { settings, resolved } = checkSpeechRequest(protocol, request, parsed);
          checkText(operation, request.text, parsed);
          // Only fields with a configured value are sent: strict servers reject unknown or unsupported fields. A
          // reference voice uses the model's declared request extension and sends neither `voice` nor `instructions`.
          const fields = resolved.referenceRequest;
          const body: Record<string, Json> = {
            model: request.model, input: request.text, response_format: settings.format,
            ...(request.reference && fields ? {
              [fields.audioField]: base64(request.reference.audio),
              ...(fields.transcriptField && request.reference.transcript && { [fields.transcriptField]: request.reference.transcript }),
            } : { voice: request.voice! }),
            ...(!request.reference && request.instructions && { instructions: request.instructions }),
            ...(settings.language && { language: settings.language }),
            ...(settings.speed !== undefined && { speed: settings.speed }),
          };
          const { response, fail } = await call({ service, operation, path: "/audio/speech", method: "POST", body,
            accept: "audio/*", lifetime: lifetime.signal, sideEffect: true, timeoutMs: service.timeoutMs,
            ...(ctx?.signal && { signal: ctx.signal }) });
          return readSpeech(operation, response, service, fail, settings.format);
        },
        async close() { lifetime.abort(); },
      } satisfies TtsProvider;
    },
  };
  return Object.freeze(registration);
}

const speechPath = (evidence: ServiceEvidence) => evidence.openapi?.paths.some((path) => /\/audio\/speech$/.test(path)) ?? false;

export const openAiSpeech = openAiStyleSpeech({
  implementationId: "openai-speech", version: "2", label: "OpenAI-compatible speech (/audio/speech)",
  description: "Generic OpenAI-style speech API: POST /audio/speech with model, input, voice and documented options.",
  protocol: openAiProtocol,
  recognize(evidence) {
    if (evidence.host === "api.openai.com") return { match: "recognized", reasons: ["The endpoint is the OpenAI API host."] };
    if (speechPath(evidence)) {
      return { match: "compatible", reasons: ["The server documents POST …/audio/speech, the OpenAI-style speech operation."] };
    }
    if (evidence.models) {
      return { match: "compatible", reasons: ["The endpoint answers the OpenAI-style model listing; speech support is not confirmed."] };
    }
    return undefined;
  },
});

// ---------------------------------------------------------------------------------------------
// openai-chat: OpenAI-style chat completions (LLM family). Connectivity, discovery and (M3) `complete` for
// prompt tests. `analyze` remains for the M1 surface; Director execution is M6.
// ---------------------------------------------------------------------------------------------

function chatOptions(parameters: Record<string, Json>) {
  checkKnownKeys("openai-chat.config", "service parameter", parameters, ["temperature"]);
  const { temperature } = parameters;
  if (temperature !== undefined && (typeof temperature !== "number" || temperature < 0 || temperature > 2)) {
    throw invalid("openai-chat.config", "temperature must be a number between 0 and 2");
  }
  return { ...(typeof temperature === "number" && { temperature }) };
}

export const openAiChat: ProviderRegistration<LlmProvider> = {
  implementationId: "openai-chat",
  version: "1",
  label: "OpenAI-compatible chat (/chat/completions)",
  description: "OpenAI-style chat completions: connectivity, model listing and prompt tests.",
  discovery: Object.freeze({ models: true, voices: false }),
  validateConfig(config: unknown) { chatOptions(checkServiceConfig("openai-chat.config", config)); },
  async create({ instanceId, config, secrets }) {
    const service = await resolveHttpConfig("openai-chat.config", config, secrets);
    const options = chatOptions(service.parameters);
    const lifetime = new AbortController();
    const operation = "openai-chat.analyze";
    async function requestChat(op: string, failurePrefix: string, body: Record<string, Json>, ctx: OperationContext) {
      const { response, fail } = await call({ service, operation: op, path: "/chat/completions", method: "POST",
        accept: "application/json", lifetime: lifetime.signal, sideEffect: true, body, ...(ctx?.signal && { signal: ctx.signal }) });
      if (!response.ok) await rejectStatus(op, failurePrefix, response, service.secret);
      let parsed: unknown;
      try { parsed = await response.json(); } catch (cause) {
        const failure = fail(cause);
        if (failure.code !== "UNAVAILABLE") throw failure;
        throw new FrameworkError("PROVIDER", op, "The service returned a response that is not JSON", { cause });
      }
      const choice = isRecord(parsed) && Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
      const message = isRecord(choice) && isRecord(choice.message) ? choice.message : undefined;
      return { parsed, choice, message };
    }
    return {
      id: instanceId,
      capabilities: Object.freeze({ operations: Object.freeze(["analyze", "complete"]), abort: "best-effort" as const,
        structuredOutput: true }),
      test: (ctx?: OperationContext) => testService(service, "openai-chat.test", lifetime.signal, ctx?.signal),
      listModels: (ctx?: OperationContext) => listModels(service, "openai-chat.models", lifetime.signal, ctx?.signal),
      async complete(request: LlmRequest, ctx: OperationContext): Promise<LlmResult> {
        const op = "openai-chat.complete";
        if (lifetime.signal.aborted) throw new FrameworkError("CLOSED", op, "The service connection was closed");
        if (typeof request.model !== "string" || !request.model.trim()) throw invalid(op, "A model is required");
        const { temperature, maxTokens, topP, reasoning } = request.settings ?? {};
        const body: Record<string, Json> = {
          model: request.model, stream: false,
          messages: request.messages.map((message) => ({ role: message.role, content: message.content })),
          ...options,
          ...(temperature !== undefined && { temperature }),
          // Reasoning model families require the completion budget (including reasoning), not legacy max_tokens.
          ...(maxTokens !== undefined && { [/^(?:gpt-5(?:[.\-]|$)|o[134](?:[.\-]|$))/.test(request.model)
            ? "max_completion_tokens" : "max_tokens"]: maxTokens }),
          ...(topP !== undefined && { top_p: topP }),
          ...(reasoning !== undefined && { reasoning_effort: reasoning }),
          ...(request.output === "json" && { response_format: { type: "json_object" } }),
        };
        const { parsed, choice, message } = await requestChat(op, "Prompt request failed", body, ctx);
        if (!message || (typeof message.content !== "string" && message.content !== null)) {
          throw new FrameworkError("PROVIDER", op, "The response has no message content");
        }
        // Reasoning models may inline their reasoning trace; only the answer is returned.
        const raw = message.content ?? "";
        const text = raw.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, "");
        // Some servers return the reasoning separately (`reasoning`, `reasoning_content`); it is reported, not returned.
        const reasoned = text !== raw || ["reasoning", "reasoning_content"].some((key) => typeof message[key] === "string" && !!message[key]);
        const usage = isRecord(parsed) && isRecord(parsed.usage) ? parsed.usage : undefined;
        return {
          text, ...(reasoned && { reasoning: true }),
          ...(isRecord(parsed) && typeof parsed.model === "string" && { model: parsed.model }),
          ...(isRecord(choice) && typeof choice.finish_reason === "string" && { finishReason: choice.finish_reason }),
          ...(usage && { usage: {
            ...(typeof usage.prompt_tokens === "number" && { promptTokens: usage.prompt_tokens }),
            ...(typeof usage.completion_tokens === "number" && { completionTokens: usage.completion_tokens }) } }),
        };
      },
      async analyze({ source, prompt }, ctx: OperationContext) {
        if (!service.model) throw invalid(operation, "A default model is required for analysis");
        const { message } = await requestChat(operation, "Analysis request failed", {
          model: service.model, messages: [{ role: "system", content: prompt }, { role: "user", content: source }],
          response_format: { type: "json_object" }, stream: false, ...options,
        }, ctx);
        const content = message?.content;
        if (typeof content !== "string") throw new FrameworkError("PROVIDER", operation, "The response has no message content");
        try { return JSON.parse(content) as unknown; } catch (cause) {
          throw new FrameworkError("PROVIDER", operation, "The model did not return valid JSON", { cause });
        }
      },
      async close() { lifetime.abort(); },
    } satisfies LlmProvider;
  },
};
Object.freeze(openAiChat);

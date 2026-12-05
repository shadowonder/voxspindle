import { FrameworkError, isRecord } from "../contracts/index.js";
import type { Json, ModelCapabilities, OperationContext, ProviderRegistration, RemoteVoice, TtsProvider,
  TtsRequest } from "../contracts/index.js";
import { call, checkServiceConfig, rejectStatus, resolveHttpConfig, testService } from "./http.js";
import type { HttpServiceConfig } from "./http.js";
import { checkSpeechRequest, checkText, invalid, isoLanguage, readSpeech, resolveModel, speechOptions } from "./speech.js";
import type { SpeechProtocol, SpeechSettings } from "./speech.js";

// elevenlabs: the ElevenLabs REST API (https://elevenlabs.io/docs/api-reference). Authentication is the `xi-api-key`
// header (service authentication `{ mode: "header", header: "xi-api-key", credentialRef }`). Endpoint
// https://api.elevenlabs.io/v1 (or a regional host). Speech: POST /text-to-speech/{voice_id}?output_format=wav_24000
// with { text, model_id, language_code?, voice_settings? }. Models: GET /models (those with can_do_text_to_speech).
// Voices: GET /v2/voices (paged). An existing remote voice ID is a native speaker. No voice creation or deletion,
// and no inline reference audio. Every speech request is billed by ElevenLabs.
const protocol: SpeechProtocol = Object.freeze({
  id: "elevenlabs", parameters: Object.freeze(["language", "speed", "stability", "similarityBoost", "style"] as const), unknownParameters: Object.freeze(["language", "speed", "stability", "similarityBoost", "style"] as const),
  unknown: Object.freeze({ native: "supported", reference: "unsupported", instructions: "unsupported" } as const),
  profile: () => undefined, reference: "none" as const,
});

const options = (config: unknown) => speechOptions(protocol, checkServiceConfig("elevenlabs.config", config));
const maxVoicePages = 10;

/** `language` as ElevenLabs' ISO 639-1 `language_code` (names such as Chinese are mapped; codes pass through). */
function languageCode(settings: SpeechSettings): string | undefined {
  if (!settings.language) return undefined;
  const code = isoLanguage(settings.language);
  if (!code) throw invalid("elevenlabs.settings", `language "${settings.language}" has no ISO 639-1 code here. Use a code such as zh or en`);
  return code;
}

function check(request: Omit<TtsRequest, "text">, parsed: ReturnType<typeof options>) {
  const checked = checkSpeechRequest(protocol, request, parsed);
  return { ...checked, language: languageCode(checked.settings) };
}

/** The API root (without the `/v1` version segment), for the `/v2` voice listing. */
const apiRoot = (service: HttpServiceConfig): HttpServiceConfig => ({ ...service, endpoint: service.endpoint.replace(/\/v1$/, "") });

async function json(op: string, response: Response, service: HttpServiceConfig, fail: (cause: unknown) => FrameworkError, label: string) {
  if (!response.ok) await rejectStatus(op, label, response, service.secret);
  try { return await response.json() as unknown; } catch (cause) {
    const failure = fail(cause);
    if (failure.code !== "UNAVAILABLE") throw failure;
    throw new FrameworkError("PROVIDER", op, `${label}: the response is not JSON`, { cause });
  }
}

export const elevenLabs: ProviderRegistration<TtsProvider> = {
  implementationId: "elevenlabs",
  version: "1",
  label: "ElevenLabs",
  description: "The ElevenLabs text-to-speech REST API with existing voices from the account's voice library.",
  discovery: Object.freeze({ models: true, voices: true }),
  recognize(evidence) {
    if (evidence.host === "elevenlabs.io" || evidence.host.endsWith(".elevenlabs.io")) {
      return { match: "recognized", reasons: ["The endpoint is an ElevenLabs API host."] };
    }
    return undefined;
  },
  validateConfig(config: unknown) { options(config); },
  validateSettings(request: Omit<TtsRequest, "text">, config: Json) { check(request, options(config)); },
  modelCapabilities(config: Json, model: string): ModelCapabilities {
    return resolveModel(protocol, options(config), model).capabilities;
  },
  async create({ instanceId, config, secrets }) {
    const service = await resolveHttpConfig("elevenlabs.config", config, secrets);
    const parsed = speechOptions(protocol, service.parameters);
    const lifetime = new AbortController();
    const operation = "elevenlabs.synthesize";
    const listing = { accept: "application/json", lifetime: lifetime.signal, timeoutMs: Math.min(service.timeoutMs, 15_000) };
    return {
      id: instanceId,
      capabilities: Object.freeze({
        operations: Object.freeze(["synthesize"]), abort: "best-effort" as const,
        presentationInstructions: false, referenceVoice: false, outputFormats: Object.freeze(["wav"]),
        ...(parsed.maxInputCharacters && { inputLimit: Object.freeze({ unit: "codePoints" as const, max: parsed.maxInputCharacters }) }),
      }),
      test: (ctx?: OperationContext) => testService(service, "elevenlabs.test", lifetime.signal, ctx?.signal),
      async listModels(ctx?: OperationContext) {
        const op = "elevenlabs.models";
        const { response, fail } = await call({ service, operation: op, path: "/models", ...listing, ...(ctx?.signal && { signal: ctx.signal }) });
        const body = await json(op, response, service, fail, "Model discovery failed");
        if (!Array.isArray(body)) throw new FrameworkError("PROVIDER", op, "Model discovery returned an unexpected shape");
        return body.flatMap((item) => isRecord(item) && typeof item.model_id === "string" && item.can_do_text_to_speech !== false
          ? [item.model_id] : []);
      },
      async listVoices(_input: { model: string }, ctx?: OperationContext): Promise<RemoteVoice[]> {
        const op = "elevenlabs.voices";
        const root = apiRoot(service);
        const voices: RemoteVoice[] = [];
        let token: string | undefined;
        for (let page = 0; page < maxVoicePages; page++) {
          const query = `page_size=100&include_total_count=false${token ? `&next_page_token=${encodeURIComponent(token)}` : ""}`;
          const { response, fail } = await call({ service: root, operation: op, path: `/v2/voices?${query}`, ...listing,
            ...(ctx?.signal && { signal: ctx.signal }) });
          const body = await json(op, response, service, fail, "Voice discovery failed");
          if (!isRecord(body) || !Array.isArray(body.voices)) throw new FrameworkError("PROVIDER", op, "Voice discovery returned an unexpected shape");
          for (const item of body.voices) {
            if (!isRecord(item) || typeof item.voice_id !== "string" || !item.voice_id) continue;
            const labels = isRecord(item.labels) ? Object.fromEntries(Object.entries(item.labels)
              .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length <= 200)) : {};
            voices.push({ voice: item.voice_id, ...(typeof item.name === "string" && { label: item.name }),
              ...(typeof item.description === "string" && item.description && { description: item.description.slice(0, 1000) }),
              attributes: { ...labels, ...(typeof item.category === "string" && { category: item.category }) } });
          }
          token = body.has_more === true && typeof body.next_page_token === "string" ? body.next_page_token : undefined;
          if (!token) break;
        }
        return voices;
      },
      async synthesize(request: TtsRequest, ctx: OperationContext) {
        if (lifetime.signal.aborted) throw new FrameworkError("CLOSED", operation, "The service connection was closed");
        const { settings, language } = check(request, parsed);
        checkText(operation, request.text, parsed);
        const voiceSettings: Record<string, Json> = {
          ...(settings.speed !== undefined && { speed: settings.speed }),
          ...(settings.stability !== undefined && { stability: settings.stability }),
          ...(settings.similarityBoost !== undefined && { similarity_boost: settings.similarityBoost }),
          ...(settings.style !== undefined && { style: settings.style }),
        };
        const body: Record<string, Json> = {
          text: request.text, model_id: request.model,
          ...(language && { language_code: language }),
          ...(Object.keys(voiceSettings).length && { voice_settings: voiceSettings }),
        };
        const { response, fail } = await call({ service, operation, path: `/text-to-speech/${encodeURIComponent(request.voice!)}?output_format=wav_24000`,
          method: "POST", body, accept: "audio/*", lifetime: lifetime.signal, sideEffect: true, timeoutMs: service.timeoutMs,
          ...(ctx?.signal && { signal: ctx.signal }) });
        return readSpeech(operation, response, service, fail, "wav");
      },
      async close() { lifetime.abort(); },
    } satisfies TtsProvider;
  },
};
Object.freeze(elevenLabs);

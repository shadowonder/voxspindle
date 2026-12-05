import { FrameworkError, isRecord } from "../contracts/index.js";
import type { Json, ModelCapabilities, OperationContext, ProviderRegistration, RemoteVoice, TtsProvider,
  TtsRequest } from "../contracts/index.js";
import { call, checkServiceConfig, listModels, rejectStatus, resolveHttpConfig, testService } from "./http.js";
import { kokoroProfile } from "./models.js";
import type { ModelProfile } from "./models.js";
import { checkSpeechRequest, checkText, readSpeech, resolveModel, speechOptions } from "./speech.js";
import type { SpeechProtocol, SpeechSettings } from "./speech.js";

// mlx-audio: the official MLX Audio server (Blaizzy/mlx-audio, verified against version 0.6.9). POST
// {endpoint}/audio/speech takes { model, input, voice, speed, lang_code, instruct, response_format, … }; its
// `response_format` defaults to mp3, so WAV is always requested. GET {endpoint}/audio/voices?model= lists a model's
// voice packs. `ref_audio` there is a path on the server's own file system, so reference audio is never sent.
// The server loads any model named in a speech request and may download voice packs when listing voices of a model
// it does not have, so voices are listed, and speech requested, only for models it reports as loaded.
const protocol: SpeechProtocol = Object.freeze({
  id: "mlx-audio", parameters: Object.freeze(["language", "speed"] as const), unknownParameters: Object.freeze(["language", "speed"] as const),
  unknown: Object.freeze({ native: "supported", reference: "unsupported", instructions: "unknown" } as const),
  profile: kokoroProfile, reference: "none" as const,
});

/** `lang_code` for a request: the profile's code for the language, the language as given for other models, or (for
 * profiles with codes) the voice ID's own language prefix. */
export function languageCode(profile: ModelProfile | undefined, settings: SpeechSettings, voice: string | undefined): string | undefined {
  const codes = profile?.languageCodes;
  if (settings.language) return codes ? codes[settings.language.trim().toLowerCase()] : settings.language;
  const prefix = voice?.trim()[0]?.toLowerCase();
  return codes && prefix && Object.values(codes).includes(prefix) ? prefix : undefined;
}

const options = (config: unknown) => speechOptions(protocol, checkServiceConfig("mlx-audio.config", config));

export const mlxAudio: ProviderRegistration<TtsProvider> = {
  implementationId: "mlx-audio",
  version: "1",
  label: "MLX Audio server",
  description: "The official MLX Audio server API: /audio/speech with lang_code and speed, voice listing through /audio/voices.",
  discovery: Object.freeze({ models: true, voices: true }),
  recognize(evidence) {
    const paths = evidence.openapi?.paths ?? [];
    const voices = paths.some((path) => /\/audio\/voices$/.test(path));
    const langCode = evidence.openapi?.speechFields?.includes("lang_code") ?? false;
    if (voices && langCode) {
      return { match: "recognized", reasons: ["The server documents GET …/audio/voices and a speech request with lang_code (MLX Audio server API)."] };
    }
    if (voices || langCode) return { match: "compatible", reasons: [`The server documents ${voices ? "GET …/audio/voices" : "the lang_code speech field"}.`] };
    return undefined;
  },
  validateConfig(config: unknown) { options(config); },
  validateSettings(request: Omit<TtsRequest, "text">, config: Json) { checkSpeechRequest(protocol, request, options(config)); },
  modelCapabilities(config: Json, model: string): ModelCapabilities {
    return resolveModel(protocol, options(config), model).capabilities;
  },
  async create({ instanceId, config, secrets }) {
    const service = await resolveHttpConfig("mlx-audio.config", config, secrets);
    const parsed = speechOptions(protocol, service.parameters);
    const lifetime = new AbortController();
    const operation = "mlx-audio.synthesize";
    // The server loads any model a speech request names. Before each generation, the read-only model listing must
    // show the model as loaded; otherwise no speech request is sent. A concurrent external unload between the two
    // requests can still race this check.
    async function requireLoaded(model: string, signal?: AbortSignal) {
      let loaded: string[];
      try { loaded = await listModels(service, operation, lifetime.signal, signal); } catch (cause) {
        if (!(cause instanceof FrameworkError) || cause.code === "CANCELLED" || cause.code === "CLOSED") throw cause;
        throw new FrameworkError(cause.code, operation, `Could not confirm that "${model}" is loaded on the MLX Audio server, ` +
          `so no speech was requested. ${cause.message}`, { cause, ...(cause.status !== undefined && { status: cause.status }) });
      }
      if (!loaded.includes(model)) {
        throw new FrameworkError("DEPENDENCY", operation, `"${model}" is not loaded on the MLX Audio server ` +
          `(loaded: ${loaded.join(", ") || "none"}), so no speech was requested. VoxSpindle does not load models: ` +
          "load it on the server, then try again.");
      }
    }
    return {
      id: instanceId,
      capabilities: Object.freeze({
        operations: Object.freeze(["synthesize"]), abort: "best-effort" as const,
        presentationInstructions: parsed.supportsInstructions ?? false, referenceVoice: false,
        outputFormats: Object.freeze(["wav"]),
        ...(parsed.maxInputCharacters && { inputLimit: Object.freeze({ unit: "codePoints" as const, max: parsed.maxInputCharacters }) }),
      }),
      test: (ctx?: OperationContext) => testService(service, "mlx-audio.test", lifetime.signal, ctx?.signal),
      listModels: (ctx?: OperationContext) => listModels(service, "mlx-audio.models", lifetime.signal, ctx?.signal),
      async listVoices({ model }: { model: string }, ctx?: OperationContext): Promise<RemoteVoice[]> {
        const op = "mlx-audio.voices";
        const loaded = await listModels(service, op, lifetime.signal, ctx?.signal);
        if (!loaded.includes(model)) {
          throw new FrameworkError("VALIDATION", op, `"${model}" is not loaded on this MLX Audio server (loaded: ${loaded.join(", ") || "none"}). ` +
            "Its voices are not listed because the server would download voice files for it.");
        }
        const { response, fail } = await call({ service, operation: op, path: `/audio/voices?model=${encodeURIComponent(model)}`,
          accept: "application/json", lifetime: lifetime.signal, timeoutMs: Math.min(service.timeoutMs, 15_000),
          ...(ctx?.signal && { signal: ctx.signal }) });
        if (!response.ok) await rejectStatus(op, "Voice discovery failed", response, service.secret);
        let body: unknown;
        try { body = await response.json(); } catch (cause) {
          const failure = fail(cause);
          if (failure.code !== "UNAVAILABLE") throw failure;
          throw new FrameworkError("PROVIDER", op, "Voice discovery returned a response that is not JSON", { cause });
        }
        if (!isRecord(body) || !Array.isArray(body.data)) throw new FrameworkError("PROVIDER", op, "Voice discovery returned an unexpected shape");
        if (typeof body.error === "string" && body.data.length === 0) {
          throw new FrameworkError("PROVIDER", op, `The server could not list voices of "${model}": ${body.error.slice(0, 300)}`);
        }
        const profile = kokoroProfile(model);
        const names = profile?.languageCodes ? Object.fromEntries(Object.entries(profile.languageCodes)
          .filter(([name]) => !["english", "mandarin"].includes(name)).map(([name, code]) => [code, name])) : {};
        return body.data.flatMap((item): RemoteVoice[] => {
          const id = isRecord(item) ? item.id : undefined;
          if (typeof id !== "string" || !id || id.length > 256) return [];
          const language = names[id[0]!.toLowerCase()];
          return [{ voice: id, ...(isRecord(item) && typeof item.name === "string" && { label: item.name }),
            // Kokoro voice IDs start with their language code; nothing else is inferred from the name.
            ...(language && { attributes: { language: language.replace(/\b\w/g, (char) => char.toUpperCase()) } }) }];
        });
      },
      async synthesize(request: TtsRequest, ctx: OperationContext) {
        if (lifetime.signal.aborted) throw new FrameworkError("CLOSED", operation, "The service connection was closed");
        const { settings, resolved } = checkSpeechRequest(protocol, request, parsed);
        checkText(operation, request.text, parsed);
        const langCode = languageCode(resolved.profile, settings, request.voice);
        await requireLoaded(request.model, ctx?.signal);
        const body: Record<string, Json> = {
          model: request.model, input: request.text, voice: request.voice!, response_format: "wav",
          ...(langCode && { lang_code: langCode }),
          ...(settings.speed !== undefined && { speed: settings.speed }),
          ...(request.instructions && { instruct: request.instructions }),
        };
        const { response, fail } = await call({ service, operation, path: "/audio/speech", method: "POST", body,
          accept: "audio/*", lifetime: lifetime.signal, sideEffect: true, timeoutMs: service.timeoutMs,
          ...(ctx?.signal && { signal: ctx.signal }) });
        return readSpeech(operation, response, service, fail, "wav",
          "The MLX Audio server answered without audio. It reports a failed generation this way after accepting the request; " +
          "see the server log for the cause" + (resolved.profile ? " (Kokoro needs the server's misaki text-processing package; misaki[zh] for Chinese)." : "."));
      },
      async close() { lifetime.abort(); },
    } satisfies TtsProvider;
  },
};
Object.freeze(mlxAudio);

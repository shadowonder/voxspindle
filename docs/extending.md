# Extending VoxSpindle

SDK applications can add their own providers, Director processing steps and audio or text strategies. Everything is registered when you create the Library instance; there is no plugin directory, dynamic loading or global registry. Studio uses only the built-in providers and modules.

| Extension point | Registered with | Contract |
|---|---|---|
| TTS provider | `createVoxSpindle({ implementations: { tts: [registration] } })` | `ProviderRegistration<TtsProvider>` |
| LLM provider | `createVoxSpindle({ implementations: { llm: [registration] } })` | `ProviderRegistration<LlmProvider>` |
| Director module (processing step) | `createVoxSpindle({ implementations: { modules: [registration] } })`, then `configuration.modules.set(slot, …)` | `ModuleRegistration` |
| Text splitting for long text | `createVoxSpindle({ behaviors: { technicalSegmentation } })` | `TechnicalSegmentationStrategy` |
| Audio decoding | `createVoxSpindle({ behaviors: { audioDecoder } })` | `AudioDecoderStrategy` |
| Credential lookup | `createVoxSpindle({ secretResolver })` | `SecretResolver` |

Your implementations run inside your process with your permissions. The Library validates what they return (audio is checked, plan structure is verified), but it does not sandbox them.

## Custom TTS provider

A registration describes an implementation; `create` returns an instance for one service configuration. Only four members are required.

| Member | Required | Purpose |
|---|---|---|
| `implementationId`, `version` | Yes | The ID services use in `implementation`. |
| `validateConfig(config)` | Yes | Throw a `FrameworkError` with code `VALIDATION` for an unusable service definition. `config` holds `endpoint`, `model`, `authentication`, `timeoutMs` and `parameters`. |
| `create({ instanceId, config, secrets })` | Yes | Return a `TtsProvider`: `id`, `capabilities`, `test()`, `synthesize(request, context)` and `close()`. Resolve credentials with `secrets.resolve(config.authentication.credentialRef)` when needed. |
| `label`, `description` | No | Shown by `vox.services.list()`. |
| `modelCapabilities(config, model)` | No | Static `ModelCapabilities` (voice sources, Voice Prompt support, parameters, languages, reference requirements). Without it, capabilities are `unknown`. |
| `voiceCatalog(config)` | No | Built-in speakers for voice pickers and automatic presets. |
| `validateSettings(request, config)` | No | Reject unsupported Preset settings before any request. |
| `discovery`, `listModels`, `listVoices` | No | Remote model and voice listing. |
| `recognize(evidence)` | No | Take part in provider detection. |

`synthesize` receives a `TtsRequest`:

- `text`;
- `model`;
- `voice` for a built-in speaker, or `reference: { audio, format, transcript }` for a reference voice;
- `instructions`, the Voice Prompt plus any Director instruction;
- `settings`, the Preset's parameters plus any Director speed.

It returns `{ bytes, format, mimeType?, audio? }`. Return WAV if the audio will be part of Script runs or long text, because those are assembled as PCM16 WAV. Honour `context.signal` for cancellation where you can.

The complete, runnable [custom provider example](../examples/custom-provider.ts) shows:

- a minimal registration;
- voices and a Preset on it;
- speech through the ordinary calls;
- how unknown capabilities are reported.

Rules the Library applies to every provider:

- One request per call. The Library never retries speech and never falls back to another service.
- A capability your provider does not declare is `unknown`. Unknown reference support is never treated as supported.
- Errors should be `FrameworkError`s: `UNAVAILABLE` or `TIMEOUT` when the service cannot be reached, `PROVIDER` with `status` when it answers with an error, and `CAPABILITY` when the request cannot be served. Never put a credential value in a message.

## Custom LLM provider

Director calls `complete(request, context)` on the LLM instance. A request contains:

- `model`;
- `messages`, with `system` and `user` roles;
- `output`, either `"text"` or `"json"`;
- `settings`: `temperature`, `maxTokens`, `topP` and `reasoning`.

It returns `{ text, model?, finishReason?, usage?, reasoning? }`. `text` must be the answer only, without a reasoning trace. The `LlmProvider` interface also requires `analyze`, an older single-call operation that Director does not use; an implementation may throw `CAPABILITY` from it.

If your LLM speaks the OpenAI chat-completions API, use the built-in `openai-chat` provider instead.

## Director modules

Director runs six processing steps (slots). Each slot has a built-in default, and a configuration can bind a slot to another registered implementation with `configuration.modules.set(slot, { implementation, parameters?, serviceId? })`. In Studio this is **Director › Advanced › Processing steps**.

| Slot | Built-in implementations (default first) | Parameters |
|---|---|---|
| `semanticSegmentation` | `llm-segmentation`; `quote-segmentation` (no LLM: quotations are dialogue, the rest narration) | `maxSegmentCharacters` (50–100,000); LLM modules also `retries` (0–2) and `chunkCharacters` (300–20,000) |
| `characterAnalysis` | `llm-character-analysis` | `retries`, `chunkCharacters` |
| `voiceSelection` | `attribute-matching` (no LLM: compares Character attributes with Voice attributes); `llm-voice-selection` | `minimumScore` (0–1); LLM: `retries`, `chunkCharacters` |
| `speechDirection` | `llm-speech-direction` | `retries`, `chunkCharacters` |
| `technicalSegmentation` | `sentence-chunking` | `maxCharacters` (20–100,000) |
| `audioProcessing` | `wav-concatenation` | `silenceMs`, `paragraphSilenceMs`, `speakerSilenceMs`, `sentenceSilenceMs`, `chunkSilenceMs` (0–10,000 ms) |

`retries` is 0 by default: an unusable answer stops the step with a clear error instead of silently asking again. Settings for Director's own slots need Director enabled.

A module registration names its slot and provides a typed `run(input, context)`:

- `context.parameters` holds the binding's parameters.
- `context.signal` cancels the step.
- `context.log(message)` adds a diagnostic to the plan.
- `context.prompt(variables, check?)` is available to modules that declare `service` and `prompt` (and a `defaultPrompt`). It renders the prompt, calls the bound LLM service, parses JSON and applies your `check`.

The Library validates every output against the slot's rules: segmentation must cover the text in order, references must exist, voice choices must be eligible candidates, directions must name given segments and use valid values, and chunks must cover the text.

This rule-based direction step marks exclamations as excited and fast without an LLM:

```ts
import { createVoxSpindle, type ModuleRegistration } from "@voxspindle/library";

const excitedLines: ModuleRegistration = {
  module: "speechDirection", implementationId: "exclamation-direction", version: "1", runtime: "available",
  label: "Exclamation direction", service: "none", prompt: "none",
  run: async ({ segments }, context) => {
    context.log(`directed ${segments.length} lines by punctuation`);
    return { directions: segments.map((segment) => segment.text.trim().endsWith("!")
      ? { id: segment.id, emotion: "excited", intensity: "high", pace: "fast" }
      : { id: segment.id }) };
  },
};

const vox = await createVoxSpindle({ implementations: { modules: [excitedLines] } });
try {
  const config = vox.configurations.create({ name: "Custom direction" });
  config.services.create({ id: "llm", name: "Local LLM", kind: "llm", implementation: "openai-chat",
    endpoint: "http://127.0.0.1:11434/v1", model: "qwen3:8b" });
  config.director.update({ enabled: true, serviceId: "llm" });
  config.modules.set("speechDirection", { implementation: "exclamation-direction" });
  console.log(config.director.readiness().modules);       // speechDirection: exclamation-direction, configured

  // Run the step on its own, with the Library's checks for that slot (no LLM is called by this module).
  const workspace = vox.workspaces.transient({ configuration: config });
  const result = await workspace.director.run("speechDirection", { segments: [
    { id: "s1", kind: "dialogue", text: "We made it!", language: "en", character: null,
      controls: { instructions: true, speed: false }, before: "", after: "" },
    { id: "s2", kind: "narration", text: "The rain stopped.", language: "en", character: null,
      controls: { instructions: true, speed: false }, before: "", after: "" },
  ] });
  console.log(result.directions, result.module.diagnostics);
  await workspace.close();
} finally {
  await vox.close();
}
```

In a full analysis, `workspace.director.plan` runs your step in place of the built-in one. The other steps still use their defaults.

## Strategies

- **`technicalSegmentation`**: `split({ text, maxUnits, measure })` returns ordered `{ start, end }` ranges that cover the text, each within `maxUnits` as measured by `measure`. It is used by the built-in `sentence-chunking` step when splitting long text for TTS input limits.
- **`audioDecoder`**: `status()`, `inspect({ bytes })` and `decode({ bytes })`. Replace it to decode formats without FFmpeg. Throw `DEPENDENCY` for a format you cannot decode. `createDefaultAudioDecoder()` gives you the built-in one to wrap.

## Credential resolvers

`secretResolver.resolve(ref)` receives the full reference (for example `env:OPENAI_API_KEY` or `vault:team/tts`) right before a request, and returns the value or `undefined`. `stored:` references are resolved by the Library from the protected file section and never reach your resolver. See [Credentials in your own application](sdk.md#credentials-in-your-own-application).

## What is not an extension point

- There is no generic plugin system, no loading of providers from files and no Studio plugin mechanism.
- Speech retries, fallback services and casting strategies outside the module slots are not configurable.
- Internal classes and files inside the package are not supported for import.

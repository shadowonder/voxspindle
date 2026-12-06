# Providers and capabilities

VoxSpindle talks to text-to-speech (TTS) and language-model (LLM) services that you run or subscribe to separately. It does not install, download, host or load models. This page describes the built-in providers, what each supported model can do, and how that affects Presets and Director.

Three ideas:

- A **provider** (the service's *Implementation* in Studio, `implementation` in the SDK) is how VoxSpindle speaks one API.
- A **model profile** records documented facts about a known model: built-in speakers, Voice Prompt support, accepted parameters, reference-audio requirements.
- A **service** is your deployment: provider, endpoint, default model and credential.

A model ID alone never decides the API: choose the provider that matches the server. In Studio, **Detect** (SDK: `services.detect`) recommends one from read-only evidence; your choice always wins.

## Built-in providers at a glance

| Provider | Kind | API | Use it for | Verification |
|---|---|---|---|---|
| `qwen-mlx` | TTS | OpenAI-style `POST /audio/speech` of a Qwen3-TTS server, with `language`, `instructions` and `ref_audio`/`ref_text` | Qwen3-TTS CustomVoice and Base | Real local server (macOS ARM64) |
| `mlx-audio` | TTS | The [MLX Audio](https://github.com/Blaizzy/mlx-audio) server (`/audio/speech`, `/audio/voices`) | Kokoro 82M | Real local server, MLX Audio 0.6.9 |
| `openai-speech` | TTS | Generic OpenAI-style `POST /audio/speech` | Other OpenAI-compatible speech servers; older Projects that reach a Qwen3-TTS server this way | Real local Qwen3-TTS server; user-verified hosted OpenAI speech with custom configuration (not independently retested) |
| `cosyvoice` | TTS | The [CosyVoice](https://github.com/FunAudioLLM/CosyVoice) FastAPI server (`runtime/python/fastapi`) | CosyVoice 1, 2 and 3 | Deterministic fixtures only |
| `elevenlabs` | TTS | The [ElevenLabs REST API](https://elevenlabs.io/docs/api-reference) | Voices in your ElevenLabs voice library | Deterministic fixtures only; no real account used |
| `openai-chat` | LLM | OpenAI-style `POST /chat/completions` | Director | Real: OpenAI `gpt-4.1-mini` and `gpt-5.4-mini`; local Ollama `qwen3:8b` |

"Real" means a previous release check generated speech or completed Director analysis against that kind of service. "Deterministic fixtures" means the adapter was tested only against local servers that emulate the documented API; behaviour against the real service is unconfirmed.

## Model capabilities

| Model (profile) | Provider(s) | Voices | Voice Prompt | Parameters | Languages |
|---|---|---|---|---|---|
| Qwen3-TTS 12Hz 1.7B CustomVoice | `qwen-mlx`, `openai-speech` | 9 built-in speakers: Vivian, Serena, Uncle_Fu, Dylan, Eric, Ryan, Aiden, Ono_Anna, Sohee | Supported | `language`, `responseFormat` | Auto, Chinese, English, Japanese, Korean, German, French, Russian, Portuguese, Spanish, Italian; every speaker speaks every language |
| Qwen3-TTS 12Hz 0.6B CustomVoice | same | same speakers | Unknown (sent as written) | same | same |
| Qwen3-TTS 12Hz 1.7B / 0.6B Base | same | Reference voices only | Not supported | `language`, `responseFormat` | same |
| Kokoro 82M (any model ID containing `Kokoro-82M`) | `mlx-audio` | Voice packs listed by the server, for example `af_heart`, `zf_xiaoxiao` | Not supported | `language`, `speed` | English (American, British), Spanish, French, Hindi, Italian, Portuguese, Japanese, Chinese; each voice speaks only its own language |
| CosyVoice-300M-SFT | `cosyvoice` | Server speaker IDs | Not supported | none | as served |
| CosyVoice-300M-Instruct | `cosyvoice` | Server speaker IDs | Supported | none | as served |
| CosyVoice-300M, CosyVoice2-0.5B, Fun-CosyVoice3-0.5B | `cosyvoice` | Reference voices | Not supported | none | as served |
| ElevenLabs models | `elevenlabs` | Your voice library (listed by the API) | Not supported | `language`, `speed`, `stability`, `similarityBoost`, `style` | ISO 639-1 codes or common names |
| Any other model | the service's provider | Declared in service parameters, or listed by the server | Unknown unless declared | Provider defaults | Unknown unless declared |

Different models behind the same provider can differ. Qwen3-TTS CustomVoice and Base share a server but not capabilities. The SDK reports each fact as `supported`, `unsupported` or `unknown`: `configuration.services.capabilities(serviceId, { model })`. Unknown is never treated as supported for reference audio. A Voice Prompt with unknown support is sent as written.

### Reference-audio requirements

| Model | Requirements | Transcript |
|---|---|---|
| Qwen3-TTS Base (`qwen-mlx`) | WAV, PCM16, 24 kHz, mono, 3–30 s, at most 2 MiB | Required: exactly what the recording says |
| CosyVoice cloning models | WAV, PCM16, 16 kHz, mono, at most 30 s | Optional: with a transcript the request is zero-shot, without one cross-lingual |
| Kokoro, ElevenLabs | Not supported | — |

VoxSpindle prepares recordings to these requirements (trim, mono mixdown, resampling, normalization) in Studio's **Voice Lab** and with `vox.audio.prepare`. WAV needs nothing else; MP3, FLAC, OGG/Opus, M4A and AIFF recordings need an `ffmpeg` executable on the computer (Studio and the SDK look in `PATH`, `/opt/homebrew/bin` and `/usr/local/bin`). The prepared WAV is embedded in the `.vox` file.

### Output

Speech is returned as the service produced it. `qwen-mlx` and `openai-speech` request WAV unless a Preset sets `responseFormat` (`wav`, `mp3`, `flac`, `opus`, `aac`). `mlx-audio` always requests WAV. `cosyvoice` returns raw PCM, which VoxSpindle wraps as WAV at the model's rate (22,050 Hz for CosyVoice 1, 24,000 Hz for 2 and 3, or the `sampleRate` service option). `elevenlabs` requests 24 kHz WAV. Script runs and long text are assembled into PCM16 WAV; keep WAV output for multi-part generation.

## Configuring each provider

Common service fields: `endpoint` (an absolute `http(s)` URL without credentials), `model` (the default model), `authentication`, `timeoutMs` (1 s to 1 h; default 5 min) and provider-specific `parameters` (Studio: **Advanced › Provider options**).

### Qwen3-TTS (`qwen-mlx`)

- **Server:** a Qwen3-TTS server with the OpenAI-style speech API, for example `http://127.0.0.1:8000/v1`. VoxSpindle was verified with a local MLX server that identifies itself as "Qwen3-TTS MLX Server". Model weights and the reference implementation: [QwenLM/Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS).
- **Model:** `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` for built-in speakers and Voice Prompts. Reference voices need `Qwen/Qwen3-TTS-12Hz-1.7B-Base`, which the server must also list; a Voice names its own model, so one service can serve both.
- **Authentication:** usually none for a local server.
- **Parameters on Presets:** `language` (for example `English`, `Chinese` or `Auto`), `responseFormat`. There is no `speed`.
- **Limits:** one request per text chunk; long text is split automatically. Set the service option `maxInputCharacters` if your server limits input length.

### Kokoro through MLX Audio (`mlx-audio`)

- **Server:** the official MLX Audio server, for example `http://127.0.0.1:8001/v1`, with a Kokoro model such as `mlx-community/Kokoro-82M-bf16` already loaded. Non-English languages need the server's text-processing extras (for Chinese, `misaki[zh]`).
- **Voices:** **List voices** in Studio (SDK: `services.discoverVoices`) reads the server's voice packs; import the ones you want.
- **Parameters:** `language` (sent as Kokoro's `lang_code`; otherwise derived from the voice ID's prefix) and `speed` (0.25–4).
- **Safety:** VoxSpindle never loads models into this server. Before each generation it reads the loaded-model list and sends nothing for a model that is not loaded (`DEPENDENCY`), because the server would otherwise load or download it.
- **No reference voices:** this API takes reference audio as a path on the server's own disk, so VoxSpindle never sends it.

### Generic OpenAI-compatible speech (`openai-speech`)

- Sends `model`, `input`, `voice`, `response_format`, and `instructions`, `language` and `speed` only when set.
- For a model without a profile, list its voices in the service option `voices` (names, or `{ voice, label, description, attributes }`), and declare what you know in `models`:

```json
{
  "voices": ["alloy", "nova"],
  "models": {
    "my-tts-model": { "instructions": true, "parameters": ["speed", "responseFormat"], "languages": ["English"] }
  }
}
```

  `models.<id>` may declare `label`, `native`, `reference`, `instructions`, `languages`, `parameters`, `voices` and `referenceAudio` (requirements plus the request fields `audioField` and `transcriptField`, for servers that accept inline reference audio). `supportsInstructions` declares Voice Prompt support for every model of the service.
- The four Qwen3-TTS 12Hz model IDs keep their profiles here, so Projects created with this provider keep working. For new Qwen3-TTS services, prefer `qwen-mlx`.
- **Hosted OpenAI speech** (`https://api.openai.com/v1`, bearer key) has been verified by a user with custom service, model, Voice and Preset configuration; this is separate from automated or independent release acceptance. There are no built-in hosted-OpenAI model profiles. Declare its voices and capabilities yourself and test with a short preview first; requests are billed by the provider.

### CosyVoice (`cosyvoice`)

- **Endpoint:** the server root, for example `http://127.0.0.1:50000` (no `/v1`).
- **Model:** the model the server was started with, named so VoxSpindle can find its profile (for example `CosyVoice2-0.5B`). The server cannot list models or speakers: declare speaker IDs in the `voices` service option.
- **Requests:** built-in speaker → `inference_sft`; with a Voice Prompt (Instruct model) → `inference_instruct`; reference with transcript → `inference_zero_shot`; without transcript → `inference_cross_lingual`.
- **Option:** `sampleRate` when the model's output rate is not known from its profile.
- Verified only against an emulated server.

### ElevenLabs (`elevenlabs`)

- **Endpoint:** `https://api.elevenlabs.io/v1`. **Authentication:** custom header `xi-api-key` with your key.
- **Voices:** existing voices in your account, listed through the API. VoxSpindle does not create, clone or delete ElevenLabs voices.
- **Parameters:** `language` (sent as `language_code`), `speed`, `stability`, `similarityBoost`, `style` (sent as `voice_settings`).
- Every request is billed by ElevenLabs. Verified only against an emulated API.

### LLM services for Director (`openai-chat`)

- Any OpenAI-compatible `/chat/completions` endpoint: OpenAI (`https://api.openai.com/v1` with a bearer key) or a local server such as Ollama (`http://127.0.0.1:11434/v1`).
- **Model:** set on the service or in Director settings. Director requests JSON output (`response_format: json_object`), so the model and server must support JSON mode.
- **Director settings:** temperature, maximum tokens, top P and reasoning effort (`none`, `low`, `medium`, `high`, sent as `reasoning_effort`). For OpenAI `gpt-5*` and `o1`/`o3`/`o4` models the token limit is sent as `max_completion_tokens`, otherwise as `max_tokens`. A separate reasoning trace in the answer is ignored.
- **Requests:** one analysis makes several requests (segmentation, Character analysis, direction; long texts are processed in chunks). Remote services charge for them. Generating, regenerating and recasting do not call the LLM.
- **Results vary by model.** Required structure (every segment covered, valid references, one direction per line) is validated; an answer that fails it stops the analysis without hidden retries. You can opt in to up to two repair attempts per step with the step parameter `retries`. Optional details (an unknown pace value, an over-long note) are dropped with a diagnostic, and the rest of the analysis is used. No model identifies every speaker correctly; review the result.

## Capabilities, Presets and Director

Two separate things decide what a request contains:

1. **Model capability**: what the model can accept at all (above).
2. **Preset settings and permissions**: what you chose. A Preset's Voice Prompt and parameters are explicit choices: VoxSpindle validates them strictly and refuses an unsupported one when you save the Preset or generate. A Preset's **Director permissions** (Studio: **Advanced · Director**, "Director may add emotional instructions" and "Director may change speaking speed"; SDK: `director: { instructions: false, speed: false }`) decide whether Director may add to it.

Director stores provider-independent intent (emotion, intensity, pace, instruction) and maps it onto each actor at generation time:

| Director intent | Qwen3-TTS 1.7B CustomVoice | Qwen3-TTS Base | Kokoro | ElevenLabs |
|---|---|---|---|---|
| Emotion / instruction | Sent as instructions | Dropped | Dropped | Dropped |
| Pace slow / fast | Dropped | Dropped | `speed` × 0.9 / × 1.1 | `speed` × 0.9 / × 1.1 |

Dropped intent is reported as a diagnostic (in the SDK, the segment's `unsupported` list), never as an error. A disabled permission drops it the same way. Because the mapping happens at generation time, changing a Character's actor or a Preset needs no new analysis, and the new actor never receives settings it cannot use.

No speech model reproduces every instruction faithfully. Instructions are guidance for models that accept them, not a guarantee of a particular performance.

## Detection

`Detect` sends two read-only requests: the endpoint's model list (with the service credential) and `{origin}/openapi.json` (without one). The result is `recognized` (one provider identified the API), `compatible` (one provider may work), `uncertain` (several could) or `unknown`. Nothing is generated, loaded or changed.

## Adding another service

If your service speaks one of these APIs, configure it with that provider and declare its model's capabilities in `parameters.models`. Otherwise register a custom provider in your SDK application; see [Extending VoxSpindle](extending.md). Studio uses only the built-in providers.

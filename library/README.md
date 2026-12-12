# @voxspindle/library

The VoxSpindle SDK for Node.js. Configure services, Voices and Voice Presets, compose multi-voice Scripts, optionally let an LLM-based Director propose speakers and performance direction, and generate speech with TTS services you run yourself or use online.

- Node.js 26.x, version 26.14 or newer. ES modules only, with TypeScript declarations included.
- No runtime dependencies. VoxSpindle Studio is not required.
- VoxSpindle does **not** include, install or host models. You need a running TTS service; Director also needs an OpenAI-compatible LLM service. Online services may charge per request.

## Install

The Library is distributed as a tarball on the GitHub Releases page (https://github.com/shadowonder/voxspindle/releases), not on the npm registry. Install a release directly, or a downloaded file:

```sh
npm install https://github.com/shadowonder/voxspindle/releases/download/v<version>/voxspindle-library-<version>.tgz
npm install ./voxspindle-library-<version>.tgz
```

## Quick start

With a Qwen3-TTS server that serves the OpenAI-style speech API at `http://127.0.0.1:8000/v1`:

```ts
import { createVoxSpindle, FrameworkError } from "@voxspindle/library";

const vox = await createVoxSpindle();
try {
  const config = vox.configurations.create({ name: "My voices" });
  config.services.create({ id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.voices.create({ id: "ryan", name: "Ryan", serviceId: "qwen", source: { type: "native", speaker: "Ryan" } });
  config.voices.create({ id: "vivian", name: "Vivian", serviceId: "qwen", source: { type: "native", speaker: "Vivian" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "ryan", parameters: { language: "English" } });
  config.presets.create({ id: "guest", name: "Guest", voiceId: "vivian", prompt: "Warm and curious.",
    parameters: { language: "English" } });

  // A Script: the narrator reads everything except the range assigned to "guest".
  const text = "The door opened.\n\n\"Is anyone home?\"";
  let script = vox.scripts.create({ text, narrator: { presetId: "narrator" } });
  const start = text.indexOf("\"Is");
  script = vox.scripts.assign(script, { start, end: text.length }, { target: { presetId: "guest" } }).script;

  const workspace = vox.workspaces.transient({ configuration: config });
  const run = await workspace.scripts.execute(script);
  console.log(run.status);
  if (run.output?.bytes) await vox.audio.save({ bytes: run.output.bytes }, "./scene.wav", { overwrite: true });

  await config.save("./my-voices.vox", { overwrite: true });
} catch (error) {
  if (error instanceof FrameworkError) console.error(error.code, error.message);
  else throw error;
} finally {
  await vox.close();
}
```

## Concepts

| Concept | What it is |
|---|---|
| Configuration (`.vox`) | Services, Voices, Voice Presets, attributes and Director settings. Portable; reference recordings are embedded. |
| Voice / Voice Preset | Who speaks, and how: Voice Prompt and model parameters. Presets are what you assign. |
| Script | Text plus explicit range assignments, omissions, pauses and pacing. Manual Scripts never need an LLM. |
| Workspace | Scripts, Characters and their Casting, Director Context, saved runs and a cache. Persistent in a folder, or transient in memory. |
| Director | Optional: plans speakers, Characters and direction for a Script. You apply its proposals explicitly. |
| Speech runtime | Speak while generating (`speech.stream`), batches, pre-generation into speech stores you keep, shared requests in flight, context-wide concurrency limits and priorities for every TTS request, and an inspectable execution manifest with exact source ranges and unit states. Opt-in. |

Built-in providers: `qwen-mlx`, `mlx-audio` (Kokoro), `openai-speech`, `cosyvoice`, `elevenlabs` for speech, and `openai-chat` for Director. Custom TTS and LLM providers, Director modules and secret resolvers can be registered in `createVoxSpindle`.

## Documentation

The `docs/` folder of the VoxSpindle repository (https://github.com/shadowonder/voxspindle) contains:

- `sdk.md`: complete programs for every main workflow;
- `api.md`: API reference;
- `speech-runtime.md`: streaming, batches, priorities, speech stores, pre-generation, manifests, source ranges and unit states;
- `providers.md`: providers, models and capabilities;
- `extending.md`: custom providers and Director modules;
- `files-and-portability.md` and `troubleshooting.md`.

## License

Apache License, Version 2.0. See `LICENSE` in this package.

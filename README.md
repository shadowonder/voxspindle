# VoxSpindle

[![Release build](https://github.com/shadowonder/voxspindle/actions/workflows/release.yml/badge.svg?branch=main)](https://github.com/shadowonder/voxspindle/actions/workflows/release.yml)

VoxSpindle turns text into multi-voice speech. You define voices once, assign them to any part of a text, and generate audio with speech models you run yourself or use online. Optionally, an LLM-based Director reads the text, finds who speaks each line, and adds performance direction.

VoxSpindle consists of two parts:

- **`@voxspindle/library`**: a headless TypeScript SDK for Node.js. Your applications use it to configure voices, compose Scripts and generate speech.
- **VoxSpindle Studio**: a desktop app for macOS built entirely on the Library's public API. Studio is one consumer of the Library; you do not need Studio to use the SDK.

## What you can do

- **Read text with one voice**, from a sentence to a long chapter, split automatically for the service's input limits.
- **Compose multi-voice audio by hand**: assign actors to sentences or any selected text, omit text, set pauses and pacing, generate, and regenerate single lines.
- **Let Director assist**: one analysis proposes Characters and actors, keeps your own choices, and adds emotion and pacing where the voice can express them. Changing actors later needs no new analysis.
- **Build a voice library**: use built-in speakers of supported models, or clone a voice from a reference recording. The recording is embedded in a portable Project file.
- **Keep work in Workspaces**: Scripts, Characters and their Casting, Director Context, and every generated run.
- **Connect other services** through built-in providers, or your own provider in code.

## Requirements

VoxSpindle does **not** include, install or host speech or language models. You need:

| For | You need |
|---|---|
| Speech | A supported TTS service: a Qwen3-TTS server (CustomVoice and Base models), the MLX Audio server with Kokoro, a generic OpenAI-compatible speech API, a CosyVoice server or ElevenLabs. See [Providers and capabilities](docs/providers.md). |
| Director (optional) | An OpenAI-compatible LLM service, such as OpenAI or a local server. Online services charge per request. |
| Studio | macOS on Apple silicon (ARM64), or Windows 11 x64 (preview). |
| Library | Node.js 26.14 or newer in the 26.x series, ES modules. |

## Get Studio

Download the Studio ZIP for your computer from the [Releases page](https://github.com/shadowonder/voxspindle/releases): `VoxSpindle-Studio-<version>-macos-arm64.zip` for macOS (extract it and open `VoxSpindle Studio.app`) or `VoxSpindle-Studio-<version>-windows-x64.zip` for Windows (extract it and run `VoxSpindle Studio\bin\launcher.exe`). There is no installer. The apps are not signed with an Apple Developer ID or a Windows code-signing certificate, so the system asks you to confirm the first start; read [Installing VoxSpindle](docs/distribution.md) first. Then follow the [Studio user guide](docs/studio.md).

## Install the Library

The Library is distributed as a tarball on the [Releases page](https://github.com/shadowonder/voxspindle/releases); it is not on the npm registry. Install it directly from the release, replacing `<version>` with the version you chose:

```sh
npm install https://github.com/shadowonder/voxspindle/releases/download/v<version>/voxspindle-library-<version>.tgz
```

Generate speech with a local Qwen3-TTS server:

```ts
import { createVoxSpindle } from "@voxspindle/library";

const vox = await createVoxSpindle();
try {
  const config = vox.configurations.create({ name: "My voices" });
  config.services.create({ id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.voices.create({ id: "ryan", name: "Ryan", serviceId: "qwen", source: { type: "native", speaker: "Ryan" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "ryan", parameters: { language: "English" } });

  const audio = await config.speech.generate({ presetId: "narrator", text: "Hello from VoxSpindle." });
  await vox.audio.save(audio, "./hello.wav", { overwrite: true });
  await config.save("./my-voices.vox", { overwrite: true });   // open it in Studio, or later with vox.configurations.open
} finally {
  await vox.close();
}
```

Continue with the [SDK guide](docs/sdk.md): multi-actor Scripts, Director, Workspaces, reference voices and credentials.

## Versions

Every change to `main` is built, checked and published automatically as a **pre-release** named `<base>-dev.<build>`, for example `0.1.0-dev.12` (tag `v0.1.0-dev.12`). Pre-releases are for testing. Stable releases are published separately; the first is `0.1.0`. For ordinary use, take the newest stable release, which GitHub marks **Latest**. See [Installing VoxSpindle](docs/distribution.md#versions-and-releases).

## Documentation

- [Documentation overview](docs/README.md)
- [Installing VoxSpindle](docs/distribution.md)
- [Studio user guide](docs/studio.md)
- [SDK guide](docs/sdk.md) and [API reference](docs/api.md)
- [Providers and capabilities](docs/providers.md)
- [Extending VoxSpindle](docs/extending.md)
- [Files and portability](docs/files-and-portability.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Building from source](docs/development.md)

## Known limitations

- Studio is available for macOS on Apple silicon and, as a preview not yet tested by people on a Windows desktop, Windows 11 x64. The macOS app is ad-hoc signed but not Developer ID signed or notarized; the Windows executables are not code-signed. There are no automatic updates.
- The Library has been tested on macOS ARM64 only.
- Speech quality, speaker attribution and how well instructions are followed depend on the models you use. Director's analysis can be wrong; review it.
- Models differ in what they can express. For example, Qwen3-TTS CustomVoice takes delivery instructions but not speed, Kokoro takes speed but not instructions, and Qwen3-TTS Base takes neither. Director only uses what each voice supports.
- The CosyVoice and ElevenLabs providers have been tested only against emulated APIs. OpenAI's hosted speech API has been verified by a user with custom service/model/voice configuration; it has no built-in model profiles and was not independently retested for this release.
- Scripts and runs are assembled as WAV. There is no MP3 export or audio editing beyond pauses and pacing.
- Studio cannot load custom providers; they are available to SDK applications.

## License

VoxSpindle is licensed under the [Apache License, Version 2.0](LICENSE). Studio includes third-party components under their own licenses; see [Third-party notices](THIRD_PARTY_NOTICES.md). Speech and language models, voices and services you use with VoxSpindle are not part of it and have their own terms.

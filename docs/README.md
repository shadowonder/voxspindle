# VoxSpindle documentation

Start with the guide for what you want to do.

## Using Studio

- [Installing VoxSpindle](distribution.md): download, check and launch Studio; macOS security notes; platform status.
- [Studio user guide](studio.md): Projects, services, voices and presets, the Script Workbench, Director, Workspaces, saving and shortcuts.
- [Providers and capabilities](providers.md): which speech and language-model services work and what each model can do.
- [Files and portability](files-and-portability.md): Project files, Workspaces, credentials, older Projects and moving between computers.
- [Troubleshooting](troubleshooting.md).

## Building with the SDK

- [SDK guide](sdk.md): installation, concepts, a quick start and complete programs for every main workflow.
- [Streaming, batches and pre-generation](speech-runtime.md): speak while generating, parallel requests within limits, priorities, batches, speech stores and pre-generation; what an operation will run, where each unit is in your text, and unit states.
- [API reference](api.md): every public operation, its inputs, outputs, side effects and errors.
- [Providers and capabilities](providers.md): service configuration per provider.
- [Extending VoxSpindle](extending.md): custom providers, Director modules and strategies.
- [Files and portability](files-and-portability.md) and [Troubleshooting](troubleshooting.md).
- [Example programs](../examples/): longer end-to-end programs.

## Working on VoxSpindle

- [Building from source](development.md): toolchain, tests, live checks and packaging.

## Terms

| Term | Meaning |
|---|---|
| Project / Configuration | A `.vox` file with services, Voices, Presets and Director settings. Studio says Project; the SDK says Configuration. |
| Service | A TTS or LLM service VoxSpindle connects to. |
| Voice | Who speaks: a built-in speaker of a model, or a voice cloned from a reference recording. |
| Voice Preset / actor | A Voice plus how it speaks (Voice Prompt, parameters). Studio shows Presets as actors. |
| Voice Prompt | A delivery instruction sent to models that accept one. |
| Script | Text with actor assignments, omissions and pauses. |
| Narrator | The actor for text without another actor. |
| Character / Casting | A person in your text, and the actor assigned to them for every Script in a Workspace. |
| Workspace | A folder with Scripts, Characters, Casting, Director Context and saved audio. |
| Director | Optional LLM-based analysis that finds speakers, proposes Characters and adds performance direction. |
| Director Context | Notes about the work that Director reads. |
| Run | One generation of a Script: audio per part and the assembled result. |

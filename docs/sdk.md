# SDK guide

`@voxspindle/library` is the VoxSpindle SDK: a headless TypeScript library for building voice configurations, composing multi-voice Scripts and generating speech from your own Node.js application. VoxSpindle Studio is built on the same public API; you do not need Studio to use the SDK.

This guide explains the concepts and walks through complete, working programs. The [API reference](api.md) lists every public operation. [Providers and capabilities](providers.md) describes the speech and language-model services you can connect.

- [Requirements and installation](#requirements-and-installation)
- [Core concepts](#core-concepts)
- [Quick start](#quick-start)
- [Open a Project and resolve credentials](#open-a-project-and-resolve-credentials)
- [Voices and presets](#voices-and-presets)
- [Reference voices](#reference-voices)
- [Long text and audio assembly](#long-text-and-audio-assembly)
- [Streaming, batches and pre-generation](#streaming-batches-and-pre-generation)
- [Manual multi-actor Scripts](#manual-multi-actor-scripts)
- [Director-assisted composition](#director-assisted-composition)
- [Persistent Workspaces, runs and recovery](#persistent-workspaces-runs-and-recovery)
- [Saving a draft into a Workspace](#saving-a-draft-into-a-workspace)
- [Credentials in your own application](#credentials-in-your-own-application)
- [Errors](#errors)

## Requirements and installation

| Requirement | Details |
|---|---|
| Runtime | Node.js 26.x, version 26.14 or newer (`engines: ^26.14.0`). |
| Module format | ES modules only. Use `import`; the package has no CommonJS entry. |
| Entry point | One public entry, `@voxspindle/library`. Do not import files inside the package; they are not part of the supported API. |
| TypeScript | Declarations are included. Examples here compile with `strict` and `module`/`moduleResolution` set to `NodeNext`. JavaScript ESM works the same way without types. |
| Dependencies | None at run time. |
| Inference services | Speech needs a separately running TTS service; Director needs an OpenAI-compatible LLM service. The SDK does not install or host models. See [Providers](providers.md). |
| Audio formats | WAV is handled natively. MP3, FLAC, OGG/Opus, M4A and AIFF *input* (for reference recordings) need an `ffmpeg` executable. |

The Library is distributed as a release tarball, not on the npm registry. Install it (see [Installation](distribution.md#install-from-the-tarball)):

```sh
npm install https://github.com/shadowonder/voxspindle/releases/download/v<version>/voxspindle-library-<version>.tgz
npm install ./voxspindle-library-<version>.tgz        # a downloaded file
# or
pnpm add ./voxspindle-library-<version>.tgz
```

The examples below assume a [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS) server with the OpenAI-style speech API at `http://127.0.0.1:8000/v1`, serving `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` (and `Qwen/Qwen3-TTS-12Hz-1.7B-Base` for reference voices). Change the endpoint, provider and model for your own service.

## Core concepts

```text
VoxSpindle (library instance)
├── Configuration  (.vox file: "Project" in Studio)
│   ├── Services ─── TTS and LLM connections (endpoint, provider, model, credential reference)
│   ├── Voices ───── who speaks: a model's built-in speaker, or a reference recording embedded in the file
│   ├── Voice Presets  a Voice plus how it is used: Voice Prompt, parameters, Director permissions
│   └── Director settings, Character attribute definitions, processing-step overrides
└── Workspace (folder, or transient in memory) ── opened with a Configuration, never changes it
    ├── Characters and Casting ── each Character's assigned Voice or Preset
    ├── Scripts ── editable source text with actor ranges, omissions and pauses
    ├── Director Context ── notes about the work that Director reads
    ├── Runs ── generated audio of a Script, part by part, plus the assembled output
    └── Speech cache
```

| Concept | What it is | Owned by |
|---|---|---|
| Library instance | `createVoxSpindle()`: registered providers and modules, the credential resolver, open resources. Close it when done. | Your application |
| Configuration | Services, Voices, Presets, Director settings. Saved as one portable `.vox` file. Studio calls it a *Project*. | Library instance |
| Service | One TTS or LLM deployment: provider implementation, endpoint, default model, authentication. | Configuration |
| Voice (Voice Identity) | What speaks: a service, a model and either a built-in speaker or a reference recording with its transcript. | Configuration |
| Voice Preset | A Voice plus delivery: Voice Prompt (instructions), generation parameters (such as `language` or `speed`) and Director permissions. Studio shows presets as *actors*. | Configuration |
| Character | A person in your text, with optional typed attributes. | Workspace |
| Casting | The Voice or Preset assigned to a Character. Every Script in the Workspace uses it. | Workspace |
| Script | Source text plus a default narrator and annotations on any text range: an actor, a Character, an omission or a pause. A plain JSON value. | Your application, or a Workspace once saved |
| Director direction | Director's provider-independent performance intent for a range (emotion, intensity, pace, instruction). | Script range |
| Effective delivery | What a request actually sends: the direction mapped onto the current Voice's model and the Preset's permissions, at run time. | Computed per run |
| Speech Plan | The executable form: ordered segments with resolved voices and delivery. Director produces one from text; `workspace.scripts.plan` compiles one from a Script. | Computed |
| Run | One execution of a plan: per-segment status and audio, and the assembled output when every segment finished. | Workspace (memory, or `runs/` when saved) |

Authoring objects (Configuration, Characters, Scripts, Context) are edited. Plans are derived and disposable. Runs are historical results: they keep a copy of the plan they executed, so changing a Script or Preset later never rewrites saved audio.

### What each operation needs

| You want to… | Needs |
|---|---|
| Create, edit, split or arrange a Script (`vox.scripts.*`) | Nothing: no Configuration, Workspace, network or AI |
| Inspect, prepare or join audio (`vox.audio.*`) | Nothing (FFmpeg only for non-WAV input) |
| Define services, voices and presets; generate single-voice speech (`configuration.speech.*`) | A Configuration and a reachable TTS service |
| Characters, Casting, Script execution, Director | A Workspace with a Configuration: a transient one (`vox.workspaces.transient`, memory only) or a persisted folder |
| Saved Scripts, saved runs, `context.json`, a Workspace speech cache | A persisted Workspace (`vox.workspaces.create` / `open`) |
| Speak while generating, batches, pre-generation, reusable speech (`speech.stream`, `batch`, `pregenerate`, `vox.speech.stores`) | A Configuration and a reachable TTS service; no Workspace |

## Quick start

Create a configuration, define a voice and a preset, check readiness without any network request, generate speech and save it.

```ts
import { createVoxSpindle, FrameworkError } from "@voxspindle/library";

const vox = await createVoxSpindle();
try {
  const config = vox.configurations.create({ name: "My voices" });
  config.services.create({
    id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
  });
  config.voices.create({ id: "ryan", name: "Ryan", serviceId: "qwen", source: { type: "native", speaker: "Ryan" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "ryan",
    prompt: "Calm, warm storytelling voice.", parameters: { language: "English" } });

  // Readiness uses local facts only: no request is sent.
  const readiness = config.speech.check({ presetId: "narrator" });
  if (!readiness.ready) throw new Error(readiness.issues.map((issue) => issue.message).join("\n"));

  const audio = await config.speech.generate({ presetId: "narrator", text: "Welcome to VoxSpindle." });
  await vox.audio.save(audio, "./welcome.wav", { overwrite: true });
  await config.save("./my-voices.vox", { overwrite: true });
  console.log(`Saved ${audio.format} audio (${audio.audio?.durationSeconds ?? "unknown"} s) and my-voices.vox`);
} catch (error) {
  if (error instanceof FrameworkError) console.error(`${error.code} in ${error.operation}: ${error.message}`);
  process.exitCode = 1;
} finally {
  await vox.close();
}
```

`config.speech.generate` sends exactly one request, without retries. The `.vox` file contains everything needed to speak with this preset on another computer that can reach the same service.

## Open a Project and resolve credentials

A `.vox` file saved by Studio or by the SDK opens the same way. Services never contain secrets, only *credential references* such as `env:OPENAI_API_KEY`. Your application decides how a reference becomes a value by passing a `secretResolver`.

```ts
import { createVoxSpindle } from "@voxspindle/library";

const vox = await createVoxSpindle({
  secretResolver: {
    // Resolve "env:NAME" from this process's environment. Return undefined for references you do not handle.
    resolve: async (ref) => ref.startsWith("env:") ? process.env[ref.slice(4)] : undefined,
  },
});
try {
  const info = await vox.configurations.inspect("./my-voices.vox");      // no password needed, nothing is opened
  console.log(`${info.name}: schema ${info.schemaVersion}, ${info.counts.presets} presets, protected: ${info.protected}`);

  // A file with credentials stored inside it needs { password }.
  const config = await vox.configurations.open("./my-voices.vox");
  for (const preset of config.presets.list()) {
    const { ready, issues } = config.speech.check({ presetId: preset.id });
    console.log(`${preset.id} (${preset.name}): ${ready ? "ready" : issues.map((issue) => issue.code).join(", ")}`);
  }
  const problems = config.validate().issues;
  if (problems.length) console.log(problems.map((issue) => `${issue.severity}: ${issue.path} ${issue.message}`).join("\n"));
} finally {
  await vox.close();
}
```

Projects saved by Studio may reference `local:NAME` credentials, which live in Studio's operating-system credential store on that computer. The SDK cannot read those. Resolve them yourself or change the service to an `env:` reference; see [Credentials in your own application](#credentials-in-your-own-application) and [Files and portability](files-and-portability.md#credentials).

For an OCR reader or a game dialogue line, choose an existing Preset from `config.presets.list()` and pass its `id` as `presetId` to `config.speech.generate`, with your recognized text as `text`, as in the [quick start](#quick-start). To use a Voice without a Preset, choose from `config.voices.list()` and pass its `id` as `voiceId` instead. Neither path needs Director or a Workspace. The result's `bytes` are a `Uint8Array`; pass them and `mimeType` to your application's audio output, or save them with `vox.audio.save`. VoxSpindle generates audio; your application provides playback.

## Voices and presets

A Voice says *who* speaks; a Preset says *how*. Capabilities depend on the model, so ask the configuration before setting a Voice Prompt or a parameter.

```ts
import { createVoxSpindle } from "@voxspindle/library";

const vox = await createVoxSpindle();
try {
  const config = vox.configurations.create({ name: "Cast" });
  config.services.create({ id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });

  // What the service lists right now, and what each model can do (changes nothing).
  const discovery = await config.services.discover("qwen");
  console.log(discovery.reachable, discovery.models.map((item) => `${item.model}: instructions ${item.capabilities.instructions}`));

  // Static facts for the service's model: built-in speakers, Voice Prompt support, parameters, languages.
  const capabilities = config.services.capabilities("qwen");
  console.log(capabilities.instructions, capabilities.parameters, capabilities.voices?.map((voice) => voice.voice));

  // Import selected built-in speakers as Voices (existing ones are reported, not duplicated).
  const { created } = config.voices.import("qwen", { speakers: ["Vivian", "Uncle_Fu"] });
  console.log(created.map((voice) => `${voice.id}: ${voice.name}`));                   // vivian, uncle-fu

  config.presets.create({ id: "mira", name: "Mira", voiceId: "vivian",
    prompt: "Young, bright and curious.", parameters: { language: "English" } });
  // Keep Director from adding emotional instructions to this preset; it may still change speed where supported.
  config.presets.create({ id: "master", name: "Master", voiceId: "uncle-fu",
    parameters: { language: "English" }, director: { instructions: false } });

  // Try an unsaved variation without changing the configuration.
  const draft = await config.speech.generate({ voiceId: "vivian", prompt: "Whispering.", text: "Is anyone there?" });
  await vox.audio.save(draft, "./whisper-test.wav", { overwrite: true });

  // An unsupported setting is refused before any request.
  const check = config.speech.check({ voiceId: "vivian", parameters: { speed: 1.2 } });
  console.log(check.ready, check.issues.map((issue) => `${issue.field}: ${issue.message}`));

  await config.save("./cast.vox", { overwrite: true });
} finally {
  await vox.close();
}
```

- `services.capabilities` and `speech.check` never contact the service. `services.discover`, `discoverVoices`, `models` and `test` send read-only requests.
- Changing a Voice changes every Preset that uses it. A change that would make a Preset invalid is refused.
- `presets.generate()` creates one complete, distinct Preset automatically from the configured voices (no audio is generated).
- Descriptive attributes on Voices and Presets help people and Director's voice matching. They are never sent to the TTS service.

## Reference voices

A reference voice clones a recording through a model that supports it, such as Qwen3-TTS Base. The recording is prepared for the model's requirements, tested as an unsaved draft, then embedded in the `.vox` file when you keep it. Use only recordings you have the right to clone.

```ts
import { createVoxSpindle } from "@voxspindle/library";

const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const vox = await createVoxSpindle();
try {
  const config = vox.configurations.create({ name: "Reference voices" });
  config.services.create({ id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });

  // The Base model's requirements: 24 kHz mono PCM16 WAV, 3–30 s, at most 2 MiB, with a transcript.
  const { referenceAudio } = config.services.capabilities("qwen", { model: base });
  if (!referenceAudio) throw new Error("This model does not clone from reference audio");

  // Trim, convert and normalize. A file path or bytes; non-WAV input needs FFmpeg.
  const prepared = await vox.audio.prepare("./my-recording.wav", { requirements: referenceAudio, trim: { start: 0, end: 8 }, normalize: true });
  if (!prepared.validation.valid) throw new Error(prepared.validation.issues.map((issue) => issue.message).join("; "));
  const transcript = "Exactly the words spoken in the trimmed recording.";

  // Test the unsaved voice as often as you like; the configuration does not change.
  const demo = await config.speech.generate({ text: "This is my cloned voice.",
    voice: { serviceId: "qwen", model: base, source: { type: "reference", audio: prepared.bytes, transcript } } });
  await vox.audio.save(demo, "./clone-demo.wav", { overwrite: true });

  // Keep it: the prepared audio becomes an embedded asset of the configuration.
  const voice = config.voices.create({ id: "my-voice", name: "My voice", serviceId: "qwen", model: base,
    source: { type: "reference", audio: prepared.bytes, transcript }, attributes: { gender: "female" } });
  config.presets.create({ id: "my-voice", name: "My voice", voiceId: voice.id, parameters: { language: "English" } });
  console.log(config.assets.list().map((asset) => `${asset.name}: ${asset.audio.durationSeconds} s, sha256 ${asset.sha256.slice(0, 12)}…`));
  await config.save("./reference-voices.vox", { overwrite: true });   // the recording travels inside the file
} finally {
  await vox.close();
}
```

The transcript must match what the trimmed recording says; a wrong transcript degrades the clone. Qwen3-TTS Base takes no Voice Prompt and has no built-in speakers.

## Long text and audio assembly

`speech.generateLong` reads text of any length with one voice: it splits the text at sentence and clause boundaries within the service's input limit, sends one request per chunk in order and joins the audio. No LLM is involved. `vox.audio.concatenate` joins any WAV parts you already have.

```ts
import { createVoxSpindle } from "@voxspindle/library";

const chapter = Array.from({ length: 12 }, (_, index) =>
  `Paragraph ${index + 1}. The road wound on through the hills, and the travellers kept walking until evening.`).join("\n\n");

const vox = await createVoxSpindle();
try {
  const config = vox.configurations.create({ name: "Long text" });
  config.services.create({ id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.voices.create({ id: "aiden", name: "Aiden", serviceId: "qwen", source: { type: "native", speaker: "Aiden" } });
  config.presets.create({ id: "reader", name: "Reader", voiceId: "aiden", parameters: { language: "English" } });

  const plan = await config.speech.segment({ text: chapter, maxCharacters: 400 });      // preview the chunks; no network
  console.log(`${plan.chunks.length} chunks of at most ${plan.maxCharacters} characters`);

  const long = await config.speech.generateLong({ presetId: "reader", text: chapter, maxCharacters: 400,
    onProgress: ({ completed, total }) => console.log(`chunk ${completed}/${total}`) });
  await vox.audio.save(long, "./chapter.wav", { overwrite: true });
  console.log(`${long.durationSeconds.toFixed(1)} s at ${long.sampleRate} Hz from ${long.chunks.length} requests`);

  // Join separately generated parts with explicit pauses (PCM16 WAV; nothing is downsampled).
  const title = await config.speech.generate({ presetId: "reader", text: "Chapter one." });
  const joined = await vox.audio.concatenate([{ bytes: title.bytes, pauseAfterMs: 1200 }, { bytes: long.bytes }]);
  await vox.audio.save(joined, "./chapter-with-title.wav", { overwrite: true });
} finally {
  await vox.close();
}
```

Inside a Workspace, `workspace.speech.generateLong({ characterId, text })` does the same with a Character's Casting and the Workspace's speech cache.

## Streaming, batches and pre-generation

`generateLong` returns audio only when every chunk is done. When a listener is waiting, use `config.speech.stream` instead: it delivers each sentence as soon as it is ready, so playback can start after the first one.

```ts
for await (const segment of config.speech.stream({ presetId: "reader", text: chapter, concurrency: 2 })) {
  if (segment.status === "completed") await play(segment.bytes!, segment.pause.ms);   // your audio player
}
```

The same runtime generates many lines with different voices in one call (`config.speech.batch`), prepares speech ahead of time into a store you keep (`config.speech.pregenerate`, `vox.speech.stores.open`), shares a request when two parts of your application need the same sentence at once, and keeps every TTS request of the Library instance within the limits and priorities you set (`createVoxSpindle({ speech: { concurrency, resources } })`). Nothing changes for existing code until you use these options. [Streaming, batches and pre-generation](speech-runtime.md) explains all of it with complete programs.

Every stream, batch and pre-generation can also show what it is doing, for readers, editors and monitors that want it: `await stream.manifest` lists every unit it will generate before any audio exists, each with the exact range of your text (or Script) it speaks; `stream.snapshot()` and `stream.watch(listener)` report each unit as waiting, queued, active, completed, failed or cancelled, independently of the order in which audio is delivered. `retain: true` keeps the results to replay or assemble again, and a Script stream with `run: true` becomes a Script run you can save without generating again. See [See what will run](speech-runtime.md#see-what-will-run) and the headless [document reader](../examples/document-reader.ts).

## Manual multi-actor Scripts

A Script is plain JSON: the exact source text, a default narrator and annotations on any range of it. Every `vox.scripts` operation returns a new Script; nothing is stored until you save. Ranges are JavaScript string offsets `[start, end)`.

Each part of the text is spoken by, in order: the range's own target, else the Casting of the range's Character, else the Script's narrator.

```ts
import { createVoxSpindle, type Script } from "@voxspindle/library";

const text = "The station was quiet.\n\n“Is the last train gone?” asked Mira.\n\n“Ten minutes ago,” the guard said.";
const rangeOf = (script: Script, part: string) => {
  const start = script.source.text.indexOf(part);
  if (start < 0) throw new Error(`"${part}" is not in the Script`);
  return { start, end: start + part.length };
};

const vox = await createVoxSpindle();
try {
  const config = vox.configurations.create({ name: "Station" });
  config.services.create({ id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  for (const [id, speaker] of [["ryan", "Ryan"], ["vivian", "Vivian"], ["uncle-fu", "Uncle_Fu"]] as const) {
    config.voices.create({ id, name: speaker, serviceId: "qwen", source: { type: "native", speaker } });
    config.presets.create({ id, name: speaker, voiceId: id, parameters: { language: "English" } });
  }

  // A transient Workspace: Characters, Casting and execution in memory. Nothing is written to disk.
  const draft = vox.workspaces.transient({ configuration: config });
  await draft.characters.create({ id: "mira", name: "Mira", voice: { presetId: "vivian" } });   // Casting

  let script = vox.scripts.create({ name: "Station", text, narrator: { presetId: "ryan" } });
  script = vox.scripts.assign(script, rangeOf(script, "“Is the last train gone?”"), { characterId: "mira" }).script;
  script = vox.scripts.assign(script, rangeOf(script, "“Ten minutes ago,”"), { target: { presetId: "uncle-fu" } }).script;
  script = vox.scripts.omit(script, rangeOf(script, " asked Mira.")).script;          // kept in the text, not spoken
  script = vox.scripts.pause(script, rangeOf(script, "The station was quiet.").end, 1000);  // exactly 1 s here
  script = vox.scripts.update(script, { pacing: { paragraphMs: 600 } });

  // Edit the text: annotations move with it, and any annotation the edit touched is reported.
  const edit = vox.scripts.edit(script, { ...rangeOf(script, "quiet"), text: "silent" });
  script = edit.script;
  console.log(edit.changes);

  const check = draft.scripts.check(script);                                          // no network
  if (!check.ready) throw new Error(check.issues.map((issue) => issue.message).join("\n"));

  const run = await draft.scripts.execute(script, { onProgress: (p) => console.log(p.stage, `${p.completed}/${p.total}`) });
  if (run.status !== "completed" || !run.output?.bytes) throw new Error(`Run ${run.status}`);
  console.log(run.output.parts.map((part) => `${part.segmentId}: ${part.durationSeconds.toFixed(2)} s, pause ${part.pause?.ms ?? 0} ms (${part.pause?.rule ?? "end"})`));
  await vox.audio.save({ bytes: run.output.bytes }, "./station.wav", { overwrite: true });

  // A new take of one line only; the other parts are reused and the result is reassembled.
  const retake = await draft.director.regenerate(run, { range: rangeOf(script, "“Ten minutes ago,”") });
  if (retake.output?.bytes) await vox.audio.save({ bytes: retake.output.bytes }, "./station-retake.wav", { overwrite: true });
  await draft.close();
} finally {
  await vox.close();
}
```

- `scripts.assign` replaces only the overlapped parts of existing ranges. `scripts.clear(script, range)` returns a range to default narration; `scripts.restore` speaks an omitted range again.
- Pauses: an explicit boundary pause wins; otherwise paragraph (default 700 ms), speaker change (400 ms), sentence (0 ms), then a technical join inside long text (120 ms). Pauses never add up. Script `pacing` overrides the defaults.
- Text without letters or digits (for example `……` or `!?`) is never sent to a TTS service on its own; it keeps its place and its pause.
- `vox.scripts.sentences(text)` returns sentence ranges from the platform's `Intl.Segmenter`, useful for building your own sentence-level interface.

## Director-assisted composition

Director reads text with an LLM, finds who speaks each part, proposes Characters and their voices, and adds performance direction. It produces a Speech Plan that you inspect and apply explicitly; it never changes Characters, Casting or Context on its own.

The typical flow: **plan** the Script's text once → **apply** the Character proposals you accept → **arrange** the plan onto the Script (your manual ranges are kept) → choose a **narrator** → **execute**. Executing, regenerating and changing actors afterwards never calls the LLM again.

```ts
import { createVoxSpindle } from "@voxspindle/library";

const text = [
  "Rain tapped on the old temple gate.",
  "Mira pushed the door open. “Master, I'm back.”",
  "The old man set down his cup. “Welcome home,” he said.",
].join("\n\n");

const vox = await createVoxSpindle({
  secretResolver: { resolve: async (ref) => ref.startsWith("env:") ? process.env[ref.slice(4)] : undefined },
});
try {
  const config = vox.configurations.create({ name: "Temple" });
  config.services.create({ id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.services.create({ id: "openai", name: "OpenAI", kind: "llm", implementation: "openai-chat",
    endpoint: "https://api.openai.com/v1", model: "gpt-4.1-mini",
    authentication: { mode: "bearer", credentialRef: "env:OPENAI_API_KEY" } });
  for (const [id, speaker, gender] of [["ryan", "Ryan", "male"], ["vivian", "Vivian", "female"], ["uncle-fu", "Uncle_Fu", "male"], ["dylan", "Dylan", "male"]] as const) {
    config.voices.create({ id, name: speaker, serviceId: "qwen", source: { type: "native", speaker }, attributes: { gender } });
    config.presets.create({ id, name: speaker, voiceId: id, parameters: { language: "English" } });
  }
  // Enabling Director with an LLM service that has a model is enough: every step has a built-in default.
  config.director.update({ enabled: true, serviceId: "openai",
    instructions: "A quiet, tender reunion. Keep the narration unhurried." });   // optional Directing Instructions
  const readiness = config.director.readiness();                                 // local facts only
  if (readiness.state !== "ready") throw new Error(readiness.issues.map((issue) => issue.message).join("\n"));

  const workspace = vox.workspaces.transient({ configuration: config });
  let script = vox.scripts.create({ name: "Temple", text });

  // 1. Plan: the only step that calls the LLM. A narrator is not needed yet.
  const plan = await workspace.director.plan({ text: script.source.text, proposeContext: true,
    onProgress: (p) => console.log(p.stage, p.implementation ?? "", `${p.completed}/${p.total}`) });
  for (const character of plan.characters) {
    console.log(`${character.name}: ${character.status}, voice ${character.voice?.voiceId ?? "none"}`, character.issues.map((issue) => issue.message));
  }

  // 2. Apply the new Characters you accept (Director's own narrator proposal is not a Character you need).
  const accepted = plan.characters.filter((item) => item.status === "proposed" && item.ref !== plan.narrator).map((item) => item.ref);
  const applied = await workspace.director.apply(plan, { characters: accepted });
  console.log("created Characters:", applied.created);

  // 3. Arrange the plan onto the Script. Manual ranges are kept unless you pass { replaceManual: true }.
  const arranged = vox.scripts.arrange(script, applied.plan);
  script = arranged.script;
  if (arranged.skipped.length) console.log("not arranged:", arranged.skipped);

  // Context proposals are suggestions only; store them if you agree.
  if (plan.contextProposals?.length) await workspace.context.update(plan.contextProposals.map((item) => item.text).join("\n"));

  // 4. Narration falls to the Script's narrator, so generation needs one. Choosing it needs no new analysis.
  script = vox.scripts.update(script, { narrator: { presetId: "ryan" } });
  const first = await workspace.scripts.execute(script);
  if (first.output?.bytes) await vox.audio.save({ bytes: first.output.bytes }, "./temple.wav", { overwrite: true });

  // 5. Change Casting: every line of that Character uses the new actor. Director's direction is kept and
  //    re-resolved for the new voice. No LLM request.
  const master = workspace.characters.list({ name: "Master" })[0] ?? workspace.characters.list().find((item) => item.id !== "mira");
  if (master) await workspace.characters.assign(master.id, { presetId: "dylan" });

  // 6. Change the actor of one range only. A target-only assignment keeps Director's direction on that text.
  const line = script.source.text.indexOf("“Master, I'm back.”");
  script = vox.scripts.assign(script, { start: line, end: line + "“Master, I'm back.”".length }, { target: { presetId: "vivian" } }).script;

  // Inspect what each segment will actually send with the current actors.
  for (const segment of workspace.scripts.plan(script).segments) {
    console.log(JSON.stringify(segment.text), segment.delivery, segment.unsupported);
  }
  const second = await workspace.scripts.execute(script);
  if (second.output?.bytes) await vox.audio.save({ bytes: second.output.bytes }, "./temple-recast.wav", { overwrite: true });
  await workspace.close();
} finally {
  await vox.close();
}
```

### What Director does and does not change

- **Plan** analyses text into a Speech Plan. No audio is generated and the Workspace does not change.
- **Apply** creates the selected new Characters and, by default, records their selected voices as Casting (`assignVoices: false` to skip that). Existing Characters are enriched or recast only when you list them in `characters`; established values are preserved.
- **Arrange** writes Director ranges (origin `director`) onto the Script. Running arrange again replaces earlier Director ranges and keeps manual ones. Director leaves text out only when you plan with `omissions: true`, and those omissions are reversible.
- **Revise** (`workspace.director.revise(plan, changes)`) corrects a plan's segments or voices without an LLM.
- **Speak** (`workspace.director.speak({ text, apply: true })`) plans and executes in one call when you do not need to review.
- **Context**: `workspace.context.update(text or JSON)` stores up to 32 KiB of notes that Director reads in later analyses. Proposals are never stored automatically.

### Capability-aware delivery

Director's direction is stored on each Script range as provider-independent intent. Each run maps it onto what the current actor can do:

| Direction | Sent as | Only when |
|---|---|---|
| `instruction`, or `emotion` (with `intensity`) | Appended to the Voice Prompt (`instructions`) | The model accepts instructions (for example Qwen3-TTS 1.7B CustomVoice) and the Preset allows it (`director.instructions` not `false`) |
| `pace` `slow` / `fast` | `speed` × 0.9 / × 1.1 of the Preset's speed | The model accepts `speed` (for example Kokoro through MLX Audio) and the Preset allows it (`director.speed` not `false`) |

Anything the actor cannot use is listed in the segment's `unsupported` and is not sent; it is a warning, never a reason to block speech. Settings *you* set explicitly (a Preset's prompt and parameters, or a range's `delivery`) are validated strictly and refused when the model cannot accept them. Recasting a line to a Qwen3-TTS Base voice, for example, simply drops the instruction for that line. Presets and Voices are never modified by Director.

## Persistent Workspaces, runs and recovery

A persisted Workspace is a folder you choose. Each change is written atomically before the call returns; there is no separate save step. The folder holds `workspace.json`, `scripts/`, `runs/`, `context.json`, `audio/` and `cache/`. Other files in the folder are left alone.

```ts
import { createVoxSpindle, type Workspace } from "@voxspindle/library";
import { existsSync } from "node:fs";
import { join } from "node:path";

const directory = "./novel-workspace";
const vox = await createVoxSpindle();
try {
  const config = vox.configurations.create({ name: "Novel" });
  config.services.create({ id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.voices.create({ id: "serena", name: "Serena", serviceId: "qwen", source: { type: "native", speaker: "Serena" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "serena", parameters: { language: "English" } });
  await config.save("./novel.vox", { overwrite: true });

  // Open the Workspace if the folder already holds one, otherwise create it.
  const workspace: Workspace = existsSync(join(directory, "workspace.json"))
    ? await vox.workspaces.open(directory, { configuration: config })
    : await vox.workspaces.create(directory, { configuration: config, name: "Novel" });

  let script = vox.scripts.create({ name: "Chapter 1", text: "It began to snow.\n\nBy morning the valley was white.",
    narrator: { presetId: "narrator" } });
  script = await workspace.scripts.save(script);                    // scripts/<id>.json; revision 1

  // save: true writes the run under runs/<id>/ as it progresses, so finished parts survive failures and cancellation.
  let run = await workspace.scripts.execute(script, { save: true, name: "Chapter 1 · take 1" });
  if (run.status === "partial" || run.status === "failed" || run.status === "cancelled") {
    for (const segment of run.segments.filter((item) => item.status !== "completed")) console.log(segment.id, segment.error?.message);
    run = await workspace.director.execute({ run, save: true });       // generates only the missing parts
  }
  console.log(`${run.status}: ${run.segments.length} parts, ${run.output?.durationSeconds?.toFixed(1)} s`);
  await workspace.close();

  // Later: reopen, list Scripts and saved runs, read audio.
  const reopened = await vox.workspaces.open(directory, { configuration: config });
  console.log((await reopened.scripts.list()).map((item) => `${item.name} (revision ${item.revision})`));
  const runs = await reopened.runs.list({ scriptId: script.id });  // newest first
  const latest = await reopened.runs.get(runs[0]!.id);
  const audio = await reopened.runs.audio(latest.id);              // the assembled output
  await vox.audio.save(audio, "./chapter-1.wav", { overwrite: true });
  console.log(await reopened.runs.audioPath(latest.id));

  // Regenerate one range of a saved run as a new take and keep it.
  const retake = await reopened.director.regenerate(latest, { range: { start: 0, end: 17 } });
  await reopened.runs.save(retake, { name: "Chapter 1 · take 2" });

  // The speech cache reuses audio for the same text and settings; it is bounded and can be pruned or cleared.
  console.log(await reopened.cache.stats());
  await reopened.cache.prune({ maxBytes: 100 * 1024 * 1024 });
  await reopened.close();
} finally {
  await vox.close();
}
```

A retry can still fail. Continue to the example's assembled-audio and retake steps only when the retried run is `completed`; otherwise inspect its segment errors, fix the cause, and resume it later. Finished segments remain available individually through `runs.audio(run.id, segmentId)`.

- Executing a Script again reuses cached parts; regeneration bypasses the cache for the parts it regenerates (`cache: "refresh"` by default).
- A run keeps the plan it executed. Opening an old run after editing the Script still plays the old audio; regenerating it uses that run's plan.
- `workspace.validate()` reports Characters whose Voice or Preset no longer exists, or a Workspace last used with another configuration. References are never substituted silently.
- A damaged Script or run file is listed with its `problem` and never deleted automatically.

## Saving a draft into a Workspace

A typical editor starts in a transient Workspace and saves to a folder later. `workspace.import` copies Scripts, Characters with their Casting, and the Director Context; every conflict needs an explicit decision, and an undecided conflict refuses the whole import before anything is written. `runs.import` keeps already generated audio without generating it again.

```ts
import { createVoxSpindle, type ImportRequest } from "@voxspindle/library";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const vox = await createVoxSpindle();
try {
  const config = vox.configurations.create({ name: "Drafts" });
  config.services.create({ id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.voices.create({ id: "eric", name: "Eric", serviceId: "qwen", source: { type: "native", speaker: "Eric" } });
  config.presets.create({ id: "eric", name: "Eric", voiceId: "eric", parameters: { language: "English" } });

  const draft = vox.workspaces.transient({ configuration: config });
  await draft.characters.create({ id: "guard", name: "Guard", voice: { presetId: "eric" } });
  const script = vox.scripts.create({ name: "Night shift", text: "Halt. Who goes there?", narrator: { presetId: "eric" } });
  const preview = await draft.scripts.execute(script);

  const target = await vox.workspaces.create(join(await mkdtemp(join(tmpdir(), "voxspindle-")), "night-shift"), { configuration: config });
  const { conflicts } = await target.checkImport(draft, { scripts: [script] });
  console.log(conflicts.map((item) => `${item.code}: ${item.message} (options: ${item.options.join(", ")})`));

  // Decide every reported conflict. Here: keep both versions of anything that already exists.
  const decisions: NonNullable<ImportRequest["decisions"]> = { characters: {}, scripts: {} };
  for (const conflict of conflicts) {
    if (conflict.kind === "character" && conflict.id) decisions.characters![conflict.id] = "copy";
    if (conflict.kind === "script" && conflict.id) decisions.scripts![conflict.id] = "copy";
    if (conflict.kind === "context") decisions.context = "append";
  }
  const result = await target.import(draft, { scripts: [script], decisions });
  const saved = await target.runs.import(draft, preview);            // keeps the generated audio; no new TTS request
  console.log(result.scripts.map((item) => item.id), result.characters, saved.saved);
  await target.close();
  await draft.close();
} finally {
  await vox.close();
}
```

Decisions: Scripts `overwrite`, `copy` or `skip`; Characters `replace`, `copy` or `{ use: "<existing id>" }`; Context `keep`, `replace` or `append`.

## Credentials in your own application

Services store only a reference. VoxSpindle resolves references when a request is about to be sent; values are never returned by any operation or written to logs or errors.

| Reference | Resolved by | Portable? |
|---|---|---|
| `env:NAME` | Your `secretResolver` (Studio reads its own process environment) | The reference is; each computer supplies its own value |
| `stored:NAME` | The Library, from the encrypted section of the `.vox` file, after `open(path, { password })` | Yes, with the password |
| `local:NAME` | Studio's operating-system credential store on that computer | No: configure the key again on another computer |
| any `scheme:name` | Your `secretResolver` (for example a vault or keychain you integrate) | Your choice |

```ts
import { createVoxSpindle, FrameworkError } from "@voxspindle/library";

// A resolver for environment variables and a hypothetical in-house vault. Return undefined when you cannot resolve.
const vault = new Map([["tts-team", "example-token"]]);
const vox = await createVoxSpindle({
  secretResolver: {
    resolve: async (ref) => {
      if (ref.startsWith("env:")) return process.env[ref.slice(4)];
      if (ref.startsWith("vault:")) return vault.get(ref.slice(6));
      return undefined;
    },
  },
});
try {
  const config = vox.configurations.create({ name: "Credentials" });
  config.services.create({ id: "openai", name: "OpenAI", kind: "llm", implementation: "openai-chat",
    endpoint: "https://api.openai.com/v1", model: "gpt-4.1-mini",
    authentication: { mode: "bearer", credentialRef: "env:OPENAI_API_KEY" } });
  config.services.create({ id: "team-tts", name: "Team TTS", kind: "tts", implementation: "openai-speech",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
    authentication: { mode: "bearer", credentialRef: "vault:tts-team" } });

  // Optional: store a secret inside the file. Saving then requires a password (scrypt + AES-256-GCM).
  const { ref } = config.credentials.set("backup-key", process.env.BACKUP_TTS_KEY ?? "example-only");
  config.services.create({ id: "backup", name: "Backup TTS", kind: "tts", implementation: "openai-speech",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
    authentication: { mode: "bearer", credentialRef: ref } });          // "stored:backup-key"
  await config.setPassword("a long project password");
  await config.save("./protected.vox", { overwrite: true });

  try {
    await vox.configurations.open("./protected.vox");                    // no password
  } catch (error) {
    if (error instanceof FrameworkError && error.code === "LOCKED") console.log("A password is required");
  }
  const reopened = await vox.configurations.open("./protected.vox", { password: "a long project password" });
  console.log(reopened.credentials.list());                              // names and users, never values
  console.log(await reopened.services.test("openai"));                   // read-only connectivity check
} finally {
  await vox.close();
}
```

Prefer `env:` or your own scheme for keys. Never put a key in an endpoint URL; the Library refuses endpoints that contain credentials.

## Errors

Every failure is a `FrameworkError` with:

- `code` (below);
- `operation`, for example `configuration.save` or `qwen-mlx.synthesize`;
- `message`, readable and free of secrets;
- `issues`, for validation problems with a `path`, `code` and `message`;
- `status`, the HTTP status when a service answered;
- `retryable`.

| Code | Typical meaning |
|---|---|
| `VALIDATION` | Invalid input or a refused change; a Script or plan that is not ready (the message names the part and the actor) |
| `CAPABILITY` | The model or provider cannot do what was asked (for example a Voice Prompt for a model without instructions) |
| `DEPENDENCY` | Something required is missing: an unresolved credential, FFmpeg, a model the server has not loaded |
| `UNAVAILABLE` / `TIMEOUT` | The service could not be reached or did not answer in time |
| `PROVIDER` | The service answered with an error or unusable output; `status` holds the HTTP status |
| `CONFLICT` | A file or Workspace changed elsewhere, an ID already exists, something still in use would be deleted, Director settings are changed while Director is off, or an import conflict needs a decision |
| `LOCKED` | A protected file needs its password, or the password is wrong |
| `VERSION` | A file is newer than this Library, or an older file would be replaced without `upgrade: true` |
| `CANCELLED` / `CLOSED` / `IO` | Aborted by your `signal`; used after `close()`; a file-system failure |

Readiness checks (`speech.check`, `scripts.check`, `director.readiness`, `director.validate`) report problems as data instead of throwing, so you can show them before sending anything. [Troubleshooting](troubleshooting.md) explains common messages.

## Next

- [API reference](api.md)
- [Streaming, batches and pre-generation](speech-runtime.md)
- [Providers and capabilities](providers.md)
- [Extending VoxSpindle](extending.md): custom providers, modules and strategies
- [Files and portability](files-and-portability.md)
- [Example programs](../examples/): larger end-to-end programs that also run as packaged-consumer checks

# API reference

The public API of `@voxspindle/library` 0.1. Everything listed here is exported from the package's single entry point. The TypeScript declarations shipped in the package (`dist/index.d.ts` and the files it references) are the authoritative type reference; this page explains purpose, ownership, side effects and errors. For workflows, read the [SDK guide](sdk.md).

Conventions:

- **No network** means the operation uses only local facts. **Read-only request** means it may contact a service without generating anything or changing state. **Generates** means a billable or compute-heavy inference request may be sent.
- **Writes** names what is persisted. Configuration changes are in memory until `save`. Workspace changes are written to its folder immediately.
- Failures throw `FrameworkError` (see [Errors](#errors)) unless an operation is described as *reporting* problems.
- Text ranges are half-open JavaScript string offsets `{ start, end }`.

Contents: [Library instance](#library-instance) · [Configurations](#configurations) · [Workspaces](#workspaces) · [Director](#director) · [Scripts](#scripts) · [Audio](#audio) · [Key data types](#key-data-types) · [Errors](#errors) · [Not public](#not-public)

## Library instance

### `createVoxSpindle(options?): Promise<VoxSpindle>`

Creates an independent Library instance. Several instances can coexist. Close each one with `close()`.

| Option | Purpose |
|---|---|
| `secretResolver` | `{ resolve(ref): Promise<string \| undefined> }`. Resolves credential references other than `stored:` (for example `env:NAME`). Without it, such references do not resolve and requests that need them fail with `DEPENDENCY`. |
| `implementations` | `{ tts?, llm?, modules? }`: additional provider registrations and module implementations. See [Extending](extending.md). |
| `behaviors` | `{ technicalSegmentation?, audioDecoder? }`: replace the text splitter used for long text or the audio decoder. |
| `audio` | Options of the default decoder: `{ ffmpeg?: string \| false }` (path to FFmpeg, or `false` to never use it). |
| `resources` | Lifecycle objects to close with the instance (`ownership: "owned"`) or only borrow. |
| `speech` | Context-wide speech limits `{ concurrency?, resources?, defaults? }`: at most `concurrency` (1–256) TTS requests at once across every API of this instance, and per-resource limits `{ id, concurrency (1–64), endpoints?, services? }` (a service is matched by endpoint or ID; the first match wins). Default: no limits (requests start immediately). `defaults` sets option defaults for every stream, batch and pre-generation (`concurrency`, `order`, `buffer`, `store`, `cache`, `segmentation`, `maxCharacters`, `minCharacters`, `pacing`); an operation's own options win. See [Streaming, batches and pre-generation](speech-runtime.md#concurrency-and-limits). |

Unknown options are refused with `VALIDATION`.

### `VoxSpindle`

| Member | Description |
|---|---|
| `services.list()` / `services.info(kind, implementationId)` | Registered provider implementations (built-in and yours): label, description, declared discovery support, detection participation. |
| `services.detect({ endpoint, kind?, authentication?, implementation?, timeoutMs?, signal? })` | Read-only request. Recommends a provider for an endpoint from its model listing and `{origin}/openapi.json`. Returns `status` (`recognized`, `compatible`, `uncertain`, `unknown`), `recommended`, `candidates` and the listed `models`. Never changes anything; an explicit `implementation` always wins. |
| `modules.list()` | Registered module implementations per Director step, with whether they use an LLM and their built-in prompt. |
| `behaviors` | The active `audioDecoder` and, when given, `technicalSegmentation`. |
| `configurations` | [Configurations](#configurations). |
| `workspaces` | [Workspaces](#workspaces). |
| `scripts` | [Scripts](#scripts): pure Script operations. |
| `audio` | [Audio](#audio) operations. |
| `speech.stats()` | No network. The scheduler now and since the start: `active`, `queued` (and `queuedByPriority`), `resources` (`{ id, limit?, active, queued }`), `inFlight` shared requests, unfinished `operations`, `limits` and `totals` (requests, completed, failed, cancelled, cacheHits, cacheMisses, shared, queuedMs, maxQueuedMs, generationMs, audioSeconds). |
| `speech.configure(limits)` | Replaces the context limits and operation defaults (same shape as the `speech` option). Running requests continue; waiting ones are re-evaluated; running operations keep their options. |
| `speech.stores.memory(bounds?)` | A speech store in memory (default 64 MiB, 1,000 entries). `close()` releases it; it is also released with the instance. |
| `speech.stores.open(directory, bounds?)` | A speech store in a folder you choose (created if its parent exists; default 512 MiB, 4,000 entries). Survives restarts. Same files as a Workspace's speech cache. |
| `close()` | Cancels streams, batches and pre-generations and waiting speech requests, closes open Workspaces and speech stores and releases providers. Later calls fail with `CLOSED`. Returns `{ released, failedResources }`. |

`createDefaultAudioDecoder(options?)` returns the built-in decoder (native WAV plus optional FFmpeg) for use in your own `behaviors.audioDecoder` wrapper.

## Configurations

### `vox.configurations`

| Method | Description |
|---|---|
| `create(metadata?)` | New in-memory configuration `{ name, description }`. |
| `open(path, { password? })` | Opens a `.vox` file. A file with stored credentials needs `password` (else `LOCKED`; wrong password: `LOCKED`). Older formats open and are upgraded in memory; `migratedFrom` tells from which version. A file newer than this Library: `VERSION`. |
| `load(document)` | Loads a parsed configuration document (for example from `toJSON()`). |
| `inspect(path)` | Format, schema version, name, counts, whether it is protected and whether Director is enabled, without a password and without opening it. |
| `migrate(source, target, { overwrite?, password? })` | Writes a current-format copy of an older file. The source is never modified. |

### `ProjectConfiguration`

**Properties:** `path`, `metadata`, `defaults` (`ttsServiceId` used by automatic presets), `schemaVersion`, `origin` (`memory`, `container`, `json`), `migratedFrom`, `dirty`, `revision`, `protection` (`{ storedCredentials, passwordSet }`), `closed`.

**Lifecycle**

| Method | Description |
|---|---|
| `updateMetadata({ name?, description? })`, `updateDefaults({ ttsServiceId })` | Change file metadata and defaults. |
| `validate()` | Reports reference, binding and Director problems as `{ valid, issues }`. Every change operation already guarantees structural validity. |
| `toJSON()` | The serializable document. Never contains credential values or audio bytes. |
| `save(path?, { overwrite?, upgrade? })` | Atomic write. Without `path`, saves to the current file. `CONFLICT` if the file changed on disk since it was opened, or if another file exists at a new path (unless `overwrite`). Replacing an older-format file in place needs `upgrade: true` (else `VERSION`). Needs a password when credentials are stored. |
| `saveCopy(path, { overwrite?, metadata? })` | Writes a copy without changing this configuration's file, identity or dirty state. |
| `close()` | Aborts in-flight calls and forgets secrets. |
| `retirePromptTemplates()` | Removes Prompt Templates saved by earlier versions and module references to them, so those steps use their built-in prompts. Returns what was removed. Nothing changes until you call it. |

**`services`** (TTS and LLM connections)

| Method | Description |
|---|---|
| `list()`, `get(id)` | Service definitions. |
| `create(input)`, `update(id, changes)`, `delete(id)` | `ServiceInput`: `{ id?, name, kind: "tts" \| "llm", implementation, endpoint?, model?, authentication?, timeoutMs?, parameters? }`. The provider validates `parameters` (see [Providers](providers.md)). `id` is derived from `name` when omitted and never changes. A service in use cannot be deleted. |
| `test(id)` | Read-only request: connectivity. `{ available, diagnostics, elapsedMs }`. Never generates. |
| `models(id)` | Read-only request: model IDs the service lists. |
| `capabilities(id, { model? })` | No network. `ModelCapabilities` of the service's model (or `model`): voice sources, Voice Prompt support, languages, accepted parameters, reference audio requirements, known speakers. Each fact is `supported`, `unsupported` or `unknown`. |
| `voices(id, { model? })` | No network. Static catalog of built-in speakers, if known. |
| `discover(id)` | Read-only request: the service's model list with each model's capabilities. A failed listing still returns what is known, with the reason in `diagnostics`. |
| `discoverVoices(id, { model? })` | Read-only request where the provider can list voices; otherwise the static catalog. `source` tells which. |
| `detect(id)` | Read-only request: provider recommendation for this service's endpoint. Never switches the service's implementation. |

**`voices`** (Voice Identities)

| Method | Description |
|---|---|
| `list(filter?)`, `get(id)` | Filter by `serviceId`, effective `model`, `source` (`native`, `reference`) and exact `attributes`. |
| `create(input)` | `{ id?, name, description?, serviceId, model?, source, attributes? }`. `source` is `{ type: "native", speaker }`, `{ type: "reference", assetId, transcript }` or `{ type: "reference", audio: Uint8Array, transcript, audioName? }` (the bytes are imported as an embedded asset in the same change). Refused with `CAPABILITY` when the model cannot use that source. |
| `update(id, changes)` | Every Preset of the Voice follows; a change that would invalidate one is refused. Replacing reference audio removes the old asset when unused. |
| `duplicate(id, { id?, name? })` | Copy; a reference copy shares the same asset. |
| `delete(id)` | Only when no Preset uses it. Returns `{ removedAssets }`. |
| `references(id)` | Presets that use the Voice. |
| `import(serviceId, { model?, speakers?, voices? })` | Creates Voices for built-in speakers (all, or `speakers`) from the static catalog or a `discoverVoices` list. Existing ones are returned in `existing`, unchanged. |

**`presets`** (Voice Presets, the "actors")

| Method | Description |
|---|---|
| `list()`, `get(id)` | |
| `create(input)` | `{ id?, name, description?, voiceId, prompt?, parameters?, attributes?, director? }`. `prompt` is the Voice Prompt; `parameters` are validated against the model (for example `language`, `speed`). `director: { instructions?: false, speed?: false }` keeps Director from adding instructions or changing speed for this Preset. |
| `update(id, changes)` | `director: null` restores the defaults. |
| `delete(id)` | |
| `generate({ serviceId?, voiceId? })` | Creates one complete, distinct Preset automatically. No network; no audio. `CONFLICT` when every combination exists. |

**`assets`** (embedded WAV audio)

`list()`, `get(id)`, `read(id)` (bytes), `import({ bytes, id?, name? })` (stored once per SHA-256), `update(id, { name })`, `replace(id, { bytes, name? })` (every Voice using it follows), `delete(id)` (only unused), `references(id)`, `verify()` (recomputes digests). Assets are integrity-checked but not encrypted.

**`attributes`** (Character attribute definitions)

`list()`, `get(id)`, `create({ id?, name, type, options?, required?, default?, minimum?, maximum?, voiceAttribute? })`, `update(id, changes)`, `delete(id)`, `reorder(ids)`. Types: `text`, `number`, `boolean`, `select`, `multiselect`. `voiceAttribute` names the Voice attribute with the same meaning, used by voice matching.

**`director`**

| Method | Description |
|---|---|
| `get()` | `{ enabled, serviceId?, model?, settings, instructions? }`. |
| `update(changes)` | `enabled` can always change; other settings need Director enabled (else `CONFLICT`). `settings`: `temperature`, `maxTokens`, `topP`, `reasoning` (`none`, `low`, `medium`, `high`). `instructions`: Directing Instructions for the whole work. `null` clears a value. Disabling keeps every setting. |
| `readiness()` | No network, no credential lookup. `{ state: "off" \| "unavailable" \| "ready", issues, serviceId, model, modules }`. |

**`modules`** (Director processing steps)

`list()`, `get(slot)`, `set(slot, { implementation, version?, parameters?, serviceId? })`, `delete(slot)`. Slots: `semanticSegmentation`, `characterAnalysis`, `voiceSelection`, `speechDirection`, `technicalSegmentation`, `audioProcessing`. A slot without a binding uses its built-in default. See [Extending](extending.md#director-modules) for the built-in implementations and their parameters.

**`credentials`**

`list()` (names, references and users; never values), `has(name)`, `set(name, value)` (returns `{ ref: "stored:<name>" }`), `delete(name)`. `setPassword(password | null)` sets or removes the file password (8–1024 characters; removal only without stored credentials). Stored values are encrypted with AES-256-GCM using a scrypt-derived key and are never returned.

**`speech`** (single-voice speech; no Workspace, no LLM)

| Method | Description |
|---|---|
| `check(target, { evidence? })` | No network. `{ ready, issues, settings?, capabilities? }`. Issues have `code`, `kind` (`unsupported`, `unknown`, `missing`, `invalid`), `field` and `message`. Pass `services.discover`/`discoverVoices` results as `evidence` to also catch unlisted models or speakers. |
| `resolve(target)` | No network. The exact effective settings (`EffectiveSpeechSettings`), or throws the first reason it is not ready. |
| `generate({ ...target, text, priority?, signal? })` | Generates. One request, no retry. Returns `SpeechAudio` `{ bytes, format, mimeType, audio?, settings, textLength, elapsedMs, queuedMs? }`. `queuedMs` is present when the request waited for capacity under context limits. Drafts never change the configuration. |
| `segment({ text, mode?, maxCharacters?, minCharacters?, serviceId? })` | No network. Without `mode`: the chunks the configured splitter would produce (unchanged). With `mode` (`sentence`, `paragraph`, `technical`, `none`): the units a stream would generate, each with `after` (the boundary that follows) and `pauseAfterMs`. |
| `generateLong({ ...target, text, maxCharacters?, priority?, onProgress?, signal? })` | Generates, one request per chunk in order, then joins the audio. Returns `LongSpeech` (assembled WAV plus `chunks` and `settings`). Nothing is saved. |
| `stream({ ...target, text, ...options })` | Generates. Incremental speech: returns a `SpeechStream` that yields `SpeechSegment`s as they are ready. `text` may be a string or caller-supplied units. See [operation options](#speech-operations). |
| `batch(items, options?)` | Generates. One `SpeechItemResult` per item `{ id?, presetId \| voiceId \| voice, text, delivery?, segmentation? }`; invalid items fail alone. |
| `pregenerate(items, { store, ...options })` | Generates into `store` at `background` priority; results keep no audio. `cache` must be `use` or `refresh`. Its summary's `missing` counts completed units no longer in the store when it finished (removed by the store's bounds). |
| `identity({ ...target, text })` | No network. `SpeechIdentity` `{ key, fingerprint, text, settings }`: the store key of a unit. Never contains credentials. |
| `lookup({ ...target, text, store, segmentation?, maxCharacters?, minCharacters? })` | No network. Whether every unit of the text is in `store`, with each unit's key. |

A target is one of `{ presetId }`, `{ voiceId, prompt?, parameters? }` or `{ voice: VoiceDraft, prompt?, parameters? }` (an unsaved Voice, including reference audio bytes), plus an optional temporary `delivery: { instructions?, parameters?: { speed? } }`.

#### Speech operations

`stream`, `batch` and `pregenerate` (also on `workspace.speech` and `workspace.scripts.stream`) return a `SpeechOperation`: iterate it with `for await` (once; leaving the loop early cancels it), `done` (the `SpeechOperationSummary`, never rejects), `progress()`, `cancel(indexOrId?)`, `collect()` and `drain()` (generate without keeping audio). A stream also has `assemble()` (one WAV with pauses, only when every segment completed). Without `retain`, an operation has one consumer: `collect()`, `assemble()` or `drain()` after iterating is refused with `VALIDATION`.

Visibility, all optional to use: `manifest` (a promise of the `SpeechManifest`: every unit the operation will execute, with its text, `sourceRange`, key, effective settings and pause, before any audio exists; rejects with the preparation error), `snapshot()` (the `SpeechUnitStatus` of every unit: `waiting`, `queued`, `active`, `completed`, `failed` or `cancelled`, with `source`, `delivered`, timings and `error`) and `watch(listener)` (synchronous `prepared`, `unit`, `delivered` and `finished` events with a rising `sequence`; returns a function that stops listening). See [See what will run](speech-runtime.md#see-what-will-run).

Options, all optional:

| Option | Default | Meaning |
|---|---|---|
| `concurrency` | 1 | Units of this operation generated at the same time (1–16). Context limits still apply. |
| `priority` | `normal` (`background` for `pregenerate`) | `realtime`, `normal` or `background`: order of waiting requests. Running requests are never interrupted. |
| `order` | `input` | `input` or `completion`. Failed and cancelled results are delivered in their place. |
| `buffer` | 8 | Results with audio generated ahead of the consumer (1–256, at least `concurrency`). |
| `store`, `cache` | none, `use` | A speech store and how to use it (`use`, `refresh`, `bypass`). Workspace operations use the Workspace's cache by default. |
| `segmentation`, `maxCharacters`, `minCharacters` | `sentence`, service limit, 12 | How text is divided. |
| `pacing` | 700 / 0 / 120 ms | Pauses after paragraphs, sentences and technical splits. |
| `retain` | `false` | Keep every result and its audio: generation never waits for the consumer, and `collect()` and `assemble()` can be repeated. |
| `signal`, `onProgress` | | Cancel; observe progress. |

Unknown options are refused with `VALIDATION`. Segments and batch results carry `operation` (the operation's `id`), `unit` and `sourceRange` (`{ start, end, ranges }`, UTF-16 half-open positions in the operation's source text; joining the `ranges` gives exactly the spoken text). Equivalent `use` requests in flight are sent once and shared (never between different credentials); see [Streaming, batches and pre-generation](speech-runtime.md).

## Workspaces

### `vox.workspaces`

| Method | Description |
|---|---|
| `create(directory, { configuration?, name?, description?, cache? })` | Creates a Workspace in `directory` (created if its parent exists). Writes `workspace.json`. `CONFLICT` if the folder already holds one. |
| `open(directory, { configuration?, cache? })` | Opens an existing Workspace. Never writes on open. A damaged or newer `workspace.json` is refused, never reset. |
| `inspect(directory)` | Metadata, the last configuration used and counts, without opening. |
| `transient({ configuration?, name? })` | A memory-only Workspace: Characters, Casting, Context, Director and Script execution. Nothing is written; everything is released on close. |

`cache` bounds: `{ maxBytes?, maxEntries? }` (defaults: 512 MiB and 4,000 entries for a folder; 64 MiB and 1,000 entries in memory).

### `Workspace`

**Properties:** `id`, `directory` (undefined when transient), `transient`, `metadata`, `configuration`, `association` (`{ recorded?, current?, changed }`), `closed`.

| Method | Description |
|---|---|
| `useConfiguration(configuration)` | Use another opened configuration from now on (for example one chosen later). The Workspace reads configurations live and never edits them. |
| `info()`, `updateMetadata({ name?, description? })` | |
| `validate()` | Reports Characters with invalid attribute values or missing Voice/Preset assignments, and a changed configuration. Nothing is substituted. |
| `checkImport(source, request)` | The conflicts `import` would report. No writes. |
| `import(source, request)` | Copies Scripts, Characters with Casting, and Context from another Workspace (typically transient). Every conflict needs a decision; otherwise `CONFLICT` with the conflicts as `issues`, and nothing is written. The source is never changed. See [Saving a draft](sdk.md#saving-a-draft-into-a-workspace). |
| `close()` | Finishes pending writes and releases the Workspace. Running work is cancelled. |

**`characters`** — `list({ name? })` (name or alias, case-insensitive), `get(id)`, `create({ id?, name, aliases?, description?, attributes?, voice? })`, `update(id, changes)`, `delete(id)`, `assign(id, { voiceId } | { presetId } | null)`, `validate(id?)`, `checkAttributes(values)`, `resolve(id)` (the Character with its own, its Voice's and its Preset's attributes kept apart). `assign` sets the Casting used by every Script in the Workspace. Attribute values are checked against the configuration's definitions. Writes immediately.

**`speech`** — `check({ characterId })` (no network), `generate({ characterId, text, save?, priority?, signal? })` (one request with the Character's Casting), `generateLong({ characterId, text, cache?, save?, maxCharacters?, priority?, onProgress?, signal? })`. Nothing is written unless `save`. `stream({ characterId \| target, text, ...options })`, `batch(items, options?)` (items may use `characterId`), `pregenerate(items, options?)`, `identity(...)` and `lookup(...)` work as on the configuration, with the Character's Casting and the Workspace's `cache` as the default store.

**`generations`** (saved single-character speech) — `list({ characterId? })`, `get(id)`, `save(speech)` (writes `audio/<id>.<format>` and a record; at most once per result), `audio(id)`, `audioPath(id)`, `delete(id)`, `verify()`.

**`scripts`**

| Method | Description |
|---|---|
| `list()`, `get(id)` | Persisted Scripts, most recently updated first. A damaged file is listed with `problem`. |
| `save(script, { overwrite? })` | Writes `scripts/<id>.json` and returns the Script with its new `revision`. A stale revision or an ID clash is `CONFLICT` unless `overwrite`. Not available in a transient Workspace. |
| `rename(id, name)`, `delete(id)` | Deleting a Script keeps its saved runs. |
| `plan(script)` | No network. Compiles the Script into a Speech Plan with targets, Casting, narration and effective delivery resolved. |
| `check(script)` | No network. `{ ready, issues }`. For example `speaker.unresolved` when text has no actor and there is no narrator. |
| `stream(script, { range?, run?, ...options })` | Generates. Streams the Script (or the parts overlapping `range`) as `SpeechSegment`s: each part with its actor, divided into sentences, with the Script's pauses; segments carry `segmentId`, `characterId` and a `sourceRange` in the Script's text. Its manifest has `source` (the Script text, `sha256`, `id`, `name`, `revision`) and the executed `plan`. `run: true` or `run: { save?, name? }` records a `DirectorRun` from the generated audio, returned by `await stream.run()`; `save` writes each segment's audio as it completes (not in a transient Workspace). Not ready: `VALIDATION` before any request. Default store: the Workspace's cache. |
| `execute(script, { range?, save?, name?, cache?, concurrency?, priority?, onProgress?, signal? })` | Generates. Compiles and executes the whole Script, or the spoken segments overlapping `range`. Returns a `DirectorRun`. Not ready: `VALIDATION`, naming the part, its text and actor, before any request. `save` writes the run under `runs/<id>/` as it progresses (not in a transient Workspace). `concurrency` 1–4 (default 1). |

**`runs`** (saved runs) — `list({ scriptId? })` (newest first), `get(id)`, `save(run, { name? })`, `audio(id, segmentId?)` (bytes of the assembled output or one segment), `audioPath(id, segmentId?)`, `delete(id)`, `import(source, run)` (copy an in-memory run from another Workspace without generating again).

**`cache`** (speech cache under `cache/speech/`, a `SpeechStore` of kind `workspace`) — `stats()` (`{ entries, bytes, maxBytes, maxEntries, problems }`), `prune({ maxBytes?, maxEntries? })`, `clear()`, and the store operations `has(key)`, `get(key)`, `put(identity, audio)`, `delete(keys)`, `keys()`. Entries are keyed by voice settings and exact text, never by credentials, and are validated before reuse; the least recently used entries are removed to keep the bounds. Pass it as `store` to any speech operation.

**`context`** (Director Context) — `get()`, `update(text | json)` (at most 32 KiB; replaces the content), `clear()`. Stored in `context.json`. Director modules read it; it never changes Characters or Casting.

**`director`** — see [Director](#director).

## Director

`workspace.director`. Requires a configuration whose `director.readiness().state` is `ready` for operations that call an LLM.

| Method | Description |
|---|---|
| `plan({ text, language?, narrator?, omissions?, proposeContext?, evidence?, onProgress?, signal? })` | Calls the LLM. Analyses text into a `SpeechPlan`: segments, Characters (`existing`, `proposed`, `ambiguous`, `unresolved`) with proposed voices, and direction. Nothing in the Workspace changes. `omissions: true` allows Director to propose leaving text unspoken; `proposeContext: true` asks for Context notes in `plan.contextProposals`. Required LLM output that is unusable fails with `VALIDATION` at the step that produced it; unusable *optional* metadata is dropped with a diagnostic in `plan.modules[].diagnostics`. |
| `validate(plan)` | No network. Re-checks a plan against the current configuration and Workspace. Changed voices or settings are reported, not adopted. |
| `revise(plan, { segments?, characters? })` | No network. Corrections (a segment's Character, kind, language, direction or delivery; a Character's identity or voice), then everything derived is recomputed. |
| `apply(plan, { characters?, assignVoices? })` | Writes. Creates the selected proposed Characters (default: every new one) and records selected voices as Casting (`assignVoices`, default `true`). Existing Characters change only when listed. Returns `{ plan, created, updated, assigned, skipped }`. |
| `execute({ plan? \| run?, segments?, range?, cache?, save?, name?, concurrency?, onProgress?, signal? })` | Generates. Executes a ready plan, or resumes a run's incomplete segments (`run`). The assembled output exists only when every segment completed. |
| `regenerate(run, { segments? \| range?, plan?, cache?, onProgress?, signal? })` | Generates. A new take of selected segments (default `cache: "refresh"`), keeps the others, reassembles. `plan` accepts a revised plan of the same source. |
| `speak({ ...planRequest, apply?, save?, name?, cache? })` | Plan and, when ready, execute. New Characters are applied only with `apply: true`. Returns `{ plan, applied?, run? }`. |
| `save(run, { name? })` | Same as `workspace.runs.save`. |
| `run(slot, input)` | Runs one processing step on its own with the Library's checks for that step. For testing modules. |

`onProgress` receives `{ stage, implementation?, segmentId?, completed, total, failed?, message? }`. Stages: `semanticSegmentation`, `characterAnalysis`, `voiceSelection`, `speechDirection`, `validation`, `technicalSegmentation`, `speech`, `audioProcessing`, `persistence`.

## Scripts

`vox.scripts`: pure, deterministic operations on Script values. No configuration, Workspace, network or LLM. Each validates its input and returns a new value; operations that change annotations return `{ script, changes }`.

| Method | Description |
|---|---|
| `create({ text, name?, id?, narrator?, pacing? })` | A new Script (text may be empty). `narrator` is `{ presetId }` or `{ voiceId }`. |
| `load(value)` | Validates a Script value (for example read from a file or received over IPC). |
| `update(script, { name?, narrator?, pacing? })` | `narrator: null` removes it; pacing values are merged (`null` removes one). |
| `assign(script, range, { target?, characterId?, delivery?, direction?, origin? })` | Assigns an actor (`target`), a Character, explicit `delivery` and/or a `direction` to any range. Replaces only the overlapped parts of existing ranges. A target- or Character-only assignment keeps existing Director direction on the covered text. An empty assignment is the same as `clear`. |
| `clear(script, range)` | Back to default narration; removes ranges and their direction in the range. |
| `omit(script, range)`, `restore(script, range)` | Mark a range as not spoken (the text stays), or speak it again. |
| `pause(script, at, ms \| null)` | Set or remove an explicit pause at a boundary offset. |
| `edit(script, { start, end, text })` | Replaces source text. Annotations are shifted, resized, trimmed or removed; every affected one is reported in `changes`. |
| `sentences(text, locale?)` | Sentence ranges from `Intl.Segmenter`, whitespace excluded. An interaction aid. |
| `arrange(script, plan, { replaceManual?, omissions? })` | Writes a Director plan of the Script's exact text into the Script: Character ranges with direction and authorized omissions, origin `director`. Earlier Director ranges are replaced; manual ones are kept unless `replaceManual`. Segments of unapplied proposed Characters are returned in `skipped`. |

## Audio

`vox.audio`. Independent of configurations and Workspaces. `input` is a file path or bytes.

| Method | Description |
|---|---|
| `save(audio, path, { overwrite? })` | Writes `{ bytes }` to a file. Refuses to replace a file unless `overwrite`. |
| `inspect(input)` | Format, codec, rate, channels, duration, and whether it can be decoded here. Never throws for a missing decoder. |
| `decode(input)` | Planar float PCM. `DEPENDENCY` when the format needs FFmpeg and none is available. |
| `prepare(input, { requirements?, trim?, normalize?, sampleRate?, channels? })` | Decodes, trims, mixes down, resamples, normalizes and encodes PCM16 WAV for a model's `referenceAudio` requirements. Compliant input is returned unchanged. `validation` reports whether the result meets them. |
| `validate(input, requirements?)` | Checks audio against requirements. |
| `waveform(input, { points?, trim? })` | Min/max envelope for drawing. |
| `transform(pcm, options)`, `encodeWav(pcm)` | Low-level PCM helpers. |
| `concatenate(parts, { silenceMs? })` | Joins `{ bytes, pauseAfterMs? }` WAV parts into one PCM16 WAV at the highest sample rate and channel count among them. |
| `decoders()` | How each format is decoded here, and whether FFmpeg was found. |

## Key data types

| Type | Notes |
|---|---|
| `ServiceDefinition`, `ServiceAuthentication` | Authentication modes: `none`; `bearer` with `credentialRef`; `header` with `header` and `credentialRef`; `basic` with `username` and `credentialRef`. |
| `VoiceIdentity`, `VoicePreset`, `PresetDirectorPermissions` | See [Configurations](#projectconfiguration). |
| `ModelCapabilities`, `CapabilitySupport`, `ReferenceAudioRequirements` | `sources` tells where facts came from: `remote`, `profile` (a known model profile) or `configured` (service parameters). |
| `SpeechTarget`, `SpeechRequest`, `SpeechAudio`, `SpeechReadiness`, `ReadinessIssue`, `EffectiveSpeechSettings`, `SpeechDelivery` | Single-voice speech. |
| `SpeechRuntimeOptions`, `SpeechOperationDefaults`, `SpeechResourceLimit`, `SpeechPriority`, `SpeechRuntimeStats` | Context limits, operation defaults, priorities and statistics. |
| `SpeechOperation`, `SpeechStream`, `SpeechOperationOptions`, `SpeechStreamRequest`, `SpeechBatchItem`, `SpeechSegment`, `SpeechItemResult`, `SpeechUnitFacts`, `SpeechOperationProgress`, `SpeechOperationSummary`, `SpeechSource`, `SpeechResultStatus`, `SpeechFailure`, `SegmentationMode`, `SegmentBoundary`, `SuppliedSegment` | Streams, batches and pre-generation. `source` is `generated`, `cache` or `shared`. |
| `SpeechManifest`, `SpeechUnitPlan`, `SpeechResultPlan`, `SpeechSourceSnapshot`, `SpeechSourceMapping`, `SpeechUnitState`, `SpeechUnitStatus`, `SpeechOperationSnapshot`, `SpeechOperationEvent`, `ScriptStream`, `ScriptStreamOptions` | What an operation executes, where each unit is in the source, unit states and events, Script streams with runs. |
| `SpeechStore`, `OwnedSpeechStore`, `SpeechIdentity`, `CachedSpeech`, `SpeechLookup` | Speech stores and cache identity. |
| `Script`, `ScriptRange`, `ScriptTarget`, `ScriptAssignment`, `ScriptOmission`, `ScriptPause`, `ScriptPacing`, `ScriptChange`, `TextRange` | `Script.version` is 1, or 2 while a range carries a Director `direction`. `revision` counts saves. |
| `Character`, `VoiceAssignment`, `DirectorContext` | Workspace content. |
| `SpeechPlan`, `PlanSegment`, `PlanCharacter`, `PlanIssue`, `SegmentDirection` | Plans are plain JSON. `segment.delivery` is what will be sent; `segment.unsupported` lists direction the actor cannot express. |
| `DirectorRun`, `RunSegment`, `RunSummary`, `AudioOutput` | `status`: `pending`, `running`, `completed`, `partial`, `failed`, `cancelled`. `output.parts[].pause` gives the pause after each part and the rule that chose it (`override`, `paragraph`, `speaker`, `sentence`, `technical`). In memory, `output.bytes` holds the audio; for a run read from disk use `runs.audio`. |
| `ImportRequest`, `ImportConflict`, `ImportResult` | First save. |
| `ProviderRegistration`, `TtsProvider`, `LlmProvider`, `ModuleRegistration`, `ModuleContext`, `ModuleRunners`, `TechnicalSegmentationStrategy`, `AudioDecoderStrategy` | Extension contracts; see [Extending](extending.md). |

## Errors

`FrameworkError extends Error` with `code`, `operation`, `message`, `retryable`, optional `issues` (`{ severity, path, code, message }[]`) and optional HTTP `status`. Codes: `VALIDATION`, `CAPABILITY`, `DEPENDENCY`, `CONFLICT`, `IO`, `PROVIDER`, `CANCELLED`, `CLOSED`, `VERSION`, `UNAVAILABLE`, `TIMEOUT`, `LOCKED`. Their meanings are in the [SDK guide](sdk.md#errors).

Messages never contain credential values. A `signal` cancels the local wait; a remote service may still finish work it already started.

## Not public

Only what the package entry exports is supported. In particular these are not part of the public API:

- files inside `dist/`;
- the `Workspace`, `ProjectConfiguration` and `Director` constructors and static methods (use `vox.workspaces` and `vox.configurations`);
- the built-in `mock` provider implementations, which exist for the Library's own tests;
- the on-disk layout of `.vox` containers and Workspace files beyond what [Files and portability](files-and-portability.md) describes.

Exported types marked *legacy* in the declarations (Prompt Templates, older document versions) exist so older files can be read; they are not current features.

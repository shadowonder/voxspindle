# Streaming, batches and pre-generation

A long passage takes a TTS service several seconds to generate, often longer than the reader is willing to wait for the first word. The speech runtime of `@voxspindle/library` lets your application start playing the first sentence while the rest is generated, run several requests at once within limits you set, generate many lines with different voices in one call, prepare speech ahead of time and reuse it, and keep every one of those workflows from overloading the same inference server.

Everything here is optional. `configuration.speech.generate`, `generateLong`, Workspaces, Scripts and Director behave exactly as before unless you use the options below.

- [Speak while generating](#speak-while-generating)
- [What you can combine](#what-you-can-combine)
- [Segmentation](#segmentation)
- [Concurrency and limits](#concurrency-and-limits)
- [Priority](#priority)
- [Delivery order, failures and cancellation](#delivery-order-failures-and-cancellation)
- [See what will run](#see-what-will-run)
- [Where each unit is in the source](#where-each-unit-is-in-the-source)
- [Unit states and events](#unit-states-and-events)
- [Consuming results](#consuming-results)
- [Script runs while playing](#script-runs-while-playing)
- [Batches](#batches)
- [Speech stores](#speech-stores)
- [Pre-generation](#pre-generation)
- [Equivalent requests in flight](#equivalent-requests-in-flight)
- [Progress and statistics](#progress-and-statistics)
- [Workspaces, Characters and Scripts](#workspaces-characters-and-scripts)
- [Defaults](#defaults)
- [Service limitations](#service-limitations)
- [Compatibility](#compatibility)

## Speak while generating

`configuration.speech.stream` divides text into sentences, generates them through the Library's scheduler and gives you each one as soon as it and every sentence before it are ready. Iterate it with `for await`. Each segment carries its audio bytes and the pause to leave after it.

<!-- compile: doc-reader.ts -->
```ts
import { createVoxSpindle, type SpeechStream } from "@voxspindle/library";

const vox = await createVoxSpindle({ speech: { concurrency: 2 } });   // at most two TTS requests at once in this context
try {
  const config = vox.configurations.create({ name: "Reader" });
  config.services.create({ id: "qwen", name: "Local Qwen3-TTS", kind: "tts", implementation: "qwen-mlx",
    endpoint: "http://127.0.0.1:8000/v1", model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  config.voices.create({ id: "vivian", name: "Vivian", serviceId: "qwen", source: { type: "native", speaker: "Vivian" } });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: "vivian" });
  const store = vox.speech.stores.memory();            // repeated lines are reused instead of generated again

  let current: SpeechStream | undefined;
  async function read(text: string, play: (bytes: Uint8Array, pauseMs: number) => Promise<void>) {
    current?.cancel();                                 // a new passage replaces the old one at once
    const stream = config.speech.stream({ presetId: "narrator", text, priority: "realtime", concurrency: 2, store });
    current = stream;
    for await (const segment of stream) {
      if (segment.status === "completed") await play(segment.bytes!, segment.pause.ms);
      else console.warn(`"${segment.text}" was not spoken: ${segment.error?.message ?? segment.status}`);
    }
    const summary = await stream.done;
    console.log(`${summary.status}: first audio after ${summary.firstAudioMs} ms, ${summary.units.cached} sentences reused`);
  }

  await read("The gate creaks open. A cold wind blows through the courtyard. Somewhere, a bell begins to ring.",
    async (bytes, pauseMs) => { /* hand the WAV bytes to your audio player, then wait pauseMs */ void bytes; void pauseMs; });
} finally {
  await vox.close();
}
```

While your application plays the first sentence, the next ones are being generated. Calling `cancel()` (or leaving the loop with `break`) stops everything not yet delivered: queued requests never start, and the loop of the old passage ends without delivering anything more. The complete program, with a simulated player and rapid passage switching, is [examples/reader.ts](../examples/reader.ts).

To get one file instead, `await stream.assemble()` joins the segments with their pauses into one WAV, once every segment has completed.

## What you can combine

Each operation works on its own; the convenience workflows are built from the same pieces.

| Operation | What it does | Network |
|---|---|---|
| `config.speech.segment({ text, mode? })` | The units a stream would generate, with their ranges and boundaries | No |
| `config.speech.check(target)` / `resolve(target)` | Readiness and the exact effective settings | No |
| `config.speech.identity({ ...target, text })` | The cache key of a text spoken with a target | No |
| `config.speech.lookup({ ...target, text, store })` | Whether every unit of a text is already stored | No |
| `config.speech.generate({ ...target, text })` | One request, one audio (unchanged) | Generates |
| `config.speech.stream({ ...target, text })` | Incremental speech of one text | Generates |
| `config.speech.batch(items)` | Many texts with their own voices, one result per item | Generates |
| `config.speech.pregenerate(items, { store })` | Fill a store ahead of time | Generates |
| `vox.speech.stats()` / `configure(limits)` | What the scheduler is doing; change limits at run time | No |
| `vox.speech.stores.memory()` / `open(folder)` | Speech stores you own | No |
| `vox.audio.concatenate(parts)` / `stream.assemble()` | Join audio with pauses | No |

`stream`, `batch` and `pregenerate` return a running operation: iterate it for results, `await op.done` for the summary (it never rejects), `op.progress()` at any time, `op.cancel()` or `op.cancel(indexOrId)`, `await op.collect()` for every result at once, or `await op.drain()` to generate without keeping audio. `await op.manifest` lists what it will run, and `op.snapshot()` and `op.watch(listener)` show the state of every unit; see [Consuming results](#consuming-results) for which of these can be combined.

## Segmentation

| `segmentation` | Units |
|---|---|
| `sentence` (default) | Paragraphs (line breaks), then sentences. Sentences shorter than `minCharacters` (default 12) join the next sentence of their paragraph, so "OK." or "嗯。" is not a separate request. A sentence longer than the technical limit is split further. |
| `paragraph` | Paragraphs, split further only when too long. |
| `technical` | The same chunks as `generateLong`: split only when the text is longer than the technical limit. |
| `none` | The text as one request. |

Sentences are found with `Intl.Segmenter`, so Chinese, Japanese, English and mixed text are handled without any LLM. You can also pass your own units: `text: ["First line.", { text: "Second line.", after: "paragraph" }]` speaks each one as given. Preview the units with `config.speech.segment({ text, mode: "sentence" })`; the ranges always refer to your unchanged text.

Pauses between units follow the same rules as Script execution: 700 ms after a paragraph, none after a sentence, 120 ms after a technical split, unless you pass `pacing`.

## Concurrency and limits

Two kinds of limit work together:

- **Operation concurrency** (`concurrency`, 1–16, default 1): how many units one stream, batch or pre-generation runs at the same time.
- **Context limits** (`createVoxSpindle({ speech })` or `vox.speech.configure(...)`): hard limits for every TTS request this Library instance makes, whichever API made it (direct speech, Character speech, `generateLong`, Director, Script execution, streams, batches, pre-generation).

```ts
const vox = await createVoxSpindle({ speech: {
  concurrency: 4,                                                   // at most 4 TTS requests at once, in total
  resources: [{ id: "local-gpu", concurrency: 1, endpoints: ["http://127.0.0.1:8000/v1"] }],   // this server: one at a time
} });
```

A resource names one execution resource, usually an inference server; services are matched by endpoint or by service ID (`services: ["qwen"]`). A service matched by no resource is its own resource, identified by its endpoint, with no limit of its own. Requests to a limited server wait without blocking requests to other servers.

Without context limits, every request starts as soon as it is made, as in earlier versions, and operation `concurrency` is the only limit. If several parts of your application talk to the same local server, set a resource limit: it is the only way to keep their requests from competing inside the server.

Higher concurrency is not automatically faster. A local server that runs one inference at a time gains nothing from concurrency above one: requests only wait inside the server instead of in the Library, where priority cannot reorder them. Measure with your service; see [Service limitations](#service-limitations).

## Priority

`priority` is `realtime`, `normal` (the default everywhere) or `background` (the default of `pregenerate`). When requests wait for capacity, the next free slot goes to the highest priority, then to the oldest request. A waiting request gains one level for every 30 seconds it waits, so background work always progresses.

A request already sent to a service is never interrupted for priority: a realtime request waits at most for the running requests of its resource to finish. That is why a resource limit matters for responsiveness: with a limit of one, a realtime sentence waits for one running request, not for a queue inside the server.

`priority` is accepted by every speech API: `speech.generate`, `generateLong`, Character speech, Director execution and regeneration, `workspace.scripts.execute`, streams, batches and pre-generation.

## Delivery order, failures and cancellation

- `order: "input"` (default): results arrive in input order. A later sentence that is ready first waits for the earlier ones.
- `order: "completion"`: results arrive as they finish. Use the `index` (or a batch item's `id`) to place them.

A failed or cancelled unit is delivered in its place with `status: "failed"` (and `error: { code, message }`) or `"cancelled"`, so an ordered consumer never waits forever. Other units continue. `op.cancel(2)` cancels one result; `op.cancel()` cancels the rest of the operation, and nothing not yet delivered is delivered after it.

At most `buffer` results with audio (default 8, at least `concurrency`) are generated ahead of your loop. When that many are waiting, generation pauses until you take one, so a slow consumer never makes the Library hold a whole book in memory.

`signal` works as everywhere else in the SDK: aborting it cancels the operation. A remote service may still finish a request it already started.

## See what will run

Every stream, batch and pre-generation has a `manifest`: the units the operation will execute, available as soon as the input is divided and before any audio exists. It is the operation's own plan, not a reconstruction, and it does not change while the operation runs.

```ts
const stream = config.speech.stream({ presetId: "narrator", text: chapter });
const manifest = await stream.manifest;
for (const unit of manifest.units) {
  console.log(unit.unit, unit.text, unit.sourceRange?.start, unit.settings.voice, unit.pause.ms);
}
```

| Field | Meaning |
|---|---|
| `operation` | The operation's `id`. Every segment, result and event of the operation carries the same value as `operation`. |
| `source` | The exact text the operation was prepared from: `{ kind: "text" \| "script", text, sha256, script? }` (`script` is `{ id, name, revision }`). Batches have one `source` per result instead. |
| `plan` | For a Script stream, the Script plan that was executed. |
| `results` | One entry per result (each sentence of a stream, each batch item): `index`, `id`, `characterId`, `units: { first, count }`, `source`, and `error` when the item could not be prepared. |
| `units` | One entry per unit, in input order: `unit` (its number), `result`, `id`, `segmentId`, `characterId`, `text` (exactly what is sent), `start`/`end`, `sourceRange`, `key` (its store key), `fingerprint`, `settings` (effective settings) and `pause`. |

The manifest and everything in it is frozen. Delivered segments and batch results carry the same `operation`, `unit`, `key`, `text` and `sourceRange`, as copies you may change.

When there is nothing to speak, or preparation fails for another reason, `manifest` rejects with the error (for example `VALIDATION`) and `done` reports `failed`; when the operation is cancelled first, it rejects with `CANCELLED`. A rejection you do not await is never reported as unhandled. Invalid options and a stream target that does not exist throw at the call instead: no operation exists then. In a batch, an item that cannot be prepared fails alone, and its manifest entry carries the `error`.

## Where each unit is in the source

`sourceRange` says which characters of the source text a unit speaks: `{ start, end, ranges }`, in UTF-16 code units (JavaScript string indices), half-open. `start` and `end` enclose the unit; `ranges` lists the exact pieces. Joining `source.text.slice(range.start, range.end)` over `ranges` gives exactly the unit's `text`.

Usually `ranges` has one entry. It has more when the spoken text is not one contiguous piece of the source: a quotation `“Hello,” she said` assigned to a character is spoken as `Hello,`, and `「好的」。` as `好的。`, so the quotation marks are left out and the full stop after the closing mark is a second piece. Leading and trailing spaces are never part of a range. Omitted parts of a Script are never in a range. Repeated sentences each have their own range. Emoji, Chinese and English need no special handling: the ranges are string indices, so they work directly with `String.prototype.slice` and with most editors.

For a Script stream, `sourceRange` refers to the Script's text (`manifest.source.text`, the same as `script.source.text` of the revision you streamed). `start` and `end` keep their earlier meaning: positions in the Script segment's speech text. For a plain stream, both refer to your text.

A mapping belongs to the execution that prepared it. Ranges are not moved when the Script is edited later. Compare the segment's `operation` with the active operation before displaying or playing it, and compare `manifest.source.sha256` with the text on screen for range use. Text digest and Script revision alone do not detect changed Casting or voice settings: inspect the new manifest's effective `units[].fingerprint` or replace the old operation whenever these inputs change. A headless reader is [examples/document-reader.ts](../examples/document-reader.ts); the same-text Casting check is in [examples/speech-visibility.ts](../examples/speech-visibility.ts).

## Unit states and events

`op.snapshot()` returns the state of every unit now, whatever has been delivered; `op.watch(listener)` calls `listener` for every later change. Neither keeps audio, and neither consumes anything.

| State | Meaning |
|---|---|
| `waiting` | Planned; not started (it waits for the operation's own `concurrency`, or for its turn in input order). |
| `queued` | Waiting for capacity in the context's limits (also while it shares a request that is waiting). |
| `active` | Its service request is running (also while it shares a running request). |
| `completed` | Its audio is ready: generated, read from a store (`source: "cache"`) or shared (`source: "shared"`). |
| `failed` | It could not be generated. `error: { code, message }` says why. |
| `cancelled` | Cancelled before it completed. |

A unit read from a store goes straight from `waiting` to `completed`: it is never shown as queued or generating. A unit that joins another operation's request reports `source: "shared"` and the state of that request. Each unit status also has `delivered` (whether the consumer has taken its result), `queuedMs`, `generationMs`, `durationSeconds` and `storeError`.

```ts
const states = stream.snapshot().units.map((unit) => unit.state);
const stop = stream.watch((event) => {
  if (event.type === "unit") states[event.unit] = event.state;
});
```

Call `snapshot()` and `watch()` in the same synchronous turn and you miss nothing: every event has a `sequence` that rises by one, and the snapshot's `sequence` is the last one it includes. Events are `prepared` (with the manifest), `unit` (a unit status), `delivered` (`result`, the index the consumer took) and `finished` (the summary, when every unit has settled; `delivered` events can still follow it while the consumer reads the rest). Listeners run synchronously; one that throws is ignored. They are released when the operation is finished and everything has been delivered, or when it is cancelled. `watch` returns a function that removes the listener earlier. Events never carry audio. Nothing is kept for listeners that are not there: the operation keeps only the current state of each unit, never a history of events.

`snapshot().phase` is `preparing`, `running` or `finished`, and `snapshot().progress` is the same as `progress()`.

## Consuming results

Consume an operation in one of these ways:

| How | What it does |
|---|---|
| `for await (const result of op)` | Results one by one, while the rest is generated. Once. Leaving the loop early cancels the operation. |
| `await op.collect()` | Every result, with its audio. |
| `await stream.assemble()` | One WAV of the whole stream, with its pauses. Rejects with `VALIDATION` unless every result completed. |
| `await op.drain()` | Generates everything and takes every result without keeping audio; returns the summary. For pre-generation or Script runs, where only the side effects matter. |

Without `retain`, an operation keeps at most `buffer` results with audio for the consumer and pauses generation when they are not taken. Its audio is released as soon as a result is taken, so a reader of a whole book keeps only a few sentences in memory. Consequences:

- An operation that nobody consumes stops at its buffer: `await op.done` alone waits until something consumes it or cancels it. Use `drain()` when you want generation without audio.
- Only one consumer: `collect()`, `assemble()` or `drain()` after the operation was iterated (or a second `drain()`) is refused at once with `VALIDATION`. It never waits silently.
- Pre-generation results and failed or cancelled results never wait for a consumer.

With `retain: true`, the operation keeps every result and its audio until you drop it, and generation never waits for the consumer: `done` settles on its own. You can iterate it, then `collect()` and `assemble()` as often as you like without generating anything again; after a partial loop, `collect()` and `assemble()` wait for the rest to be generated; after a cancellation, `collect()` returns every result with its status and `assemble()` rejects. Memory then grows with the audio of the whole operation, so use it for things you replay, not for long unattended reading.

## Script runs while playing

`workspace.scripts.stream(script, { run: true })` records what the stream generates as a Script run, the same `DirectorRun` that `workspace.scripts.execute` returns. When the stream ends, `await stream.run()` returns it, with its segments and their units (chunks), its assembled output when every segment completed, and its status (`completed`, `partial`, `failed` or `cancelled`). Save it with `workspace.runs.save(run)`, or pass `run: { save: true, name? }` to write each completed segment's audio to the Workspace as it plays, so the audio is not kept in memory. Either way, nothing is generated again.

- A segment whose units did not all complete is `failed` (or `cancelled`) and has no audio: a segment is never partly voiced. Resume the run with `workspace.director.execute({ run })`; only those segments are generated.
- With `range`, segments outside the range stay `pending`.
- A transient Workspace cannot save a run while it plays (`VALIDATION`); `run: true` still works in memory.
- `stream.run()` rejects with `VALIDATION` when the stream was started without `run`, and with the preparation error when preparation failed.

<!-- compile: doc-script-run.ts -->
```ts
import { createVoxSpindle } from "@voxspindle/library";

declare function play(bytes: Uint8Array, pauseMs: number): Promise<void>;   // your audio player

const vox = await createVoxSpindle();
const config = await vox.configurations.open("./story.vox");
const workspace = await vox.workspaces.open("./story", { configuration: config });
const script = await workspace.scripts.get((await workspace.scripts.list())[0]!.id);
const stream = workspace.scripts.stream(script, { run: { save: true, name: "First reading" }, priority: "realtime" });
const manifest = await stream.manifest;
for await (const segment of stream) {
  const range = segment.sourceRange!;   // highlight manifest.source!.text.slice(range.start, range.end) while it plays
  if (segment.status === "completed") await play(segment.bytes!, segment.pause.ms);
}
const run = await stream.run();
console.log(manifest.units.length, run.id, run.status, run.saved);   // later: workspace.runs.audio(run.id)
await vox.close();
```

Running a run's final output assembly joins all of its audio in memory once, as `workspace.scripts.execute` does.

## Batches

`config.speech.batch(items, options?)` generates many texts, each with its own preset, voice, unsaved voice draft or Character, in one operation. No Script or Director is involved.

```ts
const results = await config.speech.batch([
  { id: "guard-1", presetId: "guard", text: "Halt! Who goes there?" },
  { id: "merchant-1", voiceId: "merchant", text: "Fresh bread, cheap rope!", parameters: { speed: 1.1 } },
  { id: "note", voice: { serviceId: "qwen", source: { type: "native", speaker: "Ryan" } }, text: "An unsaved voice." },
], { concurrency: 2, store }).collect();
for (const item of results) console.log(item.id, item.status, item.settings?.voice, item.error?.message);
```

Each result keeps the item's `id` and `index`, its effective `settings`, the facts of each unit and, when complete, one audio (several units are joined into one WAV with their pauses). An invalid item (for example an unknown preset) fails alone, before any request.

## Speech stores

A speech store keeps generated audio keyed by the synthesis settings and exact text. Unauthenticated services retain their existing v0.1.0 keys. Authenticated services use a non-secret key scope for their Configuration session, service authentication and stored-credential version. Changing a stored credential changes the key; a different Configuration cannot read that account's cached audio even through the same store. The settings `fingerprint` still describes synthesis settings without credentials, preserving saved-plan validation.

| Store | Lifetime |
|---|---|
| `vox.speech.stores.memory({ maxBytes?, maxEntries? })` | Until you close it or the Library instance (default 64 MiB, 1,000 entries). |
| `await vox.speech.stores.open(folder, bounds?)` | A folder you choose; survives restarts (default 512 MiB, 4,000 entries). Same files as a Workspace's speech cache. |
| `workspace.cache` | The Workspace's own cache (`cache/speech/`, or memory for a transient Workspace). |

Pass a store with `store`, and choose how it is used with `cache`:

- `use` (default): reuse stored audio, generate and store what is missing.
- `refresh`: always generate and replace what is stored.
- `bypass`: neither read nor write the store.

Stores are not used unless you pass one, or set one in the context's [defaults](#defaults) (Workspace speech uses the Workspace's cache by default, as before). A stream does not fail when the store cannot be written: the segment is delivered with its audio and a `storeError`.

You can also work with a store directly: `identity = config.speech.identity({ presetId, text })`, then `store.has(identity.key)`, `store.get(key)`, `store.put(identity, { bytes, format })`, `store.delete(keys)`, `store.stats()`, `store.prune(bounds)` and `store.clear()`. Entries are validated before reuse; damaged entries are removed and generated again. `store.keys()` lists the stored keys.

A store keeps its bounds by removing the least recently used entries. Audio you prepared can therefore be removed later to make room for other audio. When a pre-generation finishes, its summary reports `missing`: how many of the units it completed are no longer in the store. If prepared audio must stay available, give it a store of its own with bounds large enough for it (`vox.speech.stores.open(folder, { maxBytes, maxEntries })`), or save it as a Script run, which is never evicted.

Authentication scopes are intentionally session-local. After reopening a Configuration, authenticated speech takes a safe cache miss; old authenticated cache files remain untouched and existing saved runs remain readable. An `env:` or `local:` credential can change outside the Configuration without a notification, so automatic cache reads, writes and in-flight sharing are bypassed for those services; `lookup` reports those units as uncached. For reusable authenticated caching, use a Configuration-owned `stored:` credential. Explicitly sharing a store cannot merge account scopes.

## Pre-generation

`config.speech.pregenerate(items, { store })` generates items into a store at background priority, without keeping their audio in memory. Later requests for the same text with the same settings, through any stream, batch, Workspace speech or Script execution using that store, read it instead of generating it.

<!-- compile: doc-pregeneration.ts -->
```ts
import { createVoxSpindle, type SpeechBatchItem } from "@voxspindle/library";

const lines: SpeechBatchItem[] = [
  { id: "intro", presetId: "narrator", text: "Chapter one. The storm." },
  { id: "warning", presetId: "narrator", text: "Do not open the door after dark." },
];

// Ahead of time (for example while the application is idle):
const vox = await createVoxSpindle({ speech: { resources: [{ id: "gpu", concurrency: 1, services: ["qwen"] }] } });
const config = await vox.configurations.open("./reader.vox");
const store = await vox.speech.stores.open("./speech-store");
const preparing = config.speech.pregenerate(lines, { store, concurrency: 2,
  onProgress: (progress) => console.log(`${progress.completed + progress.failed}/${progress.total}`) });
const summary = await preparing.done;
console.log(`${summary.status}: ${summary.units.generated} generated, ${summary.units.cached} already stored`);
await vox.close();

// Later, even after a restart: the same lines play from the store without a TTS request.
const vox2 = await createVoxSpindle();
const config2 = await vox2.configurations.open("./reader.vox");
const store2 = await vox2.speech.stores.open("./speech-store");
console.log((await config2.speech.lookup({ presetId: "narrator", text: "Chapter one. The storm.", store: store2 })).complete);
for await (const segment of config2.speech.stream({ presetId: "narrator", text: "Chapter one. The storm.", store: store2, priority: "realtime" })) {
  console.log(segment.source);   // "cache"
}
await vox2.close();
```

Running the same pre-generation again generates only what is missing or failed. Pre-generation divides text the same way streams do, so a sentence prepared once is reused wherever the same sentence, with the same settings, becomes a unit again. The complete program is [examples/pregeneration.ts](../examples/pregeneration.ts).

## Equivalent requests in flight

When two operations with `cache: "use"` need the same unit (same key) at the same time, only one request is sent and both receive its audio; the second reports `source: "shared"`. The shared request runs at the highest priority of the operations waiting for it. Cancelling one operation does not cancel a request another one still needs; the request is aborted only when nobody waits for it any more. A failed request is reported to every operation that waited for it and is not remembered: the next request generates again.

Requests are shared only within the same authenticated scope: two accounts on the same endpoint never share a request, even when everything else is equal. External `env:` and `local:` credentials bypass sharing because they can change without notice. `refresh` always sends its own request (others may join it), and `bypass` never shares. Direct `config.speech.generate` calls are never shared: each is one request, as before.

## Progress and statistics

`op.progress()` (and `onProgress`) reports results (`total`, `delivered`, `completed`, `failed`, `cancelled`), units by state and by source (`generated`, `cached`, `shared`), `firstAudioMs` (time to first audio), `elapsedMs`, `audioSeconds`, total `queuedMs` and `generationMs`, and `realTimeFactor` (elapsed time divided by audio duration; below 1 is faster than real time). Every segment also has its own `readyMs`, `queuedMs`, `generationMs` and `source`.

`vox.speech.stats()` shows the whole context: running (`active`) and waiting (`queued`, also by priority) requests, each resource with its limit, shared requests in flight, unfinished operations, and totals since the context started (requests, completed, failed, cancelled, store hits and misses, shared, queue and generation time, longest queue wait). Direct `speech.generate` results include `queuedMs` when the request waited for capacity.

## Workspaces, Characters and Scripts

- `workspace.speech.stream({ characterId, text })`, `workspace.speech.batch(items)` (items may use `characterId`) and `workspace.speech.pregenerate(items)` use the Character's Casting and the Workspace's cache by default.
- `workspace.scripts.stream(script, { range?, ...options })` streams a Script: each part with its actor, divided into sentences, with the Script's pauses (including speaker changes and explicit pauses). Segments carry `segmentId` and `characterId`.
- `workspace.scripts.execute`, `workspace.speech.generateLong` and Director execution keep their behavior and results, and now share the context's limits, priorities and in-flight requests.

## Defaults

| Setting | Default | Where to change it |
|---|---|---|
| Context limits | None: requests start immediately (as before) | `createVoxSpindle({ speech })`, `vox.speech.configure` |
| Operation concurrency | 1 | `concurrency` (or the context's `defaults`, for this and the rows below) |
| Priority | `normal` (`background` for `pregenerate`) | `priority` |
| Delivery order | `input` | `order` |
| Buffer | 8 results with audio (at least `concurrency`) | `buffer` |
| Segmentation | `sentence`, joining sentences shorter than 12 characters | `segmentation`, `minCharacters`, `maxCharacters` |
| Store | None for configuration speech; the Workspace cache for Workspace speech | `store`, `cache` |
| Retain results | No: audio is released when a result is taken | `retain` |
| Retries | None | Retry in your application if you want to |

Context limits are hard: no option of an operation can exceed them. Operation options apply to that operation only. Limits are not stored in `.vox` files; they belong to your application's runtime.

To change the defaults for every stream, batch and pre-generation of a Library instance, pass `defaults` with the limits: `createVoxSpindle({ speech: { concurrency: 2, defaults: { concurrency: 2, buffer: 4, store } } })`. `defaults` accepts `concurrency`, `order`, `buffer`, `store`, `cache`, `segmentation`, `maxCharacters`, `minCharacters` and `pacing`, validated as the operation options are. An operation's own options win. A default `store` is used only where the operation has no store of its own, so Workspace speech keeps the Workspace's cache. `vox.speech.configure({ ... })` replaces the limits and the defaults together; operations already running keep the options they started with.

## Service limitations

- Many local inference servers run one generation at a time. Concurrency above one then only moves the waiting into the server: total time stays the same and the first sentence can arrive later. Use a resource limit of 1 for such a server and let priority order the requests.
- Each request has a fixed cost. Very short units (single words) can make the total longer than one request for the whole text; that is why short sentences are joined by default.
- Sentence-by-sentence generation can change prosody at sentence boundaries compared with one request for the whole text. Use `paragraph` or `technical` segmentation when continuity matters more than the first-audio time.
- Cancelling a request that a service is already processing aborts the HTTP request and frees its place in the limits at once, so the next request can start. Whether the service stops generating depends on the service: a local server that does not notice the closed connection keeps working on it, and the next request then waits inside the server. A resource limit cannot see that work.
- Nothing in the speech runtime retries, calls an LLM or starts background generation on its own.

## Compatibility

All existing APIs keep their behavior, results and defaults. Without `createVoxSpindle({ speech })`, no request waits for anything new. The new options and operations are additive; no file format changed. Workspace speech caches written by earlier versions are reused, and `workspace.cache` keeps its `stats`, `prune` and `clear` methods while gaining the store operations above.

Manifests, unit states, events, `sourceRange`, `retain`, `drain`, `defaults` and Script runs from streams are additive. Segments and results gained `operation`, `unit` and `sourceRange`; `start` and `end` keep their meaning. Store keys did not change, so stored audio and saved Script plans stay valid. Two behaviors are now explicit rather than silent waits: `collect()` or `assemble()` after iterating an operation without `retain` is refused with `VALIDATION`, and `assemble()` rejects unless every result completed.

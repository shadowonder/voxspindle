// Speech runtime contracts (2026-12-11-038): shared scheduling of TTS requests within one Library context, incremental
// delivery of completed audio segments, batch generation, pre-generation into speech stores, in-flight deduplication
// and runtime statistics. Every speech path (direct, character, long, Director, Script, stream, batch) uses one
// scheduler and one unit pipeline; these types describe that runtime as consumers see it.
import type { ErrorCode, Json } from "./index.js";
import type { EffectiveSpeechSettings, SpeechDelivery, SpeechTarget, VoiceDraft } from "./configuration.js";
import type { CacheMode, CacheStats, DirectorRun, PauseRule, SpeechPlan } from "./director.js";
import type { ScriptPacing, TextRange } from "./script.js";

/**
 * Who is waiting for a request. `realtime`: a consumer is waiting to play it now. `normal`: ordinary generation (the
 * default everywhere). `background`: preparation such as pre-generation and cache population. A queued request gets
 * the next free capacity by priority, then by arrival; it is promoted one level for every 30 seconds it waits, so
 * background work always progresses. Requests already sent are never interrupted for priority.
 */
export type SpeechPriority = "realtime" | "normal" | "background";

/** A hard limit on simultaneous TTS requests to one execution resource (typically one inference server). */
export interface SpeechResourceLimit {
  /** Name of the resource, for statistics (for example `"local-gpu"`). */
  id: string;
  /** At most this many requests to the resource run at once (1–64). */
  concurrency: number;
  /** Services whose endpoint is one of these URLs use this resource (compared after removing a trailing `/`). */
  endpoints?: string[];
  /** Services with one of these IDs use this resource, in every configuration of the context. */
  services?: string[];
}

/**
 * Context-wide limits (`createVoxSpindle({ speech })`, `vox.speech.configure`). Without limits every request runs as
 * soon as it is made, as in earlier versions. Limits are hard: no operation option can exceed them. A service matched
 * by no explicit resource is its own resource, identified by its endpoint.
 */
export interface SpeechRuntimeOptions {
  /** At most this many TTS requests run at once in this context, across every operation (1–256). Default: no limit. */
  concurrency?: number;
  /** Per-resource limits. A service matching several resources uses the first. */
  resources?: SpeechResourceLimit[];
  /**
   * (040) Defaults for the options of every stream, batch and pre-generation of this context. An operation's own options
   * win. `store` applies only where an operation has no store of its own (a Workspace operation keeps its Workspace's
   * cache). Not saved anywhere; `vox.speech.configure` replaces them with the limits.
   */
  defaults?: SpeechOperationDefaults;
}

/** (040) Reusable operation options (`SpeechRuntimeOptions.defaults`). */
export type SpeechOperationDefaults = Pick<SpeechOperationOptions, "concurrency" | "order" | "buffer" | "store" | "cache" | "segmentation" |
  "maxCharacters" | "minCharacters" | "pacing">;

/**
 * How text is divided into independently generated units.
 * - `sentence` (default for streams, batches and pre-generation): paragraphs, then sentences (`Intl.Segmenter`);
 *   sentences shorter than `minCharacters` join the next sentence of their paragraph; a unit longer than the technical
 *   limit is split by the configured technical segmentation.
 * - `paragraph`: paragraphs (separated by line breaks), split technically when too long.
 * - `technical`: only the configured technical segmentation (as `speech.generateLong`): split only when too long.
 * - `none`: the text as one request; the service's own limits apply.
 */
export type SegmentationMode = "sentence" | "paragraph" | "technical" | "none";
/** The kind of boundary after a unit: what decides its pause (see `ScriptPacing`). */
export type SegmentBoundary = "sentence" | "paragraph" | "technical";

/** A caller-supplied unit: plain text, or text with the boundary that follows it. */
export type SuppliedSegment = string | { text: string; after?: SegmentBoundary };

/** Options shared by streams, batches and pre-generation. All are optional. */
export interface SpeechOperationOptions {
  /** Units generated at the same time by this operation (1–16; default 1). Context limits still apply. */
  concurrency?: number;
  /** Default `normal` (`background` for `pregenerate`). */
  priority?: SpeechPriority;
  /**
   * Delivery order. `input` (default): results arrive in input order, each as soon as it and every earlier one are
   * settled. `completion`: results arrive as they settle.
   */
  order?: "input" | "completion";
  /**
   * At most this many results with audio are generated ahead of the consumer (1–256; default 8, at least
   * `concurrency`). When that many are waiting to be consumed, generation pauses until the consumer takes one.
   */
  buffer?: number;
  /** Speech store to read and fill (`vox.speech.stores`, or a Workspace's `cache`). Default: none (no reuse). */
  store?: SpeechStore;
  /** `use` (default): reuse stored audio and join equivalent requests already running. `refresh`: always generate and replace
   * the stored audio. `bypass`: always generate, read and write nothing, share nothing. */
  cache?: CacheMode;
  segmentation?: SegmentationMode;
  /** Technical limit in characters (default: the configured technical segmentation's, never above the service's). */
  maxCharacters?: number;
  /** `sentence` mode: sentences shorter than this (code points) join the next one in their paragraph (0–200; default 12). */
  minCharacters?: number;
  /** Pauses between units (defaults 700 paragraph, 0 sentence, 120 technical ms; speaker changes 400 ms in batches of a Script). */
  pacing?: ScriptPacing;
  /**
   * (040) Keep every result's audio after it is delivered, so `collect()` and `assemble()` can be called during or after
   * iteration, as often as needed, without generating again. Memory then grows with the operation, so the consumer
   * backpressure of `buffer` no longer applies: generation runs ahead and `done` settles without a consumer. Default
   * false: delivered audio is released and at most `buffer` results wait for the consumer.
   */
  retain?: boolean;
  signal?: AbortSignal;
  /** Called after every change of the operation's progress. Exceptions are ignored. */
  onProgress?: (progress: SpeechOperationProgress) => void;
}

/** Incremental speech of one text with one voice: `configuration.speech.stream`. */
export type SpeechStreamRequest = SpeechTarget & SpeechOperationOptions & {
  /** The text, or caller-supplied units (each split further only when longer than the technical limit). */
  text: string | readonly SuppliedSegment[];
};

/** One item of a batch: its own text and voice, and an optional caller identifier. */
export type SpeechBatchItem = (
  | { presetId: string }
  | { voiceId: string; prompt?: string; parameters?: { [key: string]: Json } }
  | { voice: VoiceDraft; prompt?: string; parameters?: { [key: string]: Json } }
  | { characterId: string }
) & {
  /** Returned with the item's result. Not interpreted. */
  id?: string;
  text: string | readonly SuppliedSegment[];
  delivery?: SpeechDelivery;
  /** Overrides the batch's segmentation for this item. */
  segmentation?: SegmentationMode;
};

/** How a unit's audio was obtained: generated by this request, read from the store, or shared with an equivalent request in flight. */
export type SpeechSource = "generated" | "cache" | "shared";
export type SpeechResultStatus = "completed" | "failed" | "cancelled";
export interface SpeechFailure { code: ErrorCode; message: string }

/** Timing and source of one generated unit. */
export interface SpeechUnitFacts {
  /** Cache identity of the unit (`speech.identity`). */
  key: string;
  text: string;
  source?: SpeechSource;
  /** Waiting for execution capacity, in milliseconds. */
  queuedMs?: number;
  /** The service request itself (0 for stored audio). */
  generationMs?: number;
  durationSeconds?: number;
}

/**
 * (040) Where a unit's spoken text is in its source text (UTF-16, half-open), computed by the Library through every
 * transformation it made (trimming, removed quotation marks, sentence merging, technical splitting).
 */
export interface SpeechSourceMapping {
  /** The smallest range covering every spoken character. */
  start: number;
  end: number;
  /**
   * The exact source pieces spoken, in order. One piece when the spoken text is a contiguous slice of the source; more
   * when the Library left out characters inside the covering range (for example the closing quotation mark of `「你好」。`).
   */
  ranges: TextRange[];
}

/**
 * (040) The exact text an operation was prepared from: every `SpeechSourceMapping` of the operation (or of a batch
 * item) refers to `text`. Compare `text` (or `sha256`) with the document you show before using the ranges: a mapping
 * never follows later edits.
 */
export interface SpeechSourceSnapshot {
  kind: "script" | "text";
  text: string;
  /** SHA-256 (hex) of `text` as UTF-8. */
  sha256: string;
  /** Script operations: the Script as it was compiled. `revision` alone does not detect unsaved edits; `text` does. */
  script?: { id: string; name: string; revision: number };
}

/** One delivered unit of a stream. */
export interface SpeechSegment extends SpeechUnitFacts {
  /** Position in the stream, from 0. */
  index: number;
  /** (040) The operation that produced it (`SpeechOperation.id`). */
  operation: string;
  /** (040) The unit's number in the operation's manifest (equal to `index` for a stream). */
  unit: number;
  /**
   * UTF-16 range of `text` in the source text (absent for supplied units). For a Script stream it is a range in the
   * Speech Plan segment's speech text, not in the Script: use `source` for the Script.
   */
  start?: number;
  end?: number;
  /** (040) The unit's range in the source snapshot (`manifest.source`): for a Script stream, the Script text. Absent for supplied units. */
  sourceRange?: SpeechSourceMapping;
  /** Script streams: the Speech Plan segment and Character this unit belongs to. */
  segmentId?: string;
  characterId?: string;
  status: SpeechResultStatus;
  /** Present when completed. */
  bytes?: Uint8Array;
  format?: string;
  mimeType?: string;
  sampleRate?: number;
  channels?: number;
  settings?: EffectiveSpeechSettings;
  /** The pause to leave after this segment before the next one (0 after the last), and the rule that chose it. */
  pause: { ms: number; rule: PauseRule | "end" };
  last: boolean;
  /** Milliseconds from the start of the operation until this result could be delivered. */
  readyMs: number;
  error?: SpeechFailure;
  /** Set when the audio was generated but could not be written to the store. */
  storeError?: SpeechFailure;
}

/** One delivered item of a batch: its units, and its audio joined (with pauses) when it is complete. */
export interface SpeechItemResult {
  /** Position in the batch, from 0. */
  index: number;
  /** (040) The operation that produced it (`SpeechOperation.id`). */
  operation: string;
  id?: string;
  status: SpeechResultStatus;
  /** Present when completed and the operation keeps audio (not for `pregenerate`). One WAV when the item has several units. */
  bytes?: Uint8Array;
  format?: string;
  mimeType?: string;
  durationSeconds?: number;
  settings?: EffectiveSpeechSettings;
  characterId?: string;
  /** The item's units; (040) `unit` is the manifest number, `start`/`end` and `sourceRange` locate it in the item's text. */
  units: (SpeechUnitFacts & { unit: number; start?: number; end?: number; sourceRange?: SpeechSourceMapping; status: SpeechResultStatus;
    error?: SpeechFailure; storeError?: SpeechFailure })[];
  readyMs: number;
  error?: SpeechFailure;
}

export interface SpeechOperationProgress {
  /** Results (segments of a stream, items of a batch). */
  total: number;
  delivered: number;
  completed: number;
  failed: number;
  cancelled: number;
  /** Units (service requests or reuses). */
  units: { total: number; waiting: number; queued: number; active: number; completed: number; failed: number; cancelled: number;
    generated: number; cached: number; shared: number };
  /** Milliseconds until the first result with audio could be delivered (Time to First Audio). */
  firstAudioMs?: number;
  elapsedMs: number;
  /** Seconds of audio completed so far. */
  audioSeconds: number;
  /** Sum of queue waits and of service request times, in milliseconds. */
  queuedMs: number;
  generationMs: number;
  /** Elapsed time divided by completed audio duration (below 1 is faster than real time). */
  realTimeFactor?: number;
}

export interface SpeechOperationSummary extends SpeechOperationProgress {
  /**
   * The outcome of generation. An operation cancelled after every result had completed is still `completed`: the
   * cancellation only stopped delivery, and `delivered` says how many results the consumer took.
   */
  status: "completed" | "partial" | "failed" | "cancelled";
  /** Why the operation could not start (for example a text with nothing to speak). */
  error?: SpeechFailure;
  /** Status of every result in input order, without audio. */
  results: { index: number; id?: string; status: SpeechResultStatus | "pending"; error?: SpeechFailure }[];
  /**
   * (040) Pre-generation: units it completed whose audio was no longer in the store when it finished (removed by the
   * store's own bounds, or by someone else). Absent when every completed unit is still stored.
   */
  missing?: number;
}

/** (040) Where a unit is in its execution. */
export type SpeechUnitState =
  /** Planned; nothing started yet (a stored result is reused straight from this state). */
  | "waiting"
  /** Waiting for execution capacity in the context's scheduler (also while sharing a request that is waiting). */
  | "queued"
  /** Its service request is running (also while sharing a running request). */
  | "active"
  /** Its audio is available to the operation (generated, from the store, or shared). Not yet necessarily delivered. */
  | "completed"
  | "failed"
  | "cancelled";

/** (040) One unit an operation intends to execute: exactly what its manifest says it will send. */
export interface SpeechUnitPlan {
  /** The unit's number: its identity within the operation, in input order from 0. */
  unit: number;
  /** The result it belongs to (a stream segment `index`, a batch item `index`). */
  result: number;
  /** The batch item's `id`. */
  id?: string;
  /** Script operations: the Speech Plan segment the unit is part of. */
  segmentId?: string;
  characterId?: string;
  /** The exact text sent to the service. */
  text: string;
  /** As `SpeechSegment.start`/`end` (for a Script, in the plan segment's speech text). */
  start?: number;
  end?: number;
  /** Where `text` is in the source snapshot (or its batch item's text). Absent for caller-supplied units. */
  sourceRange?: SpeechSourceMapping;
  /** Cache identity (`speech.identity`), and the effective voice settings it covers (never a credential). */
  key: string;
  fingerprint: string;
  settings: EffectiveSpeechSettings;
  /** The pause after this unit and the rule that chose it (`end` after the last unit of the stream or of a batch item). */
  pause: { ms: number; rule: PauseRule | "end" };
}

/** (040) A result of the manifest: a stream segment (one unit) or a batch item (its units). */
export interface SpeechResultPlan {
  index: number;
  id?: string;
  characterId?: string;
  /** Its units are `first` … `first + count - 1` (none for an item that cannot be generated). */
  units: { first: number; count: number };
  /** Batch items given as text: the item's text, which the item's unit mappings refer to. */
  source?: SpeechSourceSnapshot;
  /** An item that cannot be generated: it is delivered as failed without any request. */
  error?: SpeechFailure;
}

/**
 * (040) What an operation will execute, once its input has been segmented (`SpeechOperation.manifest`). It is the
 * Library's own execution plan, not a reconstruction: unit numbers, texts and keys are the ones executed and delivered.
 */
export interface SpeechManifest {
  /** `SpeechOperation.id`. */
  operation: string;
  /** The SDK operation, for example `speech.stream`, `speech.batch` or `workspace.scripts.stream`. */
  name: string;
  /** Streams of a text or Script: the source the unit mappings refer to. */
  source?: SpeechSourceSnapshot;
  /** Script streams: the compiled Speech Plan (segments with their source ranges, omissions, characters, pacing). */
  plan?: SpeechPlan;
  results: SpeechResultPlan[];
  units: SpeechUnitPlan[];
}

/** (040) The live state of one unit. */
export interface SpeechUnitStatus {
  unit: number;
  result: number;
  state: SpeechUnitState;
  /** How its audio is obtained: `shared` as soon as it joins an equivalent request, otherwise once completed. */
  source?: SpeechSource;
  /** Its result has been handed to the consumer (iteration or `drain`). */
  delivered: boolean;
  queuedMs?: number;
  generationMs?: number;
  durationSeconds?: number;
  error?: SpeechFailure;
  storeError?: SpeechFailure;
}

/** (040) The current state of every unit, and the event sequence it corresponds to. */
export interface SpeechOperationSnapshot {
  operation: string;
  /** Sequence of the last event emitted before this snapshot (0 before any): later events have greater numbers. */
  sequence: number;
  phase: "preparing" | "running" | "finished";
  /** Empty while preparing. */
  units: SpeechUnitStatus[];
  progress: SpeechOperationProgress;
}

/**
 * (040) What `watch` listeners receive, synchronously and in order. `sequence` rises by one per event of the operation.
 * Unit events carry no audio.
 */
export type SpeechOperationEvent =
  | { type: "prepared"; operation: string; sequence: number; manifest: SpeechManifest }
  | ({ type: "unit"; operation: string; sequence: number } & SpeechUnitStatus)
  | { type: "delivered"; operation: string; sequence: number; result: number }
  | { type: "finished"; operation: string; sequence: number; summary: SpeechOperationSummary };

/**
 * A running stream, batch or pre-generation. Consume it in exactly one of these ways:
 * - iterate it (`for await`) to receive results; leaving the loop early cancels it;
 * - `collect()` (all results, with their audio) or, for a stream, `assemble()` (one WAV);
 * - `drain()` when only the side effects matter (a store, a Script run) and no audio is wanted.
 *
 * Without `retain`, at most `buffer` results with audio wait for the consumer and generation pauses until one is taken:
 * an operation nobody consumes stops there, so `done` alone does not finish it (use `drain`). Results without audio
 * (pre-generation, failures, cancellations) never wait. With `retain: true` generation never waits for the consumer.
 * `done` settles when every unit has settled and never rejects.
 *
 * (040) Observation is separate from delivery: `manifest`, `snapshot()` and `watch()` report every unit's state as it
 * changes, whatever the delivery order, without audio and without consuming anything.
 */
export interface SpeechOperation<T> extends AsyncIterable<T> {
  readonly id: string;
  /** Resolves with the final summary (also after cancellation or failure). */
  readonly done: Promise<SpeechOperationSummary>;
  /**
   * (040) Resolves once the input is segmented, before any unit is generated, with every unit the operation will execute.
   * Rejects with the preparation error (for example `VALIDATION` when there is nothing to speak, `CANCELLED`); `done`
   * then reports `failed` or `cancelled`. Never an unhandled rejection when not awaited. Invalid options and a stream
   * target that does not exist throw at the call instead, and no operation is created; a batch item that cannot be
   * prepared fails alone (its `SpeechResultPlan.error`).
   */
  readonly manifest: Promise<SpeechManifest>;
  /** Cancel everything not yet delivered (no argument), or one result by index or item `id`. */
  cancel(which?: number | string): void;
  progress(): SpeechOperationProgress;
  /**
   * (040) The state of every unit now. Call it and `watch` in the same synchronous turn to miss nothing: events with a
   * `sequence` above the snapshot's are newer.
   */
  snapshot(): SpeechOperationSnapshot;
  /**
   * (040) Call `listener` synchronously for every later event of this operation. `finished` comes when every unit has
   * settled (as `done`); `delivered` events of results still waiting for the consumer may follow it. Listeners are
   * released once the operation is finished and nothing is left to deliver (or it was cancelled). Returns a function
   * that stops listening. Listener exceptions are ignored. No event is emitted while the operation is being created,
   * so watching right after creating it sees `prepared` and everything after.
   */
  watch(listener: (event: SpeechOperationEvent) => void): () => void;
  /**
   * Every result, in input order, with its audio. Without `retain`: iterates the operation to the end (so it cannot be
   * combined with iteration: `VALIDATION` if it was already iterated). With `retain`: waits for `done` and returns the
   * retained results; repeatable, also during or after iteration.
   */
  collect(): Promise<T[]>;
  /**
   * (040) Consume every remaining result without keeping its audio and resolve with the summary: for operations run for
   * their side effects (filling a store, building a Script run). `VALIDATION` if the operation is already being iterated.
   */
  drain(): Promise<SpeechOperationSummary>;
}

/** A stream also assembles its delivered audio into one WAV with the pauses, once it is complete. */
export interface SpeechStream extends SpeechOperation<SpeechSegment> {
  /**
   * Join every completed segment (with pauses) into one WAV; `VALIDATION` if any segment did not complete. Without
   * `retain` it consumes the stream like `collect()`; with `retain` it is repeatable after iteration.
   */
  assemble(): Promise<{ bytes: Uint8Array; format: "wav"; mimeType: "audio/wav"; durationSeconds: number; sampleRate: number; channels: number;
    segments: number }>;
}

/**
 * (040) A Script stream. With the `run` option it also builds a Director run of the Script as it plays: one run
 * segment per Speech Plan segment, made of the stream's units (its chunks), with the same audio and pauses.
 */
export interface ScriptStream extends SpeechStream {
  /**
   * The run, once the stream has finished (`done`). `completed` with its assembled `output` only when every spoken
   * segment of the plan completed; otherwise `partial`, `failed` or `cancelled`, with the completed segments' audio and
   * the others `pending`, `failed` or `cancelled` (resume them with `workspace.director.execute({ run })`). With
   * `run: { save: true }` it is saved under `runs/` as it progresses; otherwise it is in memory: save it later with
   * `workspace.runs.save` (or `runs.import` from a transient workspace). Rejects with `VALIDATION` without the `run`
   * option, and with the preparation error when the stream could not start.
   */
  run(): Promise<DirectorRun>;
}

/** (040) Options of `workspace.scripts.stream`. */
export interface ScriptStreamOptions extends SpeechOperationOptions {
  /** Only the spoken segments that overlap this source range. */
  range?: TextRange;
  /**
   * Build a Director run from the stream (`ScriptStream.run`): `true` keeps it in memory (every completed segment's audio
   * is kept), `{ save: true, name? }` writes each segment's audio under `runs/` as it completes (memory stays bounded).
   */
  run?: boolean | { save?: boolean; name?: string };
}

/** The cache identity of one unit: everything that affects synthesis, never a credential. */
export interface SpeechIdentity {
  key: string;
  /** Identity of the effective settings without the text. */
  fingerprint: string;
  /** The unit text the key covers (surrounding whitespace removed). */
  text: string;
  settings: EffectiveSpeechSettings;
}

/** Stored audio of one unit. */
export interface CachedSpeech {
  key: string;
  bytes: Uint8Array;
  format: string;
  mimeType: string;
  durationSeconds?: number;
  sampleRate?: number;
  channels?: number;
  settings: EffectiveSpeechSettings;
}

/** Whether every unit of a text is already stored (`speech.lookup`). */
export interface SpeechLookup {
  complete: boolean;
  units: { text: string; key: string; cached: boolean; start?: number; end?: number }[];
}

/**
 * A bounded speech store: memory (`vox.speech.stores.memory`), a folder (`vox.speech.stores.open`) or a Workspace's
 * `cache`. Entries are keyed by `SpeechIdentity.key` and validated before reuse; damaged entries are removed. Least
 * recently used entries go first when a bound is reached.
 */
export interface SpeechStore {
  readonly kind: "memory" | "directory" | "workspace";
  /** The folder of a directory store. */
  readonly directory?: string;
  has(key: string): Promise<boolean>;
  get(key: string): Promise<CachedSpeech | undefined>;
  /** Store audio for an identity (for example audio produced elsewhere for the same effective settings and text). */
  put(identity: SpeechIdentity, audio: { bytes: Uint8Array; format: string; mimeType?: string }): Promise<void>;
  delete(keys: string | readonly string[]): Promise<{ removed: number }>;
  stats(): Promise<CacheStats & { problems: string[] }>;
  prune(bounds?: { maxBytes?: number; maxEntries?: number }): Promise<{ removed: number }>;
  clear(): Promise<{ removed: number }>;
}

/** What the context's speech runtime is doing (`vox.speech.stats`). */
export interface SpeechRuntimeStats {
  limits: { concurrency?: number; resources: SpeechResourceLimit[] };
  /** TTS requests running now and waiting for capacity. */
  active: number;
  queued: number;
  queuedByPriority: { realtime: number; normal: number; background: number };
  /** Resources with running or waiting requests, or with a limit. */
  resources: { id: string; limit?: number; active: number; queued: number }[];
  /** Equivalent requests running once for several consumers. */
  inFlight: number;
  /** Streams, batches and pre-generations not finished yet. */
  operations: number;
  totals: { requests: number; completed: number; failed: number; cancelled: number; cacheHits: number; cacheMisses: number;
    shared: number; queuedMs: number; maxQueuedMs: number; generationMs: number; audioSeconds: number };
}

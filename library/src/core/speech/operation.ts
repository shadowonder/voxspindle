// Streams, batches and pre-generation (038): one engine for every multi-unit operation. An operation is a list of
// results (the segments of a stream, the items of a batch), each made of units; every unit goes through the shared
// unit pipeline (store, in-flight sharing, scheduler). Workers take units in input order within the operation's own
// concurrency; results are delivered in input or completion order, and at most `buffer` results with audio wait for
// the consumer. A failed or cancelled result is delivered in its place, so an ordered consumer never waits forever.
// (040) The engine also publishes what it executes: a manifest of its units with their source mappings, each unit's
// state as it changes (independently of delivery order), snapshots, optional retention of delivered results, and hooks
// a Script stream uses to build a Director run. Aggregate progress is kept incrementally (no per-change rescans).
import { randomUUID } from "node:crypto";
import { FrameworkError, isRecord } from "../../contracts/index.js";
import type { CacheMode, EffectiveSpeechSettings, PauseRule, SegmentationMode, ScriptPacing, SpeechBatchItem, SpeechDelivery, SpeechFailure,
  SpeechIdentity, SpeechItemResult, SpeechLookup, SpeechManifest, SpeechOperation, SpeechOperationDefaults, SpeechOperationEvent,
  SpeechOperationProgress, SpeechOperationSnapshot, SpeechOperationSummary, SpeechPlan, SpeechPriority, SpeechResultPlan, SpeechResultStatus,
  SpeechSegment, SpeechSource, SpeechSourceMapping, SpeechSourceSnapshot, SpeechStore, SpeechStream, SpeechStreamRequest, SpeechTarget,
  SpeechUnitFacts, SpeechUnitPlan, SpeechUnitState, SpeechUnitStatus, SuppliedSegment } from "../../contracts/index.js";
import type { ProjectConfiguration } from "../configuration/project.js";
import { internalsOf } from "../configuration/project.js";
import { resolveModule } from "../director/modules.js";
import type { SpeechCacheStorage } from "../director/store.js";
import { assemble } from "../director/synthesis.js";
import { settingsFingerprint, sha256 } from "../director/voices.js";
import { effectivePacing } from "../script/compile.js";
import { priorityRank } from "./runtime.js";
import { directMapping, pauseAfter, segmentationOptions, speechUnits, suppliedSegments } from "./segments.js";
import type { TextUnit } from "./segments.js";
import { storageOf } from "./stores.js";
import { externalAuthentication, identityKey, identityOf, speakUnit } from "./unit.js";
import type { UnitAudio } from "./unit.js";

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

export interface OperationOptions {
  concurrency: number;
  rank: number;
  order: "input" | "completion";
  buffer: number;
  store?: SpeechCacheStorage | undefined;
  mode: CacheMode;
  segmentation: SegmentationMode;
  maxCharacters?: number | undefined;
  minCharacters?: number | undefined;
  pacing?: ScriptPacing | undefined;
  /** (040) Keep delivered results (no consumer backpressure). */
  retain: boolean;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: SpeechOperationProgress) => void) | undefined;
}

export const optionKeys = ["concurrency", "priority", "order", "buffer", "store", "cache", "segmentation", "maxCharacters", "minCharacters", "pacing",
  "retain", "signal", "onProgress"];
/** Options a context may default (`SpeechRuntimeOptions.defaults`). */
const defaultKeys = ["concurrency", "order", "buffer", "store", "cache", "segmentation", "maxCharacters", "minCharacters", "pacing"];

/** Validate the options shared by streams, batches and pre-generation. */
export function operationOptions(operation: string, value: Record<string, unknown>, defaults: { priority: SpeechPriority }): OperationOptions {
  const bad = (message: string) => new FrameworkError("VALIDATION", operation, message);
  const whole = (item: unknown, min: number, max: number) => typeof item === "number" && Number.isInteger(item) && item >= min && item <= max;
  if (value.concurrency !== undefined && !whole(value.concurrency, 1, 16)) throw bad("concurrency must be a whole number from 1 to 16");
  if (value.buffer !== undefined && !whole(value.buffer, 1, 256)) throw bad("buffer must be a whole number from 1 to 256");
  if (value.priority !== undefined && !Object.hasOwn(priorityRank, String(value.priority))) throw bad("priority must be realtime, normal or background");
  if (value.order !== undefined && value.order !== "input" && value.order !== "completion") throw bad("order must be input or completion");
  if (value.cache !== undefined && !["use", "refresh", "bypass"].includes(String(value.cache))) throw bad("cache must be use, refresh or bypass");
  if (value.retain !== undefined && typeof value.retain !== "boolean") throw bad("retain must be true or false");
  if (value.signal !== undefined && !(value.signal instanceof AbortSignal)) throw bad("signal must be an AbortSignal");
  if (value.onProgress !== undefined && typeof value.onProgress !== "function") throw bad("onProgress must be a function");
  let pacing: ScriptPacing | undefined;
  if (value.pacing !== undefined) {
    if (!isRecord(value.pacing)) throw bad("pacing must be { paragraphMs?, speakerMs?, sentenceMs?, technicalMs? }");
    for (const [key, item] of Object.entries(value.pacing)) {
      if (!["paragraphMs", "speakerMs", "sentenceMs", "technicalMs"].includes(key)) throw bad(`"${key}" is not a pacing value`);
      if (!whole(item, 0, 10_000)) throw bad("Pacing values are whole milliseconds from 0 to 10000");
    }
    pacing = { ...value.pacing } as ScriptPacing;
  }
  const segmentation = segmentationOptions(operation, value);
  const concurrency = (value.concurrency as number | undefined) ?? 1;
  return { concurrency, rank: priorityRank[(value.priority as SpeechPriority | undefined) ?? defaults.priority],
    order: (value.order as "input" | "completion" | undefined) ?? "input",
    buffer: Math.max(concurrency, (value.buffer as number | undefined) ?? 8),
    ...(value.store !== undefined && { store: storageOf(operation, value.store) }),
    mode: (value.cache as CacheMode | undefined) ?? "use", segmentation: segmentation.mode ?? "sentence",
    ...(segmentation.maxCharacters !== undefined && { maxCharacters: segmentation.maxCharacters }),
    ...(segmentation.minCharacters !== undefined && { minCharacters: segmentation.minCharacters }),
    ...(pacing && { pacing }), retain: value.retain === true, ...(value.signal instanceof AbortSignal && { signal: value.signal }),
    ...(typeof value.onProgress === "function" && { onProgress: value.onProgress as (progress: SpeechOperationProgress) => void }) };
}

/** (040) Validate a context's operation defaults (`SpeechRuntimeOptions.defaults`). */
export function checkDefaults(operation: string, value: unknown): SpeechOperationDefaults {
  if (!isRecord(value)) throw new FrameworkError("VALIDATION", operation, "defaults must be an object of operation options");
  const extra = Object.keys(value).find((key) => !defaultKeys.includes(key));
  if (extra) throw new FrameworkError("VALIDATION", operation, `"${extra}" cannot be a default (${defaultKeys.join(", ")})`);
  const { store, ...rest } = value;
  operationOptions(operation, rest, { priority: "normal" });
  if (store !== undefined) storageOf(operation, store);
  const out = Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
  if (isRecord(out.pacing)) out.pacing = Object.freeze({ ...out.pacing });
  return out as SpeechOperationDefaults;
}

/**
 * Options of one operation: its own, over the context's defaults (040). Without a store of its own an operation uses
 * `fallbackStore` (a Workspace's cache), else the context's default store.
 */
export function resolveOptions(operation: string, configuration: ProjectConfiguration, value: Record<string, unknown>,
  settings: { priority: SpeechPriority; fallbackStore?: (() => SpeechCacheStorage) | undefined }): OperationOptions {
  const { store: defaultStore, ...defaults } = (internalsOf(configuration).host.speech?.defaults ?? {}) as Record<string, unknown>;
  const own = Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
  const options = operationOptions(operation, { ...defaults, ...own }, { priority: settings.priority });
  if (!options.store) {
    if (settings.fallbackStore) options.store = settings.fallbackStore();
    else if (defaultStore !== undefined) options.store = storageOf(operation, defaultStore);
  }
  return options;
}

const targetKeys = ["presetId", "voiceId", "voice", "prompt", "parameters", "delivery"];
/** The speech target fields of a request. */
export function targetOf(value: Record<string, unknown>): SpeechTarget {
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => targetKeys.includes(key) && item !== undefined)) as SpeechTarget;
}

// ---------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------

export interface PlannedUnit {
  text: string;
  start?: number;
  end?: number;
  /** (040) Where `text` is in the source snapshot (or the batch item's text). */
  sourceRange?: SpeechSourceMapping;
  target: SpeechTarget;
  pause: { ms: number; rule: PauseRule | "end" };
  segmentId?: string;
  characterId?: string;
}
export interface PlannedResult {
  id?: string;
  characterId?: string;
  units: PlannedUnit[];
  /** (040) A batch item's own text. */
  source?: SpeechSourceSnapshot;
  /** A result that cannot be generated (an invalid item): delivered as failed without any request. */
  error?: FrameworkError;
}
/** What preparation produced: the results, and for streams the source (and plan) the mappings refer to. */
export interface Prepared {
  results: PlannedResult[];
  source?: SpeechSourceSnapshot;
  plan?: SpeechPlan;
}

interface UnitState {
  /** The unit's number in the manifest. */
  index: number;
  result: ResultState;
  plan: PlannedUnit;
  key: string;
  fingerprint: string;
  state: SpeechUnitState;
  source?: SpeechSource;
  audio?: UnitAudio;
  error?: SpeechFailure;
}
interface ResultState {
  index: number;
  plan: PlannedResult;
  controller: AbortController;
  units: UnitState[];
  pending: number;
  started: boolean;
  /** Occupies a buffer slot (started and not released). */
  holding: boolean;
  status?: SpeechResultStatus;
  error?: SpeechFailure;
  value?: unknown;
  settled: boolean;
  /** Queued for delivery. */
  pushed: boolean;
  /** Handed over to the consumer. */
  delivered: boolean;
}

const failure = (cause: unknown, operation: string): SpeechFailure => {
  const error = cause instanceof FrameworkError ? cause : new FrameworkError("PROVIDER", operation, cause instanceof Error ? cause.message : String(cause));
  return { code: error.code, message: error.message };
};
const terminal = (state: SpeechUnitState) => state === "completed" || state === "failed" || state === "cancelled";
const unitFacts = (unit: UnitState): SpeechUnitFacts => {
  const audio = unit.audio;
  return { key: unit.key, text: unit.plan.text, ...(audio && { source: audio.source, queuedMs: audio.queuedMs,
    generationMs: audio.generationMs }), ...(audio?.durationSeconds !== undefined && { durationSeconds: audio.durationSeconds }) };
};
/** A consumer's own copy of a mapping (the manifest's is frozen and shared). */
const mappingCopy = (mapping: SpeechSourceMapping): SpeechSourceMapping =>
  ({ start: mapping.start, end: mapping.end, ranges: mapping.ranges.map((range) => ({ start: range.start, end: range.end })) });
/** A unit's audio facts without the bytes: a copy (removing the property would slow down every kept unit object). */
function withoutBytes(audio: UnitAudio): UnitAudio {
  const { bytes: _bytes, ...facts } = audio;
  return facts as UnitAudio;
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value as object)) deepFreeze(item);
  }
  return value;
}

interface EngineSetup<T> {
  operation: string;
  configuration: ProjectConfiguration;
  options: OperationOptions;
  /** Results carry audio until delivered (false for pre-generation). */
  audio: boolean;
  /** Report units whose audio is no longer in the store at the end (pre-generation). */
  verifyStore?: boolean;
  prepare(signal: AbortSignal): Promise<Prepared>;
  /** Build the delivered value of a settled result. */
  finalize(result: ResultState, context: { readyMs: number; last: boolean; operation: string }): Promise<T>;
  /**
   * (040) A result was settled (its value carries its audio). Awaited before it is delivered, so slow work here (a
   * Script run writing audio) holds the result's buffer slot and is paced by the consumer like everything else.
   */
  onSettled?(value: T): Promise<void> | void;
  /** (040) Called once after every unit settled (or preparation failed), before `done` settles. */
  finish?(outcome: { error?: FrameworkError | undefined; aborted: boolean }): Promise<void>;
}

const consumed = (operation: string) => new FrameworkError("VALIDATION", operation,
  "This operation is already being iterated or was consumed; pass retain: true to collect or assemble after iterating");

class Engine<T> implements SpeechOperation<T> {
  readonly id = randomUUID();
  readonly done: Promise<SpeechOperationSummary>;
  readonly manifest: Promise<SpeechManifest>;
  readonly #setup: EngineSetup<T>;
  readonly #controller = new AbortController();
  readonly #started = performance.now();
  #results: ResultState[] = [];
  #units: UnitState[] = [];
  #cursor = 0;
  #holding = 0;
  #pointer = 0;
  #pushed = 0;
  readonly #ready: { value: T; holds: boolean; result: ResultState }[] = [];
  #delivered = 0;
  #firstAudioMs: number | undefined;
  #stopped = false;
  #prepareError: FrameworkError | undefined;
  #errorThrown = false;
  #prepared = false;
  #phase: SpeechOperationSnapshot["phase"] = "preparing";
  /** Results cancelled by index or `id` before the text was segmented; applied once the results exist. */
  readonly #early: (number | string)[] = [];
  #finished = false;
  #iterating = false;
  #wakeWorkers: (() => void)[] = [];
  #wakeConsumer: (() => void) | undefined;
  readonly #settling = new Set<Promise<void>>();
  #untrack: () => void = () => {};
  #resolveManifest!: (manifest: SpeechManifest) => void;
  #rejectManifest!: (error: FrameworkError) => void;
  // Observation (040).
  readonly #listeners = new Set<(event: SpeechOperationEvent) => void>();
  #sequence = 0;
  // Aggregate progress, kept as states change.
  readonly #counts = { waiting: 0, queued: 0, active: 0, completed: 0, failed: 0, cancelled: 0, generated: 0, cached: 0, shared: 0 };
  readonly #resultCounts = { completed: 0, failed: 0, cancelled: 0 };
  #audioSeconds = 0;
  #queuedMs = 0;
  #generationMs = 0;
  #missing: number | undefined;

  constructor(setup: EngineSetup<T>) {
    this.#setup = setup;
    this.manifest = new Promise<SpeechManifest>((resolve, reject) => { this.#resolveManifest = resolve; this.#rejectManifest = reject; });
    this.manifest.catch(() => { /* reported by done and iteration; never an unhandled rejection */ });
    const runtime = internalsOf(setup.configuration).host.speech;
    if (runtime) this.#untrack = runtime.track(this);
    const signal = setup.options.signal;
    if (signal) {
      if (signal.aborted) this.#controller.abort();
      else {
        // Held weakly: a caller's long-lived signal does not keep an abandoned operation alive.
        const self = new WeakRef(this);
        signal.addEventListener("abort", () => self.deref()?.cancel(), { once: true });
      }
    }
    this.done = this.#run().finally(() => this.#untrack());
    this.done.catch(() => {});
  }

  async #run(): Promise<SpeechOperationSummary> {
    try {
      const prepared = await this.#setup.prepare(this.#controller.signal);
      if (this.#controller.signal.aborted) throw new FrameworkError("CANCELLED", this.#setup.operation, "Cancelled");
      const manifest = this.#build(prepared);
      this.#prepared = true;
      this.#phase = "running";
      this.#resolveManifest(manifest);
      this.#event((sequence) => ({ type: "prepared", operation: this.id, sequence, manifest }));
      for (const which of this.#early.splice(0)) this.#find(which)?.controller.abort();
      for (const result of this.#results) if (result.plan.error) this.#settle(result);
      this.#emit();
      await Promise.all(Array.from({ length: this.#setup.options.concurrency }, () => this.#work()));
    } catch (cause) {
      const error = cause instanceof FrameworkError ? cause : new FrameworkError("VALIDATION", this.#setup.operation,
        cause instanceof Error ? cause.message : String(cause));
      if (!this.#stopped && !this.#prepared) this.#prepareError = error;
      this.#stopped = true;
      if (!this.#prepared) this.#rejectManifest(this.#prepareError ?? new FrameworkError("CANCELLED", this.#setup.operation, "Cancelled"));
    }
    while (this.#settling.size) await Promise.all([...this.#settling]);
    await this.#setup.finish?.({ error: this.#prepareError, aborted: this.#controller.signal.aborted }).catch(() => {});
    if (this.#setup.verifyStore) await this.#verifyStore();
    this.#finished = true;
    this.#phase = "finished";
    this.#wake();
    this.#emit();
    const summary = this.#summary();
    this.#event((sequence) => ({ type: "finished", operation: this.id, sequence, summary }));
    this.#releaseListeners();
    return summary;
  }

  /** Results, units and the frozen manifest from what preparation produced. */
  #build(prepared: Prepared): SpeechManifest {
    const { configuration } = this.#setup;
    // One resolution per target object (a stream's units share theirs): the effective settings and their fingerprint.
    const resolved = new Map<SpeechTarget, { fingerprint: string; settings: EffectiveSpeechSettings }>();
    const resolve = (target: SpeechTarget) => {
      let found = resolved.get(target);
      if (!found) {
        const settings = deepFreeze(structuredClone(configuration.speech.resolve(target)));
        found = { fingerprint: settingsFingerprint(configuration, settings), settings };
        resolved.set(target, found);
      }
      return found;
    };
    const units: SpeechUnitPlan[] = [];
    const results: SpeechResultPlan[] = [];
    for (const [index, plan] of prepared.results.entries()) {
      const result: ResultState = { index, plan, controller: new AbortController(), units: [], pending: 0, started: false, holding: false,
        settled: false, pushed: false, delivered: false };
      let identities: { key: string; fingerprint: string; settings: EffectiveSpeechSettings }[] = [];
      if (!plan.error) {
        try {
          identities = plan.units.map((unit) => { const found = resolve(unit.target); return { ...found,
            key: identityKey(configuration, found.settings, found.fingerprint, unit.text) }; });
        } catch (cause) {
          plan.error = cause instanceof FrameworkError ? cause : new FrameworkError("VALIDATION", this.#setup.operation, String(cause));
        }
      }
      const first = this.#units.length;
      if (!plan.error) {
        for (const [at, unit] of plan.units.entries()) {
          const identity = identities[at]!;
          const state: UnitState = { index: this.#units.length, result, plan: unit, key: identity.key, fingerprint: identity.fingerprint, state: "waiting" };
          result.units.push(state);
          this.#units.push(state);
          const characterId = unit.characterId ?? plan.characterId;
          units.push(deepFreeze({ unit: state.index, result: index, ...(plan.id !== undefined && { id: plan.id }),
            ...(unit.segmentId !== undefined && { segmentId: unit.segmentId }), ...(characterId !== undefined && { characterId }), text: unit.text,
            ...(unit.start !== undefined && { start: unit.start, end: unit.end! }), ...(unit.sourceRange && { sourceRange: unit.sourceRange }),
            key: identity.key, fingerprint: identity.fingerprint, settings: identity.settings,
            pause: index === prepared.results.length - 1 && at === plan.units.length - 1 ? { ms: 0, rule: "end" as const } : { ...unit.pause } }));
        }
        result.pending = result.units.length;
      }
      this.#results.push(result);
      results.push(deepFreeze({ index, ...(plan.id !== undefined && { id: plan.id }), ...(plan.characterId !== undefined && { characterId: plan.characterId }),
        units: { first, count: result.units.length }, ...(plan.source && { source: plan.source }),
        ...(plan.error && { error: failure(plan.error, this.#setup.operation) }) }));
    }
    this.#counts.waiting = this.#units.length;
    return deepFreeze({ operation: this.id, name: this.#setup.operation, ...(prepared.source && { source: prepared.source }),
      ...(prepared.plan && { plan: prepared.plan }), results, units });
  }

  async #work(): Promise<void> {
    for (;;) {
      if (this.#stopped) return;
      const next = this.#next();
      if (next === "wait") { await new Promise<void>((resolve) => this.#wakeWorkers.push(resolve)); continue; }
      if (!next) return;
      await this.#speak(next.result, next);
    }
  }

  /** The next unit to generate, `wait` when the buffer is full, or undefined when none is left. */
  #next(): UnitState | "wait" | undefined {
    while (this.#cursor < this.#units.length) {
      const unit = this.#units[this.#cursor]!;
      const result = unit.result;
      if (result.controller.signal.aborted || result.units.some((item) => item.state === "failed")) {
        // A cancelled result, or one that already failed, starts nothing more.
        this.#cursor++;
        this.#set(unit, "cancelled");
        if (--result.pending === 0) this.#settle(result);
        continue;
      }
      if (!result.started) {
        // Consumer backpressure bounds memory; retained results are kept anyway, so they never wait for the consumer.
        if (!this.#setup.options.retain && this.#holding >= this.#setup.options.buffer) return "wait";
        result.started = true;
        result.holding = true;
        this.#holding++;
      }
      this.#cursor++;
      return unit;
    }
    return undefined;
  }

  async #speak(result: ResultState, unit: UnitState): Promise<void> {
    const { configuration, options, operation } = this.#setup;
    const signal = AbortSignal.any([this.#controller.signal, result.controller.signal]);
    try {
      const audio = await speakUnit(configuration, unit.plan.target, unit.plan.text, { operation, mode: options.mode, rank: () => options.rank,
        signal, ...(options.store && { store: options.store }), expected: unit.fingerprint, expectedKey: unit.key,
        onQueued: (shared) => { if (shared) unit.source = "shared"; this.#set(unit, "queued"); },
        onActive: () => this.#set(unit, "active") });
      unit.audio = this.#setup.audio ? audio : withoutBytes(audio);
      unit.source = audio.source;
      this.#set(unit, "completed");
    } catch (cause) {
      if (signal.aborted) this.#set(unit, "cancelled");
      else { unit.error = failure(cause, operation); this.#set(unit, "failed"); }
    }
    if (--result.pending === 0) this.#settle(result);
    else this.#emit();
  }

  /** Move a unit to a new state: counters, then a unit event. A settled unit never changes again. */
  #set(unit: UnitState, next: SpeechUnitState): void {
    const from = unit.state;
    if (from === next || terminal(from)) return;
    this.#counts[from]--;
    this.#counts[next]++;
    unit.state = next;
    const audio = unit.audio;
    if (next === "completed" && audio) {
      this.#counts[audio.source === "cache" ? "cached" : audio.source]++;
      this.#audioSeconds += audio.durationSeconds ?? 0;
      this.#queuedMs += audio.queuedMs;
      this.#generationMs += audio.generationMs;
    }
    this.#event((sequence) => ({ type: "unit", operation: this.id, sequence, ...this.#status(unit) }));
  }

  #status(unit: UnitState): SpeechUnitStatus {
    const audio = unit.audio;
    return { unit: unit.index, result: unit.result.index, state: unit.state, ...(unit.source && { source: unit.source }),
      delivered: unit.result.delivered, ...(audio && { queuedMs: audio.queuedMs, generationMs: audio.generationMs }),
      ...(audio?.durationSeconds !== undefined && { durationSeconds: audio.durationSeconds }), ...(unit.error && { error: { ...unit.error } }),
      ...(audio?.storeError && { storeError: { code: audio.storeError.code, message: audio.storeError.message } }) };
  }

  /** Listeners are released once nothing more can happen: finished, and no result left waiting for the consumer. */
  #releaseListeners(): void {
    if (this.#finished && !this.#ready.length) this.#listeners.clear();
  }

  /** Number the event and hand it to every listener (built only when someone listens). */
  #event(make: (sequence: number) => SpeechOperationEvent): void {
    const sequence = ++this.#sequence;
    if (!this.#listeners.size) return;
    const event = Object.freeze(make(sequence));
    for (const listener of [...this.#listeners]) { try { listener(event); } catch { /* a listener never breaks an operation */ } }
  }

  #settle(result: ResultState): void {
    if (result.settled) return;
    const states = result.units.map((unit) => unit.state);
    result.status = result.plan.error || states.includes("failed") ? "failed" : states.every((state) => state === "completed") ? "completed" : "cancelled";
    if (result.plan.error) result.error = failure(result.plan.error, this.#setup.operation);
    else if (result.status === "failed") result.error = result.units.find((unit) => unit.error)!.error!;
    const task = (async () => {
      const readyMs = Math.round(performance.now() - this.#started);
      const context = { readyMs, last: result.index === this.#results.length - 1, operation: this.id };
      try {
        result.value = await this.#setup.finalize(result, context);
      } catch (cause) {
        result.status = "failed";
        result.error = failure(cause, this.#setup.operation);
        result.value = await this.#setup.finalize(result, context).catch(() => undefined);
      }
      // The delivered value now carries the audio; units keep only their facts.
      for (const unit of result.units) if (unit.audio) unit.audio = withoutBytes(unit.audio);
      if (result.value !== undefined) { try { await this.#setup.onSettled?.(result.value as T); } catch { /* hooks never break delivery */ } }
      // Settled only now: an in-order delivery started by an earlier result must not overtake this result's hook.
      result.settled = true;
      this.#resultCounts[result.status!]++;
      const holds = this.#holds(result);
      if (!holds) this.#release(result);
      if (this.#setup.options.order === "completion") this.#push(result);
      else while (this.#pointer < this.#results.length && this.#results[this.#pointer]!.settled) this.#push(this.#results[this.#pointer++]!);
      this.#emit();
      this.#wake();
    })();
    this.#settling.add(task);
    void task.finally(() => this.#settling.delete(task));
  }

  #holds(result: ResultState): boolean {
    return this.#setup.audio && !this.#setup.options.retain && result.status === "completed" && !!(result.value as { bytes?: unknown } | undefined)?.bytes;
  }
  #release(result: ResultState): void {
    if (!result.holding) return;
    result.holding = false;
    this.#holding--;
  }
  #push(result: ResultState): void {
    if (this.#stopped && !this.#setup.options.retain) result.value = undefined;
    if (result.pushed || this.#stopped) return;
    result.pushed = true;
    this.#pushed++;
    const holds = this.#holds(result);
    if (this.#setup.audio && result.status === "completed" && this.#firstAudioMs === undefined) this.#firstAudioMs = Math.round(performance.now() - this.#started);
    this.#ready.push({ value: result.value as T, holds, result });
  }

  #wake(): void {
    for (const resolve of this.#wakeWorkers.splice(0)) resolve();
    const consumer = this.#wakeConsumer;
    this.#wakeConsumer = undefined;
    consumer?.();
  }

  #emit(): void {
    const listener = this.#setup.options.onProgress;
    if (!listener) return;
    try { listener(this.progress()); } catch { /* a progress listener never breaks an operation */ }
  }

  cancel(which?: number | string): void {
    if (which === undefined) {
      if (this.#stopped && this.#controller.signal.aborted) return;
      this.#stopped = true;
      this.#controller.abort();
      // Results not yet delivered are obsolete: their audio is dropped (unless the operation retains its results).
      for (const entry of this.#ready.splice(0)) if (!this.#setup.options.retain) entry.result.value = undefined;
      this.#releaseListeners();
      this.#wake();
      return;
    }
    if (typeof which !== "number" && typeof which !== "string") throw new FrameworkError("VALIDATION", "speech.cancel", "Expected a result index or item id");
    // Before segmentation finishes the results are not known yet: remember the request (an unknown one is then ignored).
    if (!this.#prepared) { if (!this.#finished) this.#early.push(which); return; }
    const found = this.#find(which);
    if (!found) throw new FrameworkError("VALIDATION", "speech.cancel", `No result ${typeof which === "number" ? which : `"${which}"`} in this operation`);
    if (found.settled) return;
    found.controller.abort();
    this.#wake();
  }

  #find(which: number | string): ResultState | undefined {
    return typeof which === "number" ? this.#results[which] : this.#results.find((result) => result.plan.id === which);
  }

  progress(): SpeechOperationProgress {
    const counts = this.#counts;
    const elapsedMs = Math.round(performance.now() - this.#started);
    const audioSeconds = this.#audioSeconds;
    return { total: this.#results.length, delivered: this.#delivered, ...this.#resultCounts,
      units: { total: this.#units.length, waiting: counts.waiting, queued: counts.queued, active: counts.active, completed: counts.completed,
        failed: counts.failed, cancelled: counts.cancelled, generated: counts.generated, cached: counts.cached, shared: counts.shared },
      ...(this.#firstAudioMs !== undefined && { firstAudioMs: this.#firstAudioMs }), elapsedMs,
      audioSeconds: Math.round(audioSeconds * 1000) / 1000, queuedMs: this.#queuedMs, generationMs: this.#generationMs,
      ...(audioSeconds > 0 && { realTimeFactor: Math.round(elapsedMs / 1000 / audioSeconds * 1000) / 1000 }) };
  }

  snapshot(): SpeechOperationSnapshot {
    return { operation: this.id, sequence: this.#sequence, phase: this.#phase, units: this.#units.map((unit) => this.#status(unit)),
      progress: this.progress() };
  }

  watch(listener: (event: SpeechOperationEvent) => void): () => void {
    if (typeof listener !== "function") throw new FrameworkError("VALIDATION", "speech.watch", "Expected a listener function");
    if (this.#finished && !this.#ready.length) return () => {};
    // A distinct entry per call, so the same function can be watched twice and stopped independently.
    const entry = (event: SpeechOperationEvent) => listener(event);
    this.#listeners.add(entry);
    return () => { this.#listeners.delete(entry); };
  }

  /** Pre-generation: completed units whose audio the store no longer holds (one listing of the store). */
  async #verifyStore(): Promise<void> {
    const store = this.#setup.options.store;
    const completed = this.#units.filter((unit) => unit.state === "completed");
    if (!store || !completed.length) return;
    try {
      const present = await store.keys();
      const missing = completed.filter((unit) => !present.has(unit.key)).length;
      if (missing) this.#missing = missing;
    } catch { /* a closed or unreadable store: nothing can be claimed either way */ }
  }

  #summary(): SpeechOperationSummary {
    const progress = this.progress();
    const statuses = this.#results.map((result) => result.settled ? result.status! : "pending" as const);
    const status = this.#prepareError ? "failed" : statuses.length && statuses.every((item) => item === "completed") ? "completed"
      : this.#controller.signal.aborted ? "cancelled" : statuses.some((item) => item === "completed") ? "partial"
        : statuses.every((item) => item === "cancelled" || item === "pending") ? "cancelled" : "failed";
    return { ...progress, status, ...(this.#prepareError && { error: failure(this.#prepareError, this.#setup.operation) }),
      results: this.#results.map((result) => ({ index: result.index, ...(result.plan.id !== undefined && { id: result.plan.id }),
        status: result.settled ? result.status! : "pending", ...(result.error && { error: result.error }) })),
      ...(this.#missing !== undefined && { missing: this.#missing }) };
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.#iterating) throw consumed(this.#setup.operation);
    this.#iterating = true;
    return {
      next: async (): Promise<IteratorResult<T>> => {
        for (;;) {
          const item = this.#ready.shift();
          if (item) {
            this.#delivered++;
            item.result.delivered = true;
            // Handed over: without retention the operation keeps no reference to the audio (a long stream never accumulates it).
            if (!this.#setup.options.retain) item.result.value = undefined;
            if (item.holds) { this.#release(item.result); this.#wake(); }
            this.#event((sequence) => ({ type: "delivered", operation: this.id, sequence, result: item.result.index }));
            this.#releaseListeners();
            this.#emit();
            return { value: item.value, done: false };
          }
          if (this.#prepareError && !this.#errorThrown) { this.#errorThrown = true; throw this.#prepareError; }
          // Done when cancelled, or when every result has been handed over.
          if (this.#stopped || this.#finished || (this.#prepared && this.#pushed === this.#results.length)) return { value: undefined, done: true };
          await new Promise<void>((resolve) => { this.#wakeConsumer = resolve; });
        }
      },
      return: async (): Promise<IteratorResult<T>> => {
        // Leaving the loop early abandons the operation: nothing more is generated or delivered.
        if (!this.#finished || this.#ready.length) this.cancel();
        return { value: undefined, done: true };
      },
    };
  }

  async collect(): Promise<T[]> {
    if (this.#setup.options.retain) {
      await this.done;
      if (this.#prepareError) throw this.#prepareError;
      return this.#results.filter((result) => result.settled && result.value !== undefined).map((result) => result.value as T);
    }
    if (this.#iterating) throw consumed(this.#setup.operation);
    const out: T[] = [];
    for await (const item of this) out.push(item);
    return out;
  }

  async drain(): Promise<SpeechOperationSummary> {
    if (this.#iterating) throw consumed(this.#setup.operation);
    try {
      for await (const item of this) void item; // side effects only: nothing is kept
    } catch (cause) {
      if (cause !== this.#prepareError) throw cause;
    }
    return this.done;
  }
}

// ---------------------------------------------------------------------------------------------
// Operations of a configuration (and of a Workspace, which adds Characters and its cache)
// ---------------------------------------------------------------------------------------------

/** How a Workspace resolves an item's `characterId` (absent for a configuration). */
export type CharacterResolver = (characterId: string) => { target: SpeechTarget } | { error: FrameworkError };

/** The source snapshot of a plain text. */
export const textSnapshot = (text: string): SpeechSourceSnapshot => Object.freeze({ kind: "text" as const, text, sha256: sha256(text) });

const plainUnits = (units: TextUnit[], target: SpeechTarget, pacing: Required<ScriptPacing>, source: string | undefined): PlannedUnit[] =>
  units.map((unit) => {
    const mapping = source !== undefined ? directMapping(source, unit.start, unit.end, unit.text) : undefined;
    return { text: unit.text, ...(unit.start !== undefined && { start: unit.start, end: unit.end! }), ...(mapping && { sourceRange: deepFreeze(mapping) }), target,
      pause: pauseAfter(unit.after, pacing) };
  });

function streamFinalize(audio: boolean) {
  return async (result: ResultState, context: { readyMs: number; last: boolean; operation: string }): Promise<SpeechSegment> => {
    const unit = result.units[0]!;
    const plan = unit.plan;
    const generated = unit.audio;
    const value: SpeechSegment = { index: result.index, operation: context.operation, unit: unit.index, ...unitFacts(unit),
      ...(plan.start !== undefined && { start: plan.start, end: plan.end! }), ...(plan.sourceRange && { sourceRange: mappingCopy(plan.sourceRange) }),
      ...(plan.segmentId !== undefined && { segmentId: plan.segmentId }), ...(plan.characterId !== undefined && { characterId: plan.characterId }),
      status: result.status!, pause: context.last ? { ms: 0, rule: "end" } : { ...plan.pause }, last: context.last, readyMs: context.readyMs,
      ...(result.error && { error: result.error }),
      ...(generated?.storeError && { storeError: { code: generated.storeError.code, message: generated.storeError.message } }) };
    if (result.status === "completed" && generated && audio) {
      Object.assign(value, { bytes: generated.bytes, format: generated.format, mimeType: generated.mimeType, settings: generated.settings,
        ...(generated.sampleRate !== undefined && { sampleRate: generated.sampleRate }), ...(generated.channels !== undefined && { channels: generated.channels }) });
    }
    return value;
  };
}

function itemFinalize(configuration: ProjectConfiguration, audio: boolean, signal: () => AbortSignal) {
  return async (result: ResultState, context: { readyMs: number; operation: string }): Promise<SpeechItemResult> => {
    const units = result.units.map((unit) => ({ ...unitFacts(unit), unit: unit.index,
      ...(unit.plan.start !== undefined && { start: unit.plan.start, end: unit.plan.end! }), ...(unit.plan.sourceRange && { sourceRange: mappingCopy(unit.plan.sourceRange) }),
      status: unit.state === "completed" ? "completed" as const : unit.state === "failed" ? "failed" as const : "cancelled" as const,
      ...(unit.error && { error: unit.error }),
      ...(unit.audio?.storeError && { storeError: { code: unit.audio.storeError.code, message: unit.audio.storeError.message } }) }));
    const value: SpeechItemResult = { index: result.index, operation: context.operation, ...(result.plan.id !== undefined && { id: result.plan.id }),
      ...(result.plan.characterId !== undefined && { characterId: result.plan.characterId }), status: result.status!, units, readyMs: context.readyMs,
      ...(result.error && { error: result.error }) };
    if (result.status !== "completed") return value;
    const first = result.units[0]!.audio!;
    const seconds = result.units.reduce((sum, unit) => sum + (unit.audio?.durationSeconds ?? 0), 0);
    Object.assign(value, { settings: first.settings, ...(seconds > 0 && { durationSeconds: Math.round(seconds * 1000) / 1000 }) });
    if (!audio) return value;
    if (result.units.length === 1) return Object.assign(value, { bytes: first.bytes, format: first.format, mimeType: first.mimeType });
    // Several units: one WAV with the pauses between them (the configured audio processing, as everywhere else).
    const joined = await assemble(configuration, result.units.map((unit) => ({ bytes: unit.audio!.bytes, pauseAfterMs: unit.plan.pause.ms })), signal());
    return Object.assign(value, { bytes: joined.bytes, format: joined.format, mimeType: joined.mimeType, durationSeconds: joined.durationSeconds });
  };
}

/** The new speech operations of a configuration (038). `resolveCharacter` and `store` come from a Workspace. */
export function speechOperations(configuration: ProjectConfiguration, context: { resolveCharacter?: CharacterResolver;
  defaultStore?: () => SpeechCacheStorage; assertOpen?: (operation: string) => void } = {}) {
  const audioParameters = () => resolveModule(configuration, "audioProcessing")!.parameters;

  const stream = (request: SpeechStreamRequest & { characterId?: string }, operation = "speech.stream"): SpeechStream => {
    context.assertOpen?.(operation);
    if (!isRecord(request) || (typeof request.text !== "string" && !Array.isArray(request.text))) {
      throw new FrameworkError("VALIDATION", operation, "Expected { presetId | voiceId | voice, text, … }");
    }
    const extra = Object.keys(request).find((key) => !["text", "characterId", ...targetKeys, ...optionKeys].includes(key));
    if (extra) throw new FrameworkError("VALIDATION", operation, `"${extra}" is not a stream option`);
    const options = resolveOptions(operation, configuration, request as Record<string, unknown>, { priority: "normal", fallbackStore: context.defaultStore });
    let target: SpeechTarget;
    if (request.characterId !== undefined) {
      if (!context.resolveCharacter) throw new FrameworkError("VALIDATION", operation, "characterId needs a Workspace (workspace.speech.stream)");
      const resolved = context.resolveCharacter(request.characterId);
      if ("error" in resolved) throw resolved.error;
      target = resolved.target;
    } else target = targetOf(request);
    const supplied = suppliedSegments(operation, request.text);
    if (typeof request.text === "string" && request.text.length > 200_000) throw new FrameworkError("VALIDATION", operation, "Text is longer than 200000 characters");
    const pacing = effectivePacing(options.pacing, audioParameters());
    const settings = configuration.speech.resolve(target);
    const text = typeof request.text === "string" ? request.text : undefined;
    const engine = new Engine<SpeechSegment>({ operation, configuration, options, audio: true,
      prepare: async (signal) => {
        const units = await speechUnits(configuration, supplied ?? text!, { operation, mode: options.segmentation,
          maxCharacters: options.maxCharacters, minCharacters: options.minCharacters, serviceId: settings.serviceId, signal });
        return { ...(text !== undefined && { source: textSnapshot(text) }),
          results: plainUnits(units, target, pacing, text).map((unit) => ({ units: [{ ...unit, ...(request.characterId !== undefined && { characterId: request.characterId }) }] })) };
      },
      finalize: streamFinalize(true) });
    return withAssemble(engine, configuration);
  };

  const run = (items: readonly SpeechBatchItem[], value: Record<string, unknown>, operation: string, audio: boolean,
    priority: SpeechPriority): SpeechOperation<SpeechItemResult> => {
    context.assertOpen?.(operation);
    if (!Array.isArray(items) || items.length > 100_000) throw new FrameworkError("VALIDATION", operation, "Expected a list of at most 100000 items");
    if (!isRecord(value)) throw new FrameworkError("VALIDATION", operation, "Options must be an object");
    const extra = Object.keys(value).find((key) => !optionKeys.includes(key));
    if (extra) throw new FrameworkError("VALIDATION", operation, `"${extra}" is not an option of ${operation}`);
    const options = resolveOptions(operation, configuration, value, { priority, fallbackStore: context.defaultStore });
    if (!audio && !options.store) throw new FrameworkError("VALIDATION", operation, "Pre-generation needs a store (vox.speech.stores, or a Workspace's cache)");
    if (!audio && options.mode === "bypass") throw new FrameworkError("VALIDATION", operation, "Pre-generation fills the store; cache must be use or refresh");
    const pacing = effectivePacing(options.pacing, audioParameters());
    let engineSignal: AbortSignal = new AbortController().signal;
    const engine: Engine<SpeechItemResult> = new Engine<SpeechItemResult>({ operation, configuration, options, audio, verifyStore: !audio,
      prepare: async (signal) => {
        engineSignal = signal;
        const out: PlannedResult[] = [];
        for (const [index, item] of items.entries()) {
          if (signal.aborted) throw new FrameworkError("CANCELLED", operation, "Cancelled");
          const id = isRecord(item) && typeof item.id === "string" ? item.id : undefined;
          try {
            if (!isRecord(item) || (typeof item.text !== "string" && !Array.isArray(item.text))) throw new FrameworkError("VALIDATION", operation, `Item ${index}: expected { text, presetId | voiceId | voice | characterId }`);
            const unknown = Object.keys(item).find((key) => !["id", "text", "segmentation", "characterId", ...targetKeys].includes(key));
            if (unknown) throw new FrameworkError("VALIDATION", operation, `Item ${index}: "${unknown}" is not an item field`);
            if (item.id !== undefined && typeof item.id !== "string") throw new FrameworkError("VALIDATION", operation, `Item ${index}: id must be text`);
            let target: SpeechTarget;
            const characterId = (item as { characterId?: unknown }).characterId;
            if (characterId !== undefined) {
              if (!context.resolveCharacter) throw new FrameworkError("VALIDATION", operation, `Item ${index}: characterId needs a Workspace (workspace.speech.batch)`);
              const resolved = context.resolveCharacter(String(characterId));
              if ("error" in resolved) throw resolved.error;
              target = { ...resolved.target, ...((item as { delivery?: SpeechDelivery }).delivery && { delivery: (item as { delivery: SpeechDelivery }).delivery }) };
            } else target = targetOf(item);
            const settings = configuration.speech.resolve(target);
            const mode = item.segmentation !== undefined ? segmentationOptions(operation, { segmentation: item.segmentation }).mode! : options.segmentation;
            const supplied = suppliedSegments(operation, item.text);
            const text = typeof item.text === "string" ? item.text : undefined;
            const units = await speechUnits(configuration, supplied ?? text!, { operation, mode, maxCharacters: options.maxCharacters,
              minCharacters: options.minCharacters, serviceId: settings.serviceId, signal });
            out.push({ ...(id !== undefined && { id }), ...(typeof characterId === "string" && { characterId }), ...(text !== undefined && { source: textSnapshot(text) }),
              units: plainUnits(units, target, pacing, text) });
          } catch (cause) {
            if (cause instanceof FrameworkError && cause.code === "CANCELLED" && signal.aborted) throw cause;
            const error = cause instanceof FrameworkError ? cause : new FrameworkError("VALIDATION", operation, String(cause));
            out.push({ ...(id !== undefined && { id }), units: [], error });
          }
        }
        return { results: out };
      },
      finalize: itemFinalize(configuration, audio, () => engineSignal) });
    return engine;
  };

  return {
    stream,
    batch: (items: readonly SpeechBatchItem[], options: Record<string, unknown> = {}) => run(items, options, "speech.batch", true, "normal"),
    pregenerate: (items: readonly SpeechBatchItem[], options: Record<string, unknown> = {}) => run(items, options, "speech.pregenerate", false, "background"),
    identity: (request: SpeechTarget & { text: string; characterId?: string }): SpeechIdentity => {
      const operation = "speech.identity";
      context.assertOpen?.(operation);
      if (!isRecord(request) || typeof request.text !== "string" || !request.text.trim()) throw new FrameworkError("VALIDATION", operation, "Expected { presetId | voiceId | voice, text }");
      const target = characterTarget(operation, request);
      const identity = identityOf(configuration, target, request.text);
      return { key: identity.key, fingerprint: identity.fingerprint, text: identity.text, settings: identity.settings };
    },
    lookup: async (request: SpeechTarget & { text: string | readonly SuppliedSegment[]; characterId?: string; store?: SpeechStore;
      segmentation?: string; maxCharacters?: number; minCharacters?: number }): Promise<SpeechLookup> => {
      const operation = "speech.lookup";
      context.assertOpen?.(operation);
      if (!isRecord(request) || (typeof request.text !== "string" && !Array.isArray(request.text))) {
        throw new FrameworkError("VALIDATION", operation, "Expected { presetId | voiceId | voice, text, store?, segmentation? }");
      }
      const defaultStore = internalsOf(configuration).host.speech?.defaults.store;
      const storage = request.store !== undefined ? storageOf(operation, request.store) : context.defaultStore?.()
        ?? (defaultStore !== undefined ? storageOf(operation, defaultStore) : undefined);
      if (!storage) throw new FrameworkError("VALIDATION", operation, "lookup needs a store");
      const target = characterTarget(operation, request);
      const settings = configuration.speech.resolve(target);
      const reusable = !externalAuthentication(configuration, settings.serviceId);
      const segmentation = segmentationOptions(operation, request as Record<string, unknown>);
      const units = await speechUnits(configuration, suppliedSegments(operation, request.text) ?? request.text as string, { operation,
        mode: segmentation.mode ?? "sentence", maxCharacters: segmentation.maxCharacters, minCharacters: segmentation.minCharacters, serviceId: settings.serviceId });
      const out: SpeechLookup["units"] = [];
      for (const unit of units) {
        const { key } = identityOf(configuration, target, unit.text);
        out.push({ text: unit.text, key, cached: reusable && await storage.has(key), ...(unit.start !== undefined && { start: unit.start, end: unit.end! }) });
      }
      return { complete: out.every((unit) => unit.cached), units: out };
    },
  };

  function characterTarget(operation: string, request: Record<string, unknown>): SpeechTarget {
    if (request.characterId === undefined) return targetOf(request);
    if (!context.resolveCharacter) throw new FrameworkError("VALIDATION", operation, "characterId needs a Workspace");
    const resolved = context.resolveCharacter(String(request.characterId));
    if ("error" in resolved) throw resolved.error;
    return resolved.target;
  }
}

/**
 * A stream of explicitly planned units (a Script's segments with their own voices and pauses), with the source and plan
 * its mappings refer to and optional hooks (a Script run).
 */
export function plannedStream(configuration: ProjectConfiguration, operation: string, options: OperationOptions,
  prepare: (signal: AbortSignal) => Promise<{ units: PlannedUnit[]; source?: SpeechSourceSnapshot; plan?: SpeechPlan }>,
  hooks: Pick<EngineSetup<SpeechSegment>, "onSettled" | "finish"> = {}): SpeechStream {
  const engine = new Engine<SpeechSegment>({ operation, configuration, options, audio: true, ...hooks,
    prepare: async (signal) => {
      const prepared = await prepare(signal);
      return { ...(prepared.source && { source: prepared.source }), ...(prepared.plan && { plan: prepared.plan }),
        results: prepared.units.map((unit) => ({ units: [unit], ...(unit.characterId !== undefined && { characterId: unit.characterId }) })) };
    },
    finalize: streamFinalize(true) });
  return withAssemble(engine, configuration);
}

function withAssemble(engine: Engine<SpeechSegment>, configuration: ProjectConfiguration): SpeechStream {
  const stream = engine as Engine<SpeechSegment> & { assemble: SpeechStream["assemble"] };
  stream.assemble = async () => {
    const segments = await engine.collect();
    // Only a complete stream is assembled: a stopped stream may have delivered every segment it settled, yet not all.
    const summary = await engine.done;
    const missing = summary.results.find((result) => result.status !== "completed");
    if (missing || !segments.length || segments.length !== summary.total) {
      throw new FrameworkError("VALIDATION", "speech.assemble", missing ? `Segment ${missing.index} did not complete (${missing.status})` : "Nothing was generated");
    }
    const joined = await assemble(configuration, segments.map((segment) => ({ bytes: segment.bytes!, pauseAfterMs: segment.pause.ms })));
    return { bytes: joined.bytes, format: "wav", mimeType: "audio/wav", durationSeconds: joined.durationSeconds, sampleRate: joined.sampleRate,
      channels: joined.channels, segments: segments.length };
  };
  return stream;
}

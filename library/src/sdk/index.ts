import { FrameworkError, isRecord } from "../contracts/index.js";
import type { ArrangeOptions, ArrangeResult, AssembledAudio, AudioDecoderStrategy, AudioPart, ConfigurationFileInfo, ConfigurationMetadata, Engine, EngineOptions, OpenConfigurationOptions,
  Script, ScriptAssignment, ScriptChanges, ScriptInput, ScriptResult, SpeechPlan, StrategyFamilies, TextRange, TransientWorkspaceOptions,
  WorkspaceCreateOptions, WorkspaceInfo, WorkspaceOpenOptions, SpeechRuntimeOptions, SpeechRuntimeStats, SpeechStore } from "../contracts/index.js";
import { arrangeScript, assignRange, checkScript, clearRange, createScript, editSource, omitRange, restoreRange, sentenceRanges, setPause,
  updateScript } from "../core/script/document.js";
import { SpeechRuntime, checkSpeechDefaults, directoryStore, memoryStore } from "../core/index.js";
import { Workspace, audioContext, createAudioDecoder, createAudioOperations, createConfiguration, initializeEngine, inspectConfiguration,
  inspectWorkspace, loadConfiguration, migrateConfiguration, openConfiguration, saveAudio } from "../core/index.js";
import type { AudioDecoderOptions, ProjectConfiguration } from "../core/index.js";
import { defaultRegistrations, gatherEvidence } from "../providers/index.js";
import { builtInModules } from "../strategies/index.js";

export type { AudioDecoderOptions, ProjectConfiguration, Workspace };
export type { Director } from "../core/index.js";
export type { AudioInput, TransformOptions } from "../core/index.js";

export type VoxSpindleOptions = Omit<EngineOptions, "registrations"> & {
  implementations?: EngineOptions["registrations"];
  /** Typed replacements. `audioDecoder` defaults to native WAV plus optional FFmpeg (see `audio`). */
  behaviors?: Partial<StrategyFamilies>;
  /** Options of the default audio decoder (ignored when `behaviors.audioDecoder` is given). */
  audio?: AudioDecoderOptions;
  /**
   * (038) Hard limits on simultaneous TTS requests in this context: overall and per execution resource. Default: no
   * limits (every request runs at once, as before). (040) `defaults` sets option defaults for every stream, batch and
   * pre-generation. Change both later with `vox.speech.configure`.
   */
  speech?: SpeechRuntimeOptions;
};

/** A speech store created by the context; closed with it. */
export type OwnedSpeechStore = SpeechStore & { close(): Promise<void> };

/** The default audio decoder: native WAV, plus an FFmpeg executable when one is found (or given). */
export function createDefaultAudioDecoder(options: AudioDecoderOptions = {}): AudioDecoderStrategy {
  return createAudioDecoder(options);
}

export interface VoxSpindle {
  /**
   * Registered implementations (`list`, `info`) and provider detection for an endpoint (`detect`, read-only). Services
   * are defined, tested and used through a configuration (`configuration.services`).
   */
  readonly services: Engine["providers"];
  readonly behaviors: Readonly<Partial<StrategyFamilies> & Pick<StrategyFamilies, "audioDecoder">>;
  /** Registered module implementations (built-in and injected through `implementations.modules`). */
  readonly modules: Engine["modules"];
  /** Project configuration authoring: create in memory, open a file, or load a parsed document. */
  readonly configurations: {
    create(init?: Partial<ConfigurationMetadata>): ProjectConfiguration;
    /** Opens a `.vox` container or an M2 JSON file (migrated in memory). Protected files need `password`. */
    open(path: string, options?: OpenConfigurationOptions): Promise<ProjectConfiguration>;
    load(document: unknown): ProjectConfiguration;
    /** Format, versions, metadata and counts of a file, without a password and without opening it. */
    inspect(path: string): Promise<ConfigurationFileInfo>;
    /** Write a version 2 container copy of `source` at `target`. The source is never modified. */
    migrate(source: string, target: string, options?: { overwrite?: boolean; password?: string }):
      Promise<{ path: string; migratedFrom: number }>;
  };
  /**
   * Workspaces (M5): caller-selected directories with characters, voice assignments and saved generations, opened with
   * an explicitly supplied configuration (read, never modified). `close()` of the context closes open workspaces.
   */
  readonly workspaces: {
    /** Create a workspace in `directory` (made if its parent exists). `CONFLICT` if it already holds one. */
    create(directory: string, options: WorkspaceCreateOptions<ProjectConfiguration>): Promise<Workspace>;
    /** Open an existing workspace with the supplied configuration. Never writes. */
    open(directory: string, options: WorkspaceOpenOptions<ProjectConfiguration>): Promise<Workspace>;
    /** Metadata, recorded configuration and counts of a workspace, without opening it. */
    inspect(directory: string): Promise<WorkspaceInfo>;
    /**
     * (M7) A transient workspace: Characters, Casting, Director Context, Director and Script execution in memory. No
     * folder is created; everything is released on close. Persist with `workspace.import(transient, …)`.
     */
    transient(options?: TransientWorkspaceOptions<ProjectConfiguration>): Workspace;
  };
  /**
   * (M7) Script documents: plain JSON values composed deterministically, without a configuration, workspace or LLM.
   * Every operation validates its input and returns a new Script (and the annotations it changed); nothing is stored.
   * Offsets are half-open UTF-16 indices `[start, end)` into the exact source text (JavaScript string indices).
   */
  readonly scripts: {
    /** A new Script from text (may be empty), with an optional default narration target `{ presetId }` or `{ voiceId }`. */
    create(input: ScriptInput): Script;
    /** Validate a Script value (for example read from a file or received over IPC) and return a normalized copy. */
    load(value: unknown): Script;
    /** Change the name, default narration target or pacing. */
    update(script: Script, changes: ScriptChanges): Script;
    /** Assign a target, a Character and/or delivery to any range; replaces only the overlapped parts of existing ranges. */
    assign(script: Script, range: TextRange, assignment: ScriptAssignment): ScriptResult;
    /** Restore default narration in a range. */
    clear(script: Script, range: TextRange): ScriptResult;
    /** Mark a range as not spoken (explicit, reversible); the text is kept. */
    omit(script: Script, range: TextRange, options?: { origin?: "manual" | "director" }): ScriptResult;
    /** Speak an omitted range again. */
    restore(script: Script, range: TextRange): ScriptResult;
    /** Set (`ms`) or remove (`null`) the explicit pause at a boundary offset. */
    pause(script: Script, at: number, ms: number | null): Script;
    /** Replace source text; annotations are shifted, resized, trimmed or removed and every affected one is reported. */
    edit(script: Script, edit: { start: number; end: number; text: string }): ScriptResult;
    /** Sentence ranges from the platform segmenter (`Intl.Segmenter`), whitespace excluded. An interaction aid only. */
    sentences(text: string, locale?: string): TextRange[];
    /**
     * Apply a Director plan of the Script's exact text (`workspace.director.plan({ text: script.source.text })`): Character
     * ranges, delivery and authorized omissions with origin `director`. Earlier Director work is replaced; manual ranges
     * and omissions are preserved unless `replaceManual`. Segments of proposed Characters are skipped until the plan is
     * applied. The analysis is not repeated: execute and regenerate the arranged Script without an LLM.
     */
    arrange(script: Script, plan: SpeechPlan, options?: ArrangeOptions): ArrangeResult;
  };
  /** Audio files: saving generated or prepared audio, and (M4) inspection, decoding and preparation. */
  readonly audio: ReturnType<typeof createAudioOperations> & {
    /** Write audio bytes (generated speech or prepared audio) to a file. Refuses to replace an existing file unless `overwrite` is set. */
    save(audio: { bytes: Uint8Array }, path: string, options?: { overwrite?: boolean }): Promise<{ path: string; bytes: number }>;
    /**
     * (M6) Join audio parts in order into one PCM16 WAV with optional pauses, at the highest sample rate and channel
     * count among the parts (nothing is downsampled; parts that already match are not resampled). Independent of
     * any configuration, workspace or Director.
     */
    concatenate(parts: AudioPart[], options?: { silenceMs?: number; signal?: AbortSignal }): Promise<AssembledAudio>;
  };
  /**
   * (038) The context's speech runtime: one scheduler for every TTS request of this context (direct, character, long,
   * Director, Script, stream, batch and pre-generation), shared requests in flight, statistics and speech stores.
   */
  readonly speech: {
    /** What the runtime is doing now and has done: running and waiting requests, resources, cache hits, shared requests. */
    stats(): SpeechRuntimeStats;
    /**
     * Replace the limits and operation defaults (`createVoxSpindle({ speech })`). Running requests continue; operations
     * already started keep the options they started with.
     */
    configure(options: SpeechRuntimeOptions): void;
    readonly stores: {
      /** A bounded store in memory (default 64 MiB, 1000 entries), released on close. */
      memory(bounds?: { maxBytes?: number; maxEntries?: number }): OwnedSpeechStore;
      /**
       * A bounded store in a folder you choose (created if its parent exists; default 512 MiB, 4000 entries). It keeps
       * the same files as a Workspace's `cache/speech/` folder and survives closing and reopening.
       */
      open(directory: string, bounds?: { maxBytes?: number; maxEntries?: number }): Promise<OwnedSpeechStore>;
    };
  };
  readonly close: Engine["close"];
}

/** Create an independent Library context. Service tests and calls are explicit. */
export async function createVoxSpindle(options: VoxSpindleOptions = {}): Promise<VoxSpindle> {
  if (!isRecord(options) || (options.behaviors !== undefined && !isRecord(options.behaviors)) ||
      Object.keys(options.behaviors ?? {}).some((key) => !["technicalSegmentation", "audioDecoder"].includes(key)) ||
      (options.audio !== undefined && (!isRecord(options.audio) ||
        (options.audio.ffmpeg !== undefined && options.audio.ffmpeg !== false && typeof options.audio.ffmpeg !== "string")))) {
    throw new FrameworkError("VALIDATION", "library.create", "Invalid Library options");
  }
  const retired = Object.keys(options).find((key) => !["implementations", "behaviors", "audio", "secretResolver", "resources", "speech"].includes(key));
  if (retired) {
    throw new FrameworkError("VALIDATION", "library.create", `"${retired}" is not a Library option` +
      (retired === "instances" || retired === "workspaceRoot" ? " (retired in M7: define services in a configuration, and give " +
        "workspace folders to workspaces.create or open)" : ""));
  }
  const { implementations, behaviors = {}, audio: audioOptions, speech: speechOptions, ...configuration } = options;
  // Validated before anything is started: invalid limits fail the context's creation.
  const speech = new SpeechRuntime(speechOptions, checkSpeechDefaults);
  const { technicalSegmentation, audioDecoder } = behaviors;
  if ((technicalSegmentation !== undefined && typeof technicalSegmentation?.split !== "function") ||
      (audioDecoder !== undefined && (typeof audioDecoder?.decode !== "function" || typeof audioDecoder?.inspect !== "function" ||
        typeof audioDecoder?.status !== "function"))) {
    throw new FrameworkError("VALIDATION", "library.create", "Invalid behavior implementation");
  }
  const selected = Object.freeze({
    ...(technicalSegmentation && {
      technicalSegmentation: Object.freeze({ split: technicalSegmentation.split.bind(technicalSegmentation) }),
    }),
    audioDecoder: audioDecoder ? Object.freeze({ status: audioDecoder.status.bind(audioDecoder),
      inspect: audioDecoder.inspect.bind(audioDecoder), decode: audioDecoder.decode.bind(audioDecoder) })
      : createAudioDecoder(audioOptions ?? {}),
  });
  const context = await initializeEngine({ ...configuration, registrations: implementations },
    { ...defaultRegistrations(), modules: builtInModules }, gatherEvidence);
  // What configurations use from this context: the Engine plus the selected decoder and splitter (M6 module runtime).
  const host = Object.freeze({
    get phase() { return context.phase; },
    registration: context.registration.bind(context) as typeof context.registration,
    openTransient: context.openTransient.bind(context) as typeof context.openTransient,
    detectService: context.detectService.bind(context) as typeof context.detectService,
    modules: context.modules,
    speech,
    runtime: Object.freeze({ audioDecoder: () => selected.audioDecoder,
      ...(selected.technicalSegmentation && { splitter: selected.technicalSegmentation }) }),
  });
  const concatenation = builtInModules.find((item) => item.implementationId === "wav-concatenation")!;
  const workspaces = new Set<Workspace>();
  const stores = new Set<() => Promise<void>>();
  let closing: ReturnType<Engine["close"]> | undefined;
  const workspaceHost = { ready: () => context.phase === "ready" };
  const track = (workspace: Workspace) => {
    workspaces.add(workspace);
    const close = workspace.close.bind(workspace);
    Object.defineProperty(workspace, "close", { value: async () => { workspaces.delete(workspace); await close(); } });
    return workspace;
  };
  const ready = (operation: string) => {
    if (context.phase !== "ready") throw new FrameworkError("CLOSED", operation, "The Library context is closed");
  };
  return Object.freeze({
    services: context.providers,
    behaviors: selected,
    modules: context.modules,
    configurations: Object.freeze({
      create: (init?: Partial<ConfigurationMetadata>) => {
        if (context.phase !== "ready") throw new FrameworkError("CLOSED", "configuration.create", "The Library context is closed");
        return createConfiguration(host, init);
      },
      open: (path: string, options?: OpenConfigurationOptions) => openConfiguration(host, path, options),
      load: (document: unknown) => {
        if (context.phase !== "ready") throw new FrameworkError("CLOSED", "configuration.load", "The Library context is closed");
        return loadConfiguration(host, document);
      },
      inspect: (path: string) => inspectConfiguration(path),
      migrate: (source: string, target: string, options?: { overwrite?: boolean; password?: string }) =>
        migrateConfiguration(host, source, target, options),
    }),
    workspaces: Object.freeze({
      create: async (directory: string, options: WorkspaceCreateOptions<ProjectConfiguration>) => {
        ready("workspaces.create");
        return track(await Workspace.create(directory, options, workspaceHost));
      },
      open: async (directory: string, options: WorkspaceOpenOptions<ProjectConfiguration>) => {
        ready("workspaces.open");
        return track(await Workspace.open(directory, options, workspaceHost));
      },
      inspect: (directory: string) => inspectWorkspace(directory),
      transient: (options: TransientWorkspaceOptions<ProjectConfiguration> = {}) => {
        ready("workspaces.transient");
        return track(Workspace.transient(options, workspaceHost));
      },
    }),
    scripts: Object.freeze({
      create: (input: ScriptInput) => createScript(input),
      load: (value: unknown) => checkScript(value, "scripts.load"),
      update: (script: Script, changes: ScriptChanges) => updateScript(script, changes),
      assign: (script: Script, range: TextRange, assignment: ScriptAssignment) => assignRange(script, range, assignment),
      clear: (script: Script, range: TextRange) => clearRange(script, range),
      omit: (script: Script, range: TextRange, options?: { origin?: "manual" | "director" }) => omitRange(script, range, options),
      restore: (script: Script, range: TextRange) => restoreRange(script, range),
      pause: (script: Script, at: number, ms: number | null) => setPause(script, at, ms),
      edit: (script: Script, edit: { start: number; end: number; text: string }) => editSource(script, edit),
      sentences: (text: string, locale?: string) => sentenceRanges(text, locale),
      arrange: (script: Script, plan: SpeechPlan, options?: ArrangeOptions) => arrangeScript(script, plan, options),
    }),
    audio: Object.freeze({ save: saveAudio, ...createAudioOperations(() => selected.audioDecoder),
      concatenate: async (parts: AudioPart[], options: { silenceMs?: number; signal?: AbortSignal } = {}): Promise<AssembledAudio> => {
        const operation = "audio.concatenate";
        ready(operation);
        if (!Array.isArray(parts) || !parts.length || parts.length > 10_000 || parts.some((part) => !isRecord(part) ||
            !(part.bytes instanceof Uint8Array) || !part.bytes.length ||
            (part.pauseAfterMs !== undefined && (typeof part.pauseAfterMs !== "number" || !(part.pauseAfterMs >= 0))))) {
          throw new FrameworkError("VALIDATION", operation, "Expected a list of { bytes, pauseAfterMs? } parts");
        }
        if (!isRecord(options) || (options.silenceMs !== undefined && (typeof options.silenceMs !== "number" || !(options.silenceMs >= 0) ||
            options.silenceMs > 10_000))) {
          throw new FrameworkError("VALIDATION", operation, "silenceMs must be between 0 and 10000");
        }
        const run = concatenation.run as (input: { parts: AudioPart[] }, context: ReturnType<typeof audioContext>) => Promise<AssembledAudio>;
        return run({ parts }, audioContext(selected.audioDecoder, options.silenceMs !== undefined ? { silenceMs: options.silenceMs } : {},
          options.signal));
      } }),
    speech: Object.freeze({
      stats: () => speech.stats(),
      configure: (limits: SpeechRuntimeOptions) => { ready("speech.configure"); speech.configure(limits); },
      stores: Object.freeze({
        memory: (bounds?: { maxBytes?: number; maxEntries?: number }): OwnedSpeechStore => {
          ready("speech.stores.memory");
          return memoryStore(bounds, () => context.phase === "ready", (close) => { stores.add(close); return () => stores.delete(close); });
        },
        open: async (directory: string, bounds?: { maxBytes?: number; maxEntries?: number }): Promise<OwnedSpeechStore> => {
          ready("speech.stores.open");
          return directoryStore(directory, bounds, () => context.phase === "ready", (close) => { stores.add(close); return () => stores.delete(close); });
        },
      }),
    }),
    // Closing starts at once (later calls are refused) and every call shares one result; open workspaces close too.
    close: () => closing ??= (() => {
      speech.close();
      for (const close of [...stores]) void close();
      const pending = [...workspaces].map((workspace) => workspace.close().catch(() => {}));
      const result = context.close();
      return Promise.all(pending).then(() => result);
    })(),
  });
}

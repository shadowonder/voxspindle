// A Director run built from a Script stream (040), so audio generated and heard incrementally can be replayed,
// assembled, exported, saved and resumed without being generated again. No second persistence system: it is an
// ordinary `DirectorRun` (one run segment per Speech Plan segment, the stream's units as its chunks), finished by the
// same code as `execute` and written by the Workspace's own run storage. A run segment is complete only when all its
// units completed; a failed or cancelled unit leaves its segment failed or cancelled, never partially voiced.
import { FrameworkError } from "../../contracts/index.js";
import type { DirectorRun, RunSegment, ScriptPacing, SpeechPlan, SpeechSegment } from "../../contracts/index.js";
import { wavInfo, wavLayout } from "../audio/wav.js";
import type { ProjectConfiguration } from "../configuration/project.js";
import { completeRun, newRun } from "../director/director.js";
import { resolveModule } from "../director/modules.js";
import type { RunStorage } from "../director/store.js";
import { assemble } from "../director/synthesis.js";

const now = () => new Date().toISOString();
interface JoinedAudio { bytes: Uint8Array; format: string; mimeType: string; durationSeconds: number; sampleRate: number; channels: number }

export class StreamRun {
  readonly run: DirectorRun;
  /** Resolves with the finished run; rejects with the stream's preparation error. */
  readonly result: Promise<DirectorRun>;
  readonly #configuration: ProjectConfiguration;
  readonly #storage: RunStorage;
  readonly #checked: SpeechPlan;
  readonly #pacing: Required<ScriptPacing>;
  readonly #save: boolean;
  readonly #segments = new Map<string, RunSegment>();
  /** Spoken segments still waiting for units: how many they have and the settled ones so far. */
  readonly #pending = new Map<string, { total: number; parts: SpeechSegment[] }>();
  #chain: Promise<void> = Promise.resolve();
  #writing: Promise<void> | undefined;
  #dirty = false;
  #resolve!: (run: DirectorRun) => void;
  #reject!: (error: FrameworkError) => void;

  constructor(configuration: ProjectConfiguration, storage: RunStorage, plan: SpeechPlan, checked: SpeechPlan, pacing: Required<ScriptPacing>,
    options: { save: boolean; name?: string | undefined }) {
    this.#configuration = configuration;
    this.#storage = storage;
    this.#checked = checked;
    this.#pacing = pacing;
    this.#save = options.save;
    this.run = newRun(configuration, plan, options.name);
    this.run.status = "running";
    for (const segment of this.run.segments) this.#segments.set(segment.id, segment);
    this.result = new Promise<DirectorRun>((resolve, reject) => { this.#resolve = resolve; this.#reject = reject; });
    this.result.catch(() => { /* the stream reports the same error */ });
  }

  /** A spoken segment of this stream and its number of units (from the stream's own preparation). */
  expect(segmentId: string, units: number): void {
    if (this.#segments.has(segmentId) && units > 0) this.#pending.set(segmentId, { total: units, parts: [] });
  }

  /** Write the run's first record before anything is generated (saved runs). */
  async start(): Promise<void> {
    if (!this.#save) return;
    this.run.saved = true;
    await this.#storage.write(this.run);
  }

  /**
   * A settled stream unit; its value still carries its audio. When it completes a run segment, the returned promise
   * settles once that segment's audio is assembled (and written): the stream waits for it before delivering the unit,
   * so a fast source (stored audio) cannot outrun the disk and accumulate audio in memory.
   */
  settled(segment: SpeechSegment): Promise<void> | undefined {
    const id = segment.segmentId;
    const entry = id !== undefined ? this.#pending.get(id) : undefined;
    if (!entry) return undefined;
    entry.parts.push(segment);
    if (entry.parts.length < entry.total) return undefined;
    this.#pending.delete(id!);
    this.#chain = this.#chain.then(() => this.#complete(id!, entry.parts)).catch((cause) => {
      this.run.diagnostics.push(`${id}: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
    return this.#chain;
  }

  async #complete(id: string, parts: SpeechSegment[]): Promise<void> {
    parts.sort((a, b) => a.unit - b.unit);
    const state = this.#segments.get(id)!;
    state.attempts++;
    const failed = parts.find((part) => part.status === "failed");
    if (failed) {
      state.status = "failed";
      state.error = { code: failed.error?.code ?? "PROVIDER", message: failed.error?.message ?? "failed", stage: "speech" };
    } else if (parts.some((part) => part.status !== "completed" || !part.bytes)) {
      state.status = "cancelled";
    } else {
      let audio: JoinedAudio;
      try { audio = await this.#join(parts); } catch (cause) {
        const error = cause instanceof FrameworkError ? cause : new FrameworkError("PROVIDER", "director.audioProcessing", String(cause));
        state.status = "failed";
        state.error = { code: error.code, message: error.message, stage: "audioProcessing" };
        this.#persistSoon();
        return;
      }
      state.chunks = parts.map((part) => ({ text: part.text, start: part.start ?? 0, end: part.end ?? part.text.length, cached: part.source === "cache",
        key: part.key, elapsedMs: part.generationMs ?? 0, ...(part.durationSeconds !== undefined && { durationSeconds: part.durationSeconds }) }));
      if (parts[0]!.settings) state.settings = structuredClone(parts[0]!.settings);
      const record = { format: audio.format, mimeType: audio.mimeType, size: audio.bytes.length, durationSeconds: audio.durationSeconds,
        sampleRate: audio.sampleRate, channels: audio.channels, bytes: audio.bytes };
      if (this.#save) {
        try {
          // A saved run keeps its audio on disk only, so a long Script never accumulates in memory.
          const path = await this.#storage.writeAudio(this.run.id, id, audio.bytes, audio.format);
          state.audio = { ...record, path };
          delete state.audio.bytes;
        } catch (cause) {
          state.status = "failed";
          state.error = { code: cause instanceof FrameworkError ? cause.code : "IO",
            message: cause instanceof Error ? cause.message : String(cause), stage: "persistence" };
          this.#persistSoon();
          return;
        }
      } else {
        state.audio = record;
      }
      state.status = "completed";
      delete state.error;
      state.completedAt = now();
    }
    this.#persistSoon();
  }

  /** One audio for a run segment: the unit unchanged when it is the only one, else its units with the stream's pauses. */
  async #join(parts: SpeechSegment[]): Promise<JoinedAudio> {
    const only = parts.length === 1 ? parts[0]! : undefined;
    const layout = only?.format === "wav" ? wavLayout(only.bytes!) : undefined;
    if (only && layout?.supported && layout.frames) {
      const info = wavInfo(only.bytes!, layout);
      return { bytes: only.bytes!, format: "wav", mimeType: "audio/wav", durationSeconds: info.durationSeconds!, sampleRate: info.sampleRate!,
        channels: info.channels! };
    }
    const joined = await assemble(this.#configuration, parts.map((part, index) => ({ bytes: part.bytes!,
      pauseAfterMs: index === parts.length - 1 ? 0 : part.pause.ms })), undefined, resolveModule(this.#configuration, "audioProcessing")!);
    return { bytes: joined.bytes, format: joined.format, mimeType: joined.mimeType, durationSeconds: joined.durationSeconds,
      sampleRate: joined.sampleRate, channels: joined.channels };
  }

  async #persist(): Promise<void> {
    this.run.updatedAt = now();
    if (!this.#save) return;
    this.run.saved = true;
    await this.#storage.write(this.run).catch((cause) => {
      this.run.saved = false;
      this.run.diagnostics.push(`Saving the run failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
  }
  /**
   * Record progress without holding the stream: at most one record write runs and one more is pending, however many
   * segments complete meanwhile (the record is the whole run, so writing it per segment would grow quadratically).
   */
  #persistSoon(): void {
    this.run.updatedAt = now();
    if (!this.#save) return;
    if (this.#writing) { this.#dirty = true; return; }
    this.#writing = (async () => {
      do { this.#dirty = false; await this.#persist(); } while (this.#dirty);
    })().finally(() => { this.#writing = undefined; });
  }

  /** The stream finished: segments it did not complete are cancelled, the output is assembled when everything completed. */
  async finish(outcome: { error?: FrameworkError | undefined; aborted: boolean }): Promise<void> {
    await this.#chain;
    while (this.#writing) await this.#writing;
    if (outcome.error) {
      this.#reject(outcome.error);
      return;
    }
    for (const id of this.#pending.keys()) {
      const state = this.#segments.get(id)!;
      state.status = "cancelled";
    }
    this.#pending.clear();
    try {
      await completeRun(this.#configuration, this.run, this.#checked, this.#pacing, { storage: this.#storage, save: this.#save,
        ...(outcome.aborted && { signal: AbortSignal.abort() }) });
    } catch (cause) {
      this.run.diagnostics.push(`Finishing the run failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      if (this.run.status === "running") this.run.status = this.run.segments.some((segment) => segment.status === "completed") ? "partial" : "failed";
    }
    await this.#persist();
    this.#resolve(this.run);
  }
}

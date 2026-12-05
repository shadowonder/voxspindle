// Workspace runtime storage added by M6: saved Director runs (`runs/<id>/`) and the speech cache (`cache/speech/`).
// Both live beside `workspace.json` (whose version and content are unchanged) so long runs never grow the state file.
// VoxSpindle owns only files it names here; anything else in those folders is never read, changed or deleted.
import { lstat, mkdir, readdir, rmdir, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { FrameworkError, isRecord } from "../../contracts/index.js";
import type { AudioOutput, CacheStats, DirectorRun, EffectiveSpeechSettings, RunSummary } from "../../contracts/index.js";
import { wavInfo, wavLayout } from "../audio/wav.js";
import { digestOf, readBounded, writeAtomic } from "../storage/file.js";
import { sha256 } from "./voices.js";

const isErrno = (cause: unknown, code: string) => cause instanceof Error && "code" in cause && cause.code === code;
export const runPattern = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$/;
const keyPattern = /^[0-9a-f]{64}$/;
const maxRunBytes = 32 * 1024 * 1024;
const maxAudioBytes = 512 * 1024 * 1024;
export const defaultCacheBounds = Object.freeze({ maxBytes: 512 * 1024 * 1024, maxEntries: 4000 });

/** Make an owned folder (never through a symbolic link). */
export async function folder(operation: string, path: string, create: boolean): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new FrameworkError("VALIDATION", operation, `${path.split("/").slice(-2).join("/")} must be a folder`);
    return true;
  } catch (cause) {
    if (cause instanceof FrameworkError) throw cause;
    if (!isErrno(cause, "ENOENT")) throw new FrameworkError("IO", operation, "Cannot access a workspace folder", { cause });
    if (!create) return false;
    try { await mkdir(path); } catch (inner) {
      if (!isErrno(inner, "EEXIST")) throw new FrameworkError("IO", operation, "Cannot create a workspace folder", { cause: inner });
    }
    return true;
  }
}

/** Strip in-memory audio bytes: what `run.json` stores. */
export function runRecord(run: DirectorRun): DirectorRun {
  const strip = <T extends AudioOutput | undefined>(audio: T): T => {
    if (!audio) return audio;
    const { bytes: _bytes, ...rest } = audio;
    return rest as T;
  };
  return { ...run, segments: run.segments.map((segment) => ({ ...segment, ...(segment.audio && { audio: strip(segment.audio) }) })),
    ...(run.output && { output: strip(run.output) }) };
}

const closedError = (operation: string) => new FrameworkError("CLOSED", operation, "This workspace was closed");

export class RunStore {
  readonly #root: string;
  readonly #digests = new Map<string, string>();
  readonly #open: () => boolean;
  #queue: Promise<unknown> = Promise.resolve();
  constructor(directory: string, open: () => boolean = () => true) { this.#root = join(directory, "runs"); this.#open = open; }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const guarded = () => this.#open() ? task() : Promise.reject(closedError("workspace.runs"));
    const run = this.#queue.then(guarded, guarded);
    this.#queue = run.catch(() => {});
    return run;
  }
  #dir(id: string) {
    if (!runPattern.test(id)) throw new FrameworkError("VALIDATION", "workspace.runs", `"${id}" is not a run ID`);
    return join(this.#root, id);
  }

  /** Write one audio file of a run (`<name>.<ext>`), replacing an earlier version; returns its workspace-relative path. */
  writeAudio(id: string, name: string, bytes: Uint8Array, format: string): Promise<string> {
    return this.#serial(async () => {
      const operation = "workspace.runs.save";
      await folder(operation, this.#root, true);
      await folder(operation, this.#dir(id), true);
      const extension = /^[a-z0-9]{1,8}$/.test(format) ? format : "bin";
      const file = `${name}.${extension}`;
      if (!/^[A-Za-z0-9_.-]{1,80}\.[a-z0-9]{1,8}$/.test(file)) throw new FrameworkError("VALIDATION", operation, "Invalid audio file name");
      await writeAtomic(operation, join(this.#dir(id), file), bytes, undefined, maxAudioBytes);
      return `runs/${id}/${file}`;
    });
  }

  /** Atomically write `run.json` (stale-checked against this object's last write). */
  write(run: DirectorRun): Promise<void> {
    return this.#serial(async () => {
      const operation = "workspace.runs.save";
      await folder(operation, this.#root, true);
      await folder(operation, this.#dir(run.id), true);
      const bytes = new TextEncoder().encode(`${JSON.stringify(runRecord(run), null, 2)}\n`);
      if (bytes.length > maxRunBytes) throw new FrameworkError("VALIDATION", operation, "The run record would exceed 32 MiB");
      const path = join(this.#dir(run.id), "run.json");
      try { await writeAtomic(operation, path, bytes, this.#digests.get(run.id) ?? "absent", maxRunBytes); } catch (cause) {
        if (cause instanceof FrameworkError && cause.code === "CONFLICT") {
          throw new FrameworkError("CONFLICT", operation, `Run ${run.id} was changed by another program or workspace object; read it again`, { cause });
        }
        throw cause;
      }
      this.#digests.set(run.id, digestOf(bytes));
    });
  }

  async read(id: string): Promise<DirectorRun> {
    const operation = "workspace.runs.get";
    const path = join(this.#dir(id), "run.json");
    const info = await lstat(path).catch(() => undefined);
    if (!info) throw new FrameworkError("VALIDATION", operation, `Run "${id}" does not exist`);
    if (info.isSymbolicLink() || !info.isFile()) throw new FrameworkError("VALIDATION", operation, `Run "${id}" has no regular run.json`);
    const bytes = await readBounded(operation, path, maxRunBytes);
    if (!bytes) throw new FrameworkError("VALIDATION", operation, `Run "${id}" does not exist`);
    let value: unknown;
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch (cause) {
      throw new FrameworkError("VALIDATION", operation, `Run "${id}" is damaged: run.json is not valid JSON. It was left unchanged.`, { cause });
    }
    const problem = runProblem(value, id);
    if (problem) throw new FrameworkError("VALIDATION", operation, `Run "${id}" is damaged: ${problem}. It was left unchanged.`);
    this.#digests.set(id, digestOf(bytes));
    return value as DirectorRun;
  }

  async list(): Promise<RunSummary[]> {
    if (!(await folder("workspace.runs.list", this.#root, false))) return [];
    const out: RunSummary[] = [];
    for (const name of (await readdir(this.#root)).filter((item) => runPattern.test(item)).sort().reverse()) {
      try {
        const run = await this.read(name);
        const completed = run.segments.filter((segment) => segment.status === "completed").length;
        out.push({ id: run.id, name: run.name, createdAt: run.createdAt, updatedAt: run.updatedAt, status: run.status,
          segments: run.segments.length, completed, ...(run.output?.durationSeconds !== undefined && { durationSeconds: run.output.durationSeconds }),
          text: run.plan.source.text.slice(0, 160), ...(run.plan.script && { script: { ...run.plan.script } }) });
      } catch (cause) {
        out.push({ id: name, name, createdAt: "", updatedAt: "", status: "failed", segments: 0, completed: 0, text: "",
          problem: cause instanceof Error ? cause.message : "unreadable" });
      }
    }
    return out;
  }

  /** Bytes of a saved run's audio file (a segment or the assembled output). */
  async audio(run: DirectorRun, path: string): Promise<Uint8Array> {
    const operation = "workspace.runs.audio";
    if (!new RegExp(`^runs/${run.id}/[A-Za-z0-9_.-]{1,80}\\.[a-z0-9]{1,8}$`).test(path)) {
      throw new FrameworkError("VALIDATION", operation, `Run "${run.id}" names an invalid audio path`);
    }
    const file = join(this.#dir(run.id), path.split("/").at(-1)!);
    const info = await lstat(file).catch(() => undefined);
    if (info?.isSymbolicLink()) throw new FrameworkError("VALIDATION", operation, "Run audio must be a regular file");
    const bytes = await readBounded(operation, file, maxAudioBytes);
    if (!bytes) throw new FrameworkError("VALIDATION", operation, `The audio file ${path} of run "${run.id}" is missing`);
    return bytes;
  }
  absolute(run: DirectorRun, path: string): string { return join(this.#dir(run.id), path.split("/").at(-1)!); }

  /** Remove a run: its run.json and the audio files it names, then its folder if nothing else is left. */
  delete(run: DirectorRun): Promise<void> {
    return this.#serial(async () => {
      const dir = this.#dir(run.id);
      const files = [...run.segments.map((segment) => segment.audio?.path), run.output?.path].filter((path): path is string => !!path)
        .map((path) => path.split("/").at(-1)!);
      for (const file of [...new Set(files)]) {
        const info = await lstat(join(dir, file)).catch(() => undefined);
        if (info?.isFile()) await unlink(join(dir, file)).catch(() => {});
      }
      await unlink(join(dir, "run.json")).catch(() => {});
      await rmdir(dir).catch(() => {});
      this.#digests.delete(run.id);
    });
  }
}

function runProblem(value: unknown, id: string): string | undefined {
  if (!isRecord(value)) return "it is not an object";
  if (value.format !== "voxspindle.director-run") return "it is not a VoxSpindle run";
  if (value.version !== 1) return `run version ${String(value.version)} is not supported`;
  if (value.id !== id) return "its ID does not match its folder";
  if (!isRecord(value.plan) || !isRecord(value.plan.source) || typeof value.plan.source.text !== "string" || !Array.isArray(value.plan.segments)) {
    return "it has no plan";
  }
  if (!Array.isArray(value.segments) || value.segments.some((segment) => !isRecord(segment) || typeof segment.id !== "string" ||
      !["pending", "completed", "failed", "cancelled"].includes(String(segment.status)))) return "its segments are invalid";
  const paths = [...value.segments.map((segment) => (segment as { audio?: { path?: unknown } }).audio?.path),
    isRecord(value.output) ? value.output.path : undefined].filter((path) => path !== undefined);
  if (paths.some((path) => typeof path !== "string" || !path.startsWith(`runs/${id}/`) || path.includes(".."))) return "it names an invalid audio path";
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Speech cache
// ---------------------------------------------------------------------------------------------

export interface CacheEntry {
  bytes: Uint8Array;
  format: string;
  mimeType: string;
  durationSeconds?: number;
  sampleRate?: number;
  channels?: number;
  settings: EffectiveSpeechSettings;
}

export class SpeechCache {
  readonly #root: string;
  #bounds: { maxBytes: number; maxEntries: number };
  #queue: Promise<unknown> = Promise.resolve();
  /** Problems found while reading entries (reported by `stats`). */
  readonly problems: string[] = [];
  readonly #open: () => boolean;
  constructor(directory: string, bounds: { maxBytes?: number; maxEntries?: number } = {}, open: () => boolean = () => true) {
    this.#root = join(directory, "cache", "speech");
    this.#bounds = { ...defaultCacheBounds, ...bounds };
    this.#open = open;
  }
  get bounds() { return { ...this.#bounds }; }
  #serial<T>(task: () => Promise<T>): Promise<T> {
    const guarded = () => this.#open() ? task() : Promise.reject(closedError("workspace.cache"));
    const run = this.#queue.then(guarded, guarded);
    this.#queue = run.catch(() => {});
    return run;
  }

  /** A valid cached result, or undefined. A damaged or incomplete entry is removed (it is VoxSpindle's own file). */
  get(key: string): Promise<CacheEntry | undefined> {
    return this.#serial(async () => {
      if (!keyPattern.test(key) || !(await folder("workspace.cache", this.#root, false))) return undefined;
      const metaPath = join(this.#root, `${key}.json`);
      const metaBytes = await readBounded("workspace.cache", metaPath, 1024 * 1024).catch(() => undefined);
      if (!metaBytes) return undefined;
      let meta: Record<string, unknown> | undefined;
      try { const parsed = JSON.parse(new TextDecoder().decode(metaBytes)); meta = isRecord(parsed) ? parsed : undefined; } catch { /* damaged */ }
      const format = typeof meta?.format === "string" && /^[a-z0-9]{1,8}$/.test(meta.format) ? meta.format : undefined;
      const audioPath = format && join(this.#root, `${key}.${format}`);
      const bytes = audioPath ? await readBounded("workspace.cache", audioPath, maxAudioBytes).catch(() => undefined) : undefined;
      let problem: string | undefined;
      if (!meta || meta.key !== key || meta.kind !== "voxspindle.speech-cache" || !format || !isRecord(meta.settings)) problem = "damaged metadata";
      else if (!bytes) problem = "missing audio";
      else if (bytes.length !== meta.size || sha256(bytes) !== meta.sha256) problem = "audio does not match its digest";
      else if (format === "wav") {
        const layout = wavLayout(bytes);
        if (!layout?.supported || layout.frames === 0) problem = "audio is not playable WAV";
      }
      if (problem) {
        this.problems.push(`${key.slice(0, 12)}…: ${problem}; removed`);
        if (this.problems.length > 50) this.problems.shift();
        await unlink(metaPath).catch(() => {});
        if (audioPath) await unlink(audioPath).catch(() => {});
        return undefined;
      }
      const now = new Date();
      await utimes(metaPath, now, now).catch(() => {});
      return { bytes: bytes!, format: format!, mimeType: String(meta!.mimeType ?? "application/octet-stream"),
        ...(typeof meta!.durationSeconds === "number" && { durationSeconds: meta!.durationSeconds }),
        ...(typeof meta!.sampleRate === "number" && { sampleRate: meta!.sampleRate }),
        ...(typeof meta!.channels === "number" && { channels: meta!.channels }),
        settings: meta!.settings as unknown as EffectiveSpeechSettings };
    });
  }

  put(key: string, entry: CacheEntry): Promise<void> {
    return this.#serial(async () => {
      const operation = "workspace.cache";
      if (!keyPattern.test(key) || !/^[a-z0-9]{1,8}$/.test(entry.format)) return;
      if (entry.bytes.length > this.#bounds.maxBytes) return;
      await folder(operation, join(this.#root, ".."), true);
      await folder(operation, this.#root, true);
      const layout = entry.format === "wav" ? wavLayout(entry.bytes) : undefined;
      const facts = layout?.supported ? wavInfo(entry.bytes, layout) : undefined;
      await writeAtomic(operation, join(this.#root, `${key}.${entry.format}`), entry.bytes, undefined, maxAudioBytes);
      const meta = { kind: "voxspindle.speech-cache", version: 1, key, format: entry.format, mimeType: entry.mimeType, size: entry.bytes.length,
        sha256: sha256(entry.bytes), createdAt: new Date().toISOString(),
        ...((entry.durationSeconds ?? facts?.durationSeconds) !== undefined && { durationSeconds: entry.durationSeconds ?? facts?.durationSeconds }),
        ...((entry.sampleRate ?? facts?.sampleRate) !== undefined && { sampleRate: entry.sampleRate ?? facts?.sampleRate }),
        ...((entry.channels ?? facts?.channels) !== undefined && { channels: entry.channels ?? facts?.channels }),
        settings: entry.settings };
      await writeAtomic(operation, join(this.#root, `${key}.json`), new TextEncoder().encode(JSON.stringify(meta)), undefined, 1024 * 1024);
      await this.#enforce(this.#bounds);
    });
  }

  async #entries(): Promise<{ key: string; files: string[]; bytes: number; used: number }[]> {
    if (!(await folder("workspace.cache", this.#root, false))) return [];
    const byKey = new Map<string, { key: string; files: string[]; bytes: number; used: number }>();
    for (const name of await readdir(this.#root)) {
      const match = /^([0-9a-f]{64})\.([a-z0-9]{1,8})$/.exec(name);
      if (!match) continue;
      const info = await lstat(join(this.#root, name)).catch(() => undefined);
      if (!info?.isFile()) continue;
      const entry = byKey.get(match[1]!) ?? { key: match[1]!, files: [], bytes: 0, used: 0 };
      entry.files.push(name);
      entry.bytes += info.size;
      if (match[2] === "json") entry.used = info.mtimeMs;
      byKey.set(match[1]!, entry);
    }
    return [...byKey.values()];
  }
  async #enforce(bounds: { maxBytes: number; maxEntries: number }): Promise<number> {
    const entries = (await this.#entries()).sort((a, b) => a.used - b.used);
    let total = entries.reduce((sum, item) => sum + item.bytes, 0);
    let count = entries.length;
    let removed = 0;
    for (const entry of entries) {
      if (total <= bounds.maxBytes && count <= bounds.maxEntries) break;
      for (const file of entry.files) await unlink(join(this.#root, file)).catch(() => {});
      total -= entry.bytes;
      count--;
      removed++;
    }
    return removed;
  }

  stats(): Promise<CacheStats & { problems: string[] }> {
    return this.#serial(async () => {
      const entries = await this.#entries();
      return { entries: entries.length, bytes: entries.reduce((sum, item) => sum + item.bytes, 0), ...this.#bounds, problems: [...this.problems] };
    });
  }
  /** Remove least recently used entries beyond the bounds (the configured ones, or tighter ones given here). */
  prune(bounds: { maxBytes?: number; maxEntries?: number } = {}): Promise<{ removed: number }> {
    return this.#serial(async () => ({ removed: await this.#enforce({ ...this.#bounds, ...bounds }) }));
  }
  /** Remove every cache entry (VoxSpindle's files only). */
  clear(): Promise<{ removed: number }> {
    return this.#serial(async () => {
      const entries = await this.#entries();
      for (const entry of entries) for (const file of entry.files) await unlink(join(this.#root, file)).catch(() => {});
      return { removed: entries.length };
    });
  }
}

/** What the Director needs from run storage (a Workspace's `runs/`, or none in a transient runtime). */
export type RunStorage = Pick<RunStore, "list" | "read" | "write" | "writeAudio" | "audio" | "absolute" | "delete">;
/** What the Director needs from a speech cache (a Workspace's `cache/speech/`, or memory in a transient runtime). */
export type SpeechCacheStorage = Pick<SpeechCache, "get" | "put" | "stats" | "prune" | "clear" | "bounds">;

/** A transient runtime keeps runs only in memory: saving one needs a Workspace (PRJ-008). */
export function transientRuns(): RunStorage {
  const refuse = (): never => {
    throw new FrameworkError("VALIDATION", "workspace.runs", "This is a transient workspace: runs stay in memory. Persist the work " +
      "into a Workspace (workspaces.create or open, then import) to save runs");
  };
  return { list: async () => [], read: async () => refuse(), write: async () => refuse(), writeAudio: async () => refuse(),
    audio: async () => refuse(), absolute: () => refuse(), delete: async () => refuse() };
}

/** A bounded, least-recently-used speech cache in memory, released with its transient runtime. */
export class MemorySpeechCache implements SpeechCacheStorage {
  readonly #entries = new Map<string, CacheEntry>();
  #bounds: { maxBytes: number; maxEntries: number };
  readonly #open: () => boolean;
  constructor(bounds: { maxBytes?: number; maxEntries?: number } = {}, open: () => boolean = () => true) {
    this.#bounds = { maxBytes: 64 * 1024 * 1024, maxEntries: 1000, ...bounds };
    this.#open = open;
  }
  get bounds() { return { ...this.#bounds }; }
  #bytes() { let total = 0; for (const entry of this.#entries.values()) total += entry.bytes.length; return total; }
  #enforce(bounds: { maxBytes: number; maxEntries: number }): number {
    let removed = 0;
    let total = this.#bytes();
    for (const [key, entry] of this.#entries) {
      if (total <= bounds.maxBytes && this.#entries.size <= bounds.maxEntries) break;
      this.#entries.delete(key);
      total -= entry.bytes.length;
      removed++;
    }
    return removed;
  }
  async get(key: string): Promise<CacheEntry | undefined> {
    if (!this.#open()) throw closedError("workspace.cache");
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return { ...entry, bytes: entry.bytes.slice() };
  }
  async put(key: string, entry: CacheEntry): Promise<void> {
    if (!this.#open()) throw closedError("workspace.cache");
    if (!keyPattern.test(key) || entry.bytes.length > this.#bounds.maxBytes) return;
    this.#entries.delete(key);
    this.#entries.set(key, { ...entry, bytes: entry.bytes.slice() });
    this.#enforce(this.#bounds);
  }
  async stats(): Promise<CacheStats & { problems: string[] }> {
    return { entries: this.#entries.size, bytes: this.#bytes(), ...this.#bounds, problems: [] };
  }
  async prune(bounds: { maxBytes?: number; maxEntries?: number } = {}): Promise<{ removed: number }> {
    return { removed: this.#enforce({ ...this.#bounds, ...bounds }) };
  }
  async clear(): Promise<{ removed: number }> {
    const removed = this.#entries.size;
    this.#entries.clear();
    return { removed };
  }
}

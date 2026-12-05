// Workspace-owned Script files and the Director Context (M7, D-04). They live beside `workspace.json` (version 1,
// unchanged) like `runs/` and `cache/`: `scripts/<id>.json` and `context.json`. Same guarantees as the workspace state:
// validated versions, atomic replacement after a stale-write check, serialized writes, fail-closed reads, owned files
// only, symbolic links refused. An older Library ignores these files.
import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { FrameworkError, copyJson, isIdentifier, isRecord } from "../../contracts/index.js";
import type { DirectorContext, Json, Script, ScriptSummary } from "../../contracts/index.js";
import { digestOf, readBounded, writeAtomic } from "../storage/file.js";
import { folder } from "../director/store.js";
import { checkScript } from "./document.js";

const maxScriptBytes = 16 * 1024 * 1024;
export const maxContextBytes = 32 * 1024;
const contextFormat = "voxspindle.director-context";
const closed = (operation: string) => new FrameworkError("CLOSED", operation, "This workspace was closed");
const encode = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);

/** Serialize writes of one store and refuse them once its workspace closed. */
class Serial {
  #queue: Promise<unknown> = Promise.resolve();
  constructor(readonly open: () => boolean, readonly operation: string) {}
  run<T>(task: () => Promise<T>): Promise<T> {
    const guarded = () => this.open() ? task() : Promise.reject(closed(this.operation));
    const result = this.#queue.then(guarded, guarded);
    this.#queue = result.catch(() => {});
    return result;
  }
}

async function readJson(operation: string, path: string, limit: number, label: string): Promise<{ value: unknown; digest: string } | undefined> {
  const info = await lstat(path).catch(() => undefined);
  if (!info) return undefined;
  if (info.isSymbolicLink() || !info.isFile()) throw new FrameworkError("VALIDATION", operation, `${label} must be a regular file`);
  const bytes = await readBounded(operation, path, limit);
  if (!bytes) return undefined;
  try { return { value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), digest: digestOf(bytes) }; } catch (cause) {
    throw new FrameworkError("VALIDATION", operation, `${label} is damaged: it is not valid JSON. It was left unchanged.`, { cause });
  }
}

export class ScriptStore {
  readonly #root: string;
  readonly #serial: Serial;
  constructor(directory: string, open: () => boolean) {
    this.#root = join(directory, "scripts");
    this.#serial = new Serial(open, "workspace.scripts");
  }
  #path(operation: string, id: unknown): string {
    if (!isIdentifier(id)) throw new FrameworkError("VALIDATION", operation, `"${String(id)}" is not a Script ID`);
    return join(this.#root, `${id}.json`);
  }

  async #read(operation: string, id: string): Promise<{ script: Script; digest: string } | undefined> {
    if (!(await folder(operation, this.#root, false))) return undefined;
    const found = await readJson(operation, this.#path(operation, id), maxScriptBytes, `Script "${id}"`);
    if (!found) return undefined;
    let script: Script;
    try { script = checkScript(found.value, operation); } catch (cause) {
      throw new FrameworkError(cause instanceof FrameworkError && cause.code === "VERSION" ? "VERSION" : "VALIDATION", operation,
        `Script "${id}" is damaged: ${cause instanceof Error ? cause.message : "invalid"}. It was left unchanged.`, { cause });
    }
    if (script.id !== id) throw new FrameworkError("VALIDATION", operation, `Script "${id}" is damaged: its ID does not match its file name. It was left unchanged.`);
    return { script, digest: found.digest };
  }

  /** A persisted Script. `VALIDATION` when it does not exist or is damaged (never repaired or deleted). */
  async get(id: string): Promise<Script> {
    const operation = "workspace.scripts.get";
    const found = await this.#read(operation, id);
    if (!found) throw new FrameworkError("VALIDATION", operation, `Script "${String(id)}" does not exist in this workspace`);
    return found.script;
  }
  async has(id: string): Promise<boolean> { return !!(await this.#read("workspace.scripts.get", id)); }

  /** Every Script, most recently updated first; damaged files are listed with their problem. */
  async list(): Promise<ScriptSummary[]> {
    const operation = "workspace.scripts.list";
    if (!(await folder(operation, this.#root, false))) return [];
    const out: ScriptSummary[] = [];
    for (const name of (await readdir(this.#root)).filter((item) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}\.json$/.test(item))) {
      const id = name.slice(0, -5);
      try {
        const { script } = (await this.#read(operation, id))!;
        out.push({ id, name: script.name, createdAt: script.createdAt, updatedAt: script.updatedAt, revision: script.revision,
          characters: script.source.text.length, text: script.source.text.slice(0, 160) });
      } catch (cause) {
        out.push({ id, name: id, createdAt: "", updatedAt: "", revision: 0, characters: 0, text: "",
          problem: cause instanceof Error ? cause.message : "unreadable" });
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Save a Script (create or update). The stored revision must equal the Script's revision: a Script changed or created
   * by someone else since it was read, or a different Script with the same ID, is a `CONFLICT` unless `overwrite`.
   */
  save(value: Script, options: { overwrite?: boolean } = {}): Promise<Script> {
    const operation = "workspace.scripts.save";
    const script = checkScript(value, operation);
    if (!isRecord(options)) throw new FrameworkError("VALIDATION", operation, "Options are { overwrite? }");
    return this.#serial.run(async () => {
      await folder(operation, this.#root, true);
      const current = await this.#read(operation, script.id);
      if (current && current.script.revision !== script.revision && options.overwrite !== true) {
        throw new FrameworkError("CONFLICT", operation, script.revision === 0
          ? `This workspace already has a Script "${script.id}" ("${current.script.name}"); save it as a copy or overwrite it explicitly`
          : `Script "${script.id}" was changed since it was read (stored revision ${current.script.revision}, yours ${script.revision}); reload it or overwrite explicitly`);
      }
      const saved: Script = { ...script, revision: (current?.script.revision ?? script.revision) + 1, updatedAt: new Date().toISOString() };
      const bytes = encode(saved);
      if (bytes.length > maxScriptBytes) throw new FrameworkError("VALIDATION", operation, "The Script would exceed 16 MiB");
      try { await writeAtomic(operation, this.#path(operation, script.id), bytes, current?.digest ?? "absent", maxScriptBytes); } catch (cause) {
        if (cause instanceof FrameworkError && cause.code === "CONFLICT") {
          throw new FrameworkError("CONFLICT", operation, `Script "${script.id}" was changed by another program while saving; reload it`, { cause });
        }
        throw cause;
      }
      return saved;
    });
  }

  /** Remove a Script file. Runs that executed it keep their own copy of its plan. */
  delete(id: string): Promise<void> {
    const operation = "workspace.scripts.delete";
    const path = this.#path(operation, id);
    return this.#serial.run(async () => {
      const current = await this.#read(operation, id).catch((cause) => {
        if (cause instanceof FrameworkError && cause.code === "VALIDATION" && /damaged/.test(cause.message)) return undefined;
        throw cause;
      });
      const info = await lstat(path).catch(() => undefined);
      if (!current && !info) throw new FrameworkError("VALIDATION", operation, `Script "${id}" does not exist in this workspace`);
      if (info?.isFile()) await unlink(path);
    });
  }
}

/** Validate Director Context content: natural language, or a JSON object or list, at most 32 KiB serialized. */
export function contextContent(operation: string, value: unknown): { content: string | Json; bytes: number } {
  let content: string | Json;
  if (typeof value === "string") {
    if (!value.trim()) throw new FrameworkError("VALIDATION", operation, "The Director Context is empty; use context.clear() to remove it");
    content = value;
  } else if (Array.isArray(value) || isRecord(value)) content = copyJson(value);
  else throw new FrameworkError("VALIDATION", operation, "The Director Context is text, or a JSON object or list");
  const bytes = new TextEncoder().encode(typeof content === "string" ? content : JSON.stringify(content)).length;
  if (bytes > maxContextBytes) throw new FrameworkError("VALIDATION", operation, `The Director Context is limited to ${maxContextBytes} bytes (it has ${bytes})`);
  return { content, bytes };
}
export function contextDocument(content: string | Json, bytes: number): DirectorContext {
  return { format: contextFormat, version: 1, updatedAt: new Date().toISOString(), content, bytes };
}
function parseContext(operation: string, value: unknown): DirectorContext {
  if (!isRecord(value) || value.format !== contextFormat) throw new FrameworkError("VALIDATION", operation, "context.json is damaged: not a Director Context. It was left unchanged.");
  if (value.version !== 1) throw new FrameworkError("VERSION", operation, `Director Context version ${String(value.version)} is not supported`);
  if (typeof value.updatedAt !== "string" || Number.isNaN(Date.parse(value.updatedAt))) {
    throw new FrameworkError("VALIDATION", operation, "context.json is damaged: invalid time. It was left unchanged.");
  }
  const { content, bytes } = contextContent(operation, value.content);
  return { format: contextFormat, version: 1, updatedAt: value.updatedAt, content, bytes };
}

/** Where a Director Context lives: `context.json` in a Workspace, or memory in a transient runtime. */
export interface ContextStorage {
  get(): Promise<DirectorContext | undefined>;
  set(content: string | Json, bytes: number): Promise<DirectorContext>;
  clear(): Promise<boolean>;
}

export class ContextStore implements ContextStorage {
  readonly #path: string;
  readonly #serial: Serial;
  /** Digest of the bytes last read or written ("absent" when there was no file); undefined before the first access. */
  #digest: string | undefined;
  constructor(directory: string, open: () => boolean) {
    this.#path = join(directory, "context.json");
    this.#serial = new Serial(open, "workspace.context");
  }
  async #current(operation: string) {
    const found = await readJson(operation, this.#path, maxContextBytes * 8, "context.json");
    return found ? { context: parseContext(operation, found.value), digest: found.digest } : undefined;
  }
  get(): Promise<DirectorContext | undefined> {
    return this.#serial.run(async () => {
      const current = await this.#current("workspace.context.get");
      this.#digest = current?.digest ?? "absent";
      return current?.context;
    });
  }
  /** Replace the context. `CONFLICT` when another program changed `context.json` since this workspace last read or wrote it. */
  set(content: string | Json, bytes: number): Promise<DirectorContext> {
    const operation = "workspace.context.update";
    return this.#serial.run(async () => {
      const expected = await this.#expected(operation);
      const document = contextDocument(content, bytes);
      const encoded = encode(document);
      await writeAtomic(operation, this.#path, encoded, expected, maxContextBytes * 8).catch((cause) => { throw this.#stale(cause); });
      this.#digest = digestOf(encoded);
      return document;
    });
  }
  clear(): Promise<boolean> {
    const operation = "workspace.context.clear";
    return this.#serial.run(async () => {
      const expected = await this.#expected(operation);
      this.#digest = "absent";
      if (expected === "absent") return false;
      await unlink(this.#path).catch(() => {});
      return true;
    });
  }
  async #expected(operation: string): Promise<string> {
    const info = await lstat(this.#path).catch(() => undefined);
    if (info && (info.isSymbolicLink() || !info.isFile())) throw new FrameworkError("VALIDATION", operation, "context.json must be a regular file");
    const bytes = info ? await readBounded(operation, this.#path, maxContextBytes * 8) : undefined;
    const now = bytes ? digestOf(bytes) : "absent";
    if (this.#digest !== undefined && this.#digest !== now) {
      throw new FrameworkError("CONFLICT", operation, "context.json was changed by another program or workspace object; read it again");
    }
    return now;
  }
  #stale(cause: unknown) {
    return cause instanceof FrameworkError && cause.code === "CONFLICT"
      ? new FrameworkError("CONFLICT", "workspace.context.update", "context.json was changed by another program while saving; read it again", { cause })
      : cause;
  }
}

/** The Director Context of a transient runtime: memory only, released on close. */
export class MemoryContext implements ContextStorage {
  #value: DirectorContext | undefined;
  async get() { return this.#value && structuredClone(this.#value); }
  async set(content: string | Json, bytes: number) { this.#value = contextDocument(content, bytes); return structuredClone(this.#value); }
  async clear() { const had = !!this.#value; this.#value = undefined; return had; }
}

/** Context as text for prompts: natural language as written, JSON compactly. */
export const contextText = (context: DirectorContext | undefined): string =>
  !context ? "" : typeof context.content === "string" ? context.content : JSON.stringify(context.content);

// Public speech stores (038): thin handles over the existing speech cache classes (`SpeechCache` on disk,
// `MemorySpeechCache` in memory). No second storage format: a directory store holds exactly the files of a Workspace's
// `cache/speech/` folder, so entries are interchangeable.
import { FrameworkError, isIdentifier, isRecord } from "../../contracts/index.js";
import type { CachedSpeech, CacheStats, SpeechIdentity, SpeechStore } from "../../contracts/index.js";
import { resolve } from "node:path";
import { MemorySpeechCache, SpeechCache, folder } from "../director/store.js";
import type { SpeechCacheStorage } from "../director/store.js";
import { audioFacts } from "./unit.js";

const storages = new WeakMap<object, SpeechCacheStorage>();
const keyPattern = /^[0-9a-f]{64}$/;

/** The internal storage behind a public store, or `VALIDATION` for anything that is not a store of this Library. */
export function storageOf(operation: string, store: unknown): SpeechCacheStorage {
  const found = isRecord(store) ? storages.get(store) : undefined;
  if (!found) throw new FrameworkError("VALIDATION", operation, "store must be a speech store of this Library (vox.speech.stores or a Workspace's cache)");
  return found;
}

function boundsOf(operation: string, value: unknown): { maxBytes?: number; maxEntries?: number } {
  if (value === undefined) return {};
  const whole = (item: unknown) => item === undefined || (typeof item === "number" && Number.isSafeInteger(item) && item > 0);
  if (!isRecord(value) || !whole(value.maxBytes) || !whole(value.maxEntries) ||
      Object.keys(value).some((key) => key !== "maxBytes" && key !== "maxEntries")) {
    throw new FrameworkError("VALIDATION", operation, "Bounds must be { maxBytes?, maxEntries? } with positive whole numbers");
  }
  return { ...(value.maxBytes !== undefined && { maxBytes: value.maxBytes as number }),
    ...(value.maxEntries !== undefined && { maxEntries: value.maxEntries as number }) };
}

/** Wrap a storage as a public store. `assertOpen` guards every call (a closed workspace or context). */
export function publicStore(kind: SpeechStore["kind"], storage: SpeechCacheStorage, assertOpen: (operation: string) => void,
  directory?: string, extra: Record<string, unknown> = {}): SpeechStore {
  const keys = (operation: string, value: unknown): string[] => {
    const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : undefined;
    if (!list || list.some((key) => typeof key !== "string")) throw new FrameworkError("VALIDATION", operation, "Expected a key or a list of keys");
    return list as string[];
  };
  const store: SpeechStore = Object.freeze({
    ...extra,
    kind,
    ...(directory !== undefined && { directory }),
    has: async (key: string) => { assertOpen("speech.store.has"); return typeof key === "string" && keyPattern.test(key) && storage.has(key); },
    get: async (key: string): Promise<CachedSpeech | undefined> => {
      assertOpen("speech.store.get");
      if (typeof key !== "string" || !keyPattern.test(key)) return undefined;
      const entry = await storage.get(key);
      return entry && { key, bytes: entry.bytes, format: entry.format, mimeType: entry.mimeType,
        ...(entry.durationSeconds !== undefined && { durationSeconds: entry.durationSeconds }),
        ...(entry.sampleRate !== undefined && { sampleRate: entry.sampleRate }), ...(entry.channels !== undefined && { channels: entry.channels }),
        settings: entry.settings };
    },
    put: async (identity: SpeechIdentity, audio: { bytes: Uint8Array; format: string; mimeType?: string }) => {
      const operation = "speech.store.put";
      assertOpen(operation);
      if (!isRecord(identity) || typeof identity.key !== "string" || !keyPattern.test(identity.key) || !isRecord(identity.settings)) {
        throw new FrameworkError("VALIDATION", operation, "Expected a speech identity from speech.identity");
      }
      if (!isRecord(audio) || !(audio.bytes instanceof Uint8Array) || !audio.bytes.length || typeof audio.format !== "string" ||
          !/^[a-z0-9]{1,8}$/.test(audio.format) || !isIdentifier(audio.format) || (audio.mimeType !== undefined && typeof audio.mimeType !== "string")) {
        throw new FrameworkError("VALIDATION", operation, "Expected audio { bytes, format, mimeType? }");
      }
      const facts = audioFacts({ bytes: audio.bytes, format: audio.format });
      if (audio.format === "wav" && facts.durationSeconds === undefined) throw new FrameworkError("VALIDATION", operation, "The audio is not playable WAV");
      await storage.put(identity.key, { bytes: audio.bytes.slice(), format: audio.format,
        mimeType: audio.mimeType ?? (audio.format === "wav" ? "audio/wav" : "application/octet-stream"), ...facts, settings: identity.settings });
    },
    delete: async (value: string | readonly string[]) => { assertOpen("speech.store.delete"); return storage.delete(keys("speech.store.delete", value)); },
    stats: async (): Promise<CacheStats & { problems: string[] }> => { assertOpen("speech.store.stats"); return storage.stats(); },
    prune: async (bounds?: { maxBytes?: number; maxEntries?: number }) => {
      assertOpen("speech.store.prune");
      return storage.prune(boundsOf("speech.store.prune", bounds));
    },
    clear: async () => { assertOpen("speech.store.clear"); return storage.clear(); },
  });
  storages.set(store, storage);
  return store;
}

export { boundsOf as storeBounds };

/** A store owned by a Library context, wrapped with its own close. */
function owned(kind: "memory" | "directory", storage: SpeechCacheStorage, path: string | undefined, state: { open: boolean }, isOpen: () => boolean,
  onClose: (close: () => Promise<void>) => () => void): SpeechStore & { close(): Promise<void> } {
  let untrack = () => {};
  const close = async () => {
    if (!state.open) return;
    if (kind === "memory") await storage.clear().catch(() => {});
    state.open = false;
    untrack();
  };
  untrack = onClose(close);
  return publicStore(kind, storage, (name) => { if (!state.open || !isOpen()) throw new FrameworkError("CLOSED", name, "This store is closed"); },
    path, { close }) as SpeechStore & { close(): Promise<void> };
}

/** A bounded store in memory owned by a Library context. */
export function memoryStore(bounds: unknown, isOpen: () => boolean, onClose: (close: () => Promise<void>) => () => void) {
  const state = { open: true };
  return owned("memory", new MemorySpeechCache(boundsOf("speech.stores.memory", bounds), () => state.open && isOpen()), undefined, state, isOpen, onClose);
}

/** A bounded store in a caller-chosen folder (made if its parent exists), owned by a Library context. */
export async function directoryStore(directory: unknown, bounds: unknown, isOpen: () => boolean, onClose: (close: () => Promise<void>) => () => void) {
  const operation = "speech.stores.open";
  const limits = boundsOf(operation, bounds);
  if (typeof directory !== "string" || !directory.trim()) throw new FrameworkError("VALIDATION", operation, "Expected a folder path");
  const path = resolve(directory);
  await folder(operation, path, true);
  const state = { open: true };
  return owned("directory", new SpeechCache(path, limits, () => state.open && isOpen(), true), path, state, isOpen, onClose);
}

// Studio's application-local recent-project index. It is a convenience list of file locations, cached display
// names and last-opened times. It never holds configuration content or credentials, and the Library never reads it:
// a `.vox` file is complete and portable on its own.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

export interface IndexEntry { id: string; path: string; name: string; lastOpenedAt: string }

const maxEntries = 50;
const fileFormat = "voxspindle.studio.projects";

function valid(entry: unknown): entry is IndexEntry {
  if (!entry || typeof entry !== "object") return false;
  const { id, path, name, lastOpenedAt } = entry as Record<string, unknown>;
  return typeof id === "string" && /^[a-f0-9-]{36}$/.test(id) && typeof path === "string" && isAbsolute(path) &&
    path.length < 4096 && typeof name === "string" && name.length <= 200 && typeof lastOpenedAt === "string" &&
    !Number.isNaN(Date.parse(lastOpenedAt));
}

export function createProjectIndex(file: string, now: () => Date = () => new Date()) {
  let entries: IndexEntry[] = [];
  let writes: Promise<void> = Promise.resolve();

  async function load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
      const list = parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).format === fileFormat
        ? (parsed as Record<string, unknown>).projects : undefined;
      entries = Array.isArray(list) ? list.filter(valid).slice(0, maxEntries) : [];
    } catch {
      // Missing or unreadable index: start empty. The index is a convenience, never authoritative.
      entries = [];
    }
  }

  /** Serialized atomic replacement of the index file. */
  function persist(): Promise<void> {
    const snapshot = JSON.stringify({ format: fileFormat, version: 1, projects: entries }, null, 2);
    writes = writes.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      const temporary = join(dirname(file), `.projects.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, `${snapshot}\n`, { mode: 0o600 });
        await rename(temporary, file);
      } catch (cause) {
        await rm(temporary, { force: true });
        throw cause;
      }
    }).catch((cause) => { console.error("Studio could not save its recent-project list", cause); });
    return writes;
  }

  const sorted = () => [...entries].sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));

  return {
    load,
    file,
    list: (): IndexEntry[] => sorted().map((entry) => ({ ...entry })),
    get: (id: string): IndexEntry | undefined => { const found = entries.find((entry) => entry.id === id); return found && { ...found }; },
    /** Record that a file was opened or created; returns its entry (one per path). */
    async touch(path: string, name: string): Promise<IndexEntry> {
      let entry = entries.find((item) => item.path === path);
      if (!entry) {
        entry = { id: randomUUID(), path, name, lastOpenedAt: now().toISOString() };
        entries.push(entry);
      }
      entry.name = name.slice(0, 200);
      entry.lastOpenedAt = now().toISOString();
      entries = sorted().slice(0, maxEntries);
      await persist();
      return { ...entry };
    },
    /** Add without marking as opened (for example a duplicate written elsewhere). */
    async add(path: string, name: string): Promise<IndexEntry> {
      const existing = entries.find((item) => item.path === path);
      if (existing) { existing.name = name.slice(0, 200); await persist(); return { ...existing }; }
      const entry = { id: randomUUID(), path, name: name.slice(0, 200), lastOpenedAt: new Date(now().getTime() - 1).toISOString() };
      entries.push(entry);
      entries = sorted().slice(0, maxEntries);
      await persist();
      return { ...entry };
    },
    async rename(id: string, name: string): Promise<void> {
      const entry = entries.find((item) => item.id === id);
      if (entry && entry.name !== name) { entry.name = name.slice(0, 200); await persist(); }
    },
    /** Point an entry at a moved file. Another entry for the same file is merged into it. */
    async relocate(id: string, path: string): Promise<IndexEntry | undefined> {
      const entry = entries.find((item) => item.id === id);
      if (!entry) return undefined;
      entries = entries.filter((item) => item === entry || item.path !== path);
      entry.path = path;
      await persist();
      return { ...entry };
    },
    /** Forget an entry. The project file itself is never touched. */
    async remove(id: string): Promise<boolean> {
      const before = entries.length;
      entries = entries.filter((entry) => entry.id !== id);
      if (entries.length === before) return false;
      await persist();
      return true;
    },
    flush: () => writes,
  };
}
export type ProjectIndex = ReturnType<typeof createProjectIndex>;

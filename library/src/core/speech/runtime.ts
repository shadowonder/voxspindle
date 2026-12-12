// The speech runtime of one Library context (038): one scheduler for every TTS request, one registry of equivalent
// requests in flight, and runtime statistics. Without configured limits a request is granted at once, exactly as before
// this runtime existed. Nothing here talks to a service: the configuration's speech path asks for a permit before it
// opens its transient Provider instance and returns it afterwards.
import { FrameworkError, isRecord } from "../../contracts/index.js";
import type { SpeechOperationDefaults, SpeechPriority, SpeechResourceLimit, SpeechRuntimeOptions, SpeechRuntimeStats } from "../../contracts/index.js";

export const priorityRank: Readonly<Record<SpeechPriority, number>> = Object.freeze({ realtime: 0, normal: 1, background: 2 });
/** A waiting request is promoted one priority level per this many milliseconds, so lower priorities always progress. */
export const agingMs = 30_000;

/** A request's live priority (it rises when a higher-priority consumer joins an equivalent request). */
export interface Schedule {
  rank(): number;
  /** Called when the request receives capacity and starts. */
  onActive?: () => void;
}
export interface Permit {
  readonly queuedMs: number;
  release(outcome: "completed" | "failed" | "cancelled", facts?: { generationMs?: number; audioSeconds?: number }): void;
}
/** What identifies a service's execution resource. */
export interface ServiceFacts { id: string; implementation: string; endpoint?: string }

interface Waiter {
  seq: number;
  enqueuedAt: number;
  service: ServiceFacts;
  schedule: Schedule;
  grant(resource: string): void;
  fail(error: FrameworkError): void;
}

/** Equivalent requests running once (in-flight deduplication). */
interface Flight<R> {
  consumers: Set<{ rank: () => number; onActive?: (() => void) | undefined }>;
  controller: AbortController;
  settled: boolean;
  /** (040) The request has received capacity: every consumer, also a later one, sees it as active. */
  active: boolean;
  promise: Promise<R>;
}

/** Validates `defaults` (injected: the operation module owns the option rules). */
export type DefaultsCheck = (operation: string, value: unknown) => SpeechOperationDefaults;

const normalizeEndpoint = (value: unknown) => typeof value === "string" && value.trim() ? value.trim().replace(/\/+$/, "") : undefined;

function parseLimits(operation: string, value: unknown): { concurrency?: number; resources: SpeechResourceLimit[] } {
  const bad = (message: string) => new FrameworkError("VALIDATION", operation, message);
  if (value === undefined) return { resources: [] };
  if (!isRecord(value)) throw bad("Expected { concurrency?, resources?, defaults? }");
  const unknown = Object.keys(value).find((key) => !["concurrency", "resources", "defaults"].includes(key));
  if (unknown) throw bad(`"${unknown}" is not a speech runtime option (concurrency, resources, defaults)`);
  const whole = (item: unknown, max: number) => typeof item === "number" && Number.isInteger(item) && item >= 1 && item <= max;
  if (value.concurrency !== undefined && value.concurrency !== null && !whole(value.concurrency, 256)) throw bad("concurrency must be a whole number from 1 to 256");
  if (value.resources !== undefined && !Array.isArray(value.resources)) throw bad("resources must be a list");
  const resources: SpeechResourceLimit[] = [];
  const seen = new Set<string>();
  for (const item of (value.resources ?? []) as unknown[]) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim() || item.id.length > 200) throw bad("Every resource needs an id");
    const extra = Object.keys(item).find((key) => !["id", "concurrency", "endpoints", "services"].includes(key));
    if (extra) throw bad(`"${extra}" is not a resource field (id, concurrency, endpoints, services)`);
    if (seen.has(item.id)) throw bad(`Resource "${item.id}" is listed twice`);
    seen.add(item.id);
    if (!whole(item.concurrency, 64)) throw bad(`Resource "${item.id}": concurrency must be a whole number from 1 to 64`);
    const list = (field: "endpoints" | "services") => {
      const entries = item[field];
      if (entries === undefined) return undefined;
      if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string" || !entry.trim())) {
        throw bad(`Resource "${item.id}": ${field} must be a list of text`);
      }
      return entries.map((entry) => (entry as string).trim());
    };
    const endpoints = list("endpoints");
    const services = list("services");
    resources.push({ id: item.id.trim(), concurrency: item.concurrency as number, ...(endpoints && { endpoints }), ...(services && { services }) });
  }
  return { ...(typeof value.concurrency === "number" && { concurrency: value.concurrency }), resources };
}

const zeroTotals = () => ({ requests: 0, completed: 0, failed: 0, cancelled: 0, cacheHits: 0, cacheMisses: 0, shared: 0, queuedMs: 0,
  maxQueuedMs: 0, generationMs: 0, audioSeconds: 0 });

export class SpeechRuntime {
  #limits: { concurrency?: number; resources: SpeechResourceLimit[] };
  #defaults: SpeechOperationDefaults;
  readonly #checkDefaults: DefaultsCheck;
  #active = 0;
  readonly #byResource = new Map<string, number>();
  #queue: Waiter[] = [];
  #seq = 0;
  readonly #flights = new Map<string, Flight<unknown>>();
  /**
   * Unfinished operations, held weakly (040): an operation nobody references any more (abandoned without being consumed
   * or cancelled, so paused by its buffer) is not kept alive by the runtime; closing cancels the others.
   */
  readonly #operations = new Set<WeakRef<{ cancel(): void }>>();
  #closed = false;
  readonly #totals = zeroTotals();

  constructor(options?: SpeechRuntimeOptions, checkDefaults: DefaultsCheck = () => ({})) {
    this.#checkDefaults = checkDefaults;
    this.#limits = parseLimits("library.create", options);
    this.#defaults = this.#parseDefaults("library.create", options);
  }

  get closed(): boolean { return this.#closed; }
  /** (040) Operation defaults of this context (validated; may hold a store). */
  get defaults(): SpeechOperationDefaults { return this.#defaults; }

  #parseDefaults(operation: string, options: unknown): SpeechOperationDefaults {
    const value = isRecord(options) ? options.defaults : undefined;
    return value === undefined ? {} : Object.freeze(this.#checkDefaults(operation, value));
  }

  /** Replace the limits and defaults. Running requests continue; waiting ones are granted by the new limits. */
  configure(options: SpeechRuntimeOptions): void {
    this.#open("speech.configure");
    const limits = parseLimits("speech.configure", options);
    this.#defaults = this.#parseDefaults("speech.configure", options);
    this.#limits = limits;
    this.#dispatch();
  }

  /** The execution resource of a service: the first explicit resource that names it, else its endpoint. */
  resourceOf(service: ServiceFacts): { id: string; limit?: number } {
    const endpoint = normalizeEndpoint(service.endpoint);
    for (const resource of this.#limits.resources) {
      if (resource.services?.includes(service.id) || (endpoint && resource.endpoints?.some((item) => normalizeEndpoint(item) === endpoint))) {
        return { id: resource.id, limit: resource.concurrency };
      }
    }
    return { id: endpoint ?? `${service.implementation}:${service.id}` };
  }

  /** Wait for capacity for one TTS request. Rejects with `CANCELLED` when `signal` aborts first, `CLOSED` when the context closes. */
  acquire(service: ServiceFacts, schedule: Schedule, signal?: AbortSignal): Promise<Permit> {
    const operation = "speech.generate";
    if (this.#closed) return Promise.reject(new FrameworkError("CLOSED", operation, "The Library context is closed"));
    if (signal?.aborted) return Promise.reject(new FrameworkError("CANCELLED", operation, "Request cancelled"));
    return new Promise<Permit>((resolve, reject) => {
      const enqueuedAt = performance.now();
      const detach = () => signal?.removeEventListener("abort", onAbort);
      const waiter: Waiter = {
        seq: this.#seq++, enqueuedAt, service, schedule,
        grant: (resource) => {
          detach();
          const queuedMs = Math.round(performance.now() - enqueuedAt);
          this.#totals.requests++;
          this.#totals.queuedMs += queuedMs;
          this.#totals.maxQueuedMs = Math.max(this.#totals.maxQueuedMs, queuedMs);
          let released = false;
          try { schedule.onActive?.(); } catch { /* a listener never breaks scheduling */ }
          resolve({ queuedMs, release: (outcome, facts = {}) => {
            if (released) return;
            released = true;
            this.#active--;
            const left = (this.#byResource.get(resource) ?? 1) - 1;
            if (left > 0) this.#byResource.set(resource, left); else this.#byResource.delete(resource);
            this.#totals[outcome]++;
            this.#totals.generationMs += Math.max(0, Math.round(facts.generationMs ?? 0));
            if (outcome === "completed" && facts.audioSeconds !== undefined && Number.isFinite(facts.audioSeconds)) this.#totals.audioSeconds += facts.audioSeconds;
            this.#dispatch();
          } });
        },
        fail: (error) => { detach(); reject(error); },
      };
      const onAbort = () => {
        const index = this.#queue.indexOf(waiter);
        if (index < 0) return;
        this.#queue.splice(index, 1);
        this.#totals.cancelled++;
        waiter.fail(new FrameworkError("CANCELLED", operation, "Cancelled while waiting for execution capacity"));
        this.#dispatch();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#queue.push(waiter);
      this.#dispatch();
    });
  }

  /** Grant waiting requests in priority order (aged), then arrival, while the context and their resources have capacity. */
  #dispatch(): void {
    if (!this.#queue.length) return;
    const now = performance.now();
    const rank = (waiter: Waiter) => {
      let base: number;
      try { base = waiter.schedule.rank(); } catch { base = priorityRank.normal; }
      return Math.max(0, base - Math.floor((now - waiter.enqueuedAt) / agingMs));
    };
    const order = this.#queue.map((waiter) => ({ waiter, rank: rank(waiter) })).sort((a, b) => a.rank - b.rank || a.waiter.seq - b.waiter.seq);
    for (const { waiter } of order) {
      if (this.#limits.concurrency !== undefined && this.#active >= this.#limits.concurrency) break;
      const resource = this.resourceOf(waiter.service);
      const used = this.#byResource.get(resource.id) ?? 0;
      if (resource.limit !== undefined && used >= resource.limit) continue;
      this.#queue.splice(this.#queue.indexOf(waiter), 1);
      this.#active++;
      this.#byResource.set(resource.id, used + 1);
      waiter.grant(resource.id);
    }
  }

  /**
   * Run `start` once for every consumer of an equivalent request (`key`). `join: false` always starts a new request;
   * `register: false` keeps it private. A consumer whose `signal` aborts stops waiting at once; the request itself is
   * aborted only when no consumer is left.
   */
  share<R>(key: string, options: { join: boolean; register: boolean },
    consumer: { rank: () => number; signal?: AbortSignal; onJoin?: (shared: boolean) => void; onActive?: () => void },
    start: (signal: AbortSignal, schedule: Schedule) => Promise<R>): Promise<{ result: R; shared: boolean }> {
    const operation = "speech.generate";
    if (this.#closed) return Promise.reject(new FrameworkError("CLOSED", operation, "The Library context is closed"));
    if (consumer.signal?.aborted) return Promise.reject(new FrameworkError("CANCELLED", operation, "Request cancelled"));
    let flight = options.join ? this.#flights.get(key) as Flight<R> | undefined : undefined;
    const shared = !!flight && !flight.settled;
    if (!shared) {
      const controller = new AbortController();
      const created: Flight<R> = { consumers: new Set(), controller, settled: false, active: false, promise: undefined as unknown as Promise<R> };
      const schedule: Schedule = { rank: () => {
        let best = priorityRank.background;
        for (const item of created.consumers) best = Math.min(best, item.rank());
        return best;
      }, onActive: () => {
        // Every consumer of the request sees it start, whoever made it.
        created.active = true;
        for (const item of [...created.consumers]) { try { item.onActive?.(); } catch { /* a listener never breaks scheduling */ } }
      } };
      created.promise = Promise.resolve().then(() => start(controller.signal, schedule)).finally(() => {
        created.settled = true;
        if (this.#flights.get(key) === created) this.#flights.delete(key);
      });
      created.promise.catch(() => { /* consumers receive the error; an abandoned request's error is not unhandled */ });
      if (options.register) this.#flights.set(key, created as Flight<unknown>);
      flight = created;
    } else this.#totals.shared++;
    const current = flight!;
    const member = { rank: consumer.rank, onActive: consumer.onActive };
    current.consumers.add(member);
    try {
      consumer.onJoin?.(shared);
      if (current.active) consumer.onActive?.();
    } catch { /* a listener never breaks scheduling */ }
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = () => { done = true; consumer.signal?.removeEventListener("abort", onAbort); current.consumers.delete(member); };
      const onAbort = () => {
        if (done) return;
        finish();
        if (!current.settled && current.consumers.size === 0) current.controller.abort();
        reject(new FrameworkError("CANCELLED", operation, "Request cancelled"));
      };
      consumer.signal?.addEventListener("abort", onAbort, { once: true });
      current.promise.then((result) => { if (!done) { finish(); resolve({ result, shared }); } },
        (error) => { if (!done) { finish(); reject(error); } });
    });
  }

  count(what: "cacheHits" | "cacheMisses"): void { this.#totals[what]++; }

  /** Track a stream, batch or pre-generation so closing the context cancels it (weakly: see `#operations`). */
  track(operation: { cancel(): void }): () => void {
    const ref = new WeakRef(operation);
    this.#operations.add(ref);
    return () => { this.#operations.delete(ref); };
  }
  #live(): { cancel(): void }[] {
    const out: { cancel(): void }[] = [];
    for (const ref of this.#operations) {
      const operation = ref.deref();
      if (operation) out.push(operation); else this.#operations.delete(ref);
    }
    return out;
  }

  stats(): SpeechRuntimeStats {
    const queuedByPriority = { realtime: 0, normal: 0, background: 0 };
    const queuedByResource = new Map<string, number>();
    for (const waiter of this.#queue) {
      let rank: number;
      try { rank = waiter.schedule.rank(); } catch { rank = priorityRank.normal; }
      queuedByPriority[rank <= 0 ? "realtime" : rank === 1 ? "normal" : "background"]++;
      const id = this.resourceOf(waiter.service).id;
      queuedByResource.set(id, (queuedByResource.get(id) ?? 0) + 1);
    }
    const ids = new Set([...this.#limits.resources.map((item) => item.id), ...this.#byResource.keys(), ...queuedByResource.keys()]);
    const resources = [...ids].map((id) => {
      const limit = this.#limits.resources.find((item) => item.id === id)?.concurrency;
      return { id, ...(limit !== undefined && { limit }), active: this.#byResource.get(id) ?? 0, queued: queuedByResource.get(id) ?? 0 };
    });
    let inFlight = 0;
    for (const flight of this.#flights.values()) if (!flight.settled) inFlight++;
    return { limits: { ...(this.#limits.concurrency !== undefined && { concurrency: this.#limits.concurrency }),
      resources: this.#limits.resources.map((item) => structuredClone(item)) },
    active: this.#active, queued: this.#queue.length, queuedByPriority, resources, inFlight, operations: this.#live().length,
    totals: { ...this.#totals, audioSeconds: Math.round(this.#totals.audioSeconds * 1000) / 1000 } };
  }

  #open(operation: string): void {
    if (this.#closed) throw new FrameworkError("CLOSED", operation, "The Library context is closed");
  }

  /** Cancel every operation, refuse every waiting request and abort shared requests. Idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const operation of this.#live()) { try { operation.cancel(); } catch { /* closing continues */ } }
    for (const waiter of this.#queue.splice(0)) waiter.fail(new FrameworkError("CLOSED", "speech.generate", "The Library context closed"));
    for (const flight of this.#flights.values()) flight.controller.abort();
    this.#flights.clear();
  }
}

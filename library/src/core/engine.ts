import { FrameworkError, copyJson, isIdentifier, isRecord, providerKinds } from "../contracts/index.js";
import type { CloseReport, DetectionInput, Engine, EngineOptions, EnginePhase, Json, Lifecycle, ModuleSlot,
  ProviderDefinition, ProviderDetection, ProviderFamilies, ProviderInstance, ProviderKind, ProviderRegistration, Registrations,
  SecretResolver, ServiceProbe, TransientInstance } from "../contracts/index.js";
import { combineRecognitions } from "./detection.js";
import { Registry, validateInstance } from "./registry.js";

interface Claim { owned: boolean; borrowers: number }
// Identity claims prevent transferring a live resource already held by another Engine.
const claims = new WeakMap<Lifecycle, Claim>();
const emptySecrets = Object.freeze({ resolve: async () => undefined });

class FoundationEngine implements Engine {
  #phase: EnginePhase = "initializing";
  readonly #resources = new Map<Lifecycle, boolean>();
  readonly #pending = new Set<Promise<ProviderInstance>>();
  #close?: Promise<CloseReport>;

  constructor(private readonly registry: Registry, private readonly secrets = emptySecrets as NonNullable<EngineOptions["secretResolver"]>,
    private readonly probe?: ServiceProbe) {}

  get phase(): EnginePhase { return this.#phase; }

  #assertReady(): void {
    if (this.phase !== "ready") throw new FrameworkError("CLOSED", "engine", "Engine is not ready");
  }

  #claim(resource: Lifecycle, owned: boolean): void {
    if (!resource || typeof resource.close !== "function") {
      throw new FrameworkError("VALIDATION", "engine.resource", "Resource must implement close");
    }
    const claim = claims.get(resource);
    if (this.#resources.has(resource) || claim?.owned || (owned && claim?.borrowers)) {
      throw new FrameworkError("CONFLICT", "engine.resource", "Resource already has an incompatible lifecycle claim");
    }
    claims.set(resource, { owned, borrowers: (claim?.borrowers ?? 0) + Number(!owned) });
    this.#resources.set(resource, owned);
  }

  async #release(resource: Lifecycle, owned: boolean): Promise<void> {
    this.#resources.delete(resource);
    if (!owned) {
      const claim = claims.get(resource)!;
      if (--claim.borrowers === 0) claims.delete(resource);
    } else {
      // Keep the identity claimed even after close so a closed instance cannot be adopted again.
      await resource.close();
    }
  }

  async #disposeAll(): Promise<CloseReport> {
    let failedResources = 0;
    for (const [resource, owned] of [...this.#resources].reverse()) {
      try { await this.#release(resource, owned); } catch { failedResources++; }
    }
    return Object.freeze({ released: failedResources === 0, failedResources });
  }

  async initialize(options: EngineOptions): Promise<Engine> {
    try {
      for (const input of options.resources ?? []) {
        if (!input || (input.ownership !== undefined && input.ownership !== "owned" && input.ownership !== "borrowed")) {
          throw new FrameworkError("VALIDATION", "engine.resource", "Invalid resource ownership");
        }
        this.#claim(input.resource, input.ownership === "owned");
      }
      this.#phase = "ready";
      return this;
    } catch (cause) {
      const cleanup = await this.#disposeAll();
      this.#phase = "failed";

      if (cleanup.released && cause instanceof FrameworkError) throw cause;
      throw new FrameworkError("DEPENDENCY", "engine.initialize",
        cleanup.released ? "Engine initialization failed" : "Engine initialization failed and cleanup was incomplete", { cause });
    }
  }

  /** An owned instance for one operation. A Provider's own structured error (bad credential reference, invalid option) is surfaced as is. */
  #create<K extends ProviderKind>(definition: ProviderDefinition<K>, secrets: SecretResolver): Promise<ProviderFamilies[K]> {
    if (!isRecord(definition) || !providerKinds.some((kind) => kind === definition.kind) ||
        !isIdentifier(definition.implementationId) || !isIdentifier(definition.instanceId)) {
      throw new FrameworkError("VALIDATION", "provider.create", "Invalid provider definition");
    }
    const { kind, implementationId, instanceId } = definition;
    const registration = this.registry.provider(kind, implementationId);
    const config = copyJson(definition.config === undefined ? {} : definition.config);
    const surface = (cause: unknown) => cause instanceof FrameworkError;
    const pending = Promise.resolve().then(async () => {
      try { registration.validateConfig(config); } catch (cause) {
        if (surface(cause)) throw cause;
        throw new FrameworkError("VALIDATION", "provider.config", "Provider configuration was rejected", { cause });
      }
      let instance: ProviderFamilies[K];
      try { instance = await registration.create({ instanceId, config, secrets }); } catch (cause) {
        if (surface(cause)) throw cause;
        throw new FrameworkError("PROVIDER", "provider.create", "Provider initialization failed", { cause });
      }
      this.#claim(instance, true);
      try { validateInstance(kind, instanceId, instance); } catch (cause) {
        try { await this.#release(instance, true); } catch (cleanup) {
          throw new FrameworkError("PROVIDER", "provider.create", "Invalid provider cleanup failed",
            { cause: new AggregateError([cause, cleanup]) });
        }
        throw cause;
      }
      if (this.phase === "closing") {
        throw new FrameworkError("CLOSED", "provider.create", "Engine closed during provider initialization");
      }
      return instance;
    });
    this.#pending.add(pending);
    void pending.then(() => this.#pending.delete(pending), () => this.#pending.delete(pending));
    return pending;
  }

  async openTransient<K extends ProviderKind>(definition: ProviderDefinition<K>,
    options: { storedSecrets?: ReadonlyMap<string, string> } = {}): Promise<TransientInstance<ProviderFamilies[K]>> {
    this.#assertReady();
    const instance = await this.#create(definition, this.#secretsFor(options.storedSecrets));
    let released: Promise<void> | undefined;
    return Object.freeze({
      instance,
      release: () => released ??= this.#resources.has(instance) ? this.#release(instance, true) : Promise.resolve(),
    });
  }

  // `stored:NAME` names a secret held by the configuration itself; it never reaches the context resolver.
  #secretsFor(stored?: ReadonlyMap<string, string>): SecretResolver {
    return stored ? Object.freeze({
      resolve: async (ref: string) => ref.startsWith("stored:") ? stored.get(ref.slice(7)) : this.secrets.resolve(ref),
    }) : this.secrets;
  }

  async detectService(kind: ProviderKind, config: Json, options: { storedSecrets?: ReadonlyMap<string, string>; configured?: string;
    signal?: AbortSignal } = {}): Promise<ProviderDetection> {
    this.#assertReady();
    if (kind !== "tts" && kind !== "llm") throw new FrameworkError("VALIDATION", "provider.detect", "Detection is available for tts and llm services");
    if (!this.probe) throw new FrameworkError("CAPABILITY", "provider.detect", "This Library context has no detection probe");
    const started = performance.now();
    const evidence = await this.probe({ config, secrets: this.#secretsFor(options.storedSecrets), ...(options.signal && { signal: options.signal }) });
    if (this.phase !== "ready") throw new FrameworkError("CLOSED", "provider.detect", "The Library context closed during detection");
    return combineRecognitions(kind, evidence, this.registry.all(kind) as ProviderRegistration<ProviderInstance>[], {
      ...(options.configured && { configured: options.configured }), elapsedMs: Math.round(performance.now() - started) });
  }

  registration<K extends ProviderKind>(kind: K, implementationId: string) {
    this.#assertReady();
    return this.registry.find(kind, implementationId);
  }

  readonly modules: Engine["modules"] = Object.freeze({
    list: () => { this.#assertReady(); return this.registry.modules(); },
    find: (module: ModuleSlot, implementationId: string) => { this.#assertReady(); return this.registry.findModule(module, implementationId); },
  });

  readonly providers: Engine["providers"] = Object.freeze({
    list: () => { this.#assertReady(); return this.registry.list(); },
    info: (kind: ProviderKind, implementationId: string) => {
      this.#assertReady();
      return this.registry.list().find((item) => item.kind === kind && item.implementationId === implementationId);
    },
    detect: async (input: DetectionInput) => {
      const op = "provider.detect";
      if (!isRecord(input) || typeof input.endpoint !== "string" || (input.kind !== undefined && input.kind !== "tts" && input.kind !== "llm") ||
          (input.implementation !== undefined && !isIdentifier(input.implementation)) ||
          (input.authentication !== undefined && !isRecord(input.authentication))) {
        throw new FrameworkError("VALIDATION", op, "Expected { endpoint, kind?, authentication?, timeoutMs?, implementation?, signal? }");
      }
      const config = copyJson({ endpoint: input.endpoint, authentication: input.authentication ?? { mode: "none" },
        ...(input.timeoutMs !== undefined && { timeoutMs: input.timeoutMs }) });
      return this.detectService(input.kind ?? "tts", config, { ...(input.implementation && { configured: input.implementation }),
        ...(input.signal && { signal: input.signal }) });
    },
  });

  close(): Promise<CloseReport> {
    if (!this.#close) {
      this.#close = Promise.resolve().then(async () => {
        await Promise.allSettled([...this.#pending]);
        const report = await this.#disposeAll();
        this.#phase = "closed";

        return report;
      });
      this.#phase = "closing";
    }
    return this.#close;
  }
}

export async function initializeEngine(options: EngineOptions, defaults: Registrations, probe?: ServiceProbe): Promise<Engine> {
  if (!isRecord(options as unknown) || (options.resources !== undefined && !Array.isArray(options.resources)) ||
      (options.secretResolver !== undefined && typeof options.secretResolver?.resolve !== "function")) {
    throw new FrameworkError("VALIDATION", "engine.initialize", "Invalid engine options");
  }
  const registry = new Registry(defaults, options.registrations ?? {});
  return new FoundationEngine(registry, options.secretResolver, probe).initialize(options);
}

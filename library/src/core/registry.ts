import { Issues, parsePrompt } from "./configuration/document.js";
import { FrameworkError, directorModuleSlots, isIdentifier, isRecord, moduleSlots, providerKinds } from "../contracts/index.js";
import type { ImplementationInfo, ModuleInfo, ModuleRegistration, ModuleSlot, ProviderInstance, ProviderKind, ProviderFamilies,
  ProviderRegistration, Registrations } from "../contracts/index.js";

const operation = { llm: "analyze", tts: "synthesize", audio: "process" } as const;

export class Registry {
  readonly #providers = new Map<string, ProviderRegistration<ProviderInstance>>();
  readonly #modules = new Map<string, ModuleRegistration>();

  constructor(defaults: Registrations, custom: Registrations) {
    for (const registrations of [defaults, custom]) {
      if (!isRecord(registrations) || Object.keys(registrations)
        .some((key) => key !== "modules" && !providerKinds.some((kind) => kind === key))) {
        throw new FrameworkError("VALIDATION", "registry", "Invalid provider families");
      }
      this.#addModules(registrations.modules ?? []);
      for (const kind of providerKinds) {
        const entries = registrations[kind] ?? [];
        if (!Array.isArray(entries)) throw new FrameworkError("VALIDATION", "registry", "Expected provider registration array");
        const seen = new Set<string>();
        for (const registration of entries as readonly ProviderRegistration<ProviderInstance>[]) {
          if (!isRecord(registration) || !isIdentifier(registration.implementationId) ||
            typeof registration.version !== "string" || !registration.version.trim() ||
            typeof registration.create !== "function" || typeof registration.validateConfig !== "function" ||
            (registration.validateSettings !== undefined && typeof registration.validateSettings !== "function") ||
            (registration.voiceCatalog !== undefined && typeof registration.voiceCatalog !== "function") ||
            (registration.modelCapabilities !== undefined && typeof registration.modelCapabilities !== "function") ||
            (registration.recognize !== undefined && typeof registration.recognize !== "function") ||
            (registration.description !== undefined && (typeof registration.description !== "string" || registration.description.length > 1000)) ||
            (registration.discovery !== undefined && (!isRecord(registration.discovery) ||
              Object.values(registration.discovery).some((value) => value !== undefined && typeof value !== "boolean"))) ||
            (registration.label !== undefined && (typeof registration.label !== "string" || registration.label.length > 128))) {
            throw new FrameworkError("VALIDATION", "registry", "Invalid provider registration");
          }
          if (seen.has(registration.implementationId)) {
            throw new FrameworkError("CONFLICT", "registry", "Duplicate provider registration");
          }
          seen.add(registration.implementationId);
          this.#providers.set(`${kind}:${registration.implementationId}`, Object.freeze({ ...registration }));
        }
      }
    }
  }

  #addModules(entries: readonly ModuleRegistration[]) {
    if (!Array.isArray(entries)) throw new FrameworkError("VALIDATION", "registry", "Expected module registration array");
    const seen = new Set<string>();
    const needs = (value: unknown) => value === undefined || ["none", "optional", "required"].includes(String(value));
    for (const registration of entries as readonly unknown[] as ModuleRegistration[]) {
      if (!isRecord(registration as unknown) || !moduleSlots.includes(registration.module as ModuleSlot) ||
          !isIdentifier(registration.implementationId) || typeof registration.version !== "string" ||
          !registration.version.trim() || registration.version.length > 32 ||
          !["available", "planned"].includes(String(registration.runtime)) || !needs(registration.service) || !needs(registration.prompt) ||
          (registration.validateParameters !== undefined && typeof registration.validateParameters !== "function") ||
          (registration.run !== undefined && typeof registration.run !== "function") ||
          (registration.defaultPrompt !== undefined && !validDefaultPrompt(registration.defaultPrompt)) ||
          (registration.label !== undefined && (typeof registration.label !== "string" || registration.label.length > 128)) ||
          (registration.description !== undefined &&
            (typeof registration.description !== "string" || registration.description.length > 1000))) {
        throw new FrameworkError("VALIDATION", "registry", "Invalid module registration");
      }
      const key = `${registration.module}:${registration.implementationId}`;
      if (seen.has(key)) throw new FrameworkError("CONFLICT", "registry", "Duplicate module registration");
      seen.add(key);
      this.#modules.set(key, Object.freeze({ ...registration }));
    }
  }

  modules(): ModuleInfo[] {
    return [...this.#modules.values()].map((entry) => ({
      module: entry.module, implementationId: entry.implementationId, version: entry.version,
      ...(entry.label !== undefined && { label: entry.label }),
      ...(entry.description !== undefined && { description: entry.description }),
      runtime: entry.runtime, service: entry.service ?? "none", prompt: entry.prompt ?? "none",
      director: (directorModuleSlots as readonly string[]).includes(entry.module),
      ...(entry.defaultPrompt && { defaultPrompt: structuredClone(entry.defaultPrompt) }),
    }));
  }

  findModule(module: ModuleSlot, id: string): ModuleRegistration | undefined {
    return this.#modules.get(`${module}:${id}`);
  }

  list(): ImplementationInfo[] {
    return [...this.#providers].map(([key, entry]) => ({
      kind: key.split(":")[0] as ProviderKind, implementationId: entry.implementationId, version: entry.version,
      ...(entry.label !== undefined && { label: entry.label }),
      ...(entry.description !== undefined && { description: entry.description }),
      ...(entry.discovery !== undefined && { discovery: { models: entry.discovery.models === true, voices: entry.discovery.voices === true } }),
      detection: typeof entry.recognize === "function",
    }));
  }

  /** Registrations of one kind, in registration order (defaults first). */
  all<K extends ProviderKind>(kind: K): ProviderRegistration<ProviderFamilies[K]>[] {
    return [...this.#providers].filter(([key]) => key.startsWith(`${kind}:`))
      .map(([, entry]) => entry as ProviderRegistration<ProviderFamilies[K]>);
  }

  find<K extends ProviderKind>(kind: K, id: string): ProviderRegistration<ProviderFamilies[K]> | undefined {
    return this.#providers.get(`${kind}:${id}`) as ProviderRegistration<ProviderFamilies[K]> | undefined;
  }

  provider<K extends ProviderKind>(kind: K, id: string): ProviderRegistration<ProviderFamilies[K]> {
    const entry = this.find(kind, id);
    if (!entry) throw new FrameworkError("DEPENDENCY", "provider.resolve", `Provider implementation "${id}" is unavailable`);
    return entry;
  }

}

export function validateInstance(kind: ProviderKind, id: string, instance: ProviderInstance): void {
  const capabilities = instance?.capabilities;
  const method = operation[kind];
  const operations: readonly string[] = kind === "audio" ? ["probe", "convert", "concat"]
    : kind === "llm" ? ["analyze", "complete"] : [method];
  if (!instance || instance.id !== id || typeof instance.test !== "function" || typeof instance.close !== "function" ||
      typeof (instance as unknown as Record<string, unknown>)[method] !== "function" || !isRecord(capabilities) ||
      !Array.isArray(capabilities.operations) || capabilities.operations.length === 0 ||
      new Set(capabilities.operations).size !== capabilities.operations.length ||
      capabilities.operations.some((item) => !operations.includes(item)) ||
      !["none", "best-effort"].includes(capabilities.abort)) {
    throw new FrameworkError("CAPABILITY", "provider.create", "Provider instance or capabilities are invalid");
  }
  for (const optional of ["listModels", "listVoices", "complete"]) {
    const operation = (instance as unknown as Record<string, unknown>)[optional];
    if (operation !== undefined && typeof operation !== "function") {
      throw new FrameworkError("CAPABILITY", "provider.create", `Invalid ${optional} operation`);
    }
  }
  for (const flag of ["structuredOutput", "presentationInstructions", "referenceVoice", "streaming"] as const) {
    if (capabilities[flag] !== undefined && typeof capabilities[flag] !== "boolean") {
      throw new FrameworkError("CAPABILITY", "provider.create", "Invalid capability flag");
    }
  }
  const limit = capabilities.inputLimit;
  if (limit !== undefined && (!isRecord(limit) || !["utf8Bytes", "codePoints", "tokens"].includes(String(limit.unit)) ||
    typeof limit.max !== "number" || !Number.isSafeInteger(limit.max) || limit.max <= 0)) {
    throw new FrameworkError("CAPABILITY", "provider.create", "Invalid provider input limit");
  }
  const formats = capabilities.outputFormats;
  if (formats !== undefined && (!Array.isArray(formats) || formats.some((item) => !isIdentifier(item)))) {
    throw new FrameworkError("CAPABILITY", "provider.create", "Invalid audio format declaration");
  }
}

/** A module's default prompt must be a valid prompt definition (checked once, at registration). */
function validDefaultPrompt(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const issues = new Issues();
  return !!parsePrompt(issues, "defaultPrompt", { id: "default", purpose: "general", ...value }) && issues.list.length === 0;
}

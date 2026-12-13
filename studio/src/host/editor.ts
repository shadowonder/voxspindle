import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { FrameworkError } from "@voxspindle/library";
import type { AudioDecoderStatus, AudioInfo, ModelCapabilities, ModuleSlot, PreparedAudio, ProjectConfiguration, ProviderDetection,
  ServiceDefinition, ServiceDiscovery, VoiceDiscovery,
  SpeechAudio, SpeechTarget, VoxSpindle, CharacterSpeech, Workspace } from "@voxspindle/library";
import { errorCodes, parseRequest, record } from "../bridge/protocol.ts";
import type { AudioInfoView, CapabilityView, DecoderView, VoiceCatalogView, ErrorCode, FileFacts, Issue, LabView, ModelView, Notice, PreviewTarget,
  CredentialState, DirectorView, ProjectView, ReadinessView, RecentProject, Request, Response, Result, ServiceStatus, Snapshot, Take, WorkspaceView } from "../bridge/protocol.ts";
import type { ProjectIndex } from "./projects.ts";
import { Workbench } from "./workbench.ts";

/** Native capabilities the Host needs. Production uses Electrobun; tests and the smoke inject stubs. */
export interface HostPlatform {
  chooseConfigurationFile(purpose: "open" | "import" | "locate"): Promise<string | undefined>;
  /** An audio file for the Voice Lab (M4). */
  chooseAudioFile(): Promise<string | undefined>;
  chooseFolder(purpose: "new-project" | "save-project" | "export-project" | "duplicate-project" | "import-project" |
    "export-audio" | "new-workspace" | "open-workspace"): Promise<string | undefined>;
  confirm(question: { message: string; detail: string; confirm: string }): Promise<boolean>;
  reveal(path: string): void;
  copyText(text: string): void;
  /**
   * (M10) The machine-local secure credential store behind `local:NAME` references (the OS credential store in the
   * native Host). Without it, credentials can only be references or stored in a password-protected project file.
   */
  credentials?: { get(name: string): Promise<string | undefined>; set(name: string, value: string): Promise<void>;
    /** Used only to roll back an entry created by a failed save; entries a saved file may name are never deleted. */
    delete(name: string): Promise<void> };
}

const maxTakes = 12;
const maxLabBytes = 128 * 1024 * 1024;
const audioMime: Record<string, string> = { wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac", ogg: "audio/ogg", m4a: "audio/mp4",
  aac: "audio/aac", aiff: "audio/aiff", webm: "audio/webm" };

/** Replacing or closing the project would discard edits; the renderer asks the user and retries. */
class UnsavedChanges extends Error {}
/** An answer arrived for a project that is no longer active; it is dropped, never applied to the new one. */
class StaleResult extends Error {}

function failure(code: ErrorCode, message: string, issues: Issue[] = []): Response {
  return { ok: false, error: { code, message, issues } };
}

/** Error text may embed absolute paths from the Library; the renderer only ever sees file names. */
export function withoutPaths(message: string): string {
  return message
    // Windows drive and UNC paths, with either separator.
    .replace(/(?<![\w.])(?:[A-Za-z]:|\\\\[^\\/\s"'`]+)(?:[\\/][^\\/\s"'`]+)*[\\/]([^\\/\s"'`]+)/g, "$1")
    .replace(/(?<![:/\w.])(?:\/[^/\s"'`]+)+\/([^/\s"'`]+)/g, "$1");
}

/** Director Casting Preview sample (Human-specified). */
const castingSample = "使用这一个声线播放。";
function asFailure(cause: unknown): Response {
  if (cause instanceof FrameworkError) {
    const code = errorCodes.includes(cause.code as ErrorCode) ? cause.code as ErrorCode : "INTERNAL";
    return failure(code, withoutPaths(cause.message),
      (cause.issues ?? []).map((issue) => ({ ...issue, message: withoutPaths(issue.message) })));
  }
  console.error("Studio Host error", cause);
  return failure("INTERNAL", "Studio could not complete the request.");
}

function withExtension(name: string, extension: string): string {
  return name.toLowerCase().endsWith(`.${extension}`) ? name : `${name}.${extension}`;
}

const slug = (value: unknown) => String(value ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "").slice(0, 40) || "service";

/** The Voice Lab's working audio. Held only in this Host process; nothing is in the project until it is saved. */
interface LabState {
  sourceId: string;
  name: string;
  fromVoiceId: string | null;
  bytes: Uint8Array;
  info: AudioInfo;
  waveform: LabView["waveform"];
  prepared?: { view: NonNullable<LabView["prepared"]>; audio: PreparedAudio };
  /** Increments per preparation request; only the latest one is applied. */
  sequence: number;
}

interface ProjectSession {
  id: string;
  configuration: ProjectConfiguration;
  entryId: string | null;
  status: Map<string, ServiceStatus>;
  /** Discovery results per TTS service, kept while the service's connection (its fingerprint) is unchanged. */
  discovered: Map<string, ServiceDiscovery & { at: number; fingerprint: string }>;
  /** Discovery requests in flight; a second caller shares the running one. */
  discovering: Map<string, { fingerprint: string; promise: Promise<void> }>;
  /** Native voice catalogs per TTS service and model (`voiceKey`), kept while the service's connection is unchanged. */
  voiceCatalogs: Map<string, { fingerprint: string; at: number; result: VoiceDiscovery }>;
  /** Voice discovery requests in flight per service and model. */
  discoveringVoices: Map<string, { fingerprint: string; promise: Promise<void> }>;
  lab?: LabState;
  /** M5: the workspace open with this project's configuration. Closed with the session. */
  workspace?: Workspace;
  workspaceOpening?: string;
  characterDraftsDirty?: boolean;
  /** (M10) Whether each `local:` credential reference resolves on this computer. */
  credentialPresence: Map<string, boolean>;
}

/** What a service's model listing depends on: everything except its display fields and default model. */
const voiceKey = (serviceId: string, model: string) => `${serviceId}\n${model}`;
const fingerprintOf = (service: Record<string, unknown>) =>
  JSON.stringify(Object.entries(service).filter(([key]) => !["name", "description", "model"].includes(key)).sort(([a], [b]) => a < b ? -1 : 1));

const infoView = (info: AudioInfo): AudioInfoView => ({ format: info.format, bytes: info.bytes, codec: info.codec ?? null,
  sampleRate: info.sampleRate ?? null, channels: info.channels ?? null, bitsPerSample: info.bitsPerSample ?? null,
  durationSeconds: info.durationSeconds ?? null, decoder: info.decoder, problem: info.problem ? withoutPaths(info.problem) : null });

const capabilityView = (capabilities: ModelCapabilities): CapabilityView => ({
  model: capabilities.model, sources: [...capabilities.sources], profile: capabilities.profile ?? null, label: capabilities.label ?? null,
  description: capabilities.description ?? null, native: capabilities.voiceSources.native, reference: capabilities.voiceSources.reference,
  instructions: capabilities.instructions, languages: capabilities.languages ?? null, parameters: capabilities.parameters ?? null,
  referenceAudio: capabilities.referenceAudio ? { ...capabilities.referenceAudio } : null,
  voices: capabilities.voices?.map(({ voice, label, description, attributes }) => ({ voice, label, description, attributes })) ?? null,
});

const decoderView = (status: AudioDecoderStatus): DecoderView => ({ formats: { ...status.formats },
  external: status.external ? { name: status.external.name, available: status.external.available, version: status.external.version ?? null,
    reason: status.external.reason ?? null } : null });
interface Pending { purpose: "open" | "import"; path: string; discard: boolean; target?: string }

/** One controller per native window: Library context, recent projects, the active project and preview takes. */
export function createEditorHost(input: {
  createLibrary: () => Promise<VoxSpindle>;
  platform: HostPlatform;
  send: (notice: Notice) => void;
  index: ProjectIndex;
  home?: string;
}) {
  const { platform, send, index } = input;
  const home = input.home ?? homedir();
  let library: VoxSpindle | undefined;
  const ready = Promise.all([input.createLibrary(), index.load()]).then(([created]) => { library = created; });
  ready.catch((cause) => console.error("Studio could not start the voice Library", cause));

  let workbench: Workbench;
  ready.then(() => { workbench = new Workbench(library!, changed, withoutPaths); });
  let revision = 0;
  let session: string | undefined;
  let subscribed = false;
  let disposing = false;
  let dialog = false;
  let queued = false;
  let disposePromise: Promise<boolean> | undefined;
  let project: ProjectSession | undefined;
  let pending: Pending | undefined;
  let decoders: DecoderView | null = null;
  ready.then(() => library!.audio.decoders()).then((status) => { decoders = decoderView(status); changed(); }).catch(() => {});
  const facts = new Map<string, { facts: FileFacts | null; missing: boolean; problem: string | null }>();
  const takes: { view: Take; audio?: SpeechAudio; controller?: AbortController; done?: Promise<void>;
    /** M5: the workspace a character take was generated in (it can be saved there, once). */
    workspace?: Workspace }[] = [];

  function dropWorkspaceTakes(workspace: Workspace | undefined) {
    if (!workspace) return;
    for (let index = takes.length - 1; index >= 0; index--) {
      if (takes[index]!.workspace !== workspace) continue;
      takes[index]!.controller?.abort();
      takes.splice(index, 1);
    }
  }

  function changed() {
    revision++;
    if (!queued && subscribed && session && !disposing) {
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (subscribed && session && !disposing) {
          try { send({ session, revision }); } catch { /* View is gone. Snapshots stay authoritative. */ }
        }
      });
    }
  }

  const display = (folder: string) => folder === home ? "~" : folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
  const title = (path: string) => basename(path, extname(path));

  /** Refreshes run one at a time, so each compares against the state the previous one left. */
  let refreshing: Promise<void> = Promise.resolve();
  function refreshFacts(): Promise<void> {
    refreshing = refreshing.then(refreshOnce, refreshOnce);
    return refreshing;
  }

  async function refreshOnce(): Promise<void> {
    const vox = library;
    if (!vox) return;
    const before = JSON.stringify([...facts]) + JSON.stringify(index.list());
    await Promise.all(index.list().map(async (entry) => {
      try {
        const info = await vox.configurations.inspect(entry.path);
        facts.set(entry.id, { missing: false, problem: null, facts: { encoding: info.encoding, schemaVersion: info.schemaVersion,
          protected: info.protected, directorEnabled: info.directorEnabled, counts: info.counts } });
        if (info.name && info.name !== entry.name) await index.rename(entry.id, info.name);
      } catch (cause) {
        const missing = cause instanceof FrameworkError && cause.code === "IO" && /does not exist/.test(cause.message);
        facts.set(entry.id, { missing, facts: null,
          problem: missing ? null : withoutPaths(cause instanceof Error ? cause.message : "Cannot read this file") });
      }
    }));
    // Announce only real changes: an idle refresh must not disturb clients reconciling revisions.
    if (JSON.stringify([...facts]) + JSON.stringify(index.list()) !== before) changed();
  }

  function recent(): RecentProject[] {
    return index.list().map((entry) => {
      const known = facts.get(entry.id);
      return { id: entry.id, name: entry.name || title(entry.path), fileName: basename(entry.path), location: display(dirname(entry.path)),
        lastOpenedAt: entry.lastOpenedAt, current: project?.entryId === entry.id, missing: known?.missing ?? false,
        facts: known?.facts ?? null, problem: known?.problem ?? null };
    });
  }

  function projectView(active: ProjectSession): ProjectView {
    const config = active.configuration;
    const document = config.toJSON();
    const path = config.path ?? "";
    const voices: ProjectView["voices"] = {};
    for (const service of document.services) {
      if (service.kind !== "tts") continue;
      const catalog = config.services.voices(service.id);
      voices[service.id] = catalog ? { source: catalog.source, model: catalog.model, instructions: catalog.instructions,
        voices: catalog.voices.map(({ voice, label, description, attributes }) => ({ voice, label, description, attributes })) } : null;
    }
    const models: ProjectView["models"] = {};
    const discoveries = new Map<string, ServiceDiscovery & { at: number }>();
    const evidence = evidenceOf(active);
    for (const service of document.services) {
      if (service.kind !== "tts") continue;
      const canList = library!.services.info("tts", service.implementation)?.discovery?.voices === true;
      const fingerprint = fingerprintOf(service as unknown as Record<string, unknown>);
      const discovered = currentDiscovery(active, service as unknown as Record<string, unknown>);
      if (discovered) discoveries.set(service.id, discovered);
      const names = [...new Set([...(service.model ? [service.model] : []),
        ...document.voices.filter((voice) => voice.serviceId === service.id).map((voice) => voice.model ?? service.model ?? "").filter(Boolean),
        ...(discovered?.models.map((item) => item.model) ?? [])])];
      models[service.id] = names.flatMap((model): ModelView[] => {
        try {
          const capabilities = config.services.capabilities(service.id, { model });
          // Known only when the service answered its listing; a failed or impossible listing establishes nothing.
          const listed = discovered?.listing && discovered.reachable ? discovered.models.find((item) => item.model === model)?.listed ?? false : null;
          // Voices the service listed for this model replace a static catalog (remote identifiers win).
          const entry = active.voiceCatalogs.get(voiceKey(service.id, model));
          const catalog = entry?.fingerprint === fingerprint ? entry.result : undefined;
          const remote = catalog?.source === "remote" ? catalog : undefined;
          const running = active.discoveringVoices.get(voiceKey(service.id, model))?.fingerprint === fingerprint;
          const view = capabilityView(remote ? { ...capabilities, voices: remote.voices } : capabilities);
          const known = !!capabilities.voices?.length;
          const state: VoiceCatalogView["state"] = capabilities.voiceSources.native === "unsupported" ? "none" : running ? "discovering"
            : remote ? remote.voices.length ? "available" : "empty"
            : catalog?.listing && !catalog.reachable ? "failed" : canList ? "unqueried" : known ? "available" : "unknown";
          return [{ model, listed, isDefault: model === service.model, capabilities: view, remoteVoices: !!remote,
            voiceCatalog: { state, source: remote ? "remote" : known ? "static" : null, canList,
              diagnostics: (catalog?.diagnostics ?? []).map(withoutPaths) } }];
        } catch { return []; }
      });
    }
    const readiness: ProjectView["readiness"] = { voices: {}, presets: {} };
    const view = (target: SpeechTarget): ReadinessView => {
      const check = config.speech.check(target, { evidence });
      return { ready: check.ready, issues: check.issues.map((issue) => ({ ...issue, message: withoutPaths(issue.message) })) };
    };
    for (const voice of document.voices) readiness.voices[voice.id] = view({ voiceId: voice.id });
    for (const preset of document.presets) readiness.presets[preset.id] = view({ presetId: preset.id });
    const usage: ProjectView["usage"] = { voices: Object.fromEntries(document.voices.map((voice) => [voice.id, config.voices.references(voice.id)])) };
    const lab = active.lab;
    return {
      models, readiness, usage,
      discovery: Object.fromEntries([...discoveries].map(([id, item]) => [id, { reachable: item.reachable, listing: item.listing,
        diagnostics: item.diagnostics.map(withoutPaths),
        elapsedMs: item.elapsedMs, at: item.at }])),
      discovering: [...active.discovering.keys()],
      lab: lab ? { sourceId: lab.sourceId, name: lab.name, fromVoiceId: lab.fromVoiceId, source: infoView(lab.info), waveform: lab.waveform,
        prepared: lab.prepared?.view ?? null } : null,
      workspace: active.workspace && !active.workspace.closed ? workspaceView(active.workspace, active.workspaceOpening!) : null,
      session: active.id, entryId: active.entryId,
      name: document.metadata.name || title(path), fileName: basename(path), location: display(dirname(path)),
      schemaVersion: config.schemaVersion, origin: config.origin, migratedFrom: config.migratedFrom ?? null, dirty: config.dirty,
      protection: { ...config.protection },
      document: document as unknown as ProjectView["document"],
      issues: config.validate().issues.map((issue) => ({ ...issue, message: withoutPaths(issue.message) })),
      credentials: config.credentials.list().map(({ name, usedBy }) => ({ name, usedBy })),
      voices, serviceStatus: Object.fromEntries(active.status),
      credentialState: Object.fromEntries(document.services.map((service) => [service.id, credentialState(active, service)])),
      director: directorView(active),
    };
  }

  /** Where a service's credential comes from and whether it is usable here (M10). No value is ever read for the view. */
  function credentialState(active: ProjectSession, service: ServiceDefinition): CredentialState {
    const ref = service.authentication.mode === "none" ? "" : service.authentication.credentialRef;
    if (!ref) return "none";
    if (ref.startsWith("stored:")) return active.configuration.credentials.has(ref.slice(7)) ? "project" : "missing";
    if (ref.startsWith("local:")) {
      const present = active.credentialPresence.get(ref);
      return present === undefined ? "checking" : present ? "local" : "missing";
    }
    return "reference";
  }

  /**
   * Director state for the renderer (M10): the Library's local readiness, plus the one fact only the Host knows, whether
   * the Director service's machine-local credential exists here. No service is called.
   */
  function directorView(active: ProjectSession): DirectorView {
    const readiness = active.configuration.director.readiness();
    const issues = readiness.issues.map((issue) => ({ ...issue, message: withoutPaths(issue.message) }));
    const service = readiness.serviceId ? active.configuration.services.get(readiness.serviceId) : undefined;
    if (service && credentialState(active, service) === "missing") {
      issues.push({ severity: "error", path: `services/${service.id}/authentication/credentialRef`, code: "credential.unavailable",
        message: `The credential for "${service.name}" is not saved on this computer. Enter it again in Services.` });
    }
    const state = readiness.state === "off" ? "off" : issues.length ? "unavailable" : "ready";
    return { state, issues, serviceId: readiness.serviceId ?? null, model: readiness.model ?? null,
      modules: readiness.modules.map((item) => ({ ...item })) };
  }

  /** The open workspace as the renderer sees it: everything decided by the Library (validation, readiness). */
  function workspaceView(workspace: Workspace, opening: string): WorkspaceView {
    // Studio opens only persisted workspaces, always with the session's configuration (M7 widened these types).
    const config = workspace.configuration!;
    const directory = workspace.directory!;
    const association = workspace.association;
    const label = (reference: { name: string; fileName?: string }) => `${reference.name || "Untitled"}${reference.fileName ? ` (${reference.fileName})` : ""}`;
    const issueView = (issue: Issue) => ({ severity: issue.severity, path: issue.path, code: issue.code, message: withoutPaths(issue.message) });
    const validation = workspace.validate();
    const characters = workspace.characters.list().map((character) => {
      const resolution = workspace.characters.resolve(character.id);
      const assignment = resolution.assignment;
      const voice = assignment?.voice;
      const speaks = !assignment ? null : !assignment.resolved ? `${assignment.type === "voice" ? "Voice" : "Preset"} "${assignment.id}" is missing`
        : `${assignment.preset ? `${assignment.preset.name} · ` : ""}${voice?.name ?? assignment.voiceId} — ${String(config.services.get(voice!.serviceId)?.name ?? voice!.serviceId)} · ` +
          `${voice?.model ?? config.services.get(voice!.serviceId)?.model ?? "service default model"} · ` +
          `${voice?.source.type === "reference" ? "reference recording" : `speaker ${voice?.source.type === "native" ? voice.source.speaker : ""}`}`;
      const check = workspace.speech.check({ characterId: character.id });
      return { id: character.id, name: character.name, description: character.description, aliases: character.aliases,
        attributes: character.attributes as Record<string, unknown>, effective: resolution.attributes.character as Record<string, unknown>,
        voice: character.voice ?? null, speaks: speaks && withoutPaths(speaks),
        readiness: { ready: check.ready, issues: check.issues.map((issue) => ({ ...issue, message: withoutPaths(issue.message) })) },
        issues: validation.issues.filter((issue) => issue.path === `characters/${character.id}` || issue.path.startsWith(`characters/${character.id}/`)).map(issueView) };
    });
    const generations = workspace.generations.list().slice(0, 500).map((record) => ({ id: record.id, characterId: record.characterId,
      characterName: record.characterName, assignment: record.assignment.type === "voice" ? `voice ${record.assignment.voiceId}` : `preset ${record.assignment.presetId}`,
      voice: record.source === "reference" ? "reference" : record.voice, serviceId: record.serviceId, model: record.model, text: record.text.slice(0, 500),
      createdAt: record.createdAt, path: record.audio.path, format: record.audio.format, durationSeconds: record.audio.durationSeconds ?? null, bytes: record.audio.bytes }));
    return { id: workspace.id, opening, name: workspace.metadata.name, description: workspace.metadata.description, folderName: basename(directory),
      location: display(dirname(directory)),
      association: { recorded: association.recorded ? label(association.recorded) : null, current: label(association.current!), changed: association.changed },
      issues: validation.issues.filter((issue) => !issue.path.startsWith("characters/")).map(issueView), characters, generations,
      runs: workbench.runs.map((item) => ({ ...item, durationSeconds: item.durationSeconds ?? null, problem: item.problem ? withoutPaths(item.problem) : null })),
      cache: workbench.cache };
  }

  function snapshot(): Snapshot {
    return {
      revision,
      workbench: workbench.view(),
      projects: recent(),
      project: project ? projectView(project) : null,
      pendingUnlock: pending ? { fileName: basename(pending.path), purpose: pending.purpose } : null,
      // The deterministic mocks exist for automated tests; they produce no playable audio.
      implementations: library!.services.list()
        .filter((item) => (item.kind === "tts" || item.kind === "llm") && item.implementationId !== "mock")
        .map((item) => ({ kind: item.kind as "tts" | "llm", id: item.implementationId, label: item.label ?? item.implementationId,
          description: item.description ?? "", discovery: item.discovery ? { ...item.discovery } : null })),
      modules: library!.modules.list().map((item) => ({ module: item.module, implementationId: item.implementationId,
        version: item.version, label: item.label ?? item.implementationId, description: item.description ?? "", runtime: item.runtime,
        service: item.service, prompt: item.prompt, director: item.director })),
      takes: takes.map((take) => ({ ...take.view })),
      decoders,
    };
  }

  const ok = (owner: string, result: Result = { kind: "none" }): Response =>
    ({ ok: true, session: owner, snapshot: snapshot(), result });

  /** Run a native dialog. Its answer is discarded if the session ended while it was open. */
  async function withDialog<T>(owner: string, open: () => Promise<T>): Promise<T | undefined> {
    if (dialog) throw new FrameworkError("CONFLICT", "studio.dialog", "Finish the open dialog first.");
    dialog = true;
    try {
      const answer = await open();
      if (disposing || session !== owner) throw new FrameworkError("UNAVAILABLE", "studio.dialog", "The Studio session ended.");
      return answer;
    } finally { dialog = false; }
  }

  async function confirmWorkspaceLeave(owner: string, current: ProjectSession) {
    if (!current.characterDraftsDirty) return true;
    const opening = current.workspaceOpening;
    const confirmed = await withDialog(owner, () => platform.confirm({
      message: "Discard unsaved Character edits?",
      detail: "Leaving this workspace discards the edits. Cancel to return and save them.",
      confirm: "Discard edits",
    }));
    if (project !== current || current.workspaceOpening !== opening) throw new StaleResult();
    return confirmed === true;
  }

  function requireClean(discard: boolean) {
    if ((workbench.dirty || workbench.draftDirty) && !discard) throw new UnsavedChanges("This Script has unsaved changes.");
    if (project?.characterDraftsDirty && !discard) {
      throw new UnsavedChanges("This workspace has unsaved Character edits.");
    }
    if (project?.configuration.dirty && !discard) {
      throw new UnsavedChanges(`${projectView(project).name} has unsaved changes.`);
    }
  }

  function active(): ProjectSession {
    if (!project) throw new FrameworkError("VALIDATION", "studio.project", "Open or create a project first.");
    return project;
  }

  /** Abort and forget everything that belongs to the active project: preview work, audio, test results, secrets. */
  function closeSession() {
    for (const take of takes) take.controller?.abort();
    takes.length = 0;
    if (project) project.lab = undefined;
    if (project?.workspace !== workbench?.workspace) void project?.workspace?.close().catch(() => { /* already closed with the Library */ });
    workbench?.cancel(true);
    if (workbench) { void workbench.dispose().catch(() => {}); void workbench.workspace.close().catch(() => {}); workbench = new Workbench(library!, changed, withoutPaths); }
    project?.configuration.close();
    project = undefined;
  }

  async function activate(configuration: ProjectConfiguration) {
    closeSession();
    const path = configuration.path!;
    const entry = await index.touch(path, configuration.metadata.name || title(path));
    project = { id: randomUUID(), configuration, entryId: entry.id, status: new Map(), discovered: new Map(), discovering: new Map(),
      voiceCatalogs: new Map(), discoveringVoices: new Map(), credentialPresence: new Map() };
    workbench.useConfiguration(configuration);
    syncWorkbench();
    pending = undefined;
    changed();
    void refreshFacts();
    void checkCredentials(project);
  }

  function syncWorkbench() {
    if (!project) return;
    if (project.workspace === workbench.workspace) return;
    const previous = project.workspace;
    dropWorkspaceTakes(previous);
    project.workspace = workbench.workspace.transient ? undefined : workbench.workspace;
    project.workspaceOpening = project.workspace ? workbench.opening : undefined;
    project.characterDraftsDirty = false;
  }

  async function saveWithConfirmation(owner: string, save: (overwrite: boolean) => Promise<unknown>, question: string): Promise<boolean> {
    try { await save(false); return true; } catch (cause) {
      if (!(cause instanceof FrameworkError) || cause.code !== "CONFLICT") throw cause;
      const replace = await withDialog(owner, () => platform.confirm({ message: question,
        detail: withoutPaths(cause.message), confirm: "Replace" }));
      if (!replace) return false;
      await save(true);
      return true;
    }
  }

  /** The result of an awaited call must still belong to the project that started it. */
  function requireWorkspace(current: ProjectSession): Workspace {
    if (!current.workspace || current.workspace.closed) throw new FrameworkError("VALIDATION", "studio.workspace", "Open or create a workspace first.");
    return current.workspace;
  }

  function still(owner: ProjectSession | undefined) {
    if (project !== owner) throw new StaleResult();
  }

  async function openPath(path: string, purpose: "open", discard: boolean, password?: string) {
    const vox = library!;
    const before = project;
    let opened: ProjectConfiguration;
    try {
      opened = await vox.configurations.open(path, password !== undefined ? { password } : {});
    } catch (cause) {
      if (cause instanceof FrameworkError && cause.code === "LOCKED") {
        pending = { purpose, path, discard };
        changed();
      }
      throw cause;
    }
    if (project !== before) { opened.close(); throw new StaleResult(); }
    await activate(opened);
  }

  async function importPath(owner: string, source: string, discard: boolean, password?: string) {
    const vox = library!;
    let target = pending?.purpose === "import" && pending.path === source ? pending.target : undefined;
    if (!target) {
      const folder = await withDialog(owner, () => platform.chooseFolder("import-project"));
      if (folder === undefined) return false;
      target = join(folder, withExtension(title(source), "vox"));
    }
    if (target === source) throw new FrameworkError("VALIDATION", "studio.import", "Choose a different folder: importing copies the project.");
    const options = password !== undefined ? { password } : {};
    try {
      const migrate = (overwrite: boolean) => vox.configurations.migrate(source, target!, { ...options, overwrite });
      if (!await saveWithConfirmation(owner, migrate, `${basename(target)} already exists. Replace it with the imported project?`)) return false;
    } catch (cause) {
      if (cause instanceof FrameworkError && cause.code === "LOCKED") {
        pending = { purpose: "import", path: source, discard, target };
        changed();
      }
      throw cause;
    }
    pending = undefined;
    await openPath(target, "open", discard, password);
    return true;
  }

  /**
   * Save a service draft. A credential value is written under a fresh name so a failed save changes nothing: `local`
   * (default, M10) keeps it in this computer's secure credential store and the project only names it (`local:NAME`);
   * `stored` keeps it encrypted in the project file, which then needs a project password. An entry of the local store
   * is never deleted once a file may name it (a copy or the saved file could still refer to it).
   */
  async function saveService(current: ProjectSession, request: Extract<Request, { op: "saveService" }>) {
    const config = current.configuration;
    const draft: Record<string, unknown> = { ...request.service };
    const auth: Record<string, unknown> = record(draft.authentication) ? { ...draft.authentication } : { mode: "none" };
    const existing = request.originalId === null ? undefined : config.services.get(request.originalId);
    const existingRef = existing && existing.authentication.mode !== "none" ? existing.authentication.credentialRef : undefined;
    const previousStored = existingRef?.startsWith("stored:") ? existingRef.slice(7) : undefined;
    const value = request.secret !== null && request.secret !== "" ? request.secret : undefined;
    let created: string | undefined;
    let local: string | undefined;
    if (auth.mode !== "none" && auth.credentialSource === "stored") {
      if (value) {
        const base = slug(draft.id ?? request.originalId ?? draft.name);
        let name = base;
        for (let index = 2; config.credentials.has(name); index++) name = `${base}-${index}`;
        config.credentials.set(name, value);
        created = name;
        auth.credentialRef = `stored:${name}`;
      } else if (previousStored) auth.credentialRef = `stored:${previousStored}`;
      else throw new FrameworkError("VALIDATION", "studio.service", "Enter the credential to store in this project.");
    } else if (auth.mode !== "none" && auth.credentialSource === "local") {
      if (value) {
        if (!platform.credentials) throw new FrameworkError("DEPENDENCY", "studio.service", "This computer's secure credential storage is not available.");
        local = `vox-${randomUUID()}`;
        await platform.credentials.set(local, value);
        current.credentialPresence.set(`local:${local}`, true);
        auth.credentialRef = `local:${local}`;
      } else if (existingRef?.startsWith("local:")) auth.credentialRef = existingRef;
      else throw new FrameworkError("VALIDATION", "studio.service", "Enter the API key or token to save on this computer.");
    }
    delete auth.credentialSource;
    draft.authentication = auth;
    try {
      still(current);
      if (request.originalId === null) {
        config.services.create(Object.fromEntries(Object.entries(draft).filter(([, value]) => value !== null)) as never);
      } else config.services.update(request.originalId, draft as never);
    } catch (cause) {
      if (created) config.credentials.delete(created);
      if (local) await platform.credentials!.delete(local).catch(() => {});
      throw cause;
    }
    if (previousStored && !config.credentials.list().find((item) => item.name === previousStored)?.usedBy.length) {
      config.credentials.delete(previousStored);
    }
  }

  /** Whether the `local:` credentials the project names exist on this computer; checked once per opening and reference. */
  async function checkCredentials(current: ProjectSession) {
    const store = platform.credentials;
    for (const service of current.configuration.services.list()) {
      const ref = service.authentication.mode === "none" ? "" : service.authentication.credentialRef;
      if (!ref.startsWith("local:") || current.credentialPresence.has(ref)) continue;
      current.credentialPresence.set(ref, store ? (await store.get(ref.slice(6)).catch(() => undefined)) !== undefined : false);
      if (project === current) changed();
    }
  }

  /** The discovery result of a service, if it was made for the service's current connection. */
  function currentDiscovery(current: ProjectSession, service: Record<string, unknown>) {
    const found = current.discovered.get(String(service.id));
    return found && found.fingerprint === fingerprintOf(service) ? found : undefined;
  }

  /**
   * Discover one TTS service through the Library (non-destructive). A current result is reused unless `refresh`;
   * a running request for the same connection is shared. Results for a closed project, or overtaken by a newer
   * request, are dropped. A failure is kept as an unreachable result, so it is not retried until asked.
   */
  function discover(current: ProjectSession, id: string, refresh: boolean): Promise<void> {
    const service = current.configuration.services.get(id) as unknown as Record<string, unknown> | undefined;
    if (!service || service.kind !== "tts") return Promise.reject(new FrameworkError("VALIDATION", "studio.discover", `"${id}" is not a TTS service.`));
    const fingerprint = fingerprintOf(service);
    const running = current.discovering.get(id);
    if (running && running.fingerprint === fingerprint) return running.promise;
    if (!refresh && currentDiscovery(current, service)) return Promise.resolve();
    const started = Date.now();
    const fail = (cause: unknown) => {
      if (cause instanceof FrameworkError && (cause.code === "CANCELLED" || cause.code === "CLOSED")) throw cause;
      return cause instanceof Error ? cause.message : "Discovery failed.";
    };
    // Native voices of one model are listed too when the implementation declares remote voice discovery: the default
    // model, or else the only model the service listed. Other models are listed on request (`discoverVoices`).
    const listsVoices = library!.services.info("tts", String(service.implementation))?.discovery?.voices === true;
    const promise: Promise<void> = current.configuration.services.discover(id).catch((cause): ServiceDiscovery =>
      ({ serviceId: id, reachable: false, listing: true, models: [], elapsedMs: Date.now() - started, diagnostics: [fail(cause)] }))
      .then(async (result) => {
        if (project !== current || current.discovering.get(id)?.promise !== promise) return;
        current.discovered.set(id, { ...result, at: Date.now(), fingerprint });
        const listed = result.models.filter((item) => item.listed).map((item) => item.model);
        const model = service.model ? String(service.model) : listed.length === 1 ? listed[0] : undefined;
        if (listsVoices && result.reachable && model && listed.includes(model)) {
          await discoverVoicesOf(current, id, model, refresh).catch(() => { /* kept as the model's catalog state */ });
        }
      }).finally(() => {
        if (current.discovering.get(id)?.promise === promise) current.discovering.delete(id);
        if (project === current) changed();
      });
    current.discovering.set(id, { fingerprint, promise });
    changed();
    return promise;
  }

  /**
   * The native voices of one model of a TTS service (Library `services.discoverVoices`, non-destructive). Cached per
   * service, model and connection; a running request is shared; results for a closed project, an overtaken request
   * or a changed connection are dropped. A failed listing is kept as the model's catalog state until asked again.
   */
  function discoverVoicesOf(current: ProjectSession, id: string, model: string, refresh: boolean): Promise<void> {
    const service = current.configuration.services.get(id) as unknown as Record<string, unknown> | undefined;
    if (!service || service.kind !== "tts") return Promise.reject(new FrameworkError("VALIDATION", "studio.voices", `"${id}" is not a TTS service.`));
    const fingerprint = fingerprintOf(service);
    const key = voiceKey(id, model);
    const running = current.discoveringVoices.get(key);
    if (running && running.fingerprint === fingerprint) return running.promise;
    if (!refresh && current.voiceCatalogs.get(key)?.fingerprint === fingerprint) return Promise.resolve();
    const store = (result: VoiceDiscovery) => {
      if (project === current && current.discoveringVoices.get(key)?.promise === promise) {
        current.voiceCatalogs.set(key, { fingerprint, at: Date.now(), result });
      }
    };
    const promise: Promise<void> = current.configuration.services.discoverVoices(id, { model }).then(store, (cause) => {
      if (cause instanceof FrameworkError && (cause.code === "CANCELLED" || cause.code === "CLOSED")) return;
      store({ serviceId: id, model, source: "none", listing: true, reachable: false, voices: [], elapsedMs: 0,
        diagnostics: [cause instanceof Error ? cause.message : "Voice discovery failed."] });
    }).finally(() => {
      if (current.discoveringVoices.get(key)?.promise === promise) current.discoveringVoices.delete(key);
      if (project === current) changed();
    });
    current.discoveringVoices.set(key, { fingerprint, promise });
    changed();
    return promise;
  }

  /** What discovery established for the services' current connections: evidence for Library readiness checks. */
  function evidenceOf(current: ProjectSession): { services: ServiceDiscovery[]; voices: VoiceDiscovery[] } {
    const services: ServiceDiscovery[] = [];
    const voices: VoiceDiscovery[] = [];
    for (const service of current.configuration.toJSON().services) {
      if (service.kind !== "tts") continue;
      const fingerprint = fingerprintOf(service as unknown as Record<string, unknown>);
      const discovered = currentDiscovery(current, service as unknown as Record<string, unknown>);
      if (discovered) services.push(discovered);
      for (const [key, entry] of current.voiceCatalogs) {
        if (key.startsWith(`${service.id}\n`) && entry.fingerprint === fingerprint) voices.push(entry.result);
      }
    }
    return { services, voices };
  }

  /** A preview target from the renderer as a Library speech target. The Voice Lab's audio stays in the Host. */
  function speechTarget(current: ProjectSession, target: PreviewTarget): SpeechTarget {
    if ("presetId" in target) return { presetId: target.presetId };
    if ("characterId" in target) throw new FrameworkError("VALIDATION", "studio.speech", "A character speaks through its workspace.");
    const use = { ...(target.parameters !== undefined && { parameters: target.parameters as never }),
      ...("prompt" in target && target.prompt !== undefined && { prompt: target.prompt }) };
    if ("voiceId" in target) return { voiceId: target.voiceId, ...use };
    if ("voice" in target) return { voice: target.voice as never, ...use };
    const lab = current.lab;
    if (!lab) throw new FrameworkError("VALIDATION", "studio.lab", "Choose reference audio in the Voice Lab first.");
    // Only audio prepared for this very model is used: never the raw source or a preparation for another model.
    if (!lab.prepared || lab.prepared.view.serviceId !== target.lab.serviceId || lab.prepared.view.model !== target.lab.model) {
      throw new FrameworkError("VALIDATION", "studio.lab", "The reference audio is still being prepared for this model.");
    }
    return { voice: { serviceId: target.lab.serviceId, ...(target.lab.model && { model: target.lab.model }),
      source: { type: "reference", audio: lab.prepared.audio.bytes, transcript: target.lab.transcript } }, ...use };
  }

  /** `long` (M6, characters only): technical segmentation, one request per chunk and assembly, through the workspace cache. */
  function startGeneration(current: ProjectSession, target: PreviewTarget, text: string, label: string, long = false) {
    const config = current.configuration;
    if (takes.some((take) => take.view.state === "running")) {
      throw new FrameworkError("CONFLICT", "studio.generate", "A preview is already generating. Wait or cancel it first.");
    }
    const workspace = "characterId" in target ? current.workspace : undefined;
    if ("characterId" in target) {
      if (!workspace || workspace.closed) throw new FrameworkError("VALIDATION", "studio.generate", "Open a workspace first.");
      const check = workspace.speech.check({ characterId: target.characterId }); // the Library's reasons, before any request
      if (!check.ready) throw new FrameworkError("VALIDATION", "studio.generate", check.issues[0]?.message ?? "This character cannot speak yet.");
    }
    const character = "characterId" in target ? workspace!.characters.get(target.characterId)! : undefined;
    const speech: SpeechTarget = character ? (character.voice!.type === "voice" ? { voiceId: character.voice!.voiceId }
      : { presetId: character.voice!.presetId }) : speechTarget(current, target);
    const settings = config.speech.resolve(speech); // the first reason it is not ready surfaces immediately
    const kind: Take["kind"] = character ? "character" : "presetId" in target ? "preset" : "voiceId" in target ? "voice" : "lab" in target ? "lab" : "draft";
    const sourceId = character ? character.id : "presetId" in target ? target.presetId : "voiceId" in target ? target.voiceId : null;
    const controller = new AbortController();
    const view: Take = {
      id: randomUUID(), state: "running", kind, sourceId, label: label || (sourceId ?? "Draft"), text: text.slice(0, 2000),
      voice: settings.source === "reference" ? `reference (${settings.reference?.durationSeconds ?? 0} s)` : settings.voice,
      prompt: settings.instructions, startedAt: Date.now(), elapsedMs: null, error: null, audio: null, saveable: false, savedAs: null,
    };
    const entry: (typeof takes)[number] = { view, controller, ...(workspace && { workspace }) };
    takes.unshift(entry);
    for (let index = takes.length - 1; takes.length > maxTakes && index >= 0; index--) {
      if (takes[index]!.view.state !== "running") takes.splice(index, 1);
    }
    const generation: Promise<SpeechAudio> = character && long
      ? workspace!.speech.generateLong({ characterId: character.id, text, signal: controller.signal }) // nothing is written until saved
      : character
      ? workspace!.speech.generate({ characterId: character.id, text, signal: controller.signal }) // nothing is written until saved
      : config.speech.generate({ ...speech, text, signal: controller.signal } as never);
    entry.done = generation.then((audio) => {
      // The project or workspace was closed or switched: drop the late result.
      if (!takes.includes(entry) || (workspace && (current.workspace !== workspace || workspace.closed))) return;
      entry.audio = audio;
      entry.view = { ...entry.view, state: "succeeded", elapsedMs: audio.elapsedMs, saveable: !!workspace, audio: {
        format: audio.format, mimeType: audio.mimeType, bytes: audio.bytes.length,
        durationSeconds: audio.audio?.durationSeconds ?? null, sampleRate: audio.audio?.sampleRate ?? null } };
    }, (cause) => {
      if (!takes.includes(entry)) return;
      const failed = asFailure(cause);
      const error = failed.ok ? { code: "INTERNAL", message: "Generation failed." } : failed.error;
      entry.view = { ...entry.view, state: error.code === "CANCELLED" ? "cancelled" : "failed",
        elapsedMs: Date.now() - entry.view.startedAt, error: { code: error.code, message: error.message } };
    }).finally(() => {
      entry.controller = undefined;
      if (takes.includes(entry)) changed();
    });
  }

  /** Load audio into the Voice Lab: facts and a waveform from the Library. */
  async function labLoad(current: ProjectSession, bytes: Uint8Array, name: string, fromVoiceId: string | null) {
    const vox = library!;
    const info = await vox.audio.inspect(bytes);
    let waveform: LabView["waveform"] = null;
    if (info.decoder !== "unavailable") {
      const shape = await vox.audio.waveform(bytes, { points: 600 });
      waveform = { durationSeconds: shape.durationSeconds, min: shape.min, max: shape.max };
    }
    still(current);
    current.lab = { sourceId: randomUUID(), name, fromVoiceId, bytes, info, waveform, sequence: 0 };
  }

  async function handle(request: Exclude<Request, { op: "connect" }>, owner: string): Promise<Response> {
    const vox = library!;
    if (["saveService", "deleteService", "saveVoice", "deleteVoice", "savePreset", "deletePreset", "updateDefaults",
      "saveModule", "updateDirector", "saveAttribute", "deleteAttribute", "labSave", "saveCharacter", "deleteCharacter"].includes(request.op)) workbench.resetProgressive();
    switch (request.op) {
      case "workbench": {
        active();
        if (["new", "open", "delete"].includes(request.action) && workbench.dirty) {
          if (!await withDialog(owner, () => platform.confirm({ message: "Discard unsaved Script changes?", detail: "Save the Script first to keep your changes.", confirm: "Discard changes" }))) return ok(owner, { kind: "cancelled" });
        }
        await workbench.enqueue(request.action, request.data, request.opening, request.digest); syncWorkbench(); changed(); return ok(owner);
      }
      case "workbenchWorkspace": {
        active();
        workbench.idle();
        if (project && !await confirmWorkspaceLeave(owner, project)) return ok(owner, { kind: "cancelled" });
        if (workbench.dirty && !await withDialog(owner, () => platform.confirm({ message: "Discard unsaved Script changes?", detail: "Save the current Script before switching Workspace.", confirm: "Discard changes" }))) return ok(owner, { kind: "cancelled" });
        const opening = workbench.opening;
        const folder = await withDialog(owner, () => platform.chooseFolder(request.create ? "new-workspace" : "open-workspace"));
        if (!folder) return ok(owner, { kind: "cancelled" });
        workbench.check(opening, workbench.script.source.sha256);
        const destination = await vox.workspaces[request.create ? "create" : "open"](folder, { ...(project && { configuration: project.configuration }) });
        await workbench.replaceWorkspace(destination); syncWorkbench(); changed(); return ok(owner);
      }
      case "workbenchSave": {
        active();
        if (request.opening !== workbench.opening) throw new StaleResult();
        workbench.idle();
        if (!workbench.workspace.transient) { await workbench.save(); return ok(owner, { kind: "saved", label: workbench.script.name }); }
        const digest = workbench.script.source.sha256;
        const folder = await withDialog(owner, () => platform.chooseFolder(request.create ? "new-workspace" : "open-workspace"));
        if (!folder) return ok(owner, { kind: "cancelled" });
        workbench.check(request.opening, digest);
        const destination = await vox.workspaces[request.create ? "create" : "open"](folder, { ...(project && { configuration: project.configuration }) });
        try {
          const { conflicts } = await destination.checkImport(workbench.workspace, { scripts: [workbench.script], decisions: request.decisions });
          if (conflicts.length) {
            // Explicitly offer non-destructive copies and keeping established Casting/Context.
            const accepted = await withDialog(owner, () => platform.confirm({ message: "Workspace contains conflicting data", detail: conflicts.map((item) => item.message).join("\n") + "\nSave a Script copy, copy conflicting Characters and keep existing Context?", confirm: "Save copy and keep existing data" }));
            if (!accepted) { await destination.close(); return ok(owner, { kind: "cancelled" }); }
            const decisions: any = { scripts: {}, characters: {}, context: "keep" };
            for (const conflict of conflicts) {
              if (conflict.kind === "script") decisions.scripts[conflict.id!] = "copy";
              if (conflict.kind === "character") decisions.characters[conflict.id!] = "copy";
            }
            await workbench.firstSave(destination, { decisions });
          } else await workbench.firstSave(destination, { decisions: request.decisions });
        } catch (cause) { if (workbench.workspace !== destination) await destination.close(); throw cause; }
        syncWorkbench(); changed(); return ok(owner, { kind: "saved", label: workbench.script.name });
      }
      case "workbenchAudio": case "workbenchExport": {
        active();
        if (request.opening !== workbench.opening || request.run !== workbench.run?.id) throw new StaleResult();
        const audio = await workbench.audio(request.op === "workbenchAudio" ? request.segmentId : null);
        if (request.op === "workbenchAudio") return ok(owner, { kind: "audio", mimeType: audio.mimeType, data: Buffer.from(audio.bytes!).toString("base64") });
        const folder = await withDialog(owner, () => platform.chooseFolder("export-audio"));
        if (!folder) return ok(owner, { kind: "cancelled" });
        if (request.opening !== workbench.opening || request.run !== workbench.run?.id) throw new StaleResult();
        await saveWithConfirmation(owner, (overwrite) => vox.audio.save({ bytes: audio.bytes! }, join(folder, withExtension(request.fileName, "wav")), { overwrite }), "Replace existing audio export?");
        return ok(owner, { kind: "saved", label: request.fileName });
      }
      case "workbenchUnitAudio": {
        active();
        if (request.opening !== workbench.opening) throw new StaleResult();
        const audio = await workbench.unitAudio(request.context, request.unit);
        if (request.opening !== workbench.opening || request.context !== workbench.progressive.context) throw new StaleResult();
        return ok(owner, { kind: "audio", mimeType: audio.mimeType, data: Buffer.from(audio.bytes).toString("base64") });
      }
      case "castingPreview": {
        // Director Casting: a short standard sample with the Preset's effective settings (model, voice, instructions,
        // reference). The Script Workspace's SDK speech cache keys it by those settings and the text, so a repeat, or
        // another Character with an equivalent Preset, reuses the audio. Nothing is applied, cast or saved.
        const session = active();
        const store = workbench.workspace.cache;
        const stream = session.configuration.speech.stream({ presetId: request.presetId, text: castingSample, segmentation: "none", priority: "realtime", store });
        let audio;
        try { audio = await stream.assemble(); } catch (cause) {
          const reason = stream.snapshot().units[0]?.error;
          throw reason ? new FrameworkError(reason.code, "studio.castingPreview", reason.message) : cause;
        }
        const summary = await stream.done;
        still(session);
        return ok(owner, { kind: "audio", mimeType: audio.mimeType, data: Buffer.from(audio.bytes).toString("base64"), cached: summary.units.cached > 0 });
      }
      case "snapshot": return ok(owner);
      case "refreshDecoders": decoders = decoderView(await vox.audio.decoders()); changed(); return ok(owner);
      case "subscribe": case "unsubscribe": case "disconnect":
        subscribed = request.op === "subscribe";
        if (request.op === "disconnect") session = undefined;
        return ok(owner);
      case "refreshProjects": await refreshFacts(); return ok(owner);

      // ----- Project lifecycle -----
      case "newProject": {
        requireClean(request.discard);
        const folder = await withDialog(owner, () => platform.chooseFolder("new-project"));
        if (folder === undefined) return ok(owner, { kind: "cancelled" });
        const name = withExtension(request.fileName, "vox");
        const created = vox.configurations.create({ name: request.name, description: request.description });
        try {
          const saved = await saveWithConfirmation(owner, (overwrite) => created.save(join(folder, name), { overwrite }),
            `${name} already exists. Replace it with the new project?`);
          if (!saved) { created.close(); return ok(owner, { kind: "cancelled" }); }
        } catch (cause) { created.close(); throw cause; }
        await activate(created);
        return ok(owner, { kind: "saved", label: name });
      }
      case "openProject": {
        requireClean(request.discard);
        const path = await withDialog(owner, () => platform.chooseConfigurationFile("open"));
        if (path === undefined) return ok(owner, { kind: "cancelled" });
        await openPath(path, "open", request.discard);
        return ok(owner);
      }
      case "openRecent": {
        requireClean(request.discard);
        const entry = index.get(request.id);
        if (!entry) throw new FrameworkError("VALIDATION", "studio.recent", "That project is no longer in the recent list.");
        try { await openPath(entry.path, "open", request.discard); } catch (cause) {
          if (cause instanceof FrameworkError && cause.code === "IO" && /does not exist/.test(cause.message)) {
            facts.set(entry.id, { missing: true, facts: null, problem: null });
            changed();
            throw new FrameworkError("IO", "studio.recent", `${basename(entry.path)} is missing. Locate it, or remove it from recent projects.`);
          }
          throw cause;
        }
        return ok(owner);
      }
      case "unlockProject": {
        const waiting = pending;
        if (!waiting) throw new FrameworkError("VALIDATION", "studio.unlock", "No project is waiting for a password.");
        requireClean(waiting.discard);
        if (waiting.purpose === "open") await openPath(waiting.path, "open", waiting.discard, request.password);
        else await importPath(owner, waiting.path, waiting.discard, request.password);
        return ok(owner);
      }
      case "importProject": {
        requireClean(request.discard);
        const source = await withDialog(owner, () => platform.chooseConfigurationFile("import"));
        if (source === undefined) return ok(owner, { kind: "cancelled" });
        pending = undefined;
        return ok(owner, await importPath(owner, source, request.discard) ? { kind: "none" } : { kind: "cancelled" });
      }
      case "closeProject":
        requireClean(request.discard);
        closeSession();
        pending = undefined;
        changed();
        return ok(owner);
      case "saveProject": {
        const current = active();
        const config = current.configuration;
        const saved = await saveWithConfirmation(owner, (overwrite) => config.save(undefined, { overwrite, upgrade: request.upgrade }),
          `${basename(config.path!)} changed on disk. Replace it with this version?`);
        if (saved && current.entryId) await index.rename(current.entryId, config.metadata.name || title(config.path!));
        changed();
        void refreshFacts();
        return ok(owner, saved ? { kind: "saved", label: basename(config.path!) } : { kind: "cancelled" });
      }
      case "saveProjectAs": {
        const current = active();
        const folder = await withDialog(owner, () => platform.chooseFolder("save-project"));
        if (folder === undefined) return ok(owner, { kind: "cancelled" });
        still(current);
        const name = withExtension(request.fileName, "vox");
        const saved = await saveWithConfirmation(owner, (overwrite) => current.configuration.save(join(folder, name), { overwrite }),
          `${name} already exists. Replace it?`);
        if (saved) {
          const entry = await index.touch(current.configuration.path!, current.configuration.metadata.name || title(name));
          current.entryId = entry.id;
          void refreshFacts();
        }
        changed();
        return ok(owner, saved ? { kind: "saved", label: name } : { kind: "cancelled" });
      }
      case "exportProject": case "duplicateProject": {
        const current = active();
        const folder = await withDialog(owner, () => platform.chooseFolder(request.op === "exportProject" ? "export-project" : "duplicate-project"));
        if (folder === undefined) return ok(owner, { kind: "cancelled" });
        still(current);
        const name = withExtension(request.fileName, "vox");
        const target = join(folder, name);
        const metadata = request.op === "duplicateProject" ? { metadata: { name: request.name } } : {};
        const saved = await saveWithConfirmation(owner, (overwrite) => current.configuration.saveCopy(target, { overwrite, ...metadata }),
          `${name} already exists. Replace it?`);
        if (saved && request.op === "duplicateProject") {
          await index.add(target, request.name || title(name));
          void refreshFacts();
        }
        changed();
        return ok(owner, saved ? { kind: "saved", label: name } : { kind: "cancelled" });
      }
      case "revealProject": case "copyProjectPath": {
        const entry = index.get(request.id);
        if (!entry) throw new FrameworkError("VALIDATION", "studio.recent", "That project is no longer in the recent list.");
        if (request.op === "revealProject") platform.reveal(entry.path);
        else platform.copyText(entry.path);
        return ok(owner);
      }
      case "removeRecent": {
        // Only the recent-list entry is removed. The project file is never deleted.
        await index.remove(request.id);
        facts.delete(request.id);
        if (project?.entryId === request.id) project.entryId = null;
        changed();
        return ok(owner);
      }
      case "relocateProject": {
        const entry = index.get(request.id);
        if (!entry) throw new FrameworkError("VALIDATION", "studio.recent", "That project is no longer in the recent list.");
        const path = await withDialog(owner, () => platform.chooseConfigurationFile("locate"));
        if (path === undefined) return ok(owner, { kind: "cancelled" });
        const info = await vox.configurations.inspect(path);
        await index.relocate(entry.id, path);
        if (info.name) await index.rename(entry.id, info.name);
        await refreshFacts();
        return ok(owner);
      }
      case "setPassword": {
        const current = active();
        await current.configuration.setPassword(request.password);
        still(current);
        changed();
        return ok(owner);
      }
      default: return handleContent(request, owner);
    }
  }

  async function handleContent(request: Exclude<Request, { op: "connect" }>, owner: string): Promise<Response> {
    const current = active();
    try { return await content(request, owner, current); } catch (cause) {
      // A request of a project that was closed or replaced meanwhile (its calls are aborted on close) is stale.
      if (project !== current) throw new StaleResult();
      throw cause;
    }
  }

  async function content(request: Exclude<Request, { op: "connect" }>, owner: string, current: ProjectSession): Promise<Response> {
    const config = current.configuration;
    const vox = library!;
    const done = (result: Result = { kind: "none" }) => { changed(); return ok(owner, result); };
    switch (request.op) {
      case "updateMetadata": config.updateMetadata({ name: request.name, description: request.description }); return done();
      case "updateDefaults": config.updateDefaults({ ttsServiceId: request.ttsServiceId }); return done();
      case "saveService": await saveService(current, request); return done();
      case "deleteService": {
        const service = config.services.get(request.id);
        config.services.delete(request.id);
        const ref = service && service.authentication.mode !== "none" ? service.authentication.credentialRef : "";
        if (ref.startsWith("stored:") && !config.credentials.list().find((item) => item.name === ref.slice(7))?.usedBy.length) {
          config.credentials.delete(ref.slice(7));
        }
        current.status.delete(request.id);
        return done();
      }
      case "testService": {
        const result = await config.services.test(request.id);
        still(current);
        current.status.set(request.id, { available: result.available, checkedAt: Date.now(), elapsedMs: result.elapsedMs,
          summary: withoutPaths(result.diagnostics[0] ?? "") });
        return done({ kind: "test", available: result.available, diagnostics: result.diagnostics.map(withoutPaths),
          elapsedMs: result.elapsedMs });
      }
      case "detectProvider": {
        // Read-only. A saved service is probed with its own endpoint and credential; an edited endpoint without any.
        const detection: ProviderDetection = request.id !== null ? await config.services.detect(request.id)
          : await library!.services.detect({ endpoint: request.endpoint, kind: request.kind });
        still(current);
        const label = (id: string) => library!.services.info(request.kind, id)?.label ?? id;
        return ok(owner, { kind: "detection", detection: { status: detection.status, recommended: detection.recommended ?? null,
          configured: detection.configured ?? null, models: detection.models.slice(0, 50), reachable: detection.reachable,
          diagnostics: detection.diagnostics.map(withoutPaths),
          candidates: detection.candidates.map((item) => ({ id: item.implementationId, label: label(item.implementationId), match: item.match,
            reasons: item.reasons })) } });
      }
      case "discoverModels": {
        const models = await config.services.models(request.id);
        still(current);
        return ok(owner, { kind: "models", models });
      }
      case "savePreset": case "saveAttribute": {
        const [target, draft] = request.op === "savePreset" ? [config.presets, request.preset] : [config.attributes, request.attribute];
        if (request.originalId === null) {
          const created = (target.create as (input: unknown) => { id: string })(
            Object.fromEntries(Object.entries(draft).filter(([, value]) => value !== null)));
          return done({ kind: "created", id: created.id });
        }
        (target.update as (id: string, changes: unknown) => unknown)(request.originalId, draft);
        return done();
      }
      case "deletePreset": config.presets.delete(request.id); return done();
      case "deleteAttribute": config.attributes.delete(request.id); return done();
      case "generatePreset": {
        const preset = config.presets.generate(request.serviceId === null ? {} : { serviceId: request.serviceId });
        return done({ kind: "created", id: preset.id });
      }
      case "reorderAttributes": config.attributes.reorder(request.ids); return done();
      case "saveModule":
        if (request.binding === null) config.modules.delete(request.module as ModuleSlot);
        else config.modules.set(request.module as ModuleSlot, request.binding as never);
        return done();
      case "updateDirector": config.director.update(request.changes as never); return done();
      case "retirePromptTemplates": config.retirePromptTemplates(); return done();
      case "generate": startGeneration(current, request.target, request.text, request.label); return done();
      case "speechLong": startGeneration(current, { characterId: request.characterId }, request.text, request.label, true); return done();
      case "checkSpeech": {
        if ("characterId" in request.target) {
          const readiness = requireWorkspace(current).speech.check({ characterId: request.target.characterId });
          return ok(owner, { kind: "readiness", readiness: { ready: readiness.ready,
            issues: readiness.issues.map((issue) => ({ ...issue, message: withoutPaths(issue.message) })) },
          settings: readiness.settings ? { ...readiness.settings } as Record<string, unknown> : null });
        }
        const check = config.speech.check(speechTarget(current, request.target), { evidence: evidenceOf(current) });
        return ok(owner, { kind: "readiness", readiness: { ready: check.ready,
          issues: check.issues.map((issue) => ({ ...issue, message: withoutPaths(issue.message) })) },
        settings: check.settings ? { ...check.settings } as Record<string, unknown> : null });
      }
      case "discoverService": {
        await discover(current, request.id, true);
        still(current);
        return done();
      }
      case "discoverVoices": {
        await discoverVoicesOf(current, request.serviceId, request.model, request.refresh);
        still(current);
        return done();
      }
      case "ensureDiscovery": {
        for (const service of config.toJSON().services) {
          if (service.kind === "tts") discover(current, service.id, request.refresh).catch(() => { /* a closed project's discovery */ });
        }
        return done();
      }
      case "importVoices": {
        // Voices the service listed for this model (current discovery) are the catalog; otherwise the static one.
        const service = config.services.get(request.serviceId) as unknown as Record<string, unknown> | undefined;
        const model = request.model ?? (service?.model as string | undefined);
        const entry = service && model ? current.voiceCatalogs.get(voiceKey(request.serviceId, model)) : undefined;
        const listed = entry && entry.fingerprint === fingerprintOf(service!) ? entry.result : undefined;
        const imported = config.voices.import(request.serviceId, { ...(request.model !== null && { model: request.model }),
          ...(request.speakers !== null && { speakers: request.speakers }),
          ...(listed?.source === "remote" && listed.model === model && { voices: listed.voices }) });
        changed();
        return ok(owner, { kind: "imported", created: imported.created.map((voice) => voice.id), existing: imported.existing.map((voice) => voice.id) });
      }
      case "saveVoice": {
        const draft = request.voice;
        if (record(draft.source) && "audio" in draft.source) {
          throw new FrameworkError("VALIDATION", "studio.voice", "Reference audio is added in the Voice Lab.");
        }
        if (request.originalId === null) {
          const created = config.voices.create(Object.fromEntries(Object.entries(draft).filter(([, value]) => value !== null)) as never);
          return done({ kind: "created", id: created.id });
        }
        config.voices.update(request.originalId, draft as never);
        return done();
      }
      case "deleteVoice": config.voices.delete(request.id); return done();
      case "duplicateVoice": return done({ kind: "created", id: config.voices.duplicate(request.id).id });
      case "voiceAudio": {
        const voice = config.voices.get(request.id);
        if (!voice || voice.source.type !== "reference") throw new FrameworkError("VALIDATION", "studio.voice", "That voice has no reference audio.");
        return ok(owner, { kind: "audio", mimeType: "audio/wav", data: Buffer.from(config.assets.read(voice.source.assetId)).toString("base64") });
      }
      case "labOpen": {
        const path = await withDialog(owner, () => platform.chooseAudioFile());
        if (path === undefined) return ok(owner, { kind: "cancelled" });
        still(current);
        const size = (await stat(path)).size;
        if (size > maxLabBytes) throw new FrameworkError("VALIDATION", "studio.lab", `${basename(path)} is too large for the Voice Lab.`);
        await labLoad(current, new Uint8Array(await readFile(path)), basename(path), null);
        return done();
      }
      case "labUseVoice": {
        const voice = config.voices.get(request.id);
        if (!voice || voice.source.type !== "reference") throw new FrameworkError("VALIDATION", "studio.lab", "That voice has no reference audio.");
        const asset = config.assets.get(voice.source.assetId)!;
        await labLoad(current, config.assets.read(asset.id), asset.name, voice.id);
        return done();
      }
      case "labPrepare": {
        const lab = current.lab;
        if (!lab) throw new FrameworkError("VALIDATION", "studio.lab", "Choose reference audio first.");
        const sequence = ++lab.sequence;
        let requirements;
        if (request.serviceId !== null) {
          const capabilities = config.services.capabilities(request.serviceId, request.model !== null ? { model: request.model } : {});
          requirements = capabilities.referenceAudio;
        }
        const trim = request.trimStart > 0 || request.trimEnd !== null
          ? { trim: { start: request.trimStart, ...(request.trimEnd !== null && { end: request.trimEnd }) } } : {};
        const audio = await vox.audio.prepare(lab.bytes, { ...(requirements && { requirements }), ...trim, ...(request.normalize && { normalize: true }) });
        still(current);
        if (current.lab !== lab || lab.sequence !== sequence) return ok(owner, { kind: "cancelled" }); // a newer request superseded it
        lab.prepared = { audio, view: { trimStart: request.trimStart, trimEnd: request.trimEnd, normalize: request.normalize,
          serviceId: request.serviceId, model: request.model, info: infoView(audio.info), converted: audio.converted, steps: audio.steps,
          valid: audio.validation.valid, issues: audio.validation.issues.map((issue) => ({ code: issue.code, message: withoutPaths(issue.message) })),
          checked: audio.validation.checked } };
        return done();
      }
      case "labAudio": {
        const lab = current.lab;
        if (!lab) throw new FrameworkError("VALIDATION", "studio.lab", "The Voice Lab has no audio.");
        if (request.which === "prepared" && !lab.prepared) throw new FrameworkError("VALIDATION", "studio.lab", "The audio is not prepared yet.");
        const bytes = request.which === "prepared" ? lab.prepared!.audio.bytes : lab.bytes;
        return ok(owner, { kind: "audio", mimeType: request.which === "prepared" ? "audio/wav" : audioMime[lab.info.format] ?? "application/octet-stream",
          data: Buffer.from(bytes).toString("base64") });
      }
      case "labSave": {
        const lab = current.lab;
        if (!lab?.prepared) throw new FrameworkError("VALIDATION", "studio.lab", "Prepare the reference audio first.");
        const draft = request.voice;
        const source = { type: "reference" as const, audio: lab.prepared.audio.bytes, transcript: String(draft.transcript ?? ""),
          audioName: lab.name.replace(/\.[^.]*$/, "") + ".wav" };
        const fields = Object.fromEntries(Object.entries(draft).filter(([key, value]) => key !== "transcript" && value !== null));
        let id: string;
        if (request.replaceVoiceId !== null) {
          id = config.voices.update(request.replaceVoiceId, { ...fields, source } as never).id;
        } else id = config.voices.create({ ...fields, source } as never).id;
        current.lab = undefined;
        return done({ kind: "created", id });
      }
      case "labClear": current.lab = undefined; return done();
      case "cancelGeneration": {
        const running = takes.find((take) => take.view.state === "running");
        running?.controller?.abort();
        await running?.done;
        return ok(owner, { kind: "cancelled" });
      }
      case "audioData": {
        const take = takes.find((item) => item.view.id === request.take);
        if (!take?.audio) throw new FrameworkError("VALIDATION", "studio.audio", "That preview has no audio.");
        return ok(owner, { kind: "audio", mimeType: take.audio.mimeType, data: Buffer.from(take.audio.bytes).toString("base64") });
      }
      case "exportAudio": {
        const take = takes.find((item) => item.view.id === request.take);
        if (!take?.audio) throw new FrameworkError("VALIDATION", "studio.export", "That preview has no audio to export.");
        const audio = take.audio;
        const folder = await withDialog(owner, () => platform.chooseFolder("export-audio"));
        if (folder === undefined) return ok(owner, { kind: "cancelled" });
        const name = withExtension(request.fileName, audio.format);
        const saved = await saveWithConfirmation(owner, (overwrite) => vox.audio.save(audio, join(folder, name), { overwrite }),
          `${name} already exists. Replace it?`);
        return ok(owner, saved ? { kind: "saved", label: name } : { kind: "cancelled" });
      }
      // ---------------------------------------------------------------- M5 workspace runtime
      case "workspaceCreate": case "workspaceOpen": {
        workbench.idle();
        if ((workbench.dirty || workbench.draftDirty) && !await withDialog(owner, () => platform.confirm({ message: "Discard unsaved Script changes?", detail: "Save your Script before switching Workspace.", confirm: "Discard changes" }))) return ok(owner, { kind: "cancelled" });
        if (!(await confirmWorkspaceLeave(owner, current))) return ok(owner, { kind: "cancelled" });
        const folder = await withDialog(owner, () => platform.chooseFolder(request.op === "workspaceCreate" ? "new-workspace" : "open-workspace"));
        if (folder === undefined) return ok(owner, { kind: "cancelled" });
        still(current);
        const opened = request.op === "workspaceCreate"
          ? await vox.workspaces.create(folder, { configuration: config, ...(request.name.trim() && { name: request.name.trim() }) })
          : await vox.workspaces.open(folder, { configuration: config });
        if (project !== current) { await opened.close(); throw new StaleResult(); }
        const previous = current.workspace;
        current.workspace = opened;
        current.workspaceOpening = randomUUID();
        current.characterDraftsDirty = false;
        dropWorkspaceTakes(previous);
        await workbench.replaceWorkspace(opened);
        if (previous !== opened && previous !== workbench.workspace) await previous?.close();
        return done({ kind: "saved", label: basename(opened.directory!) });
      }
      case "workspaceClose": {
        workbench.idle();
        if ((workbench.dirty || workbench.draftDirty) && !await withDialog(owner, () => platform.confirm({ message: "Discard unsaved Script changes?", detail: "Closing the Workspace releases this Script.", confirm: "Discard changes" }))) return ok(owner, { kind: "cancelled" });
        if (!(await confirmWorkspaceLeave(owner, current))) return ok(owner, { kind: "cancelled" });
        const previous = current.workspace;
        current.workspace = undefined;
        current.workspaceOpening = undefined;
        current.characterDraftsDirty = false;
        dropWorkspaceTakes(previous);
        await workbench.replaceWorkspace(vox.workspaces.transient({ configuration: config }));
        await previous?.close();
        return done();
      }
      case "saveCharacter": {
        const workspace = requireWorkspace(current);
        const draft = request.character;
        const fields = Object.fromEntries(["name", "description", "aliases", "attributes", "voice"].filter((key) => key in draft)
          .map((key) => [key, draft[key]]));
        if (request.originalId === null) {
          const created = await workspace.characters.create({ ...fields, ...(typeof draft.id === "string" && draft.id.trim() && { id: draft.id.trim() }) } as never);
          return done({ kind: "created", id: created.id });
        }
        await workspace.characters.update(request.originalId, fields as never);
        await workbench.refresh();
        return done();
      }
      case "deleteCharacter": await requireWorkspace(current).characters.delete(request.id); return done();
      case "saveTake": {
        const take = takes.find((item) => item.view.id === request.take);
        const workspace = requireWorkspace(current);
        if (!take?.audio || take.view.kind !== "character" || take.workspace !== workspace) {
          throw new FrameworkError("VALIDATION", "studio.saveTake", "Only a character preview from the open workspace can be saved there.");
        }
        const record = await workspace.generations.save(take.audio as CharacterSpeech);
        take.view = { ...take.view, saveable: false, savedAs: record.id };
        return done({ kind: "created", id: record.id });
      }
      case "generationAudio": {
        const audio = await requireWorkspace(current).generations.audio(request.id);
        return ok(owner, { kind: "audio", mimeType: audio.mimeType, data: Buffer.from(audio.bytes).toString("base64") });
      }
      case "deleteGeneration": await requireWorkspace(current).generations.delete(request.id); return done();
      case "revealGeneration": platform.reveal(requireWorkspace(current).generations.audioPath(request.id)); return done();
      case "runOpen": await workbench.action("openRun", { id: request.id }); return done();
      case "runAudio": {
        const audio = await requireWorkspace(current).runs.audio(request.id);
        return ok(owner, { kind: "audio", mimeType: audio.mimeType, data: Buffer.from(audio.bytes).toString("base64") });
      }
      case "runDelete": await workbench.action("deleteRun", { id: request.id }); return done();
      case "runReveal": platform.reveal(await requireWorkspace(current).runs.audioPath(request.id)); return done();
      default: throw new FrameworkError("VALIDATION", "studio", "Unknown request.");
    }
  }

  async function dispatch(value: unknown): Promise<Response> {
    const request = parseRequest(value);
    if (!request) return failure("VALIDATION", "Unknown or malformed Studio request.");
    if (disposing) return failure("UNAVAILABLE", "Studio is closing.");
    try { await ready; } catch { return failure("UNAVAILABLE", "Studio could not start the voice Library."); }
    if (disposing) return failure("UNAVAILABLE", "Studio is closing.");
    if (request.op === "connect") {
      subscribed = false;
      session = randomUUID();
      void refreshFacts();
      return ok(session);
    }
    const owner = request.session;
    if (owner !== session) return failure("FORBIDDEN", "Studio session is no longer active.");
    try { return await handle(request, owner); } catch (cause) {
      if (cause instanceof UnsavedChanges) return failure("UNSAVED", cause.message);
      if (cause instanceof StaleResult) {
        return failure("STALE", "The project changed while this request was running; its result was discarded.");
      }
      return asFailure(cause);
    }
  }

  function dispose(): Promise<boolean> {
    disposePromise ??= (async () => {
      disposing = true;
      subscribed = false;
      session = undefined;
      for (const take of takes) take.controller?.abort();
        workbench?.cancel(true);
        await workbench?.dispose();
      try { await ready; } catch { return true; }
      await Promise.allSettled(takes.map((take) => take.done));
      project?.configuration.close();
      await index.flush();
      const report = await library!.close();
      return report.released;
    })();
    return disposePromise;
  }

  return {
    dispatch,
    dispose,
    reportWorkbenchDrafts(value: unknown) {
      if (record(value) && value.opening === workbench.opening && typeof value.dirty === "boolean") workbench.draftDirty = value.dirty;
    },
    reportCharacterDrafts(value: unknown) {
      if (project && record(value) && typeof value.opening === "string" && value.opening === project.workspaceOpening &&
          typeof value.dirty === "boolean") project.characterDraftsDirty = value.dirty;
    },
    /** For the native close/quit guard. */
    unsavedLabel(): string | undefined {
      if (workbench?.dirty || workbench?.draftDirty) return workbench.script.name;
      if (project?.characterDraftsDirty) return "The workspace";
      return project?.configuration.dirty ? projectView(project).name : undefined;
    },
  };
}

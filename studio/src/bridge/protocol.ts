// Typed renderer ↔ Host protocol. The renderer never sends file paths, never receives credential values and never
// touches Library objects. Configuration content crosses as plain JSON drafts; the Host hands them to the public
// Library, which owns every domain rule. This file only checks transport shape and bounds.

export const version = 7;

export const operations = [
  "workbench", "workbenchSave", "workbenchWorkspace", "workbenchAudio", "workbenchExport", "workbenchUnitAudio",
  "connect", "snapshot", "subscribe", "unsubscribe", "disconnect",
  // Project lifecycle (M3)
  "newProject", "openProject", "openRecent", "unlockProject", "importProject", "closeProject",
  "saveProject", "saveProjectAs", "exportProject", "duplicateProject",
  "revealProject", "copyProjectPath", "removeRecent", "relocateProject", "refreshProjects", "setPassword",
  // Configuration content
  "updateMetadata", "updateDefaults",
  "saveService", "deleteService", "testService", "discoverModels", "detectProvider",
  // Voices (M4)
  "discoverService", "discoverVoices", "ensureDiscovery", "importVoices", "saveVoice", "deleteVoice", "duplicateVoice", "voiceAudio", "checkSpeech", "refreshDecoders",
  // Voice Lab (M4): working audio stays in the Host until it is saved as a voice
  "labOpen", "labUseVoice", "labPrepare", "labAudio", "labSave", "labClear",
  "savePreset", "deletePreset", "generatePreset",
  "saveAttribute", "deleteAttribute", "reorderAttributes",
  "saveModule", "updateDirector", "retirePromptTemplates",
  // Audio preview
  "generate", "cancelGeneration", "audioData", "exportAudio", "castingPreview",
  // Workspace runtime (M5): a caller-chosen folder opened with the current project configuration
  "workspaceCreate", "workspaceOpen", "workspaceClose", "saveCharacter", "deleteCharacter", "saveTake", "generationAudio",
  "deleteGeneration", "revealGeneration",
  // Saved runs and character long speech; Script execution uses Workbench
  "runOpen", "runAudio", "runDelete", "runReveal", "speechLong",
] as const;
export type Operation = (typeof operations)[number];

type Draft = Record<string, unknown>;
type Session = { version: 7; session: string };
/**
 * What a preview speaks with: a saved preset, a saved voice (optionally with an unsaved prompt and parameters), an
 * unsaved voice draft (never audio bytes: a reference draft names an existing asset), or the Voice Lab's prepared audio.
 */
export type PreviewTarget =
  | { presetId: string }
  | { voiceId: string; prompt?: string; parameters?: Draft }
  | { voice: Draft; prompt?: string; parameters?: Draft }
  | { lab: { serviceId: string; model: string | null; transcript: string }; parameters?: Draft }
  /** M5: a workspace character, speaking with its assigned voice or preset. */
  | { characterId: string };
export type Request =
  | { version: 7; op: "connect" }
  | Session & { op: "workbench"; action: WorkbenchAction; opening: string; digest: string; data: Draft }
  | Session & { op: "workbenchSave"; opening: string; create: boolean; decisions: Draft }
  | Session & { op: "workbenchWorkspace"; create: boolean }
  | Session & { op: "workbenchAudio"; opening: string; run: string; segmentId: string | null }
  | Session & { op: "workbenchUnitAudio"; opening: string; context: string; unit: number }
  | Session & { op: "workbenchExport"; opening: string; run: string; fileName: string }
  | Session & { op: "snapshot" | "subscribe" | "unsubscribe" | "disconnect" | "cancelGeneration" | "refreshProjects" | "refreshDecoders" |
      "labOpen" | "labClear" | "workspaceOpen" | "workspaceClose" | "retirePromptTemplates" }
  | Session & { op: "workspaceCreate"; name: string }
  | Session & { op: "saveCharacter"; character: Draft; originalId: string | null }
  | Session & { op: "deleteCharacter" | "generationAudio" | "deleteGeneration" | "revealGeneration"; id: string }
  | Session & { op: "saveTake"; take: string }
  /** M6: one workspace character reads a text of any length (technical segmentation, no Director); the result is a preview take. */
  | Session & { op: "speechLong"; characterId: string; text: string; label: string }
  /** M6: analyse text into a Speech Plan (answers at once; progress arrives in snapshots). */
  | Session & { op: "runOpen" | "runAudio" | "runDelete" | "runReveal"; id: string }
  | Session & { op: "newProject"; name: string; description: string; fileName: string; discard: boolean }
  | Session & { op: "openProject" | "closeProject"; discard: boolean }
  | Session & { op: "openRecent"; id: string; discard: boolean }
  | Session & { op: "unlockProject"; password: string }
  | Session & { op: "importProject"; discard: boolean }
  | Session & { op: "saveProject"; upgrade: boolean }
  | Session & { op: "saveProjectAs" | "exportProject"; fileName: string }
  | Session & { op: "duplicateProject"; fileName: string; name: string }
  | Session & { op: "revealProject" | "copyProjectPath" | "removeRecent" | "relocateProject"; id: string }
  | Session & { op: "setPassword"; password: string | null }
  | Session & { op: "updateMetadata"; name: string; description: string }
  | Session & { op: "updateDefaults"; ttsServiceId: string | null }
  | Session & { op: "saveService"; service: Draft; originalId: string | null; secret: string | null }
  | Session & { op: "savePreset"; preset: Draft; originalId: string | null }
  | Session & { op: "saveAttribute"; attribute: Draft; originalId: string | null }
  | Session & { op: "deleteService" | "deletePreset" | "deleteAttribute" | "testService" | "discoverModels"; id: string }
  | Session & { op: "generatePreset"; serviceId: string | null }
  | Session & { op: "reorderAttributes"; ids: string[] }
  | Session & { op: "saveModule"; module: string; binding: Draft | null }
  | Session & { op: "updateDirector"; changes: Draft }
  | Session & { op: "generate"; target: PreviewTarget; text: string; label: string }
  /** Director Casting: the standard sample spoken with a Preset, through the SDK speech cache of the Script's Workspace. */
  | Session & { op: "castingPreview"; presetId: string }
  | Session & { op: "checkSpeech"; target: PreviewTarget }
  | Session & { op: "discoverService"; id: string }
  /** Provider detection (read-only): for a saved service (`id`, its own endpoint and credential) or an endpoint being edited. */
  | Session & { op: "detectProvider"; id: string | null; endpoint: string; kind: "tts" | "llm" }
  /** Starts discovery of every TTS service that has no current result (all of them with `refresh`); answers at once. */
  | Session & { op: "discoverVoices"; serviceId: string; model: string; refresh: boolean }
  | Session & { op: "ensureDiscovery"; refresh: boolean }
  | Session & { op: "importVoices"; serviceId: string; model: string | null; speakers: string[] | null }
  | Session & { op: "saveVoice"; voice: Draft; originalId: string | null }
  | Session & { op: "deleteVoice" | "duplicateVoice" | "voiceAudio" | "labUseVoice"; id: string }
  | Session & { op: "labPrepare"; trimStart: number; trimEnd: number | null; normalize: boolean; serviceId: string | null; model: string | null }
  | Session & { op: "labAudio"; which: "source" | "prepared" }
  | Session & { op: "labSave"; voice: Draft; replaceVoiceId: string | null }
  | Session & { op: "audioData"; take: string }
  | Session & { op: "exportAudio"; take: string; fileName: string };

export interface Issue { severity: "error" | "warning"; path: string; code: string; message: string }
export interface Implementation {
  kind: "tts" | "llm"; id: string; label: string; description: string;
  /** Declared discovery support; null when the implementation declares none. */
  discovery: { models: boolean; voices: boolean } | null;
}
export interface ModuleImplementation {
  module: string; implementationId: string; version: string; label: string; description: string;
  runtime: "available" | "planned"; service: "none" | "optional" | "required"; prompt: "none" | "optional" | "required"; director: boolean;
}
export interface FileFacts {
  encoding: "container" | "json"; schemaVersion: number; protected: boolean; directorEnabled: boolean;
  counts: { services: number; voices?: number; presets: number; assets?: number; characterAttributes: number; modules: number };
}
/** An entry of Studio's application-local recent-project index. `location` is for display only. */
export interface RecentProject {
  id: string;
  name: string;
  fileName: string;
  location: string;
  lastOpenedAt: string;
  current: boolean;
  missing: boolean;
  facts: FileFacts | null;
  problem: string | null;
}
export interface VoiceInfo { voice: string; label: string; description: string; attributes: Record<string, string> }
export type Support = "supported" | "unsupported" | "unknown";
/** Library capability facts of one model through one service. Studio decides nothing about them. */
export interface CapabilityView {
  model: string;
  sources: string[];
  profile: string | null;
  label: string | null;
  description: string | null;
  native: Support;
  reference: Support;
  instructions: Support;
  languages: string[] | null;
  parameters: string[] | null;
  referenceAudio: Record<string, unknown> | null;
  voices: VoiceInfo[] | null;
}
/**
 * The native voice catalog of one model. `unqueried`: the service can list voices but has not been asked for this
 * model; `discovering`: asked now; `available` / `empty`: the catalog (remote or static) has voices / the service
 * listed none; `failed`: the service's voice listing failed (see diagnostics); `unknown`: no catalog exists and the
 * service cannot list one; `none`: the model has no built-in speakers.
 */
export interface VoiceCatalogView {
  state: "unqueried" | "discovering" | "available" | "empty" | "failed" | "unknown" | "none";
  source: "remote" | "static" | null;
  /** The implementation can list voices remotely. */
  canList: boolean;
  diagnostics: string[];
}
export interface ModelView {
  /** `listed`: true or false when the service answered its model listing this session; null when that is not known. */
  model: string; listed: boolean | null; isDefault: boolean; capabilities: CapabilityView;
  /** `capabilities.voices` were listed by the service just now (identifiers authoritative), not taken from a profile. */
  remoteVoices: boolean;
  voiceCatalog: VoiceCatalogView;
}
export interface DetectionView {
  status: "recognized" | "compatible" | "uncertain" | "unknown";
  recommended: string | null;
  configured: string | null;
  candidates: { id: string; label: string; match: "recognized" | "compatible"; reasons: string[] }[];
  models: string[];
  reachable: boolean;
  diagnostics: string[];
}
export interface ReadinessView { ready: boolean; issues: { code: string; kind: "unsupported" | "unknown" | "missing" | "invalid"; field: string; message: string }[] }
export interface AudioInfoView {
  format: string; bytes: number; codec: string | null; sampleRate: number | null; channels: number | null; bitsPerSample: number | null;
  durationSeconds: number | null; decoder: "native" | "external" | "unavailable"; problem: string | null;
}
/** The Voice Lab's working audio, held in the Host. Nothing here is part of the project until it is saved. */
export interface LabView {
  /** Changes whenever new source audio is loaded. */
  sourceId: string;
  name: string;
  /** Set when the source is an existing voice's reference audio (for replacing it). */
  fromVoiceId: string | null;
  source: AudioInfoView;
  waveform: { durationSeconds: number; min: number[]; max: number[] } | null;
  prepared: null | {
    trimStart: number; trimEnd: number | null; normalize: boolean; serviceId: string | null; model: string | null;
    info: AudioInfoView; converted: boolean; steps: string[]; valid: boolean; issues: { code: string; message: string }[];
    /** The Library's checks: `audio` (decodable, not silent; no model checked) or `requirements` (a model's reference requirements). */
    checked: "audio" | "requirements";
  };
}
export interface DecoderView { formats: Record<string, "native" | "external" | "unavailable">; external: { name: string; available: boolean; version: string | null; reason: string | null } | null }
export interface ServiceStatus { available: boolean; checkedAt: number; elapsedMs: number; summary: string }
export interface ProjectView {
  /** Changes whenever another project (or another opening of the same file) becomes active. */
  session: string;
  entryId: string | null;
  name: string;
  fileName: string;
  /** Containing folder for display, with the home folder shortened to ~. Never sent back by the renderer. */
  location: string;
  schemaVersion: number;
  origin: "container" | "json" | "memory";
  migratedFrom: number | null;
  dirty: boolean;
  protection: { storedCredentials: number; passwordSet: boolean };
  document: Draft & {
    metadata: { name: string; description: string };
    defaults: { ttsServiceId?: string };
    services: Draft[]; voices: Draft[]; presets: Draft[]; assets: Draft[]; characterAttributes: Draft[]; prompts?: Draft[];
    modules: Record<string, Draft>; director: Draft & { enabled: boolean };
  };
  issues: Issue[];
  /** Stored credential names and users. Values never cross the Bridge. */
  credentials: { name: string; usedBy: string[] }[];
  voices: Record<string, { source: string; model: string; instructions: boolean; voices: VoiceInfo[] } | null>;
  /** Connectivity checks actually performed in this session. Untested services are absent. */
  serviceStatus: Record<string, ServiceStatus>;
  /** M4: per TTS service, the models Studio knows of (default, used by voices, discovered this session) and their capabilities. */
  models: Record<string, ModelView[]>;
  /** M4: the last discovery of each TTS service in this session (dropped when the service's connection changes). */
  discovery: Record<string, { reachable: boolean; listing: boolean; diagnostics: string[]; elapsedMs: number; at: number }>;
  /** TTS services whose discovery is running now. */
  discovering: string[];
  /** M4: readiness of every saved voice and preset (Library `speech.check`). */
  readiness: { voices: Record<string, ReadinessView>; presets: Record<string, ReadinessView> };
  /** M4: presets that use each voice, and the voice of each reference asset. */
  usage: { voices: Record<string, string[]> };
  lab: LabView | null;
  /** M5: the workspace open with this project, if any. */
  workspace: WorkspaceView | null;
  /** (M10) Per service: where its credential comes from and whether it is usable on this computer. Never a value. */
  credentialState: Record<string, CredentialState>;
  /** (M10) Director readiness from local facts (Library readiness plus local credential presence). */
  director: DirectorView;
}
/** none · reference (env and other references) · project (encrypted in the file) · local (saved on this computer) · missing · checking */
export type CredentialState = "none" | "reference" | "project" | "local" | "missing" | "checking";
export interface DirectorView {
  state: "off" | "unavailable" | "ready";
  issues: Issue[];
  serviceId: string | null;
  model: string | null;
  modules: { slot: string; implementation: string; source: "default" | "configured" }[];
}
export interface Take {
  id: string;
  state: "running" | "succeeded" | "failed" | "cancelled";
  /** What it spoke with: a saved preset, a saved voice, an unsaved draft, the Voice Lab or (M5) a workspace character. */
  kind: "preset" | "voice" | "draft" | "lab" | "character";
  /** Preset or voice ID for saved targets. */
  sourceId: string | null;
  label: string;
  text: string;
  voice: string;
  prompt: string;
  startedAt: number;
  elapsedMs: number | null;
  error: { code: string; message: string } | null;
  audio: { format: string; mimeType: string; bytes: number; durationSeconds: number | null; sampleRate: number | null } | null;
  /** M5: a character take can be saved into its workspace once; the generation record ID once saved. */
  saveable: boolean;
  savedAs: string | null;
}
/** M5: a workspace character with what the Library says about it. */
export interface CharacterView {
  id: string; name: string; description: string; aliases: string[];
  /** Values set explicitly, and the effective values (defaults applied). */
  attributes: Record<string, unknown>; effective: Record<string, unknown>;
  voice: { type: "voice"; voiceId: string } | { type: "preset"; presetId: string } | null;
  /** A short description of what speaks: voice or preset name, service, model, speaker or reference. */
  speaks: string | null;
  readiness: ReadinessView;
  issues: Issue[];
}
export interface GenerationView {
  id: string; characterId: string; characterName: string; assignment: string; voice: string; serviceId: string; model: string;
  text: string; createdAt: string; path: string; format: string; durationSeconds: number | null; bytes: number;
}
/** M5: the open workspace. The folder is shown as a display location; generations are listed newest first. */
export interface WorkspaceView {
  /** Changes on every opening, even for the same persisted workspace. */
  opening: string;
  id: string; name: string; description: string; folderName: string; location: string;
  association: { recorded: string | null; current: string; changed: boolean };
  issues: Issue[];
  characters: CharacterView[];
  generations: GenerationView[];
  /** M6: the Speech Studio of this workspace (plan, run, job) and its saved runs, newest first. */
  runs: RunSummaryView[];
  cache: { entries: number; bytes: number } | null;
}

export interface RunSummaryView {
  id: string; name: string; createdAt: string; updatedAt: string; status: string; segments: number; completed: number;
  durationSeconds: number | null; text: string; problem: string | null;
}
// Plain transport shapes; only the Host imports Library contracts.
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type VoiceAssignment = { type: "voice"; voiceId: string } | { type: "preset"; presetId: string };
type ScriptTarget = { presetId: string } | { voiceId: string };
export interface ScriptView {
  format: "voxspindle.script"; version: 1 | 2; id: string; name: string; createdAt: string; updatedAt: string; revision: number;
  source: { text: string; sha256: string }; narrator?: ScriptTarget;
  ranges: { start: number; end: number; target?: ScriptTarget; characterId?: string; origin: "manual" | "director"; delivery?: { instructions?: string; parameters?: Record<string, Json> };
    direction?: { emotion?: string; intensity?: "low" | "medium" | "high"; pace?: "slow" | "normal" | "fast"; instruction?: string; note?: string } }[];
  omissions: { start: number; end: number; origin: "manual" | "director" }[];
  pauses: { at: number; ms: number }[];
  pacing: { paragraphMs?: number; speakerMs?: number; sentenceMs?: number; technicalMs?: number };
}
interface ScriptSummary { id: string; name: string; text: string; problem?: string }
export const workbenchActions = ["text", "update", "assign", "clear", "omit", "restore", "pause", "undo", "redo", "new", "open", "delete", "stream", "streamStop", "method", "generate", "regenerate", "analyse", "apply", "cast", "resolve", "context", "proposal", "dismiss", "openRun", "deleteRun", "cancel"] as const;
export type WorkbenchAction = typeof workbenchActions[number];
export interface ProgressiveView {
  /** SDK segmentation for progressive generation, or `run`: the existing complete-run workflow (no stream). */
  context: string; method: "sentence" | "paragraph" | "technical" | "run"; active: boolean;
  outcome: "idle" | "running" | "completed" | "stopped" | "failed";
  total: number; generated: number; generating: number; failed: number; error: string | null;
  /** Units of the latest stream that the SDK served from its speech cache instead of a new service request. */
  reused: number;
  /** Ordered SDK units. Only ready units have a playable audio reference on the Host. */
  units: { unit: number; key: string; state: "waiting" | "queued" | "active" | "completed" | "failed" | "cancelled";
    ready: boolean; duration: number; pauseMs: number;
    source: { start: number; end: number; ranges: { start: number; end: number }[] } | null;
    /** (S2) The exact text the SDK sends to the service, its Character, the Preset or Voice that speaks it, and why it failed. */
    text: string; characterId: string | null; target: { presetId: string } | { voiceId: string } | null; error: string | null }[];
}
export interface WorkbenchView {
  opening: string; script: ScriptView; dirty: boolean; undo: boolean; redo: boolean;
  workspace: { id: string; name: string } | null; scripts: ScriptSummary[]; runs: { id: string; name: string; text: string; problem?: string }[];
  pendingRanges: { start: number; end: number }[];
  sentences: { start: number; end: number }[];
  context: string | Json; proposal: unknown;
  characters: { id: string; name: string; voice: VoiceAssignment | null }[];
  plan: { issues: string[]; modules: { slot: string; implementation: string; calls: number; elapsedMs: number; diagnostics: string[] }[]; characters: { proposal: string[]; ref: string; name: string; status: string; characterId: string | null; actor: { presetId: string | null; name: string } | null; issues: string[] }[] } | null;
  job: { kind: string; stage: string; completed: number; total: number } | null;
  error: string | null;
  /** (M10 follow-up) The job whose failure `error` reports; `null` for no error or an error of another action. */
  failed: "analyse" | "generate" | "regenerate" | null;
  notices: string[];
  progressive: ProgressiveView;
  /** (M10 follow-up) Some text has no actor and the Script has no default narrator: generation needs one; analysis does not. */
  narratorNeeded: boolean;
  run: { matchesScript: boolean; id: string; name: string; updatedAt: string; status: string; saved: boolean; output: boolean; duration: number; parts: { id: string; text: string }[]; completed: number; total: number;
    /** (M10) Parts that did not complete: failed (with the sanitized error) or cancelled. */
    failed: { id: string; status: string; text: string; start: number; end: number; message: string | null }[] } | null;
}
export interface Snapshot {
  workbench: WorkbenchView;
  revision: number;
  projects: RecentProject[];
  project: ProjectView | null;
  /** Set while a chosen project waits for its password. */
  pendingUnlock: { fileName: string; purpose: "open" | "import" } | null;
  implementations: Implementation[];
  modules: ModuleImplementation[];
  /** Most recent first. In-memory preview takes of the active project only; nothing is persisted. */
  takes: Take[];
  /** M4: how audio files decode in this Studio (native WAV, optional FFmpeg). */
  decoders: DecoderView | null;
}

export type ErrorCode = "VALIDATION" | "FORBIDDEN" | "CONFLICT" | "UNAVAILABLE" | "INTERNAL" | "UNSAVED" |
  "CAPABILITY" | "VERSION" | "TIMEOUT" | "CANCELLED" | "DEPENDENCY" | "PROVIDER" | "IO" | "CLOSED" | "LOCKED" | "STALE";
export const errorCodes: readonly ErrorCode[] = ["VALIDATION", "FORBIDDEN", "CONFLICT", "UNAVAILABLE", "INTERNAL",
  "UNSAVED", "CAPABILITY", "VERSION", "TIMEOUT", "CANCELLED", "DEPENDENCY", "PROVIDER", "IO", "CLOSED", "LOCKED", "STALE"];

export type Result =
  | { kind: "none" }
  | { kind: "test"; available: boolean; diagnostics: string[]; elapsedMs: number }
  | { kind: "models"; models: string[] }
  | { kind: "audio"; mimeType: string; data: string; /** `castingPreview`: served from the SDK speech cache. */ cached?: boolean }
  | { kind: "saved"; label: string }
  | { kind: "created"; id: string }
  | { kind: "readiness"; readiness: ReadinessView; settings: Record<string, unknown> | null }
  | { kind: "imported"; created: string[]; existing: string[] }
  | { kind: "detection"; detection: DetectionView }
  | { kind: "cancelled" };

export type Response =
  | { ok: true; session: string; snapshot: Snapshot; result: Result }
  | { ok: false; error: { code: ErrorCode; message: string; issues: Issue[] } };
export type Notice = { session: string; revision: number };

export type StudioRpc = {
  bun: {
    requests: { studio: { params: Request; response: Response } };
    messages: { workbenchDrafts: { opening: string; dirty: boolean }; characterDrafts: { opening: string; dirty: boolean }; smokeComplete: { passed: boolean; detail: string }; smokeStep: { step: string };
      smokeChoose: { fileName: string }; smokeCapture: { name: string; svg: string } };
  };
  webview: { requests: {}; messages: { changed: Notice; save: {} } };
};

const maxDraftBytes = 128 * 1024;
const maxText = 100_000;

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

export function token(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
}

const shortText = (value: unknown, max = 256): value is string => typeof value === "string" && value.length <= max;
const id = (value: unknown): value is string => shortText(value, 128) && value.length > 0;
const nullable = (check: (value: unknown) => boolean) => (value: unknown) => value === null || check(value);
const flag = (value: unknown) => typeof value === "boolean";
function draft(value: unknown): value is Draft {
  if (!record(value)) return false;
  try { return new TextEncoder().encode(JSON.stringify(value)).length <= maxDraftBytes; } catch { return false; }
}
/** A plain file name chosen in the renderer. The folder is always chosen natively by the Host. */
export function fileName(value: unknown): value is string {
  return shortText(value, 200) && value.trim().length > 0 && value === value.trim() &&
    !/[/\\:\0]/.test(value) && value !== "." && value !== ".." && !value.startsWith(".");
}
/** Speech Plan segment ids are `s1`, `s2` … */
const segmentId = (value: unknown): value is string => typeof value === "string" && /^s[1-9]\d{0,6}$/.test(value);
/** A saved run's folder name (`YYYYMMDD-HHMMSS-xxxxxxxx`); never a path. */
const runId = (value: unknown): value is string => typeof value === "string" && /^\d{8}-\d{6}-[0-9a-f]{8}$/.test(value);
const password = (value: unknown) => shortText(value, 1024) && (value as string).length > 0;
const seconds = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 36_000;
function previewTarget(value: unknown): value is PreviewTarget {
  if (!draft(value)) return false;
  const keys = Object.keys(value);
  const extras = (allowed: string[]) => keys.every((key) => allowed.includes(key)) &&
    (value.prompt === undefined || shortText(value.prompt, 4000)) && (value.parameters === undefined || draft(value.parameters));
  if (keys.includes("presetId")) return keys.length === 1 && id(value.presetId);
  if (keys.includes("characterId")) return keys.length === 1 && id(value.characterId);
  if (keys.includes("voiceId")) return id(value.voiceId) && extras(["voiceId", "prompt", "parameters"]);
  if (keys.includes("voice")) return draft(value.voice) && extras(["voice", "prompt", "parameters"]);
  const lab = value.lab;
  return keys.includes("lab") && extras(["lab", "parameters"]) && record(lab) && Object.keys(lab).length === 3 && id(lab.serviceId) &&
    (lab.model === null || shortText(lab.model, 256)) && shortText(lab.transcript, 4000);
}

const fields: Record<Exclude<Operation, "connect">, Record<string, (value: unknown) => boolean>> = {
  workbench: { action: (value) => workbenchActions.includes(value as WorkbenchAction), opening: token, digest: (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value), data: (value) => record(value) && JSON.stringify(value).length <= 500_000 && !Object.keys(value).some((key) => /path|folder|directory/i.test(key)) },
  workbenchSave: { opening: token, create: flag, decisions: draft },
  workbenchWorkspace: { create: flag },
  workbenchAudio: { opening: token, run: runId, segmentId: nullable(segmentId) },
  workbenchUnitAudio: { opening: token, context: token, unit: (value) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < 1_000_000 },
  workbenchExport: { opening: token, run: runId, fileName },
  snapshot: {}, subscribe: {}, unsubscribe: {}, disconnect: {}, cancelGeneration: {}, refreshProjects: {}, refreshDecoders: {},
  labOpen: {}, labClear: {}, workspaceOpen: {}, workspaceClose: {}, retirePromptTemplates: {},
  workspaceCreate: { name: (value) => shortText(value, 200) },
  saveCharacter: { character: draft, originalId: nullable(id) },
  deleteCharacter: { id }, generationAudio: { id }, deleteGeneration: { id }, revealGeneration: { id },
  saveTake: { take: token },
  castingPreview: { presetId: id },
  speechLong: { characterId: id, text: (value) => shortText(value, maxText) && (value as string).trim().length > 0, label: (value) => shortText(value, 200) },
  runOpen: { id: runId }, runAudio: { id: runId }, runDelete: { id: runId }, runReveal: { id: runId },
  discoverService: { id },
  detectProvider: { id: nullable(id), endpoint: (value) => shortText(value, 2048), kind: (value) => value === "tts" || value === "llm" },
  discoverVoices: { serviceId: id, model: (value) => shortText(value, 256) && (value as string).trim().length > 0, refresh: flag },
  ensureDiscovery: { refresh: flag },
  importVoices: { serviceId: id, model: nullable((value) => shortText(value, 256)),
    speakers: nullable((value) => Array.isArray(value) && value.length <= 256 && value.every((item) => shortText(item, 256))) },
  saveVoice: { voice: draft, originalId: nullable(id) },
  deleteVoice: { id }, duplicateVoice: { id }, voiceAudio: { id }, labUseVoice: { id },
  labPrepare: { trimStart: seconds, trimEnd: nullable(seconds), normalize: flag, serviceId: nullable(id), model: nullable((value) => shortText(value, 256)) },
  labAudio: { which: (value) => value === "source" || value === "prepared" },
  labSave: { voice: draft, replaceVoiceId: nullable(id) },
  checkSpeech: { target: previewTarget },
  newProject: { name: (value) => shortText(value, 200), description: (value) => shortText(value, 4000), fileName, discard: flag },
  openProject: { discard: flag }, closeProject: { discard: flag },
  openRecent: { id: token, discard: flag },
  unlockProject: { password },
  importProject: { discard: flag },
  saveProject: { upgrade: flag },
  saveProjectAs: { fileName }, exportProject: { fileName },
  duplicateProject: { fileName, name: (value) => shortText(value, 200) },
  revealProject: { id: token }, copyProjectPath: { id: token }, removeRecent: { id: token }, relocateProject: { id: token },
  setPassword: { password: nullable(password) },
  updateMetadata: { name: (value) => shortText(value, 200), description: (value) => shortText(value, 4000) },
  updateDefaults: { ttsServiceId: nullable(id) },
  saveService: { service: draft, originalId: nullable(id), secret: nullable((value) => shortText(value, 8192)) },
  savePreset: { preset: draft, originalId: nullable(id) },
  saveAttribute: { attribute: draft, originalId: nullable(id) },
  deleteService: { id }, deletePreset: { id }, deleteAttribute: { id }, testService: { id }, discoverModels: { id },
  generatePreset: { serviceId: nullable(id) },
  reorderAttributes: { ids: (value) => Array.isArray(value) && value.length <= 256 && value.every(id) },
  saveModule: { module: id, binding: nullable(draft) },
  updateDirector: { changes: draft },
  generate: { target: previewTarget, text: (value) => shortText(value, maxText), label: (value) => shortText(value, 200) },
  audioData: { take: token },
  exportAudio: { take: token, fileName },
};

/** Workbench transport shape, before any Host convenience code reads strings/offsets. Domain validity stays in SDK. */
function workbenchData(action: WorkbenchAction, data: Record<string, unknown>): boolean {
  const allowed: Record<WorkbenchAction, string[]> = {
    text: ["text"], update: ["name", "narrator", "pacing"], assign: ["range", "assignment"], clear: ["range"], omit: ["range"], restore: ["range"], pause: ["at", "ms"],
    undo: [], redo: [], new: [], open: ["id"], delete: ["id"], stream: [], streamStop: [], method: ["method"], generate: ["range"], regenerate: ["range"], analyse: ["omissions", "replaceManual"],
    apply: ["characters"], cast: ["id", "target"], resolve: ["ref", "characterId", "target"], context: ["clear", "content"], proposal: ["accept", "content"], dismiss: [], openRun: ["id"], deleteRun: ["id"], cancel: [],
  };
  if (Object.keys(data).some((key) => !allowed[action].includes(key))) return false;
  const range = (value: unknown) => record(value) && Object.keys(value).length === 2 && Number.isSafeInteger(value.start) && Number.isSafeInteger(value.end);
  if (action === "text") return shortText(data.text, 200_000);
  if (action === "method") return ["sentence", "paragraph", "technical", "run"].includes(String(data.method));
  if (["open", "delete", "openRun", "deleteRun"].includes(action)) return id(data.id);
  if (["assign", "clear", "omit", "restore"].includes(action)) return range(data.range) && (action !== "assign" || record(data.assignment));
  if (action === "generate" || action === "regenerate") return data.range === undefined || range(data.range);
  if (action === "pause") return Number.isSafeInteger(data.at) && (data.ms === null || Number.isSafeInteger(data.ms));
  if (action === "apply") return Array.isArray(data.characters) && data.characters.length <= 5000 && data.characters.every(id);
  if (action === "cast") return id(data.id) && (data.target === null || record(data.target));
  if (action === "resolve") return id(data.ref) && (data.characterId === undefined || id(data.characterId)) && (data.target === undefined || record(data.target));
  if (action === "context") return data.clear === true || Object.hasOwn(data, "content");
  if (action === "proposal") return flag(data.accept) && (!data.accept || Object.hasOwn(data, "content"));
  return true;
}

export function parseRequest(value: unknown): Request | undefined {
  if (!record(value) || value.version !== version || !operations.some((op) => op === value.op)) return;
  if (value.op === "connect") return Object.keys(value).length === 2 ? { version, op: "connect" } : undefined;
  if (!token(value.session)) return;
  const expected = fields[value.op as Exclude<Operation, "connect">];
  const keys = Object.keys(value).filter((key) => key !== "version" && key !== "op" && key !== "session");
  if (keys.length !== Object.keys(expected).length) return;
  for (const [key, check] of Object.entries(expected)) if (!check(value[key])) return;
  if (value.op === "workbench" && !workbenchData(value.action as WorkbenchAction, value.data as Record<string, unknown>)) return;
  return value as Request;
}

export function validNotice(value: unknown): value is Notice {
  return record(value) && token(value.session) && Number.isSafeInteger(value.revision) && Number(value.revision) >= 0;
}

function validSnapshot(value: unknown): value is Snapshot {
  if (!record(value) || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0) return false;
  const project = value.project;
  const workbench = value.workbench;
  return record(workbench) && token(workbench.opening) && record(workbench.script) && record(workbench.script.source) && typeof workbench.script.source.text === "string" && Array.isArray(workbench.script.ranges) && Array.isArray(value.projects) && Array.isArray(value.implementations) && Array.isArray(value.modules) &&
    (project === null || (record(project) && token(project.session) && typeof project.name === "string" &&
      typeof project.dirty === "boolean" && record(project.document) && Array.isArray(project.issues))) &&
    Array.isArray(value.takes) && value.takes.every((take) => record(take) && token(take.id) &&
      ["running", "succeeded", "failed", "cancelled"].includes(String(take.state)));
}

export function validResponse(value: unknown): value is Response {
  if (!record(value)) return false;
  if (value.ok === false) {
    return record(value.error) && errorCodes.includes(value.error.code as ErrorCode) &&
      typeof value.error.message === "string" && Array.isArray(value.error.issues);
  }
  return value.ok === true && token(value.session) && validSnapshot(value.snapshot) && record(value.result) &&
    typeof value.result.kind === "string";
}

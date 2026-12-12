// M6 Director runtime contracts: configured module inputs and outputs, the Speech Plan, Director runs, speech cache and
// long-text speech. The Speech Plan is the boundary between intelligent analysis (Director modules) and deterministic
// generation; every module output is validated by the Core before it reaches a plan.
import type { Json, OperationContext, ValidationIssue } from "./index.js";
import type { CharacterAttributeDefinition, EffectiveSpeechSettings, LlmSettings, ModuleSlot, PromptOutput, PromptVariable,
  SpeechAudio, SpeechDelivery } from "./configuration.js";
import type { CharacterAttributeValue, CharacterChanges, CharacterInput, ConfigurationReference, GenerationRecord, VoiceAssignment,
  VoiceAssignmentInput } from "./workspace.js";
import type { ScriptPacing, TextRange } from "./script.js";
import type { SegmentBoundary, SpeechPriority } from "./speech.js";

export type SegmentKind = "narration" | "dialogue";
/** The stages of Director planning and execution, for progress and errors. */
export type DirectorStage = "semanticSegmentation" | "characterAnalysis" | "voiceSelection" | "speechDirection" | "validation" |
  "technicalSegmentation" | "speech" | "audioProcessing" | "persistence";

// ---------------------------------------------------------------------------------------------
// Module contracts (one runner per slot)
// ---------------------------------------------------------------------------------------------

/** A segment proposed by semantic segmentation: a source range of the input text and how it is spoken. */
export interface ProposedSegment {
  /** Start offset in the input text (JavaScript string index, inclusive). */
  start: number;
  /** End offset (exclusive). */
  end: number;
  kind: SegmentKind;
  /** Who speaks dialogue, as the text names or describes them; null for narration or an unidentified speaker. */
  speaker: string | null;
  /** Optional lowercase language code from the configured Strategy. */
  language?: string;
  /** Provenance of the configured segmentation. */
  origin?: "analysis" | "heuristic";
  /**
   * (M7) Proposed omission: the range is not spoken. Kept only when adaptation is authorized (the plan request's
   * `omissions`, or the segmentation binding's `omissions` parameter); otherwise dropped with a diagnostic.
   */
  omit?: boolean;
}
export interface SemanticSegmentationInput { text: string }
export interface SemanticSegmentationOutput { segments: ProposedSegment[]; diagnostics?: string[]; context?: string }

/** A workspace character as Director modules see it. */
export interface KnownCharacter {
  id: string;
  name: string;
  aliases: string[];
  description: string;
  attributes: { [definitionId: string]: CharacterAttributeValue };
}
export interface CharacterAnalysisInput {
  text: string;
  /** Planned segments with their speech text. */
  segments: { id: string; kind: SegmentKind; speaker: string | null; text: string }[];
  /** Existing workspace characters (and characters proposed earlier in the same plan). */
  characters: KnownCharacter[];
  definitions: CharacterAttributeDefinition[];
}
/** One speaking character found by analysis. Names and references are verified by the Core. */
export interface AnalyzedCharacter {
  /** Speaker mentions (as segmentation wrote them) that refer to this character. */
  mentions: string[];
  /** The ID of an existing character this is, when the module believes so. Verified; never trusted blindly. */
  existingId?: string;
  name: string;
  aliases?: string[];
  description?: string;
  /** Proposed attribute values by definition ID. Validated with the workspace's attribute rules; invalid values are dropped. */
  attributes?: { [definitionId: string]: unknown };
}
/** `context` (M7, optional in every Director module output): a proposed note for the Director Context, never applied automatically. */
export interface CharacterAnalysisOutput { characters: AnalyzedCharacter[]; diagnostics?: string[]; context?: string }

/** What a Voice Identity or Voice Preset can be assigned as, with the facts voice selection may use. */
export interface VoiceCandidate {
  /** `voice:<id>` or `preset:<id>`. */
  id: string;
  assignment: VoiceAssignmentInput;
  voiceId: string;
  name: string;
  /** Intrinsic Voice Identity attributes (primary matching evidence). */
  voiceAttributes: { [name: string]: string };
  /** Preset usage or delivery attributes (never override intrinsic attributes). */
  presetAttributes: { [name: string]: string };
  serviceId: string;
  model: string;
  /** Languages the voice is known to speak (canonical codes such as `zh`, `en`); empty when unknown. */
  languages: string[];
  /** Characters of the workspace already assigned to this candidate's voice. */
  usedBy: string[];
}
export interface VoiceSelectionCharacter {
  /** Plan character reference. */
  ref: string;
  name: string;
  description: string;
  /** Effective character attribute values. */
  attributes: { [definitionId: string]: CharacterAttributeValue };
  /** Character values mapped to voice attribute names through `voiceAttribute`. */
  mapped: { [voiceAttribute: string]: CharacterAttributeValue };
  /** Languages this character speaks in the plan. */
  languages: string[];
  /** Candidate IDs that passed language and readiness checks. */
  eligible: string[];
}
export interface VoiceSelectionInput { characters: VoiceSelectionCharacter[]; candidates: VoiceCandidate[] }
export interface VoiceSelectionOutput {
  selections: { ref: string; candidate: string | null; reason: string; score?: number }[];
  diagnostics?: string[];
  context?: string;
}

/** Descriptive delivery for one segment. Not a TTS parameter: the Core maps it onto what the model supports. */
export interface SegmentDirection {
  emotion?: string;
  intensity?: "low" | "medium" | "high";
  pace?: "slow" | "normal" | "fast";
  /** A natural-language delivery instruction, used only where the model accepts instructions. */
  instruction?: string;
  note?: string;
}
export interface SpeechDirectionInput {
  segments: { id: string; kind: SegmentKind; text: string; language: string;
    character: { ref: string; name: string; description: string } | null;
    /** What the assigned model can express: instructions, speed. */
    controls: { instructions: boolean; speed: boolean };
    before: string; after: string }[];
}
export interface SpeechDirectionOutput { directions: ({ id: string } & SegmentDirection)[]; diagnostics?: string[]; context?: string }

export interface TechnicalSegmentationInput {
  text: string;
  /** Largest chunk, in characters (Unicode code points). */
  maxCharacters: number;
}
export interface TechnicalSegmentationOutput {
  /** Ordered ranges of `text`; together they must cover every non-whitespace character exactly once. */
  chunks: { start: number; end: number }[];
}

export interface AudioPart {
  bytes: Uint8Array;
  /** Silence after this part, in milliseconds (ignored for the last part). */
  pauseAfterMs?: number;
}
export interface AudioProcessingInput { parts: AudioPart[] }
export interface AssembledAudio {
  bytes: Uint8Array;
  format: "wav";
  mimeType: "audio/wav";
  sampleRate: number;
  channels: number;
  durationSeconds: number;
  /** Where each part starts in the result and how long it is. */
  parts: { startSeconds: number; durationSeconds: number; resampled: boolean }[];
}

/** One LLM call made through a module's bound prompt, already parsed and checked against the prompt's own output contract. */
export interface ModulePromptResult {
  output: Json;
  text: string;
  model: string;
  elapsedMs: number;
  finishReason?: string;
  /** Attempts used (1 without repair). */
  attempts: number;
}

/**
 * What the Core gives a module runner. LLM modules call `prompt` with their variables; the Core renders the bound
 * prompt (configured, or the module's default), calls the bound LLM service once per attempt, parses JSON and checks
 * the prompt's schema. `check` lets the runner reject a parsed answer (for example missing IDs) and ask for one
 * bounded repair attempt with the reasons.
 */
export interface ModuleContext extends OperationContext {
  slot: ModuleSlot;
  parameters: { readonly [key: string]: Json };
  prompt?(variables: { [name: string]: string }, check?: (output: Json) => string[]): Promise<ModulePromptResult>;
  /** Decoding and encoding for audio modules (the context's decoder). */
  audio: {
    decode(bytes: Uint8Array): Promise<{ sampleRate: number; channels: Float32Array[] }>;
    resample(pcm: { sampleRate: number; channels: Float32Array[] }, sampleRate: number, channels: 1 | 2):
      { sampleRate: number; channels: Float32Array[] };
    encodeWav(pcm: { sampleRate: number; channels: Float32Array[] }): Uint8Array;
  };
  /** The context's `behaviors.technicalSegmentation`, when one was supplied. */
  splitter?: { split(input: { text: string; maxUnits: number; measure: (text: string) => number }): readonly { start: number; end: number }[] };
  /** Record a diagnostic for the plan or run. */
  log(message: string): void;
}
/** The runner each slot's implementation provides. */
export interface ModuleRunners {
  semanticSegmentation(input: SemanticSegmentationInput, context: ModuleContext): Promise<SemanticSegmentationOutput>;
  characterAnalysis(input: CharacterAnalysisInput, context: ModuleContext): Promise<CharacterAnalysisOutput>;
  voiceSelection(input: VoiceSelectionInput, context: ModuleContext): Promise<VoiceSelectionOutput>;
  speechDirection(input: SpeechDirectionInput, context: ModuleContext): Promise<SpeechDirectionOutput>;
  technicalSegmentation(input: TechnicalSegmentationInput, context: ModuleContext): Promise<TechnicalSegmentationOutput>;
  audioProcessing(input: AudioProcessingInput, context: ModuleContext): Promise<AssembledAudio>;
}
/** A module's built-in prompt, used when its binding names none. Copy it into the configuration to edit it. */
export interface DefaultPrompt {
  name: string;
  description: string;
  content: string;
  variables: PromptVariable[];
  output: PromptOutput;
  settings?: LlmSettings;
}

// ---------------------------------------------------------------------------------------------
// Speech Plan
// ---------------------------------------------------------------------------------------------

export interface PlanIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  stage?: DirectorStage;
  segmentId?: string;
  character?: string;
}
/** The voice a plan character speaks with, and why. */
export interface PlanVoice {
  assignment: VoiceAssignment;
  /** The Voice Identity that speaks. */
  voiceId?: string;
  /** `assigned`: the workspace assignment; `selected`: chosen by voice selection; `manual`: set by a revision. */
  origin: "assigned" | "selected" | "manual";
  reason?: string;
  score?: number;
}
export interface PlanCharacter {
  /** Stable reference inside the plan: the character ID for workspace characters, `new:<id>` for proposals. */
  ref: string;
  /** The workspace character, when resolved to one. */
  characterId?: string;
  name: string;
  /** `existing`: a workspace character. `proposed`: not in the workspace yet. `ambiguous`: several characters match. `unresolved`: unknown speaker. */
  status: "existing" | "proposed" | "ambiguous" | "unresolved";
  /** How the identity was established. */
  resolution: "narrator" | "id" | "name" | "alias" | "analysis" | "new" | "manual" | "none";
  mentions: string[];
  /** Existing character IDs an ambiguous mention could be. */
  candidates?: string[];
  /** Proposed workspace changes. Not applied until `director.apply`. */
  proposal?: { create?: CharacterInput; update?: CharacterChanges; dropped?: string[] };
  voice?: PlanVoice;
  issues: PlanIssue[];
}
export interface PlanSegment {
  id: string;
  order: number;
  /** Source range in `plan.source.text`. */
  start: number;
  end: number;
  /** What is spoken: the source range without quotation delimiters and surrounding whitespace. */
  text: string;
  /** Explicit transformations from the source range to `text`: `quotes` (delimiters removed), `trim`. */
  transforms: string[];
  kind: SegmentKind;
  speaker: string | null;
  /** Plan character reference, or null when unresolved. */
  character: string | null;
  /** Language code from the consumer, configured Strategy or revision. `und` means unknown. */
  language: string;
  /** True when a paragraph break precedes this segment. */
  paragraph: boolean;
  origin: "analysis" | "heuristic" | "manual";
  direction?: SegmentDirection;
  /** Validated temporary delivery overrides applied on top of the voice and preset. */
  delivery: SpeechDelivery;
  /** Direction aspects the assigned model cannot express (kept for inspection, never sent). */
  unsupported: string[];
  /** Effective synthesis settings fingerprint and target at planning time (stale detection). */
  settings?: { fingerprint: string; serviceId: string; model: string; voiceId?: string; presetId?: string };
  issues: PlanIssue[];
  /** (version 2) An explicit, Script-local target that outranks the character's Casting. */
  target?: VoiceAssignment;
  /** (version 2) Explicitly omitted: kept for coverage and inspection, never resolved or spoken. */
  omitted?: boolean;
  /** (version 2) Explicit pause before this segment, outranking every other pause rule at that join. */
  pauseBeforeMs?: number;
}
export interface PlanModule {
  slot: ModuleSlot;
  implementation: string;
  version: string;
  promptId?: string;
  /** SHA-256 of the prompt content used (configured or default). */
  promptSha256?: string;
  serviceId?: string;
  model?: string;
  calls: number;
  elapsedMs: number;
  diagnostics: string[];
}
/**
 * The execution representation of direct, manual and Director-assisted composition. Version 2 (M7) adds optional
 * Script data (explicit segment targets, omitted segments, pause overrides, default narration, pacing); version 1
 * plans (M6) and the runs that contain them stay readable and executable.
 */
export interface SpeechPlan {
  format: "voxspindle.speech-plan";
  version: 1 | 2;
  id: string;
  createdAt: string;
  updatedAt: string;
  /** The Workspace, or transient runtime, the plan belongs to. */
  workspaceId: string;
  configuration: ConfigurationReference;
  source: { text: string; sha256: string; characters: number };
  /** Plan character reference of the narrator (empty in a Script plan, which narrates with `narration`). */
  narrator: string;
  /** (version 2) The Script this plan was compiled from. */
  script?: { id: string; name: string; revision: number };
  /** (version 2) Default narration target: speaks segments without a target or a cast character. */
  narration?: VoiceAssignment;
  /** (version 2) The pause values execution uses; absent values come from the configuration and defaults. */
  pacing?: ScriptPacing;
  /** (version 2) Director Context notes proposed by modules. Never applied automatically. */
  contextProposals?: { slot: ModuleSlot; text: string }[];
  modules: PlanModule[];
  characters: PlanCharacter[];
  segments: PlanSegment[];
  issues: PlanIssue[];
  /** No error in the plan when it was last built, revised or validated. */
  ready: boolean;
}
export interface PlanValidation {
  ready: boolean;
  issues: PlanIssue[];
}

/** Progress of planning or execution. */
export interface DirectorProgress {
  stage: DirectorStage;
  /** Module implementation running, for module stages. */
  implementation?: string;
  segmentId?: string;
  completed: number;
  total: number;
  failed?: number;
  message?: string;
}
export interface DirectorOptions {
  signal?: AbortSignal;
  onProgress?: (progress: DirectorProgress) => void;
}
export interface PlanRequest extends DirectorOptions {
  text: string;
  /** Explicit language for all segments, overriding the Strategy language. Omit for mixed or unknown input. */
  language?: string;
  /** The narrator character ID (default: a character named narrator, 旁白 or 叙述者, else a proposed Narrator). */
  narrator?: string;
  /** Discovery results to sharpen readiness (see `speech.check`). */
  evidence?: { services?: unknown[]; voices?: unknown[] };
  /**
   * (M7) Authorize adaptation: keep proposed omissions (for example speaker-attribution phrases the Directing
   * Instructions ask to leave unspoken). Default false: the source is spoken in full.
   */
  omissions?: boolean;
  /**
   * (M7) Ask the LLM modules to propose additions to the Director Context in the same calls (no extra request).
   * Proposals are returned in `plan.contextProposals`; nothing is stored until the consumer updates the context.
   */
  proposeContext?: boolean;
}
/** Lightweight corrections. Everything derived (voices, delivery, readiness, fingerprints) is recomputed without an LLM. */
export interface PlanRevision {
  segments?: { id: string; character?: string | null; kind?: SegmentKind; language?: string;
    direction?: SegmentDirection | null; delivery?: SpeechDelivery | null }[];
  characters?: { ref: string; characterId?: string; voice?: VoiceAssignmentInput | null }[];
}
export interface ApplyOptions {
  /**
   * Plan character references to apply. Omit to apply new characters only.
   * Existing characters must be explicitly selected for enrichment or voice assignment.
   */
  characters?: string[];
  /** Also persist selected voices as assignments of characters that have none (default true). */
  assignVoices?: boolean;
}
export interface ApplyResult {
  plan: SpeechPlan;
  created: string[];
  updated: string[];
  assigned: string[];
  skipped: { ref: string; reason: string }[];
}

// ---------------------------------------------------------------------------------------------
// Execution, runs and cache
// ---------------------------------------------------------------------------------------------

export type CacheMode = "use" | "refresh" | "bypass";
/** Which rule chose the pause at a join (AUD-007 precedence, highest first). */
export type PauseRule = "override" | "paragraph" | "speaker" | "sentence" | "technical";
export interface AudioOutput {
  format: string;
  mimeType: string;
  size: number;
  durationSeconds?: number;
  sampleRate?: number;
  channels?: number;
  /** Present in memory; absent for a run read from disk (use `runs.audio`). */
  bytes?: Uint8Array;
  /** Relative to the workspace, once saved. */
  path?: string;
}
export interface RunChunk {
  text: string;
  /** Range in the segment's speech text. */
  start: number;
  end: number;
  cached: boolean;
  key: string;
  elapsedMs: number;
  durationSeconds?: number;
}
export type SegmentStatus = "pending" | "completed" | "failed" | "cancelled";
export interface RunSegment {
  id: string;
  status: SegmentStatus;
  chunks: RunChunk[];
  /** The settings actually used (no credentials, no reference bytes). */
  settings?: EffectiveSpeechSettings;
  audio?: AudioOutput;
  error?: { code: string; message: string; stage: DirectorStage };
  attempts: number;
  completedAt?: string;
}
export interface DirectorRun {
  format: "voxspindle.director-run";
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  /** Changes with every execution, regeneration and save (saved or not), so a new take can be told from the last. */
  updatedAt: string;
  status: "pending" | "running" | "completed" | "partial" | "failed" | "cancelled";
  saved: boolean;
  plan: SpeechPlan;
  segments: RunSegment[];
  /**
   * The assembled audio, only when every segment completed. `pause` (M7) is the silence after a part and the rule
   * that chose it: override, paragraph, speaker, sentence or technical.
   */
  output?: AudioOutput & { parts: { segmentId: string; startSeconds: number; durationSeconds: number;
    pause?: { ms: number; rule: PauseRule } }[] };
  modules: { technicalSegmentation: { implementation: string; version: string; maxCharacters: number };
    audioProcessing: { implementation: string; version: string } };
  diagnostics: string[];
}
export interface ExecuteRequest extends DirectorOptions {
  /** A plan to execute, or a run to resume (its incomplete segments). */
  plan?: SpeechPlan;
  run?: DirectorRun;
  /** Segment IDs (default: all, or the incomplete ones of a run). */
  segments?: string[];
  /** (M7) Only the spoken segments that overlap this source range. */
  range?: TextRange;
  cache?: CacheMode;
  /** Persist the run under `runs/` as it progresses. */
  save?: boolean;
  name?: string;
  /** Segments generated at the same time (1–4, default 1). */
  concurrency?: number;
  /** (038) Scheduling priority of the requests (default normal). */
  priority?: SpeechPriority;
}
export interface RegenerateRequest extends DirectorOptions {
  /** Segment IDs to generate again; or `range` (M7): the spoken segments overlapping a source range. */
  segments?: string[];
  range?: TextRange;
  /** Default `refresh`: generate again and replace the cached result. */
  cache?: CacheMode;
  /** A revised plan with the same ID and segments, to accept changed settings. */
  plan?: SpeechPlan;
  /** (038) Scheduling priority of the requests (default normal). */
  priority?: SpeechPriority;
}
export interface SpeakRequest extends PlanRequest {
  /** Apply proposed new characters before generating a ready plan (default false). */
  apply?: boolean;
  save?: boolean;
  name?: string;
  cache?: CacheMode;
  /** (038) Scheduling priority of the requests (default normal). */
  priority?: SpeechPriority;
}
export interface SpeakResult { plan: SpeechPlan; applied?: ApplyResult; run?: DirectorRun }
export interface RunSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  status: DirectorRun["status"];
  segments: number;
  completed: number;
  durationSeconds?: number;
  text: string;
  /** (M7) The Script the run executed. */
  script?: { id: string; name: string; revision: number };
  /** A damaged run folder is listed with its problem and never deleted automatically. */
  problem?: string;
}
export interface CacheStats { entries: number; bytes: number; maxBytes: number; maxEntries: number }

/** Long single-voice speech without Director. */
export interface LongSpeech extends AssembledAudio {
  settings: EffectiveSpeechSettings;
  chunks: RunChunk[];
  elapsedMs: number;
}
/**
 * Long single-voice speech of one workspace character (M6). It is also a character speech result: the workspace can
 * save it as a generation (`generations.save`, or `save: true`), like a result of `speech.generate`.
 */
export interface CharacterLongSpeech extends LongSpeech {
  readonly characterId: string;
  readonly characterName: string;
  readonly assignment: VoiceAssignment;
  readonly text: string;
  readonly textLength: number;
  readonly audio: { sampleRate: number; channels: number; durationSeconds: number };
  /** Set when the result was saved. */
  readonly record?: GenerationRecord;
}
export interface LongSpeechOptions {
  signal?: AbortSignal;
  /** (038) Scheduling priority of the requests (default normal). */
  priority?: SpeechPriority;
  onProgress?: (progress: { completed: number; total: number }) => void;
  /** Override the configured technical segmentation limit (characters). */
  maxCharacters?: number;
}
export interface TextChunks {
  maxCharacters: number;
  implementation: string;
  /** With a segmentation `mode` (038): the boundary after each chunk and its default pause. */
  chunks: { start: number; end: number; text: string; after?: SegmentBoundary | "end"; pauseAfterMs?: number }[];
}

export type { ValidationIssue, SpeechAudio };

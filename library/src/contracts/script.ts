// M7 Script contracts: an editable speech composition document (source text and its performance arrangement), its
// deterministic composition results, Director Context and the explicit first save of transient work into a Workspace.
// Offsets are half-open `[start, end)` UTF-16 code-unit indices into the exact source text (JavaScript string indices).
import type { Json } from "./index.js";
import type { SpeechDelivery } from "./configuration.js";
import type { SegmentDirection } from "./director.js";

/** A Script-local speech target: a Voice Preset (an Actor) or a Voice Identity. Never changes Casting. */
export type ScriptTarget = { presetId: string } | { voiceId: string };

/** A half-open UTF-16 range `[start, end)` of a Script's source text. */
export interface TextRange { start: number; end: number }

/**
 * One arranged range. Target resolution: `target`, else the Casting of `characterId`, else the Script's default
 * narration target. `delivery` is explicit per-range speech control (Voice Prompt instructions and `speed`), validated
 * against the voice like any user setting. `direction` (M10 follow-up) is Director's provider-independent performance
 * intent: each run maps it onto what the current voice, preset and model support, and drops what they do not.
 */
export interface ScriptRange extends TextRange {
  target?: ScriptTarget;
  characterId?: string;
  delivery?: SpeechDelivery;
  direction?: SegmentDirection;
  /** Who established the range: the consumer (`manual`) or an applied Director proposal (`director`). */
  origin: "manual" | "director";
}
/** An explicitly omitted (not spoken) range. The source text is kept; restoring the range speaks it again. */
export interface ScriptOmission extends TextRange { origin: "manual" | "director" }
/** An explicit pause at the boundary `at`, in milliseconds. It outranks every other pause rule at that boundary. */
export interface ScriptPause { at: number; ms: number }
/**
 * Pause values for this Script. Absent values come from the configuration's audio processing parameters, then the
 * defaults (paragraph 700, speaker change 400, sentence 0, technical join 120).
 */
export interface ScriptPacing { paragraphMs?: number; speakerMs?: number; sentenceMs?: number; technicalMs?: number }

export interface Script {
  format: "voxspindle.script";
  /** 2 only while a range carries a Director `direction` (M10 follow-up); otherwise 1, readable by earlier Libraries. */
  version: 1 | 2;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  /** Persisted revision: 0 until first saved, then incremented by every save (stale-write detection). */
  revision: number;
  /** The verbatim source text and its SHA-256 (hex of the UTF-8 bytes). */
  source: { text: string; sha256: string };
  /** Default narration target for text without a range target or a cast Character. */
  narrator?: ScriptTarget;
  /** Ordered, non-overlapping arranged ranges. */
  ranges: ScriptRange[];
  /** Ordered, non-overlapping, non-adjacent omitted ranges. */
  omissions: ScriptOmission[];
  /** Ordered explicit boundary pauses (at most one per offset). */
  pauses: ScriptPause[];
  pacing: ScriptPacing;
}

export interface ScriptInput {
  text: string;
  name?: string;
  id?: string;
  narrator?: ScriptTarget;
  pacing?: ScriptPacing;
}
export interface ScriptChanges {
  name?: string;
  narrator?: ScriptTarget | null;
  /** Merged into the current pacing; `null` removes a value. */
  pacing?: { [K in keyof ScriptPacing]?: number | null };
}
/** What `scripts.assign` puts on a range. An empty assignment is the same as `clear`. */
export interface ScriptAssignment {
  target?: ScriptTarget;
  characterId?: string;
  delivery?: SpeechDelivery;
  direction?: SegmentDirection;
  origin?: "manual" | "director";
}

/** How an edit or composition affected an existing annotation. Unaffected annotations are only shifted, never reported. */
export interface ScriptChange {
  kind: "range" | "omission" | "pause";
  /** `resized`: the edit lay inside it and it still covers its text; `trimmed`: part of it was replaced; `removed`. */
  action: "resized" | "trimmed" | "removed" | "replaced";
  before: TextRange | ScriptPause;
  after?: TextRange | ScriptPause;
}
export interface ScriptResult { script: Script; changes: ScriptChange[] }

export interface ScriptSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  characters: number;
  /** The beginning of the source text. */
  text: string;
  /** A damaged Script file is listed with its problem and never deleted automatically. */
  problem?: string;
}

/** Turning a Director Speech Plan into ranges of a Script (`scripts.arrange`). */
export interface ArrangeOptions {
  /** Also replace ranges and omissions the consumer made (default false: manual work is preserved). */
  replaceManual?: boolean;
  /** Carry the plan's authorized omissions into the Script (default true). */
  omissions?: boolean;
}
export interface ArrangeResult extends ScriptResult {
  /** Plan segments not arranged, with the reason (for example an unapplied proposed Character). */
  skipped: { segmentId: string; reason: string }[];
}

/** Director Context: one bounded document about the work, owned by a Workspace or a transient runtime. */
export interface DirectorContext {
  format: "voxspindle.director-context";
  version: 1;
  updatedAt: string;
  /** Natural language, or JSON (an object or a list). */
  content: string | Json;
  /** Size of the serialized content in UTF-8 bytes. */
  bytes: number;
}

/** A decision for one first-save conflict. */
export type ImportCharacterDecision = "replace" | "copy" | { use: string };
export interface ImportRequest {
  /** Scripts to persist into this Workspace (typically transient drafts). */
  scripts?: Script[];
  /** Source Characters to carry over (default: every Character of the source). */
  characters?: string[];
  /** Carry over the source Director Context (default true). */
  context?: boolean;
  /** Explicit decisions for reported conflicts. Without one a conflict refuses the whole import. */
  decisions?: {
    scripts?: { [scriptId: string]: "overwrite" | "copy" | "skip" };
    characters?: { [characterId: string]: ImportCharacterDecision };
    context?: "keep" | "replace" | "append";
  };
}
export interface ImportConflict {
  kind: "script" | "character" | "context";
  /** Script or source Character ID. */
  id?: string;
  code: "script.exists" | "character.exists" | "character.name" | "context.exists";
  message: string;
  /** Matching target Character IDs, for `character.name`. */
  matches?: string[];
  /** The decisions that resolve it. */
  options: string[];
}
export interface ImportResult {
  /** The saved Scripts (with their new revision, and a new ID where copied). */
  scripts: Script[];
  /** Source Character ID → target Character ID, for every carried-over Character. */
  characters: { [sourceId: string]: string };
  created: string[];
  replaced: string[];
  context: "none" | "kept" | "added" | "replaced" | "appended";
  skipped: { kind: "script" | "character"; id: string; reason: string }[];
}

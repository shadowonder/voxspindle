// M5 workspace runtime contracts: a caller-selected directory with its own versioned state (characters, voice
// assignments, generation records) and generated audio, opened with an explicitly supplied project configuration.
import type { SpeechPriority } from "./speech.js";
import type { Json, ValidationIssue } from "./index.js";
import type { SpeechAudio, ValidationReport, VoiceIdentity, VoicePreset } from "./configuration.js";

/** Value of one character attribute: text, number, boolean, one select option or several multiselect options. */
export type CharacterAttributeValue = string | number | boolean | string[];

/** A character's explicit voice binding: one Voice Identity or one Voice Preset, by reference. */
export type VoiceAssignment = { type: "voice"; voiceId: string } | { type: "preset"; presetId: string };
/** How callers name an assignment: `{ voiceId }` or `{ presetId }`. */
export type VoiceAssignmentInput = { voiceId: string } | { presetId: string };

/** A person, fictional character or narration role inside one workspace. */
export interface Character {
  id: string;
  name: string;
  description: string;
  /** Other names; descriptive only in M5 (no matching or disambiguation). */
  aliases: string[];
  /** Values set explicitly, by Character Attribute Definition ID. Defaults are not stored (see `resolve`). */
  attributes: { [definitionId: string]: CharacterAttributeValue };
  voice?: VoiceAssignment;
  createdAt: string;
  updatedAt: string;
}
export interface CharacterInput {
  /** Stable ID; derived from the name when omitted. */
  id?: string;
  name: string;
  description?: string;
  aliases?: string[];
  attributes?: { [definitionId: string]: CharacterAttributeValue };
  voice?: VoiceAssignmentInput | null;
}
export interface CharacterChanges {
  name?: string;
  description?: string;
  aliases?: string[];
  /** Merged into the stored values; `null` removes a value. */
  attributes?: { [definitionId: string]: CharacterAttributeValue | null };
  /** `null` clears the assignment. */
  voice?: VoiceAssignmentInput | null;
}
export interface CharacterFilter {
  /** Exact, case-insensitive match on the name or any alias. Every match is returned. */
  name?: string;
}

/** A character resolved against the configuration in use: its own, its voice's and its preset's attributes, apart. */
export interface CharacterResolution {
  character: Character;
  attributes: {
    /** Effective character values: stored values plus the definitions' defaults. */
    character: { [definitionId: string]: CharacterAttributeValue };
    /** The assigned (or preset's) Voice Identity's descriptive Voice Attributes. */
    voice?: { [name: string]: string };
    /** The assigned preset's own attributes (usage or delivery). */
    preset?: { [name: string]: string };
  };
  /** Explicit mappings from character attribute definitions to Voice Attributes (`voiceAttribute`), for voice selection. */
  mappings: { attributeId: string; voiceAttribute: string; value?: CharacterAttributeValue }[];
  assignment?: {
    type: VoiceAssignment["type"];
    id: string;
    /** The referenced voice or preset exists in the configuration. */
    resolved: boolean;
    /** The Voice Identity that speaks (the preset's voice for a preset assignment). */
    voiceId?: string;
    voice?: VoiceIdentity;
    preset?: VoicePreset;
    issues: ValidationIssue[];
  };
}

/** The configuration a workspace was last used with, recorded for diagnostics only. */
export interface ConfigurationReference {
  name: string;
  /** File name only (never a path); absent for a configuration that was never saved. */
  fileName?: string;
  schemaVersion: number;
}
export interface WorkspaceMetadata {
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}
export interface WorkspaceInfo {
  /** The workspace folder; empty for a transient workspace (M7). */
  directory: string;
  /** (M7) True for a transient workspace: memory only, nothing written to disk. */
  transient?: boolean;
  id: string;
  version: number;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  configuration?: ConfigurationReference & { usedAt: string };
  counts: { characters: number; generations: number };
}

/** A completed, explicitly saved generation. Never rewritten when a character, voice or preset changes later. */
export interface GenerationRecord {
  id: string;
  characterId: string;
  /** The character's name when the audio was generated. */
  characterName: string;
  assignment: VoiceAssignment;
  voiceId: string;
  presetId?: string;
  serviceId: string;
  implementation: string;
  model: string;
  source: "native" | "reference";
  /** The native speaker; empty for a reference voice. */
  voice: string;
  reference?: { assetId?: string; sha256: string; durationSeconds: number };
  prompt: string;
  parameters: { [key: string]: Json };
  text: string;
  createdAt: string;
  elapsedMs: number;
  audio: {
    /** Relative to the workspace directory: `audio/<id>.<format>`. */
    path: string;
    format: string;
    mimeType: string;
    bytes: number;
    durationSeconds?: number;
    sampleRate?: number;
    channels?: number;
  };
}

export interface CharacterSpeechRequest {
  characterId: string;
  text: string;
  /** Cancels the local wait. A remote service may still finish its work. */
  signal?: AbortSignal;
  /** Also save the audio and its generation record. Without it nothing is written. */
  save?: boolean;
  /** (038) Scheduling priority when the context limits concurrency (default `normal`). */
  priority?: SpeechPriority;
}
/** Generated character speech: the configuration's speech result plus what produced it. */
export interface CharacterSpeech extends SpeechAudio {
  readonly characterId: string;
  readonly characterName: string;
  readonly assignment: VoiceAssignment;
  readonly text: string;
  /** Set when the result was saved. */
  readonly record?: GenerationRecord;
}

export interface WorkspaceCreateOptions<C> {
  /**
   * The opened project configuration this workspace uses. It is read, never modified or saved. Optional since M7:
   * Scripts and the Director Context need none; Characters, speech and the Director do (`useConfiguration`).
   */
  configuration?: C;
  name?: string;
  description?: string;
  /** Speech cache bounds (M6); defaults 512 MiB and 4000 entries. */
  cache?: { maxBytes?: number; maxEntries?: number };
}
export interface WorkspaceOpenOptions<C> {
  /** Optional since M7 (see `WorkspaceCreateOptions`). */
  configuration?: C;
  /** Speech cache bounds (M6); defaults 512 MiB and 4000 entries. */
  cache?: { maxBytes?: number; maxEntries?: number };
}
export type WorkspaceValidation = ValidationReport;
/** A transient workspace (M7): Characters, Casting, Director Context and execution in memory, released on close. */
export interface TransientWorkspaceOptions<C> {
  configuration?: C;
  name?: string;
  /** Memory speech cache bounds; defaults 64 MiB and 1000 entries. */
  cache?: { maxBytes?: number; maxEntries?: number };
}

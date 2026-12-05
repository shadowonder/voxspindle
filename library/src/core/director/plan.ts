// Speech Plan rules (M6): structural checks for plans received from callers, and the deterministic derivation of
// voices, delivery, readiness and settings fingerprints from the plan's analysis and the current configuration and
// workspace. Derivation never calls an LLM, so a plan can be revised and revalidated cheaply.
import { FrameworkError, coverageProblem, isRecord, speechTextOf } from "../../contracts/index.js";
import type { Character, ModelCapabilities, PlanCharacter, PlanIssue, PlanSegment, PlanVoice, SegmentDirection, SpeechDelivery, VoicePreset,
  SpeechPlan, SpeechTarget, VoiceAssignment } from "../../contracts/index.js";
import { parseDelivery } from "../configuration/project.js";
import type { ProjectConfiguration } from "../configuration/project.js";
import { languageFacts, languageFit, sha256, settingsFingerprint, voiceOf } from "./voices.js";

const bad = (message: string) => new FrameworkError("VALIDATION", "director.plan", `The plan is not usable: ${message}`);

/**
 * Director's provider-independent performance intent, checked against `SegmentDirection` (one rule for module output,
 * plan revisions, plans from callers and Script files). Empty means none (`undefined`).
 */
export function checkDirection(operation: string, value: unknown): SegmentDirection | undefined {
  const invalid = (message: string) => new FrameworkError("VALIDATION", operation, message);
  if (!isRecord(value)) throw invalid("A direction is { emotion?, intensity?, pace?, instruction?, note? }");
  const unknown = Object.keys(value).find((key) => !["emotion", "intensity", "pace", "instruction", "note"].includes(key));
  if (unknown) throw invalid(`"${unknown}" is not part of a direction`);
  const out: SegmentDirection = {};
  for (const [key, max] of [["emotion", 100], ["instruction", 300], ["note", 300]] as const) {
    if (value[key] === undefined || value[key] === "") continue;
    if (typeof value[key] !== "string" || value[key].length > max) throw invalid(`direction.${key} must be text of at most ${max} characters`);
    out[key] = value[key];
  }
  if (value.intensity !== undefined) {
    if (!["low", "medium", "high"].includes(value.intensity as string)) throw invalid("direction.intensity is low, medium or high");
    out.intensity = value.intensity as SegmentDirection["intensity"];
  }
  if (value.pace !== undefined) {
    if (!["slow", "normal", "fast"].includes(value.pace as string)) throw invalid("direction.pace is slow, normal or fast");
    out.pace = value.pace as SegmentDirection["pace"];
  }
  return Object.keys(out).length ? out : undefined;
}

/** Check a plan's structure and its source fidelity: ranges in order, the source fully covered, speech text derived from it. */
export function checkPlan(value: unknown): SpeechPlan {
  if (!isRecord(value) || value.format !== "voxspindle.speech-plan") throw bad("it is not a VoxSpindle Speech Plan");
  if (value.version !== 1 && value.version !== 2) {
    throw new FrameworkError("VERSION", "director.plan", `Speech Plan version ${String(value.version)} is not supported`);
  }
  const plan = structuredClone(value) as unknown as SpeechPlan;
  if (typeof plan.id !== "string" || !plan.id || typeof plan.workspaceId !== "string") throw bad("it has no ID");
  if (!isRecord(plan.source) || typeof plan.source.text !== "string" || plan.source.sha256 !== sha256(plan.source.text)) {
    throw bad("its source text does not match its digest");
  }
  if (!Array.isArray(plan.segments) || !plan.segments.length || !Array.isArray(plan.characters) || !Array.isArray(plan.modules)) {
    throw bad("it has no segments");
  }
  const refs = new Set<string>();
  for (const character of plan.characters) {
    if (!isRecord(character) || typeof character.ref !== "string" || !character.ref || refs.has(character.ref) || typeof character.name !== "string" ||
        !["existing", "proposed", "ambiguous", "unresolved"].includes(character.status)) throw bad("a character is invalid or repeated");
    if (character.voice !== undefined && !validVoice(character.voice)) throw bad(`the voice of ${character.ref} is invalid`);
    character.issues = Array.isArray(character.issues) ? character.issues : [];
    character.mentions = Array.isArray(character.mentions) ? character.mentions.map(String) : [];
    refs.add(character.ref);
  }
  if (!refs.has(plan.narrator) && !(plan.version === 2 && plan.narrator === "")) throw bad("its narrator is not one of its characters");
  if (plan.version === 1 && (plan.narration !== undefined || plan.script !== undefined || plan.pacing !== undefined)) {
    throw bad("version 1 plans have no Script data");
  }
  if (plan.narration !== undefined && !validAssignment(plan.narration)) throw bad("its default narration target is invalid");
  if (plan.script !== undefined && (!isRecord(plan.script) || typeof plan.script.id !== "string" || typeof plan.script.name !== "string" ||
      !Number.isSafeInteger(plan.script.revision))) throw bad("its Script reference is invalid");
  if (plan.pacing !== undefined && (!isRecord(plan.pacing) || Object.entries(plan.pacing).some(([key, item]) =>
    !["paragraphMs", "speakerMs", "sentenceMs", "technicalMs"].includes(key) || !pauseValue(item)))) throw bad("its pacing is invalid");
  const problem = coverageProblem(plan.source.text, plan.segments);
  if (problem) throw bad(`its segments do not cover the source text (${problem})`);
  const ids = new Set<string>();
  for (const [index, segment] of plan.segments.entries()) {
    if (!isRecord(segment) || typeof segment.id !== "string" || !segment.id || ids.has(segment.id)) throw bad("a segment ID is missing or repeated");
    ids.add(segment.id);
    segment.order = index + 1;
    const derived = speechTextOf(plan.source.text.slice(segment.start, segment.end));
    if (segment.text !== derived.text) throw bad(`segment ${segment.id} does not speak exactly its source text`);
    segment.transforms = derived.transforms;
    if (!["narration", "dialogue"].includes(segment.kind)) throw bad(`segment ${segment.id} has an invalid kind`);
    if (segment.character !== null && !refs.has(segment.character)) throw bad(`segment ${segment.id} names an unknown character`);
    if (typeof segment.language !== "string" || !/^[a-z]{2,3}$/.test(segment.language)) throw bad(`segment ${segment.id} has an invalid language`);
    segment.delivery = segment.delivery === undefined ? {} : parseDelivery("director.plan", segment.delivery);
    if (segment.direction !== undefined) {
      let direction: SegmentDirection | undefined;
      try { direction = checkDirection("director.plan", segment.direction); } catch (cause) {
        throw bad(`segment ${segment.id}: ${cause instanceof Error ? cause.message : "invalid direction"}`);
      }
      if (direction) segment.direction = direction; else delete segment.direction;
    }
    segment.unsupported = Array.isArray(segment.unsupported) ? segment.unsupported.map(String) : [];
    segment.issues = Array.isArray(segment.issues) ? segment.issues : [];
    if (plan.version === 1 && (segment.target !== undefined || segment.omitted !== undefined || segment.pauseBeforeMs !== undefined)) {
      throw bad(`segment ${segment.id} has version 2 fields`);
    }
    if (segment.target !== undefined && !validAssignment(segment.target)) throw bad(`segment ${segment.id} has an invalid target`);
    if (segment.omitted !== undefined && segment.omitted !== true) throw bad(`segment ${segment.id}: omitted is true or absent`);
    if (segment.pauseBeforeMs !== undefined && !pauseValue(segment.pauseBeforeMs)) throw bad(`segment ${segment.id} has an invalid pause`);
  }
  if (plan.segments.every((segment) => segment.omitted)) throw bad("every segment is omitted; there is nothing to speak");
  plan.issues = Array.isArray(plan.issues) ? plan.issues.filter(isRecord) as PlanIssue[] : [];
  return plan;
}
function validVoice(voice: unknown): voice is PlanVoice {
  return isRecord(voice) && validAssignment(voice.assignment) && ["assigned", "selected", "manual"].includes(String(voice.origin));
}
function validAssignment(assignment: unknown): assignment is VoiceAssignment {
  return isRecord(assignment) && ((assignment.type === "voice" && typeof assignment.voiceId === "string") ||
    (assignment.type === "preset" && typeof assignment.presetId === "string"));
}
const pauseValue = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10_000;

/**
 * The voice a segment speaks with (SCR-004): its explicit target, else its character's voice (Casting or a plan
 * choice), else the plan's default narration when the segment has no character or an uncast existing one.
 */
export function segmentVoice(plan: SpeechPlan, segment: PlanSegment, people: ReadonlyMap<string, PlanCharacter>): PlanVoice | undefined {
  if (segment.omitted) return undefined;
  if (segment.target) return { assignment: segment.target, origin: "manual" };
  const character = segment.character ? people.get(segment.character) : undefined;
  if (character?.voice) return character.voice;
  if (plan.narration && (!character || character.status === "existing")) return { assignment: plan.narration, origin: "manual" };
  return undefined;
}

export const targetOf = (voice: PlanVoice, delivery: SpeechDelivery): SpeechTarget => ({
  ...(voice.assignment.type === "voice" ? { voiceId: voice.assignment.voiceId } : { presetId: voice.assignment.presetId }),
  ...((delivery.instructions || delivery.parameters) && { delivery }),
});
const sameAssignment = (a: PlanVoice["assignment"] | undefined, b: Character["voice"]) => !!a && !!b && a.type === b.type &&
  (a.type === "voice" ? a.voiceId === (b as { voiceId: string }).voiceId : a.presetId === (b as { presetId: string }).presetId);

/**
 * Map a descriptive direction onto what the voice can express: an instruction only where the model supports
 * instructions, pace as `speed` only where the model accepts it, and in both cases only where the preset allows Director
 * to use that control (`preset.director`, M10 follow-up). Everything else is kept as unsupported, never sent, and never
 * blocks speech.
 */
export function deliveryFor(direction: SegmentDirection | undefined, capabilities: ModelCapabilities | undefined,
  preset?: VoicePreset): { delivery: SpeechDelivery; unsupported: string[] } {
  const delivery: SpeechDelivery = {};
  const unsupported: string[] = [];
  if (!direction) return { delivery, unsupported };
  const supported = capabilities?.instructions === "supported";
  const instructions = supported && preset?.director?.instructions !== false;
  const descriptive = [direction.emotion, direction.instruction].some((item) => item && !/^(neutral|normal|none|平静)?$/i.test(item.trim()));
  if (direction.instruction && instructions) delivery.instructions = direction.instruction.slice(0, 300);
  else if (direction.emotion && instructions && descriptive) delivery.instructions = `${direction.emotion}${direction.intensity ? ` (${direction.intensity})` : ""}`;
  else if (descriptive) unsupported.push(supported ? "emotion (not allowed for this preset)" : capabilities?.instructions === "unknown" ? "emotion (instruction support unknown)" : "emotion");
  if (direction.pace && direction.pace !== "normal") {
    const speed = capabilities?.parameters?.includes("speed") ?? false;
    if (speed && preset?.director?.speed !== false) {
      const base = typeof preset?.parameters.speed === "number" ? preset.parameters.speed : 1;
      delivery.parameters = { speed: Math.round(base * (direction.pace === "slow" ? 0.9 : 1.1) * 100) / 100 };
    } else if (speed) unsupported.push("pace (not allowed for this preset)");
    else unsupported.push("pace");
  }
  return { delivery, unsupported };
}

/** The current controls of a voice: its model's capabilities and, for a preset, the preset (base speed, permissions). */
function controlsOf(configuration: ProjectConfiguration, voice: PlanVoice) {
  const capabilities = configuration.speech.check(targetOf(voice, {})).capabilities;
  const preset = voice.assignment.type === "preset" ? configuration.presets.get(voice.assignment.presetId) : undefined;
  return { capabilities, preset };
}

/** Director's direction for a segment, resolved against its voice as it is now (M6 plans and Scripts share this). */
export function directedDelivery(configuration: ProjectConfiguration, voice: PlanVoice, direction: SegmentDirection) {
  const { capabilities, preset } = controlsOf(configuration, voice);
  return deliveryFor(direction, capabilities, preset);
}

/**
 * Script plans (M10 follow-up): Director's contribution to a segment is optional. A `direction` is mapped onto the
 * current voice; a resolved delivery that an earlier version stored for a Director range keeps only what the current
 * voice supports and the preset allows. A manual (explicit) delivery is left unchanged, so validation reports it.
 */
function resolveScriptDelivery(configuration: ProjectConfiguration, voice: PlanVoice, segment: PlanSegment) {
  if (segment.direction) {
    Object.assign(segment, directedDelivery(configuration, voice, segment.direction));
    return;
  }
  if (segment.origin !== "analysis" || (!segment.delivery.instructions && !segment.delivery.parameters)) return;
  const { capabilities, preset } = controlsOf(configuration, voice);
  const delivery: SpeechDelivery = {};
  const unsupported: string[] = [];
  if (segment.delivery.instructions) {
    if (capabilities?.instructions === "supported" && preset?.director?.instructions !== false) delivery.instructions = segment.delivery.instructions;
    else unsupported.push("emotion");
  }
  const speed = segment.delivery.parameters?.speed;
  if (speed !== undefined) {
    if (capabilities?.parameters?.includes("speed") && preset?.director?.speed !== false) delivery.parameters = { speed };
    else unsupported.push("pace");
  }
  segment.delivery = delivery;
  segment.unsupported = unsupported;
}

/**
 * Derive voices, readiness, language fit and settings fingerprints. `refresh` adopts the current workspace assignments
 * and configuration settings (a revision); `check` compares them with what the plan recorded (validation), reporting
 * any change as `plan.stale` instead of silently using different voices or settings.
 */
export function derive(configuration: ProjectConfiguration, characters: readonly Character[], plan: SpeechPlan, mode: "refresh" | "check",
  evidence?: unknown): SpeechPlan {
  const byId = new Map(characters.map((character) => [character.id, character]));
  // Characters whose voice speaks: segments that are spoken and have no explicit target.
  const used = new Set(plan.segments.filter((segment) => !segment.omitted && !segment.target).map((segment) => segment.character).filter(Boolean));
  for (const character of plan.characters) {
    const issues: PlanIssue[] = [];
    const add = (severity: PlanIssue["severity"], code: string, message: string) =>
      issues.push({ severity, code, message, character: character.ref, stage: "validation" });
    const current = character.characterId ? byId.get(character.characterId) : undefined;
    if (character.characterId && !current) add("error", "character.missing", `${character.name} is no longer in the workspace`);
    if (current?.voice && character.voice?.origin !== "manual") {
      if (mode === "refresh" || !character.voice) {
        const voice = voiceOf(configuration, current.voice);
        character.voice = { assignment: structuredClone(current.voice), origin: "assigned", ...(voice && { voiceId: voice.id }) };
      } else if (!sameAssignment(character.voice.assignment, current.voice)) {
        add("error", "plan.stale", `${character.name}'s voice assignment changed since the plan was made; revise the plan to use the new one`);
      }
    } else if (current && !current.voice && character.voice?.origin === "assigned") {
      if (mode === "refresh") delete character.voice;
      else add("error", "plan.stale", `${character.name} no longer has a voice assignment; revise the plan`);
    }
    if (character.voice) {
      const voice = voiceOf(configuration, character.voice.assignment);
      if (!voice) {
        const target = character.voice.assignment.type === "voice" ? `voice "${character.voice.assignment.voiceId}"` : `preset "${character.voice.assignment.presetId}"`;
        add("error", "voice.missing", `${character.name}'s ${target} does not exist in this configuration; assign another (nothing was substituted)`);
      } else {
        character.voice.voiceId = voice.id;
      }
    }
    if (used.has(character.ref)) {
      if (character.status === "ambiguous") {
        add("error", "character.ambiguous", `"${character.mentions.join(", ") || character.name}" matches several characters ` +
          `(${(character.candidates ?? []).join(", ")}); choose one`);
      } else if (character.status === "unresolved") add("error", "character.unresolved", `Who "${character.name}" is is unknown; choose a character`);
      else if (!character.voice && plan.narration && character.status === "existing") {
        add("warning", "character.uncast", `${character.name} has no Casting; the default narration speaks their lines`);
      } else if (!character.voice) add("error", "voice.unresolved", `${character.name} has no voice; assign one`);
    }
    character.issues = [...character.issues.filter((issue) => issue.stage !== "validation"), ...issues];
  }
  const people = new Map(plan.characters.map((character) => [character.ref, character]));
  for (const segment of plan.segments) {
    const issues: PlanIssue[] = [];
    const add = (severity: PlanIssue["severity"], code: string, message: string) =>
      issues.push({ severity, code, message, segmentId: segment.id, stage: "validation" });
    const character = segment.character ? people.get(segment.character) : undefined;
    const voice = segmentVoice(plan, segment, people);
    if (segment.omitted) {
      delete segment.settings;
    } else if (!voice && !character) {
      add("error", "speaker.unresolved", plan.script ? "No default narration target; choose a Voice Preset or Voice for the Script"
        : segment.kind === "dialogue" ? "The speaker of this line is unknown; choose a character" : "No narrator");
    } else if (voice) {
      if (plan.script) resolveScriptDelivery(configuration, voice, segment);
      const target = targetOf(voice, segment.delivery);
      const readiness = configuration.speech.check(target, isRecord(evidence) ? { evidence: evidence as never } : {});
      // Where a rejected setting comes from: the text's own delivery, else the voice or preset (M10 follow-up).
      const own = (field: string) => field === "prompt" ? !!segment.delivery.instructions
        : field === "parameters/speed" && segment.delivery.parameters?.speed !== undefined;
      for (const item of readiness.issues) {
        const origin = item.field === "prompt" || item.field.startsWith("parameters/")
          ? own(item.field) ? " (set on this text)" : voice.assignment.type === "preset" ? " (set in the preset)" : " (set in the voice)" : "";
        add("error", item.code, `${item.message}${origin}`);
      }
      if (readiness.settings) {
        const fingerprint = settingsFingerprint(configuration, readiness.settings);
        if (mode === "refresh" || !segment.settings) {
          segment.settings = { fingerprint, serviceId: readiness.settings.serviceId, model: readiness.settings.model,
            ...(readiness.settings.voiceId && { voiceId: readiness.settings.voiceId }), ...(readiness.settings.presetId && { presetId: readiness.settings.presetId }) };
        } else if (segment.settings.fingerprint !== fingerprint) {
          add("error", "plan.stale", "The voice's settings changed since the plan was made (service, model, speaker, Voice Prompt or parameters); revise the plan to accept them");
        }
      }
      const identity = voiceOf(configuration, voice.assignment);
      if (identity) {
        const preset = voice.assignment.type === "preset" ? configuration.presets.get(voice.assignment.presetId) : undefined;
        const fit = languageFit(languageFacts(configuration, identity), segment.language, preset?.parameters.language);
        if (fit.status === "incompatible") add("error", "voice.language", `${identity.name} cannot speak this line: ${fit.reason}`);
        else if (fit.status === "unknown") add("warning", "voice.language.unknown", `${identity.name}: ${fit.reason}`);
      }
    }
    if (segment.unsupported.length) {
      add("warning", "direction.unsupported", `Not expressible with this voice, kept for reference only: ${segment.unsupported.join(", ")}`);
    }
    segment.issues = [...segment.issues.filter((issue) => issue.stage !== "validation"), ...issues];
  }
  plan.ready = ![...plan.issues, ...plan.characters.flatMap((item) => item.issues), ...plan.segments.flatMap((item) => item.issues)]
    .some((issue) => issue.severity === "error");
  return plan;
}

/** Every issue of a plan, flattened. */
export const allIssues = (plan: SpeechPlan): PlanIssue[] =>
  [...plan.issues, ...plan.characters.flatMap((item) => item.issues), ...plan.segments.flatMap((item) => item.issues)];

export function characterView(character: Character) {
  return { id: character.id, name: character.name, aliases: [...character.aliases], description: character.description,
    attributes: structuredClone(character.attributes) };
}
export type { PlanCharacter, PlanSegment };

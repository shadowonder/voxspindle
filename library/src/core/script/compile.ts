// Script → Speech Plan (M7, D-01) and the pause rule (D-07). A Script is the editable document; its compiled Speech
// Plan (version 2) is the one execution representation that Director plans also use, so execution, cache, partial runs
// and regeneration are the M6 path. Compilation is deterministic and never calls an LLM.
import { randomUUID } from "node:crypto";
import { FrameworkError, codePoints, hasSpeech, speechTextOf } from "../../contracts/index.js";
import type { Character, Json, PauseRule, PlanCharacter, PlanSegment, Script, ScriptPacing, ScriptRange, SpeechPlan, VoiceAssignment,
  TextRange } from "../../contracts/index.js";
import type { ProjectConfiguration } from "../configuration/project.js";
import { derive, segmentVoice } from "../director/plan.js";
import { sha256 } from "../director/voices.js";
import { sentenceRanges } from "./document.js";

export const defaultPacing: Readonly<Required<ScriptPacing>> = Object.freeze({ paragraphMs: 700, speakerMs: 400, sentenceMs: 0, technicalMs: 120 });
const number = (value: Json | undefined) => typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * Pause values: the Script's (or plan's) own, then the audio processing binding's parameters, then the defaults. An
 * explicitly configured M6 `silenceMs` keeps applying to speaker and sentence joins unless the new keys are set.
 */
export function effectivePacing(own: ScriptPacing | undefined, parameters: { readonly [key: string]: Json }): Required<ScriptPacing> {
  const legacy = number(parameters.silenceMs);
  return {
    paragraphMs: own?.paragraphMs ?? number(parameters.paragraphSilenceMs) ?? defaultPacing.paragraphMs,
    speakerMs: own?.speakerMs ?? number(parameters.speakerSilenceMs) ?? legacy ?? defaultPacing.speakerMs,
    sentenceMs: own?.sentenceMs ?? number(parameters.sentenceSilenceMs) ?? legacy ?? defaultPacing.sentenceMs,
    technicalMs: own?.technicalMs ?? number(parameters.chunkSilenceMs) ?? defaultPacing.technicalMs,
  };
}

const assignmentKey = (assignment: VoiceAssignment | undefined) =>
  !assignment ? "" : assignment.type === "voice" ? `voice:${assignment.voiceId}` : `preset:${assignment.presetId}`;

/**
 * One pause per join between consecutive spoken segments, chosen by precedence and never summed (AUD-007): explicit
 * override, paragraph boundary, speaker change, sentence boundary, technical join.
 */
export function joinPauses(plan: SpeechPlan, spoken: readonly PlanSegment[], pacing: Required<ScriptPacing>): { ms: number; rule: PauseRule }[] {
  const people = new Map(plan.characters.map((character) => [character.ref, character]));
  const text = plan.source.text;
  const starts = new Set(sentenceRanges(text).map((range) => range.start));
  const speaker = (segment: PlanSegment) => segment.character ?? assignmentKey(segmentVoice(plan, segment, people)?.assignment);
  const out: { ms: number; rule: PauseRule }[] = [];
  for (let index = 0; index + 1 < spoken.length; index++) {
    const a = spoken[index]!;
    const b = spoken[index + 1]!;
    let sentence = false;
    for (let at = a.end; at <= b.start && !sentence; at++) sentence = starts.has(at);
    out.push(b.pauseBeforeMs !== undefined ? { ms: b.pauseBeforeMs, rule: "override" }
      : text.slice(a.end, b.start).includes("\n") ? { ms: pacing.paragraphMs, rule: "paragraph" }
        : speaker(a) !== speaker(b) ? { ms: pacing.speakerMs, rule: "speaker" }
          : sentence ? { ms: pacing.sentenceMs, rule: "sentence" } : { ms: pacing.technicalMs, rule: "technical" });
  }
  return out;
}

interface Unit extends TextRange { omitted: boolean; props?: ScriptRange; key: string }

/** Synthesis units of a Script: maximal runs of the same arrangement, split only where a pause must be executed. */
function unitsOf(script: Script, pacing: Required<ScriptPacing>): Unit[] {
  const text = script.source.text;
  const cuts = new Set([0, text.length]);
  const hard = new Set<number>();
  const add = (at: number, strict: boolean) => { cuts.add(at); if (strict) hard.add(at); };
  for (const item of script.ranges) { add(item.start, false); add(item.end, false); }
  for (const item of script.omissions) { add(item.start, false); add(item.end, false); }
  for (const pause of script.pauses) add(pause.at, true);
  if (pacing.paragraphMs > 0) for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) { add(at, true); add(at + 1, true); }
  // A zero sentence pause never splits synthesis (D-07): sentences are cut only when their pause must be executed.
  if (pacing.sentenceMs > 0) for (const sentence of sentenceRanges(text)) { add(sentence.start, true); add(sentence.end, true); }
  const points = [...cuts].sort((a, b) => a - b);
  const units: Unit[] = [];
  let r = 0, o = 0;
  for (let index = 0; index + 1 < points.length; index++) {
    const start = points[index]!, end = points[index + 1]!;
    while (r < script.ranges.length && script.ranges[r]!.end <= start) r++;
    while (o < script.omissions.length && script.omissions[o]!.end <= start) o++;
    const props = script.ranges[r] && script.ranges[r]!.start <= start ? script.ranges[r] : undefined;
    const omitted = !!script.omissions[o] && script.omissions[o]!.start <= start;
    const key = omitted ? "omitted" : JSON.stringify([props?.target ?? null, props?.characterId ?? null, props?.delivery ?? null, props?.direction ?? null]);
    const last = units.at(-1);
    if (last && last.key === key && !hard.has(start)) last.end = end;
    else units.push({ start, end, omitted, ...(props && { props }), key });
  }
  // Whitespace is never a unit of its own; units never start or end with it.
  const trimmed: Unit[] = [];
  for (const unit of units) {
    let { start, end } = unit;
    while (start < end && /\s/u.test(text[start]!)) start++;
    while (end > start && /\s/u.test(text[end - 1]!)) end--;
    if (end > start) trimmed.push({ ...unit, start, end });
  }
  // Text without letters or digits (lone punctuation between two arrangements) joins its neighbour in the same paragraph.
  // Alone in its paragraph (a standalone `……`, `！？`) it is not a synthesis unit (M10): a TTS model has nothing to speak
  // there, and the join around it already receives one paragraph pause (AUD-007). The source text is unchanged.
  const out: Unit[] = [];
  for (const [index, unit] of trimmed.entries()) {
    if (hasSpeech(text.slice(unit.start, unit.end))) { out.push(unit); continue; }
    const previous = out.at(-1);
    const next = trimmed[index + 1];
    if (previous && !text.slice(previous.end, unit.start).includes("\n")) previous.end = unit.end;
    else if (next && !text.slice(unit.end, next.start).includes("\n")) next.start = unit.start;
  }
  return out;
}

const assignment = (target: ScriptRange["target"]): VoiceAssignment | undefined => !target ? undefined
  : "voiceId" in target ? { type: "voice", voiceId: target.voiceId } : { type: "preset", presetId: target.presetId };

/** Compile a Script into a Speech Plan (version 2) for a Workspace or transient runtime. */
export function compileScript(script: Script, host: { workspaceId: string; configuration: ProjectConfiguration; characters: readonly Character[];
  audioParameters: { readonly [key: string]: Json } }): SpeechPlan {
  const operation = "scripts.plan";
  const text = script.source.text;
  if (!hasSpeech(text)) throw new FrameworkError("VALIDATION", operation, "The Script has nothing to speak");
  const pacing = effectivePacing(script.pacing, host.audioParameters);
  const units = unitsOf(script, pacing);
  if (!units.some((unit) => !unit.omitted)) throw new FrameworkError("VALIDATION", operation, "Every part of the Script is omitted; there is nothing to speak");
  const characters = new Map<string, PlanCharacter>();
  const segments: PlanSegment[] = units.map((unit, index) => {
    const characterId = unit.omitted ? undefined : unit.props?.characterId;
    if (characterId && !characters.has(characterId)) {
      const found = host.characters.find((item) => item.id === characterId);
      characters.set(characterId, { ref: characterId, characterId, name: found?.name ?? characterId, status: "existing", resolution: "manual",
        mentions: [], issues: [] });
    }
    const target = unit.omitted ? undefined : assignment(unit.props?.target);
    const derived = speechTextOf(text.slice(unit.start, unit.end));
    const previous = units[index - 1];
    return { id: `s${index + 1}`, order: index + 1, start: unit.start, end: unit.end, text: derived.text, transforms: derived.transforms,
      kind: characterId ? "dialogue" : "narration", speaker: null, character: characterId ?? null, language: "und",
      paragraph: !!previous && text.slice(previous.end, unit.start).includes("\n"),
      origin: unit.props?.origin === "director" ? "analysis" : "manual",
      delivery: unit.omitted ? {} : structuredClone(unit.props?.delivery ?? {}), unsupported: [], issues: [],
      ...(!unit.omitted && unit.props?.direction && { direction: structuredClone(unit.props.direction) }),
      ...(target && { target }), ...(unit.omitted && { omitted: true as const }) };
  });
  // An explicit pause belongs to the first spoken segment at or after its boundary (the last one wins at one join).
  for (const pause of script.pauses) {
    const segment = segments.find((item) => !item.omitted && item.start >= pause.at);
    if (segment) segment.pauseBeforeMs = pause.ms;
  }
  const at = new Date().toISOString();
  const configuration = host.configuration;
  const plan: SpeechPlan = { format: "voxspindle.speech-plan", version: 2, id: randomUUID(), createdAt: at, updatedAt: at,
    workspaceId: host.workspaceId, configuration: { name: configuration.metadata.name,
      ...(configuration.path && { fileName: configuration.path.split(/[\\/]/).at(-1)! }), schemaVersion: configuration.schemaVersion },
    source: { text, sha256: sha256(text), characters: codePoints(text) }, narrator: "",
    script: { id: script.id, name: script.name, revision: script.revision },
    ...(script.narrator && { narration: assignment(script.narrator)! }), pacing,
    modules: [], characters: [...characters.values()], segments, issues: [], ready: false };
  return derive(configuration, host.characters, plan, "refresh");
}

/** IDs of the spoken segments of a plan that overlap a source range. */
export function segmentsIn(plan: SpeechPlan, range: unknown, operation: string): string[] {
  const value = range as TextRange;
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.start) || !Number.isSafeInteger(value.end) || value.start < 0 ||
      value.end > plan.source.text.length || value.start >= value.end) {
    throw new FrameworkError("VALIDATION", operation, "range must be { start, end } inside the source text");
  }
  const ids = plan.segments.filter((segment) => !segment.omitted && segment.start < value.end && segment.end > value.start).map((segment) => segment.id);
  if (!ids.length) throw new FrameworkError("VALIDATION", operation, "Nothing is spoken in this range");
  return ids;
}

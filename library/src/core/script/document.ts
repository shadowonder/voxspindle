// Script documents (M7): validation and deterministic composition on plain JSON values. Every operation returns a new
// Script and reports the existing annotations it changed; nothing here needs a configuration, a workspace or an LLM.
// Offsets are half-open UTF-16 code-unit indices `[start, end)` into the exact source text (TXT-002).
import { randomUUID } from "node:crypto";
import { FrameworkError, isIdentifier, isRecord } from "../../contracts/index.js";
import type { ArrangeOptions, ArrangeResult, Script, ScriptAssignment, ScriptChange, ScriptChanges, ScriptInput, ScriptOmission, ScriptPacing,
  ScriptPause, ScriptRange, ScriptResult, ScriptTarget, SegmentDirection, SpeechPlan, TextRange } from "../../contracts/index.js";
import { checkDirection, checkPlan } from "../director/plan.js";
import { parseDelivery } from "../configuration/project.js";
import { sha256 } from "../director/voices.js";

export const scriptFormat = "voxspindle.script";
/** The newest Script version read; a Script is written as 2 only while a range carries a Director direction. */
export const scriptVersion = 2;
export const maxScriptText = 200_000;
const maxAnnotations = 100_000;
const maxPauseMs = 10_000;
const pacingKeys = ["paragraphMs", "speakerMs", "sentenceMs", "technicalMs"] as const;

const now = () => new Date().toISOString();
const invalid = (operation: string, message: string) => new FrameworkError("VALIDATION", operation, message);
const timestamp = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));
const high = (code: number) => code >= 0xd800 && code <= 0xdbff;
const low = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Whether `index` is a valid boundary of `text`: inside it and never between the two halves of a surrogate pair. */
export function isBoundary(text: string, index: number): boolean {
  if (!Number.isSafeInteger(index) || index < 0 || index > text.length) return false;
  return index === 0 || index === text.length || !(high(text.charCodeAt(index - 1)) && low(text.charCodeAt(index)));
}

function range(operation: string, text: string, value: unknown, label = "range"): TextRange {
  if (!isRecord(value) || !isBoundary(text, value.start as number) || !isBoundary(text, value.end as number) ||
      (value.start as number) >= (value.end as number)) {
    throw invalid(operation, `The ${label} must be { start, end } with 0 ≤ start < end ≤ ${text.length}, never splitting a surrogate pair`);
  }
  return { start: value.start as number, end: value.end as number };
}

export function parseTarget(operation: string, value: unknown, label = "target"): ScriptTarget {
  if (isRecord(value) && Object.keys(value).length === 1) {
    if (isIdentifier(value.presetId)) return { presetId: value.presetId };
    if (isIdentifier(value.voiceId)) return { voiceId: value.voiceId };
  }
  throw invalid(operation, `The ${label} must be { presetId } or { voiceId }`);
}

function pacing(operation: string, value: unknown): ScriptPacing {
  if (value === undefined) return {};
  if (!isRecord(value)) throw invalid(operation, "Pacing must be { paragraphMs?, speakerMs?, sentenceMs?, technicalMs? }");
  const out: ScriptPacing = {};
  for (const [key, item] of Object.entries(value)) {
    if (!(pacingKeys as readonly string[]).includes(key)) throw invalid(operation, `"${key}" is not a pacing value (${pacingKeys.join(", ")})`);
    if (item === undefined) continue;
    if (typeof item !== "number" || !Number.isInteger(item) || item < 0 || item > maxPauseMs) {
      throw invalid(operation, `${key} must be a whole number of milliseconds from 0 to ${maxPauseMs}`);
    }
    out[key as keyof ScriptPacing] = item;
  }
  return out;
}

function sourceText(operation: string, value: unknown): string {
  if (typeof value !== "string") throw invalid(operation, "The source text must be a string");
  if (value.length > maxScriptText) throw invalid(operation, `The source text is longer than ${maxScriptText} characters`);
  if (loneSurrogate.test(value)) throw invalid(operation, "The source text contains an unpaired surrogate");
  return value;
}

function assignmentOf(operation: string, value: unknown): Omit<ScriptRange, "start" | "end"> | undefined {
  if (!isRecord(value)) throw invalid(operation, "An assignment is { target?, characterId?, delivery?, direction?, origin? }");
  const unknown = Object.keys(value).find((key) => !["target", "characterId", "delivery", "direction", "origin", "start", "end"].includes(key));
  if (unknown) throw invalid(operation, `"${unknown}" is not part of a Script range`);
  const target = value.target === undefined || value.target === null ? undefined : parseTarget(operation, value.target);
  if (value.characterId !== undefined && value.characterId !== null && !isIdentifier(value.characterId)) {
    throw invalid(operation, "characterId must be a Character ID");
  }
  const characterId = typeof value.characterId === "string" ? value.characterId : undefined;
  const delivery = value.delivery === undefined || value.delivery === null ? undefined : parseDelivery(operation, value.delivery);
  if (value.origin !== undefined && value.origin !== "manual" && value.origin !== "director") throw invalid(operation, "origin is manual or director");
  const hasDelivery = !!delivery && (delivery.instructions !== undefined || delivery.parameters !== undefined);
  const direction = value.direction === undefined || value.direction === null ? undefined : checkDirection(operation, value.direction);
  if (!target && !characterId && !hasDelivery && !direction) return undefined;
  return { ...(target && { target }), ...(characterId && { characterId }), ...(hasDelivery && { delivery }), ...(direction && { direction }),
    origin: value.origin === "director" ? "director" : "manual" };
}

/**
 * Validate a Script value (from the caller, a file or a copy) and return a normalized copy. Fails with `VALIDATION`
 * (`VERSION` for another version) and never repairs: ranges must already be ordered, inside the text and disjoint.
 */
export function checkScript(value: unknown, operation = "scripts.validate"): Script {
  if (!isRecord(value) || value.format !== scriptFormat) throw invalid(operation, "This is not a VoxSpindle Script");
  if (value.version !== 1 && value.version !== 2) {
    throw new FrameworkError("VERSION", operation, `Script version ${String(value.version)} is not supported (this Library reads versions 1 and ${scriptVersion})`);
  }
  const unknown = Object.keys(value).find((key) => !["format", "version", "id", "name", "createdAt", "updatedAt", "revision", "source",
    "narrator", "ranges", "omissions", "pauses", "pacing"].includes(key));
  if (unknown) throw invalid(operation, `"${unknown}" is not part of a Script`);
  if (!isIdentifier(value.id)) throw invalid(operation, "The Script ID must start with a letter or digit and use only letters, digits, \".\", \"_\" or \"-\"");
  if (typeof value.name !== "string" || value.name.length > 200) throw invalid(operation, "The Script name must be text of at most 200 characters");
  if (!timestamp(value.createdAt) || !timestamp(value.updatedAt)) throw invalid(operation, "The Script has invalid timestamps");
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 0) throw invalid(operation, "The Script revision must be a whole number");
  if (!isRecord(value.source)) throw invalid(operation, "The Script has no source");
  const text = sourceText(operation, value.source.text);
  if (value.source.sha256 !== sha256(text)) throw invalid(operation, "The Script source text does not match its digest");
  const narrator = value.narrator === undefined ? undefined : parseTarget(operation, value.narrator, "default narration target");
  const ranges: ScriptRange[] = [];
  if (!Array.isArray(value.ranges) || !Array.isArray(value.omissions) || !Array.isArray(value.pauses)) {
    throw invalid(operation, "The Script needs ranges, omissions and pauses lists");
  }
  if (value.ranges.length + value.omissions.length + value.pauses.length > maxAnnotations) throw invalid(operation, "The Script has too many annotations");
  let position = 0;
  for (const item of value.ranges) {
    const at = range(operation, text, item, "Script range");
    if (at.start < position) throw invalid(operation, "Script ranges must be ordered and must not overlap");
    if (!isRecord(item) || (item.origin !== "manual" && item.origin !== "director")) throw invalid(operation, "A Script range needs an origin (manual or director)");
    const assignment = assignmentOf(operation, item);
    if (!assignment) throw invalid(operation, "A Script range needs a target, a Character, delivery or a direction");
    ranges.push({ ...at, ...assignment });
    position = at.end;
  }
  const omissions: ScriptOmission[] = [];
  position = -1;
  for (const item of value.omissions) {
    const at = range(operation, text, item, "omitted range");
    if (at.start <= position) throw invalid(operation, "Omitted ranges must be ordered, separate and must not overlap");
    if (!isRecord(item) || (item.origin !== "manual" && item.origin !== "director") || Object.keys(item).length !== 3) {
      throw invalid(operation, "An omitted range is { start, end, origin }");
    }
    omissions.push({ ...at, origin: item.origin });
    position = at.end;
  }
  const pauses: ScriptPause[] = [];
  position = 0;
  for (const item of value.pauses) {
    if (!isRecord(item) || Object.keys(item).length !== 2) throw invalid(operation, "A pause is { at, ms }");
    pauses.push(pauseOf(operation, text, item.at, item.ms));
    if (pauses.at(-1)!.at <= position) throw invalid(operation, "Pauses must be ordered with at most one per boundary");
    position = pauses.at(-1)!.at;
  }
  return { format: scriptFormat, version: ranges.some((item) => item.direction) ? 2 : 1, id: value.id, name: value.name, createdAt: value.createdAt as string,
    updatedAt: value.updatedAt as string, revision: value.revision as number, source: { text, sha256: value.source.sha256 as string },
    ...(narrator && { narrator }), ranges, omissions, pauses, pacing: pacing(operation, value.pacing) };
}

function pauseOf(operation: string, text: string, at: unknown, ms: unknown): ScriptPause {
  if (typeof at !== "number" || !isBoundary(text, at) || at === 0 || at === text.length) {
    throw invalid(operation, `A pause is at a boundary inside the text (0 < at < ${text.length})`);
  }
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0 || ms > maxPauseMs) {
    throw invalid(operation, `A pause is a whole number of milliseconds from 0 to ${maxPauseMs}`);
  }
  return { at, ms };
}

const touched = (script: Script): Script => ({ ...script, version: script.ranges.some((item) => item.direction) ? 2 : 1, updatedAt: now() });

/** A new transient Script. Text may be empty; nothing is stored. */
export function createScript(input: ScriptInput): Script {
  const operation = "scripts.create";
  if (!isRecord(input)) throw invalid(operation, "Expected { text, name?, id?, narrator?, pacing? }");
  const text = sourceText(operation, input.text);
  if (input.id !== undefined && !isIdentifier(input.id)) throw invalid(operation, "The Script ID must be an identifier");
  if (input.name !== undefined && (typeof input.name !== "string" || input.name.length > 200)) throw invalid(operation, "The name must be text of at most 200 characters");
  const at = now();
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim()
    : text.replace(/\s+/g, " ").trim().slice(0, 48) || "Untitled";
  return { format: scriptFormat, version: 1, id: input.id ?? randomUUID(), name, createdAt: at, updatedAt: at, revision: 0,
    source: { text, sha256: sha256(text) }, ...(input.narrator !== undefined && { narrator: parseTarget(operation, input.narrator, "default narration target") }),
    ranges: [], omissions: [], pauses: [], pacing: pacing(operation, input.pacing) };
}

/** Change the name, default narration target or pacing. */
export function updateScript(value: Script, changes: ScriptChanges): Script {
  const operation = "scripts.update";
  const script = checkScript(value, operation);
  if (!isRecord(changes)) throw invalid(operation, "Expected { name?, narrator?, pacing? }");
  const unknown = Object.keys(changes).find((key) => !["name", "narrator", "pacing"].includes(key));
  if (unknown) throw invalid(operation, `"${unknown}" cannot be changed here (edit the text with scripts.edit)`);
  if (changes.name !== undefined) {
    if (typeof changes.name !== "string" || !changes.name.trim() || changes.name.length > 200) throw invalid(operation, "The name must be text of at most 200 characters");
    script.name = changes.name.trim();
  }
  if (changes.narrator === null) delete script.narrator;
  else if (changes.narrator !== undefined) script.narrator = parseTarget(operation, changes.narrator, "default narration target");
  if (changes.pacing !== undefined) {
    if (!isRecord(changes.pacing)) throw invalid(operation, "Pacing changes must be an object");
    const merged: Record<string, unknown> = { ...script.pacing };
    for (const [key, item] of Object.entries(changes.pacing)) {
      if (item === null) delete merged[key];
      else merged[key] = item;
    }
    script.pacing = pacing(operation, merged);
  }
  return touched(script);
}

/** Remove `[start, end)` from ranges; returns kept parts and the changes made. */
function cut<T extends TextRange>(items: T[], at: TextRange, kind: ScriptChange["kind"]): { kept: T[]; changes: ScriptChange[] } {
  const kept: T[] = [];
  const changes: ScriptChange[] = [];
  for (const item of items) {
    if (item.end <= at.start || item.start >= at.end) { kept.push(item); continue; }
    const parts: T[] = [];
    if (item.start < at.start) parts.push({ ...item, end: at.start });
    if (item.end > at.end) parts.push({ ...item, start: at.end });
    if (!parts.length) changes.push({ kind, action: "replaced", before: { start: item.start, end: item.end } });
    for (const part of parts) changes.push({ kind, action: "trimmed", before: { start: item.start, end: item.end }, after: { start: part.start, end: part.end } });
    kept.push(...parts);
  }
  return { kept, changes };
}
const ordered = <T extends TextRange>(items: T[]) => items.sort((a, b) => a.start - b.start);

/**
 * Assign a target, a Character and/or delivery to any range (a phrase, a partial sentence, several paragraphs). The new
 * range replaces only the parts of existing ranges it overlaps; their other parts keep their assignment. An empty
 * assignment clears the range back to default narration.
 *
 * Recasting keeps intent (M10 follow-up): an assignment that brings no delivery or direction of its own keeps, on
 * exactly the text it shares with each replaced range, that range's Director `direction`. The new range is split at
 * those boundaries; text that had no direction gets none. A replaced range's explicit `delivery` is not kept (it was
 * set for the previous voice).
 */
export function assignRange(value: Script, at: TextRange, assignment: ScriptAssignment): ScriptResult {
  const operation = "scripts.assign";
  const script = checkScript(value, operation);
  const target = range(operation, script.source.text, at);
  const props = assignmentOf(operation, assignment);
  const pieces: (TextRange & { direction?: SegmentDirection })[] = [];
  if (props && !props.delivery && !props.direction) {
    let start = target.start;
    for (const item of script.ranges) {
      if (!item.direction || item.end <= target.start || item.start >= target.end) continue;
      const from = Math.max(item.start, target.start), to = Math.min(item.end, target.end);
      if (from > start) pieces.push({ start, end: from });
      pieces.push({ start: from, end: to, direction: structuredClone(item.direction) });
      start = to;
    }
    if (start < target.end) pieces.push({ start, end: target.end });
  } else if (props) pieces.push(target);
  const { kept, changes } = cut(script.ranges, target, "range");
  script.ranges = ordered([...kept, ...pieces.map((piece) => ({ ...props!, ...piece }))]);
  return { script: touched(script), changes };
}

/** Restore default narration in a range: arranged ranges lose the overlapped parts. Omissions are unchanged. */
export function clearRange(value: Script, at: TextRange): ScriptResult {
  const operation = "scripts.clear";
  const script = checkScript(value, operation);
  const { kept, changes } = cut(script.ranges, range(operation, script.source.text, at), "range");
  script.ranges = kept;
  return { script: touched(script), changes };
}

/** Mark a range as not spoken. The text is kept; overlapping or adjacent omissions merge. */
export function omitRange(value: Script, at: TextRange, options: { origin?: "manual" | "director" } = {}): ScriptResult {
  const operation = "scripts.omit";
  const script = checkScript(value, operation);
  const target = range(operation, script.source.text, at);
  if (!isRecord(options) || (options.origin !== undefined && options.origin !== "manual" && options.origin !== "director")) {
    throw invalid(operation, "Options are { origin?: manual | director }");
  }
  const changes: ScriptChange[] = [];
  script.omissions = mergeOmission(script.omissions, { ...target, origin: options.origin ?? "manual" }, changes);
  return { script: touched(script), changes };
}

/** Add an omission; overlapping or adjacent ones merge into it (a manual one makes the merged omission manual). */
function mergeOmission(omissions: ScriptOmission[], omission: ScriptOmission, changes: ScriptChange[]): ScriptOmission[] {
  const merged = { ...omission };
  const kept: ScriptOmission[] = [];
  for (const item of omissions) {
    if (item.end < merged.start || item.start > merged.end) { kept.push(item); continue; }
    changes.push({ kind: "omission", action: "replaced", before: { start: item.start, end: item.end } });
    merged.start = Math.min(merged.start, item.start);
    merged.end = Math.max(merged.end, item.end);
    if (item.origin === "manual") merged.origin = "manual";
  }
  return ordered([...kept, merged]);
}

/**
 * Apply a Director plan of this Script's text to the Script (M7): each segment spoken by an existing Character becomes
 * a Character range, a segment with delivery keeps it, and authorized omissions become Director omissions. Earlier
 * Director arrangements are replaced; ranges and omissions the consumer made are preserved (the plan fills only the
 * text around them) unless `replaceManual`. Narration stays with the Script's default narration target. Segments of
 * proposed Characters are skipped until the plan is applied (`director.apply`), which makes them existing Characters.
 */
export function arrangeScript(value: Script, planValue: SpeechPlan, options: ArrangeOptions = {}): ArrangeResult {
  const operation = "scripts.arrange";
  const script = checkScript(value, operation);
  if (!isRecord(options) || (options.replaceManual !== undefined && typeof options.replaceManual !== "boolean") ||
      (options.omissions !== undefined && typeof options.omissions !== "boolean")) {
    throw invalid(operation, "Options are { replaceManual?: boolean, omissions?: boolean }");
  }
  let plan: SpeechPlan;
  try { plan = checkPlan(planValue); } catch (cause) {
    throw new FrameworkError("VALIDATION", operation, `Not a usable Speech Plan: ${cause instanceof Error ? cause.message : "invalid"}`, { cause });
  }
  if (plan.source.text !== script.source.text) {
    throw invalid(operation, "The plan was made for another text; plan the Script's current text again");
  }
  const replaceManual = options.replaceManual === true;
  const withOmissions = options.omissions !== false;
  const changes: ScriptChange[] = [];
  const skipped: ArrangeResult["skipped"] = [];
  const replaced = (item: { origin: string }) => item.origin === "director" || replaceManual;
  for (const item of script.ranges.filter(replaced)) changes.push({ kind: "range", action: "removed", before: { start: item.start, end: item.end } });
  const kept = script.ranges.filter((item) => !replaced(item));
  let omissions = script.omissions;
  if (withOmissions) {
    for (const item of omissions.filter(replaced)) changes.push({ kind: "omission", action: "removed", before: { start: item.start, end: item.end } });
    omissions = omissions.filter((item) => !replaced(item));
  }
  const people = new Map(plan.characters.map((item) => [item.ref, item]));
  const added: ScriptRange[] = [];
  for (const segment of plan.segments) {
    if (segment.omitted) {
      if (withOmissions) omissions = mergeOmission(omissions, { start: segment.start, end: segment.end, origin: "director" }, changes);
      continue;
    }
    const character = segment.character && segment.character !== plan.narrator ? people.get(segment.character) : undefined;
    if (character && (character.status !== "existing" || !character.characterId)) {
      skipped.push({ segmentId: segment.id, reason: `${character.name} is not an existing Character yet; apply the plan first` });
      continue;
    }
    // Director's intent stays provider-independent (`direction`); each run maps it onto the then-current voice (M10
    // follow-up). Only a plan without a direction (an explicit revision) carries a resolved `delivery`.
    const direction = segment.direction && Object.keys(segment.direction).length ? segment.direction : undefined;
    const delivery = !direction && (segment.delivery.instructions !== undefined || segment.delivery.parameters !== undefined) ? segment.delivery : undefined;
    if (!character && !delivery && !direction) continue;
    const props = { ...(character && { characterId: character.characterId! }), ...(delivery && { delivery: structuredClone(delivery) }),
      ...(direction && { direction: structuredClone(direction) }), origin: "director" as const };
    // Only the parts no preserved range covers.
    let start = segment.start;
    for (const own of kept) {
      if (own.end <= start || own.start >= segment.end) continue;
      if (own.start > start) added.push({ start, end: own.start, ...props });
      start = Math.max(start, own.end);
    }
    if (start < segment.end) added.push({ start, end: segment.end, ...props });
  }
  const next = checkScript({ ...script, ranges: ordered([...kept, ...added]), omissions }, operation);
  return { script: touched(next), changes, skipped };
}

/** Speak a range again: omitted parts inside it are removed; the arrangement under them applies again. */
export function restoreRange(value: Script, at: TextRange): ScriptResult {
  const operation = "scripts.restore";
  const script = checkScript(value, operation);
  const { kept, changes } = cut(script.omissions, range(operation, script.source.text, at), "omission");
  script.omissions = kept;
  return { script: touched(script), changes };
}

/** Set (`ms`) or remove (`null`) the explicit pause at a boundary. */
export function setPause(value: Script, at: number, ms: number | null): Script {
  const operation = "scripts.pause";
  const script = checkScript(value, operation);
  if (ms === null) {
    if (!isBoundary(script.source.text, at)) throw invalid(operation, "Expected a boundary offset");
    script.pauses = script.pauses.filter((item) => item.at !== at);
  } else {
    const pause = pauseOf(operation, script.source.text, at, ms);
    script.pauses = [...script.pauses.filter((item) => item.at !== at), pause].sort((a, b) => a.at - b.at);
  }
  return touched(script);
}

/**
 * Replace `[start, end)` of the source with `text` (D-05). Annotations before the edit are unchanged and those after it
 * shift. An annotation that contains the edit and keeps some of its own text is resized; one the edit partly replaces
 * is trimmed to its untouched part; one the edit replaces entirely is removed. Pauses inside the replaced text are
 * removed. Every affected annotation is reported; nothing is matched or recovered semantically.
 */
export function editSource(value: Script, edit: { start: number; end: number; text: string }): ScriptResult {
  const operation = "scripts.edit";
  const script = checkScript(value, operation);
  const old = script.source.text;
  if (!isRecord(edit) || !isBoundary(old, edit.start) || !isBoundary(old, edit.end) || edit.start > edit.end) {
    throw invalid(operation, `The edit must be { start, end, text } with 0 ≤ start ≤ end ≤ ${old.length}, never splitting a surrogate pair`);
  }
  const inserted = sourceText(operation, edit.text);
  const { start, end } = edit;
  const text = sourceText(operation, old.slice(0, start) + inserted + old.slice(end));
  const delta = inserted.length - (end - start);
  const changes: ScriptChange[] = [];
  const rebase = <T extends TextRange>(items: T[], kind: ScriptChange["kind"]): T[] => {
    const out: T[] = [];
    for (const item of items) {
      const before = { start: item.start, end: item.end };
      if (item.end <= start) { out.push(item); continue; }
      if (item.start >= end) { out.push({ ...item, start: item.start + delta, end: item.end + delta }); continue; }
      if (item.start <= start && end <= item.end && (item.start < start || end < item.end)) {
        const after = { start: item.start, end: item.end + delta };
        if (after.end > after.start) {
          out.push({ ...item, ...after });
          changes.push({ kind, action: "resized", before, after });
        } else changes.push({ kind, action: "removed", before });
        continue;
      }
      const parts: TextRange[] = [];
      if (item.start < start) parts.push({ start: item.start, end: start });
      if (item.end > end) parts.push({ start: end + delta, end: item.end + delta });
      if (!parts.length) changes.push({ kind, action: "removed", before });
      for (const part of parts) {
        out.push({ ...item, ...part });
        changes.push({ kind, action: "trimmed", before, after: part });
      }
    }
    return out;
  };
  script.ranges = rebase(script.ranges, "range");
  // Omissions that now touch merge, so the list stays canonical.
  const omissions: ScriptOmission[] = [];
  for (const item of rebase(script.omissions, "omission")) {
    const last = omissions.at(-1);
    if (last && last.end >= item.start) {
      last.end = Math.max(last.end, item.end);
      if (item.origin === "manual") last.origin = "manual";
    } else omissions.push({ ...item });
  }
  script.omissions = omissions;
  const pauses: ScriptPause[] = [];
  for (const pause of script.pauses) {
    const at = pause.at <= start ? pause.at : pause.at >= end ? pause.at + delta : undefined;
    if (at === undefined || at <= 0 || at >= text.length) { changes.push({ kind: "pause", action: "removed", before: { ...pause } }); continue; }
    if (at !== pause.at && pauses.at(-1)?.at === at) { changes.push({ kind: "pause", action: "removed", before: { ...pause } }); continue; }
    pauses.push({ at, ms: pause.ms });
  }
  script.pauses = pauses;
  script.source = { text, sha256: sha256(text) };
  return { script: touched(checkScript(script, operation)), changes };
}

const segmenters = new Map<string, Intl.Segmenter>();
/**
 * Sentence ranges of a text from the platform's `Intl.Segmenter` (sentence granularity), whitespace excluded. An
 * interaction aid only: arbitrary ranges stay assignable, and sentence boundaries never change what is spoken.
 */
export function sentenceRanges(text: string, locale?: string): TextRange[] {
  const operation = "scripts.sentences";
  sourceText(operation, text);
  if (locale !== undefined && (typeof locale !== "string" || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(locale))) {
    throw invalid(operation, "locale must be a BCP 47 language tag");
  }
  const key = locale ?? "";
  let segmenter = segmenters.get(key);
  if (!segmenter) segmenters.set(key, segmenter = new Intl.Segmenter(locale, { granularity: "sentence" }));
  const out: TextRange[] = [];
  for (const { segment, index } of segmenter.segment(text)) {
    let start = index;
    let end = index + segment.length;
    while (start < end && /\s/u.test(text[start]!)) start++;
    while (end > start && /\s/u.test(text[end - 1]!)) end--;
    if (end > start) out.push({ start, end });
  }
  return out;
}

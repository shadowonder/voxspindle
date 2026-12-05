// Built-in Director and processing module runners (M6). They see only typed inputs and the module context the Core
// supplies (bound prompt, audio operations, parameters); every output is validated again by the Core, so a runner
// (or the LLM behind it) cannot bypass domain validation.
import { FrameworkError, codePoints, hasSpeech, isRecord, quotePairs, splitSentences } from "../contracts/index.js";
import type { AnalyzedCharacter, AssembledAudio, DefaultPrompt, Json, ModuleContext, ModuleRunners, ProposedSegment,
  SegmentDirection, VoiceSelectionOutput } from "../contracts/index.js";

const number = (value: Json | undefined, fallback: number) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
const json = (value: unknown) => JSON.stringify(value);

// ---------------------------------------------------------------------------------------------
// Source units: paragraphs (lines), quotations and the narration between them
// ---------------------------------------------------------------------------------------------

/** A source unit: a quotation or a stretch of narration; */
export interface SourceUnit { start: number; end: number; quoted: boolean }

/** Deterministic units of a text: one per quotation and per run of narration in each line; long units split at sentences. */
export function sourceUnits(text: string, maxCharacters = 600): SourceUnit[] {
  const units: SourceUnit[] = [];
  let carry: number | undefined;
  let line = 0;
  let unitLine = -1;
  const push = (start: number, end: number, quoted: boolean) => {
    while (start < end && /\s/u.test(text[start]!)) start++;
    while (end > start && /\s/u.test(text[end - 1]!)) end--;
    if (end <= start) return;
    // Punctuation without speech joins the unit before it on the same line, or else the next one.
    if (!hasSpeech(text.slice(start, end))) {
      if (units.length && unitLine === line) units.at(-1)!.end = end;
      else carry ??= start;
      return;
    }
    if (carry !== undefined) { start = carry; carry = undefined; }
    unitLine = line;
    if (codePoints(text.slice(start, end)) <= maxCharacters) { units.push({ start, end, quoted }); return; }
    for (const range of splitSentences(text.slice(start, end), maxCharacters)) {
      units.push({ start: start + range.start, end: start + range.end, quoted });
    }
  };
  let lineStart = 0;
  for (const content of text.split("\n")) {
    const offset = lineStart;
    lineStart += content.length + 1;
    let position = 0;
    let runStart = 0;
    while (position < content.length) {
      const close = quotePairs[content[position]!];
      const closing = close ? content.indexOf(close, position + 1) : -1;
      if (closing < 0) { position++; continue; }
      push(offset + runStart, offset + position, false);
      push(offset + position, offset + closing + 1, true);
      position = closing + 1;
      runStart = position;
    }
    push(offset + runStart, offset + content.length, false);
    if (carry !== undefined && units.length) { units.at(-1)!.end = Math.max(units.at(-1)!.end, offset + content.length); carry = undefined; }
    line++;
  }
  return units;
}

const heuristic = (unit: SourceUnit): ProposedSegment => ({ start: unit.start, end: unit.end, kind: unit.quoted ? "dialogue" : "narration",
  speaker: null, origin: "heuristic" });

// ---------------------------------------------------------------------------------------------
// Default prompts
// ---------------------------------------------------------------------------------------------

const jsonSettings = {};
export const defaultPrompts: Readonly<Record<"semanticSegmentation" | "characterAnalysis" | "voiceSelection" | "speechDirection", DefaultPrompt>> = Object.freeze({
  semanticSegmentation: {
    name: "Semantic segmentation (built-in)",
    description: "Labels each source unit as narration or dialogue and names its speaker.",
    content: "You prepare a story or script for multi-voice narration. The text was split into numbered units, in order: each " +
      "quotation and each stretch of narration is one unit.\n\nFor every unit decide:\n" +
      "- \"kind\": \"dialogue\" when the unit is words a character says aloud (usually a quotation); otherwise \"narration\". " +
      "Quoted titles, terms or signs are narration.\n" +
      "- \"speaker\": for dialogue, who says it. Use the character's name when the text reveals it anywhere (also later), " +
      "otherwise a short description such as \"the girl\". Use the same name for the same person every time. null for narration " +
      "or when the speaker cannot be determined. Optionally provide a two- or three-letter lowercase language code when known.\n\nNever change, merge, split or skip units. Answer with only one JSON object:\n" +
      "{\"units\":[{\"id\":\"u1\",\"kind\":\"narration\",\"speaker\":null}]}\n\nSpeakers named so far: {{speakers}}\n\n" +
      "Earlier units (context only, do not label them):\n{{context}}\n\nUnits to label:\n{{units}}",
    variables: [
      { name: "units", description: "Units to label, one per line: `u12: text`", required: true },
      { name: "context", description: "Preceding units with their labels", required: false, default: "(none)" },
      { name: "speakers", description: "Speaker names used so far", required: false, default: "(none)" },
    ],
    output: { format: "json", schema: { type: "object", required: ["units"], properties: { units: { type: "array", items: {
      type: "object", required: ["id", "kind"], properties: { id: { type: "string" }, kind: { enum: ["dialogue", "narration"] },
        speaker: { type: ["string", "null"] }, language: { type: "string" }, omit: { type: "boolean" } } } } } } },
    settings: jsonSettings,
  },
  characterAnalysis: {
    name: "Character analysis (built-in)",
    description: "Decides which character each speaker is, reusing known characters, and proposes attributes the text supports.",
    content: "You identify the speaking characters of a text for voice casting.\n\nKnown characters (reuse a known id when a " +
      "speaker is one of them; ids starting with \"new:\" were found earlier in this text):\n{{characters}}\n\n" +
      "Character attributes to fill in only when the text supports them (use these ids and, where listed, these values; leave out " +
      "everything the text does not tell you):\n{{attributes}}\n\nSpeakers to identify, as the text refers to them:\n{{speakers}}\n\n" +
      "Text:\n{{text}}\n\nDecide which character each speaker is. Several speakers may be the same character (a name and a " +
      "description such as \"the girl\"). Answer with only one JSON object:\n" +
      "{\"characters\":[{\"mentions\":[\"speaker as listed\"],\"existingId\":null,\"name\":\"name\",\"aliases\":[],\"description\":" +
      "\"one short sentence\",\"attributes\":{}}]}\nEvery listed speaker appears in exactly one character's mentions. Never invent " +
      "characters who do not speak.",
    variables: [
      { name: "speakers", description: "Speaker mentions to identify, one per line", required: true },
      { name: "text", description: "The text the speakers appear in", required: true },
      { name: "characters", description: "Known characters as JSON lines", required: false, default: "(none)" },
      { name: "attributes", description: "Character attribute definitions as JSON lines", required: false, default: "(none)" },
    ],
    output: { format: "json", schema: { type: "object", required: ["characters"], properties: { characters: { type: "array", items: {
      type: "object", required: ["mentions", "name"], properties: { mentions: { type: "array", items: { type: "string" } },
        existingId: { type: ["string", "null"] }, name: { type: "string" }, aliases: { type: "array", items: { type: "string" } },
        description: { type: "string" }, attributes: { type: "object" } } } } } } },
    settings: jsonSettings,
  },
  voiceSelection: {
    name: "Voice selection (built-in)",
    description: "Chooses one eligible candidate voice per character, or none.",
    content: "You cast voices for an audio production. For each character choose one candidate from that character's own " +
      "\"eligible\" list, matching gender, age and personality to the voice's intrinsic attributes (preset attributes describe " +
      "delivery only). Prefer voices no other character uses. Choose null when no eligible candidate fits.\n\nCharacters:\n" +
      "{{characters}}\n\nCandidates:\n{{candidates}}\n\nAnswer with only one JSON object:\n" +
      "{\"selections\":[{\"ref\":\"character ref\",\"candidate\":\"candidate id or null\",\"reason\":\"short reason\"}]}",
    variables: [
      { name: "characters", description: "Characters as JSON lines (ref, name, description, attributes, eligible)", required: true },
      { name: "candidates", description: "Candidate voices as JSON lines", required: true },
    ],
    output: { format: "json", schema: { type: "object", required: ["selections"], properties: { selections: { type: "array", items: {
      type: "object", required: ["ref", "candidate"], properties: { ref: { type: "string" }, candidate: { type: ["string", "null"] },
        reason: { type: "string" } } } } } } },
    settings: jsonSettings,
  },
  speechDirection: {
    name: "Speech direction (built-in)",
    description: "Describes how each line is delivered: emotion, intensity, pace and a short instruction.",
    content: "You are a voice director. For each line describe how it should be delivered, from the character, the words and " +
      "the surrounding story. Never change the words; only describe the delivery.\n\nCharacters:\n{{characters}}\n\n" +
      "Lines (with context):\n{{segments}}\n\nFor every line return its id. Optional delivery fields are \"emotion\" (one or two words: calm, sad, angry, excited, tired, " +
      "urgent, tender, neutral …), \"intensity\" (low, medium or high), \"pace\" (slow, normal or fast) and \"instruction\" (one " +
      "short sentence for a voice actor, in the line's language). Omit a field when unsure; never invent enum values. Narration lines describe the narrator's tone. Answer with only " +
      "one JSON object:\n{\"directions\":[{\"id\":\"s1\",\"emotion\":\"calm\",\"intensity\":\"low\",\"pace\":\"normal\"," +
      "\"instruction\":\"…\"}]}",
    variables: [
      { name: "segments", description: "Lines as JSON lines (id, character, text, before, after)", required: true },
      { name: "characters", description: "Characters with descriptions", required: false, default: "(none)" },
    ],
    output: { format: "json", schema: { type: "object", required: ["directions"], properties: { directions: { type: "array", items: {
      // Only structure blocks analysis. The runner below omits unusable optional metadata with diagnostics before
      // the Core checks the typed SegmentDirection. Caller-authored directions remain strictly validated.
      type: "object", required: ["id"], properties: { id: { type: "string" } } } } } } },
    settings: jsonSettings,
  },
});

function needPrompt(context: ModuleContext) {
  if (!context.prompt) throw new FrameworkError("DEPENDENCY", `director.${context.slot}`, "This module needs an LLM prompt and service");
  return context.prompt;
}
/** Groups items into batches of at most `limit` characters (by `size`), never splitting an item. */
function batches<T>(items: readonly T[], size: (item: T) => number, limit: number, maxItems = 40): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  let total = 0;
  for (const item of items) {
    const length = size(item);
    if (current.length && (total + length > limit || current.length >= maxItems)) { out.push(current); current = []; total = 0; }
    current.push(item);
    total += length;
  }
  if (current.length) out.push(current);
  return out;
}
const records = (value: Json | undefined, key: string): Record<string, unknown>[] =>
  isRecord(value) && Array.isArray(value[key]) ? (value[key] as unknown[]).filter(isRecord) : [];
const clean = (value: unknown, max = 200) => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;

// ---------------------------------------------------------------------------------------------
// Runners
// ---------------------------------------------------------------------------------------------

const quoteSegmentation: ModuleRunners["semanticSegmentation"] = async (input, context) => {
  const units = sourceUnits(input.text, number(context.parameters.maxSegmentCharacters, 600));
  return { segments: units.map(heuristic) };
};

const llmSegmentation: ModuleRunners["semanticSegmentation"] = async (input, context) => {
  const prompt = needPrompt(context);
  const units = sourceUnits(input.text, number(context.parameters.maxSegmentCharacters, 600));
  const ids = units.map((_, index) => `u${index + 1}`);
  const labels = new Map<string, ProposedSegment>();
  const speakers: string[] = [];
  const indexes = units.map((_, index) => index);
  const groups = batches(indexes, (index) => units[index]!.end - units[index]!.start, number(context.parameters.chunkCharacters, 2400));
  for (const [number_, group] of groups.entries()) {
    context.emit?.({ stage: "semanticSegmentation", completed: number_, total: groups.length });
    const line = (index: number) => `${ids[index]}: ${input.text.slice(units[index]!.start, units[index]!.end).replace(/\s+/g, " ")}`;
    const before = indexes.slice(Math.max(0, group[0]! - 3), group[0]!).map((index) => {
      const label = labels.get(ids[index]!);
      return `${line(index)}  [${label?.kind ?? "?"}${label?.speaker ? `, ${label.speaker}` : ""}]`;
    });
    const wanted = new Set(group.map((index) => ids[index]!));
    const check = (output: Json) => {
      const seen = new Set<string>();
      const problems: string[] = [];
      for (const item of records(output, "units")) {
        const id = String(item.id);
        if (item.kind !== "dialogue" && item.kind !== "narration") problems.push(`"${id}" has an invalid kind`);
        if (item.speaker != null && typeof item.speaker !== "string") problems.push(`"${id}" has an invalid speaker`);
        if (item.language !== undefined && (typeof item.language !== "string" || !/^[a-z]{2,3}$/.test(item.language))) {
          problems.push(`"${id}" has an invalid language code`);
        }
        if (!wanted.has(id)) problems.push(`"${id}" is not one of the units to label`);
        else if (seen.has(id)) problems.push(`"${id}" is labeled twice`);
        seen.add(id);
      }
      const missing = [...wanted].filter((id) => !seen.has(id));
      if (missing.length) problems.push(`units ${missing.join(", ")} are missing`);
      return problems;
    };
    const answer = await prompt({ units: group.map(line).join("\n"), context: before.join("\n") || "(none)",
      speakers: speakers.join(", ") || "(none)" }, check);
    for (const item of records(answer.output, "units")) {
      const id = String(item.id);
      const index = ids.indexOf(id);
      const kind = item.kind as "dialogue" | "narration";
      const speaker = kind === "dialogue" ? clean(item.speaker) ?? null : null;
      if (speaker && !speakers.includes(speaker)) speakers.push(speaker);
      labels.set(id, { start: units[index]!.start, end: units[index]!.end, kind, speaker, origin: "analysis",
        ...(typeof item.language === "string" && { language: item.language }), ...(item.omit === true && { omit: true }) });
    }
  }
  return { segments: ids.map((id) => labels.get(id)!) };
};

const llmCharacterAnalysis: ModuleRunners["characterAnalysis"] = async (input, context) => {
  const prompt = needPrompt(context);
  const found: AnalyzedCharacter[] = [];
  const definitions = input.definitions.map((item) => json({ id: item.id, name: item.name, type: item.type,
    ...(item.options.length && { options: item.options }), ...(item.description && { description: item.description }) }));
  const speaking = input.segments.filter((segment) => segment.kind === "dialogue" && segment.speaker);
  const groups = batches(speaking, (segment) => segment.text.length + 40, number(context.parameters.chunkCharacters, 3000));
  for (const [index, group] of groups.entries()) {
    context.emit?.({ stage: "characterAnalysis", completed: index, total: groups.length });
    const mentions = [...new Set(group.map((segment) => segment.speaker!))];
    // The text around the group's lines: from the first to the last line, including narration between them.
    const first = input.segments.indexOf(group[0]!);
    const last = input.segments.indexOf(group.at(-1)!);
    const text = input.segments.slice(Math.max(0, first - 2), Math.min(input.segments.length, last + 3))
      .map((segment) => segment.kind === "dialogue" ? `${segment.speaker ?? "?"}: “${segment.text}”` : segment.text).join("\n");
    const known = [...input.characters.map((item) => ({ id: item.id, name: item.name, aliases: item.aliases,
      ...(item.description && { description: item.description }), attributes: item.attributes })),
    ...found.map((item) => ({ id: `new:${item.name}`, name: item.name, aliases: item.aliases ?? [], attributes: item.attributes ?? {} }))];
    const check = (output: Json) => {
      const covered = new Set(records(output, "characters").flatMap((item) => Array.isArray(item.mentions) ? item.mentions.map(String) : []));
      const missing = mentions.filter((mention) => !covered.has(mention));
      return missing.length ? [`speakers ${missing.map((item) => `"${item}"`).join(", ")} are not in any character's mentions`] : [];
    };
    const answer = await prompt({ speakers: mentions.join("\n"), text, characters: known.map(json).join("\n") || "(none)",
      attributes: definitions.join("\n") || "(none)" }, check);
    for (const item of records(answer.output, "characters")) {
      const name = clean(item.name);
      const itemMentions = Array.isArray(item.mentions) ? item.mentions.map(String).filter((mention) => mentions.includes(mention)) : [];
      if (!name || !itemMentions.length) continue;
      const attributes = isRecord(item.attributes) ? { ...item.attributes } : {};
      const existingId = clean(item.existingId, 160);
      const aliases = Array.isArray(item.aliases) ? item.aliases.map((alias) => clean(alias)).filter((alias): alias is string => !!alias) : [];
      const description = clean(item.description, 400);
      const previous = existingId?.startsWith("new:") ? found.find((entry) => `new:${entry.name}` === existingId)
        : found.find((entry) => entry.name === name || (existingId && entry.existingId === existingId));
      if (previous) {
        previous.mentions = [...new Set([...previous.mentions, ...itemMentions])];
        previous.aliases = [...new Set([...(previous.aliases ?? []), ...aliases])];
        previous.attributes = { ...attributes, ...previous.attributes };
        if (!previous.description && description) previous.description = description;
      } else {
        found.push({ mentions: itemMentions, name, aliases, attributes, ...(description && { description }),
          ...(existingId && !existingId.startsWith("new:") && { existingId }) });
      }
    }
  }
  return { characters: found };
};

/** Deterministic voice matching on intrinsic voice attributes through the explicit `voiceAttribute` mappings. */
const attributeMatching: ModuleRunners["voiceSelection"] = async (input, context) => {
  const minimum = number(context.parameters.minimumScore, 0.5);
  const taken = new Set<string>();
  const selections: VoiceSelectionOutput["selections"] = [];
  const normalize = (value: unknown) => String(value).trim().toLowerCase();
  for (const character of input.characters) {
    let best: { candidate: string; score: number; evidence: number; unused: boolean; reason: string } | undefined;
    for (const id of character.eligible) {
      const candidate = input.candidates.find((item) => item.id === id);
      if (!candidate) continue;
      let matched = 0, compared = 0;
      const notes: string[] = [];
      for (const [key, value] of Object.entries(character.mapped)) {
        // Intrinsic attributes first; a preset attribute only where the voice says nothing about the key.
        const voiceValue = candidate.voiceAttributes[key] ?? candidate.presetAttributes[key];
        if (voiceValue === undefined || voiceValue === "") continue;
        compared++;
        const wanted = Array.isArray(value) ? value.map(normalize) : [normalize(value)];
        if (wanted.includes(normalize(voiceValue))) { matched++; notes.push(`${key} ${voiceValue}`); }
      }
      const score = compared ? matched / compared : 0;
      if (compared && score < minimum) continue;
      const unused = !candidate.usedBy.length && !taken.has(candidate.voiceId);
      const option = { candidate: id, score, evidence: compared, unused,
        reason: compared ? `matches ${notes.join(", ") || "nothing"} (${matched}/${compared})` : "no attribute evidence; an eligible voice" };
      if (!best || option.score > best.score || (option.score === best.score && option.unused && !best.unused) ||
          (option.score === best.score && option.unused === best.unused && option.evidence > best.evidence)) best = option;
    }
    if (best) {
      taken.add(input.candidates.find((item) => item.id === best!.candidate)!.voiceId);
      selections.push({ ref: character.ref, candidate: best.candidate, reason: best.reason + (best.unused ? "" : "; voice shared"),
        score: best.score });
    } else selections.push({ ref: character.ref, candidate: null, reason: character.eligible.length
      ? `no eligible voice reaches the minimum score ${minimum}` : "no eligible voice (language or readiness)" });
  }
  return { selections };
};

const llmVoiceSelection: ModuleRunners["voiceSelection"] = async (input, context) => {
  const prompt = needPrompt(context);
  const pending = input.characters.filter((character) => character.eligible.length);
  const selections: VoiceSelectionOutput["selections"] = input.characters.filter((character) => !character.eligible.length)
    .map((character) => ({ ref: character.ref, candidate: null, reason: "no eligible voice (language or readiness)" }));
  if (!pending.length) return { selections };
  const used = new Set(pending.flatMap((character) => character.eligible));
  const candidates = input.candidates.filter((candidate) => used.has(candidate.id)).map((candidate) => json({ id: candidate.id,
    name: candidate.name, voice: candidate.voiceAttributes, preset: candidate.presetAttributes, languages: candidate.languages,
    usedBy: candidate.usedBy }));
  const check = (output: Json) => {
    const problems: string[] = [];
    const answered = new Map(records(output, "selections").map((item) => [String(item.ref), item.candidate]));
    for (const character of pending) {
      if (!answered.has(character.ref)) problems.push(`character "${character.ref}" has no selection`);
      const chosen = answered.get(character.ref);
      if (chosen !== null && chosen !== undefined && !character.eligible.includes(String(chosen))) {
        problems.push(`"${String(chosen)}" is not an eligible candidate of "${character.ref}"`);
      }
    }
    return problems;
  };
  const answer = await prompt({ characters: pending.map((character) => json({ ref: character.ref, name: character.name,
    description: character.description, attributes: character.attributes, languages: character.languages,
    eligible: character.eligible })).join("\n"), candidates: candidates.join("\n") }, check);
  const answered = new Map(records(answer.output, "selections").map((item) => [String(item.ref), item]));
  for (const character of pending) {
    const item = answered.get(character.ref);
    const candidate = item && typeof item.candidate === "string" ? item.candidate : null;
    selections.push({ ref: character.ref, candidate, reason: clean(item?.reason, 300) ?? (candidate ? "chosen by the model" : "no fitting voice") });
  }
  return { selections };
};

const llmSpeechDirection: ModuleRunners["speechDirection"] = async (input, context) => {
  const prompt = needPrompt(context);
  const directions: ({ id: string } & SegmentDirection)[] = [];
  const people = new Map(input.segments.filter((segment) => segment.character).map((segment) => [segment.character!.ref, segment.character!]));
  const characters = [...people.values()].map((item) => json({ ref: item.ref, name: item.name, description: item.description })).join("\n");
  const groups = batches(input.segments, (segment) => segment.text.length + 120, number(context.parameters.chunkCharacters, 2400), 24);
  for (const [index, group] of groups.entries()) {
    context.emit?.({ stage: "speechDirection", completed: index, total: groups.length });
    const wanted = new Set(group.map((segment) => segment.id));
    const check = (output: Json) => {
      const seen = new Set<string>();
      const problems: string[] = [];
      for (const item of records(output, "directions")) {
        const id = String(item.id);
        if (!wanted.has(id)) problems.push(`line ${id} is not in this batch`);
        if (seen.has(id)) problems.push(`line ${id} has duplicate directions`);
        seen.add(id);
      }
      const missing = [...wanted].filter((id) => !seen.has(id));
      if (missing.length) problems.push(`lines ${missing.join(", ")} have no direction`);
      return problems;
    };
    const answer = await prompt({ characters: characters || "(none)", segments: group.map((segment) => json({ id: segment.id,
      character: segment.character?.name ?? (segment.kind === "narration" ? "narrator" : "unknown"), kind: segment.kind,
      text: segment.text, before: segment.before, after: segment.after })).join("\n") }, check);
    for (const item of records(answer.output, "directions")) {
      const id = String(item.id);
      const direction: SegmentDirection = {};
      for (const [key, max] of [["emotion", 40], ["instruction", 300], ["note", 300]] as const) {
        const value = item[key];
        if (value === undefined) continue;
        if (typeof value === "string" && value.length <= max) {
          if (value.trim()) direction[key] = value.trim();
        } else context.log(`Line ${id}: omitted unusable optional ${key}; expected text of at most ${max} characters`);
      }
      for (const [key, allowed] of [["intensity", ["low", "medium", "high"]], ["pace", ["slow", "normal", "fast"]]] as const) {
        const value = item[key];
        if (value === undefined) continue;
        if ((allowed as readonly unknown[]).includes(value)) Object.assign(direction, { [key]: value });
        else context.log(`Line ${id}: omitted unusable optional ${key}; expected ${allowed.join(", ")}`);
      }
      directions.push({ id, ...direction });
    }
  }
  return { directions };
};

const sentenceChunking: ModuleRunners["technicalSegmentation"] = async (input, context) => {
  if (context.splitter) {
    const ranges = context.splitter.split({ text: input.text, maxUnits: input.maxCharacters, measure: codePoints });
    return { chunks: ranges.map((range) => ({ start: range.start, end: range.end })) };
  }
  return { chunks: splitSentences(input.text, input.maxCharacters) };
};

const wavConcatenation: ModuleRunners["audioProcessing"] = async (input, context): Promise<AssembledAudio> => {
  if (!input.parts.length) throw new FrameworkError("VALIDATION", "audio.concatenate", "Nothing to assemble");
  const decoded = [];
  for (const part of input.parts) decoded.push(await context.audio.decode(part.bytes));
  // The highest rate and channel count among the parts: nothing is downsampled, already matching parts stay untouched.
  const sampleRate = Math.max(...decoded.map((item) => item.sampleRate));
  const channels = Math.min(2, Math.max(...decoded.map((item) => item.channels.length))) as 1 | 2;
  const converted = decoded.map((item) => item.sampleRate === sampleRate && item.channels.length === channels
    ? { pcm: item, resampled: false } : { pcm: context.audio.resample(item, sampleRate, channels), resampled: item.sampleRate !== sampleRate });
  const pauses = input.parts.map((part, index) => index === input.parts.length - 1 ? 0
    : Math.round(Math.max(0, Math.min(10_000, part.pauseAfterMs ?? number(context.parameters.silenceMs, 0))) * sampleRate / 1000));
  const total = converted.reduce((sum, item, index) => sum + item.pcm.channels[0]!.length + pauses[index]!, 0);
  const out = Array.from({ length: channels }, () => new Float32Array(total));
  const parts: AssembledAudio["parts"] = [];
  let offset = 0;
  for (const [index, item] of converted.entries()) {
    const frames = item.pcm.channels[0]!.length;
    for (let channel = 0; channel < channels; channel++) out[channel]!.set(item.pcm.channels[channel]!, offset);
    parts.push({ startSeconds: offset / sampleRate, durationSeconds: frames / sampleRate, resampled: item.resampled });
    offset += frames + pauses[index]!;
  }
  const bytes = context.audio.encodeWav({ sampleRate, channels: out });
  return { bytes, format: "wav", mimeType: "audio/wav", sampleRate, channels, durationSeconds: total / sampleRate, parts };
};

export const builtInRunners = Object.freeze({
  "quote-segmentation": quoteSegmentation, "llm-segmentation": llmSegmentation, "llm-character-analysis": llmCharacterAnalysis,
  "attribute-matching": attributeMatching, "llm-voice-selection": llmVoiceSelection, "llm-speech-direction": llmSpeechDirection,
  "sentence-chunking": sentenceChunking, "wav-concatenation": wavConcatenation,
});

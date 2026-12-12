// Director runtime (M6), bound to one workspace. Planning composes the configured modules (semantic segmentation,
// character analysis, voice selection, speech direction) into a Speech Plan without generating audio or changing the
// workspace. Execution speaks a valid plan through technical segmentation, the configuration's speech path, the
// workspace cache and audio processing. Character changes are written only by `apply`.
import { randomUUID } from "node:crypto";
import { FrameworkError, codePoints, coverageProblem, hasSpeech, isRecord, languageCode, speechTextOf } from "../../contracts/index.js";
import type { AnalyzedCharacter, ApplyOptions, ApplyResult, AudioPart, Character, CharacterAttributeValue, CharacterChanges,
  DirectorProgress, DirectorRun, DirectorStage, ExecuteRequest, ModuleRunners, ModuleSlot, PlanCharacter, PlanIssue, PlanModule,
  PlanRequest, PlanRevision, PlanSegment, PlanValidation, PlanVoice, ProposedSegment, RegenerateRequest, RunSegment, SpeakRequest,
  ScriptPacing, SegmentDirection, SpeakResult, SpeechPlan, ValidationIssue, VoiceAssignmentInput, VoiceCandidate } from "../../contracts/index.js";
import { attributeValue } from "../workspace/document.js";
import type { ProjectConfiguration } from "../configuration/project.js";
import { parseDelivery } from "../configuration/project.js";
import { resolveModule, runModule } from "./modules.js";
import type { Direction, ResolvedModule } from "./modules.js";
import { allIssues, characterView, checkDirection, checkPlan, derive, directedDelivery, segmentVoice, targetOf } from "./plan.js";
import { effectivePacing, joinPauses, segmentsIn } from "../script/compile.js";
import type { RunStorage, SpeechCacheStorage } from "./store.js";
import { assemble, chunkLimit, joinChunks, synthesize } from "./synthesis.js";
import { candidatesOf, languageFacts, languageFit, sha256, voiceOf } from "./voices.js";
import { priorityRank } from "../speech/runtime.js";

/** What the Director needs from its workspace (public operations plus its own storage). */
/** What the checks and progress need from a resolved module. */
type Moduled = { info: PlanModule };

export interface DirectorHost {
  id: string;
  configuration(operation: string): ProjectConfiguration;
  characters(): Character[];
  checkAttributes(values: { [id: string]: CharacterAttributeValue }): ValidationIssue[];
  create(input: { name: string; aliases?: string[]; description?: string; attributes?: { [id: string]: CharacterAttributeValue };
    voice?: VoiceAssignmentInput }): Promise<Character>;
  enrich(id: string, changes: CharacterChanges, voice?: VoiceAssignmentInput): Promise<{ updated: boolean; assigned: boolean }>;
  runs: RunStorage;
  cache: SpeechCacheStorage;
  /** Aborted when the workspace closes: running Director work stops and never writes into a closed workspace. */
  lifetime: AbortSignal;
  /** The Director Context as text for configured modules (empty when there is none). */
  context(): Promise<string>;
}

const maxText = 200_000;
const narratorNames = ["narrator", "narration", "旁白", "叙述者", "旁白者"];
const now = () => new Date().toISOString();
const runId = () => `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-")}-${randomUUID().slice(0, 8)}`;

/** A new, unsaved run of a plan: every spoken segment pending (shared by `execute` and Script streams, 040). */
export function newRun(configuration: ProjectConfiguration, plan: SpeechPlan, name?: unknown): DirectorRun {
  const technical = resolveModule(configuration, "technicalSegmentation")!;
  const audio = resolveModule(configuration, "audioProcessing")!;
  const at = now();
  return { format: "voxspindle.director-run", version: 1, id: runId(), name: typeof name === "string" && name.trim()
    ? name.trim().slice(0, 200) : plan.source.text.replace(/\s+/g, " ").trim().slice(0, 48), createdAt: at, updatedAt: at,
  status: "pending", saved: false, plan, segments: plan.segments.filter((segment) => !segment.omitted)
    .map((segment) => ({ id: segment.id, status: "pending", chunks: [], attempts: 0 })),
  modules: { technicalSegmentation: { implementation: technical.info.implementation, version: technical.info.version,
    maxCharacters: typeof technical.parameters.maxCharacters === "number" ? technical.parameters.maxCharacters : 240 },
  audioProcessing: { implementation: audio.info.implementation, version: audio.info.version } }, diagnostics: [] };
}

/**
 * Finish a run after its segments were generated: the assembled output when every segment completed (one pause per
 * join, by precedence: AUD-007), then the run status. Shared by `execute` and Script streams (040).
 */
export async function completeRun(configuration: ProjectConfiguration, run: DirectorRun, checked: SpeechPlan, pacing: Required<ScriptPacing>,
  options: { storage: RunStorage; save: boolean; signal?: AbortSignal | undefined; module?: ResolvedModule<"audioProcessing">;
    emit?: (progress: DirectorProgress) => void }): Promise<void> {
  const { signal, emit } = options;
  const audioModule = options.module ?? resolveModule(configuration, "audioProcessing")!;
  delete run.output;
  const done = run.segments.every((segment) => segment.status === "completed");
  if (done && !signal?.aborted) {
    emit?.({ stage: "audioProcessing", completed: 0, total: 1 });
    const spoken = run.segments.map((segment) => checked.segments.find((item) => item.id === segment.id)!);
    const pauses = joinPauses(checked, spoken, pacing);
    const parts: AudioPart[] = [];
    for (const [index, segment] of run.segments.entries()) {
      const bytes = segment.audio!.bytes ?? await options.storage.audio(run, segment.audio!.path!);
      parts.push({ bytes, pauseAfterMs: pauses[index]?.ms ?? 0 });
    }
    try {
      const assembled = await assemble(configuration, parts, signal, audioModule);
      const output: NonNullable<DirectorRun["output"]> = { format: assembled.format, mimeType: assembled.mimeType, size: assembled.bytes.length, durationSeconds: assembled.durationSeconds,
        sampleRate: assembled.sampleRate, channels: assembled.channels, bytes: assembled.bytes,
        parts: assembled.parts.map((part, index) => ({ segmentId: run.segments[index]!.id, startSeconds: part.startSeconds,
          durationSeconds: part.durationSeconds, ...(pauses[index] && { pause: pauses[index] }) })) };
      if (options.save) output.path = await options.storage.writeAudio(run.id, "output", assembled.bytes, assembled.format);
      run.output = output;
      emit?.({ stage: "audioProcessing", completed: 1, total: 1 });
    } catch (cause) {
      run.diagnostics.push(`Assembly failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  const statuses = run.segments.map((segment) => segment.status);
  run.status = run.output ? "completed" : statuses.includes("cancelled") || signal?.aborted ? "cancelled"
    : statuses.includes("completed") ? "partial" : "failed";
}
const lower = (value: string) => value.trim().toLowerCase();
const slugOf = (name: string) => name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

function emitter(options: { onProgress?: (progress: DirectorProgress) => void }) {
  return (progress: DirectorProgress) => { try { options.onProgress?.(progress); } catch { /* a progress listener never breaks a run */ } };
}
function cancelled(signal: AbortSignal | undefined, operation: string) {
  if (signal?.aborted) throw new FrameworkError("CANCELLED", operation, "Cancelled; no further stages were started");
}
const asValidation = (issues: PlanIssue[]): ValidationIssue[] => issues.map((issue) => ({ severity: issue.severity,
  path: issue.segmentId ? `segments/${issue.segmentId}` : issue.character ? `characters/${issue.character}` : "plan", code: issue.code, message: issue.message }));

/**
 * The first blocking issue with enough context to find and fix it: the part and its text, the voice or preset, and how
 * many more parts share the issue (M10 follow-up). Models and parameters are named by the issue itself.
 */
function notReady(configuration: ProjectConfiguration, plan: SpeechPlan, blocking: PlanIssue[]): string {
  const first = blocking[0]!;
  const segment = first.segmentId ? plan.segments.find((item) => item.id === first.segmentId) : undefined;
  if (!segment) return first.message;
  const text = [...segment.text.replace(/\s+/g, " ").trim()];
  const where = [`part ${segment.order} “${text.length > 24 ? `${text.slice(0, 24).join("")}…` : text.join("")}”`];
  const voice = segmentVoice(plan, segment, new Map(plan.characters.map((item) => [item.ref, item])));
  if (voice) {
    const { assignment } = voice;
    where.push(assignment.type === "preset" ? `preset “${configuration.presets.get(assignment.presetId)?.name ?? assignment.presetId}”`
      : `voice “${configuration.voices.get(assignment.voiceId)?.name ?? assignment.voiceId}”`);
  }
  const more = blocking.filter((issue) => issue !== first && issue.segmentId && issue.code === first.code && issue.message === first.message).length;
  return `${first.message} — ${where.join(", ")}${more ? `, and ${more} more part${more === 1 ? "" : "s"}` : ""}`;
}

export class Director {
  readonly #host: DirectorHost;
  constructor(host: DirectorHost) { this.#host = host; }

  /** The caller's signal combined with the workspace's lifetime. */
  #signal(signal: AbortSignal | undefined): AbortSignal {
    return signal instanceof AbortSignal ? AbortSignal.any([signal, this.#host.lifetime]) : this.#host.lifetime;
  }

  #configuration(operation: string, director = true): ProjectConfiguration {
    const configuration = this.#host.configuration(operation);
    if (director && !configuration.director.get().enabled) {
      throw new FrameworkError("CONFLICT", operation, "Director is disabled in this configuration; enable it to plan, or use direct speech");
    }
    return configuration;
  }

  /**
   * Run one configured module with its typed input and return its output after the Library's checks for that slot:
   * segmentation must cover the text in order; character references must exist; voice choices must be eligible
   * candidates; directions must name given segments; chunks must cover the text; audio must be playable WAV.
   */
  async run<K extends ModuleSlot>(slot: K, input: Parameters<ModuleRunners[K]>[0], options: { signal?: AbortSignal } = {}):
    Promise<Awaited<ReturnType<ModuleRunners[K]>> & { module: PlanModule }> {
    const operation = `director.${slot}`;
    const configuration = this.#configuration(operation, slot !== "technicalSegmentation" && slot !== "audioProcessing");
    const module = resolveModule(configuration, slot);
    if (!module) throw new FrameworkError("VALIDATION", operation, `Module "${slot}" is not configured`);
    if (!isRecord(input)) throw new FrameworkError("VALIDATION", operation, "Expected the module's input object");
    const signal = this.#signal(options.signal);
    if (slot === "audioProcessing") {
      const assembled = await assemble(configuration, (input as { parts: AudioPart[] }).parts, signal, module as unknown as ResolvedModule<"audioProcessing">);
      return { ...assembled, module: module.info } as never;
    }
    const direction = await this.#direction(configuration, {});
    const output = await runModule(configuration, module, input, { signal, direction }) as Record<string, unknown>;
    switch (slot) {
      case "semanticSegmentation":
        output.segments = this.#checkSegments((input as { text: string }).text, output, module, false);
        break;
      case "characterAnalysis":
        output.characters = this.#checkCharacters(output, module);
        break;
      case "voiceSelection":
        output.selections = this.#checkSelections(output, input as Parameters<ModuleRunners["voiceSelection"]>[0], module);
        break;
      case "speechDirection":
        output.directions = this.#checkDirections(output, new Set((input as Parameters<ModuleRunners["speechDirection"]>[0]).segments.map((item) => item.id)), module);
        break;
      case "technicalSegmentation": {
        const text = (input as { text: string }).text;
        const chunks = Array.isArray(output.chunks) ? output.chunks : [];
        const problem = coverageProblem(text, chunks as { start: number; end: number }[]);
        if (problem) throw new FrameworkError("VALIDATION", operation, `${module.info.implementation} returned unusable chunks: ${problem}`);
        break;
      }
    }
    return { ...output, module: module.info } as never;
  }

  /** Instructions and context given to Director's modules for one analysis (M7). Reads the context; never an LLM call. */
  async #direction(configuration: ProjectConfiguration, request: { omissions?: unknown; proposeContext?: unknown }): Promise<Direction> {
    const instructions = configuration.director.get().instructions;
    const context = await this.#host.context();
    return { ...(instructions && { instructions }), ...(context && { context }), omissions: request.omissions === true,
      proposeContext: request.proposeContext === true, proposals: [] };
  }

  #checkSegments(text: string, output: Record<string, unknown>, module: Moduled, omissions: boolean): ProposedSegment[] {
    const raw = Array.isArray(output.segments) ? output.segments : [];
    const unauthorized = raw.filter((item) => isRecord(item) && item.omit === true).length;
    if (unauthorized && !omissions) {
      module.info.diagnostics.push(`${unauthorized} proposed omission(s) ignored: omissions were not authorized, so the text is spoken in full`);
    }
    const segments: ProposedSegment[] = raw.filter(isRecord).map((item) => ({ start: item.start as number, end: item.end as number,
      kind: item.kind === "dialogue" ? "dialogue" : "narration", speaker: typeof item.speaker === "string" && item.speaker.trim() ? item.speaker.trim().slice(0, 200) : null,
      origin: item.origin === "heuristic" ? "heuristic" : "analysis",
      ...(item.language !== undefined && { language: item.language as string }), ...(omissions && item.omit === true && { omit: true }) }));
    const invalid = raw.some((item) => !isRecord(item) || !["narration", "dialogue"].includes(String(item.kind)) ||
      (item.omit !== undefined && typeof item.omit !== "boolean") ||
      (item.speaker !== null && typeof item.speaker !== "string") ||
      (item.language !== undefined && (typeof item.language !== "string" || !/^[a-z]{2,3}$/.test(item.language))));
    const problem = (invalid ? "a segment has invalid fields" : undefined) ?? coverageProblem(text, segments) ??
      (segments.find((segment) => !hasSpeech(speechTextOf(text.slice(segment.start, segment.end)).text)) ? "a segment has nothing to speak" : undefined);
    if (problem || !segments.length) {
      throw new FrameworkError("VALIDATION", "director.semanticSegmentation",
        `${module.info.implementation} returned segments that do not reproduce the text: ${problem ?? "no segments"}`);
    }
    return segments;
  }

  #checkCharacters(output: Record<string, unknown>, module: Moduled): AnalyzedCharacter[] {
    const known = new Set(this.#host.characters().map((item) => item.id));
    const out: AnalyzedCharacter[] = [];
    for (const item of Array.isArray(output.characters) ? output.characters.filter(isRecord) : []) {
      const name = typeof item.name === "string" ? item.name.trim().slice(0, 200) : "";
      const mentions = Array.isArray(item.mentions) ? [...new Set(item.mentions.filter((value): value is string => typeof value === "string" && !!value.trim()))] : [];
      if (!name || !mentions.length) { module.info.diagnostics.push("A character without a name or mentions was ignored"); continue; }
      let existingId = typeof item.existingId === "string" && item.existingId ? item.existingId : undefined;
      if (existingId && !known.has(existingId)) {
        module.info.diagnostics.push(`"${existingId}" named for ${name} is not a character of this workspace; ignored`);
        existingId = undefined;
      }
      out.push({ name, mentions, ...(existingId && { existingId }),
        aliases: Array.isArray(item.aliases) ? item.aliases.filter((alias): alias is string => typeof alias === "string" && !!alias.trim()).map((alias) => alias.trim()) : [],
        ...(typeof item.description === "string" && item.description.trim() && { description: item.description.trim().slice(0, 4000) }),
        attributes: isRecord(item.attributes) ? { ...item.attributes } : {} });
    }
    return out;
  }

  #checkSelections(output: Record<string, unknown>, input: Parameters<ModuleRunners["voiceSelection"]>[0], module: Moduled) {
    const out: { ref: string; candidate: string | null; reason: string; score?: number }[] = [];
    for (const character of input.characters) {
      const item = (Array.isArray(output.selections) ? output.selections : []).find((entry) => isRecord(entry) && entry.ref === character.ref) as
        Record<string, unknown> | undefined;
      let candidate = typeof item?.candidate === "string" ? item.candidate : null;
      let reason = typeof item?.reason === "string" ? item.reason.slice(0, 400) : "";
      if (candidate && !character.eligible.includes(candidate)) {
        module.info.diagnostics.push(`"${candidate}" proposed for ${character.name} is not an eligible candidate; not used`);
        reason = `the proposed "${candidate}" is not an eligible voice`;
        candidate = null;
      }
      out.push({ ref: character.ref, candidate, reason: reason || (candidate ? "selected" : "no fitting voice"),
        ...(typeof item?.score === "number" && { score: item.score }) });
    }
    return out;
  }

  /** Directions for given segments only, each a valid `SegmentDirection` (any module, built-in or replaced). */
  #checkDirections(output: Record<string, unknown>, ids: Set<string>, module: Moduled): ({ id: string } & SegmentDirection)[] {
    const seen = new Set<string>();
    const out: ({ id: string } & SegmentDirection)[] = [];
    for (const item of Array.isArray(output.directions) ? output.directions.filter(isRecord) : []) {
      const id = String(item.id);
      if (!ids.has(id) || seen.has(id)) continue;
      seen.add(id);
      const { id: _id, ...rest } = item;
      try {
        out.push({ id, ...checkDirection("director.speechDirection", rest) });
      } catch (cause) {
        throw new FrameworkError("VALIDATION", "director.speechDirection",
          `${module.info.implementation} returned an unusable direction for ${id}: ${cause instanceof Error ? cause.message : "invalid"}`);
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // Planning
  // -------------------------------------------------------------------------------------------

  /** Analyse text into a Speech Plan. No audio is generated and nothing in the workspace changes. */
  async plan(request: PlanRequest): Promise<SpeechPlan> {
    const operation = "director.plan";
    if (!isRecord(request) || typeof request.text !== "string") throw new FrameworkError("VALIDATION", operation, "Expected { text }");
    if (!hasSpeech(request.text)) throw new FrameworkError("VALIDATION", operation, "Enter some text to speak");
    if (request.text.length > maxText) throw new FrameworkError("VALIDATION", operation, `Text is longer than ${maxText} characters`);
    const language = request.language;
    if (language !== undefined && (typeof language !== "string" || !/^[a-z]{2,3}$/.test(language))) {
      throw new FrameworkError("VALIDATION", operation, "Expected a language code, such as en, zh or und");
    }
    const configuration = this.#configuration(operation);
    const emit = emitter(request);
    const signal = this.#signal(request.signal);
    // Resolve every module first: a configuration problem fails before any LLM call.
    const modules = {
      semanticSegmentation: resolveModule(configuration, "semanticSegmentation")!,
      characterAnalysis: resolveModule(configuration, "characterAnalysis"),
      voiceSelection: resolveModule(configuration, "voiceSelection"),
      speechDirection: resolveModule(configuration, "speechDirection"),
    };
    const text = request.text;
    const characters = this.#host.characters();
    const definitions = configuration.attributes.list();
    const direction = await this.#direction(configuration, request);
    const at = now();
    const plan: SpeechPlan = { format: "voxspindle.speech-plan", version: 2, id: randomUUID(), createdAt: at, updatedAt: at,
      workspaceId: this.#host.id, configuration: { name: configuration.metadata.name,
        ...(configuration.path && { fileName: configuration.path.split(/[\\/]/).at(-1)! }), schemaVersion: configuration.schemaVersion },
      source: { text, sha256: sha256(text), characters: codePoints(text) }, narrator: "", modules: [], characters: [], segments: [], issues: [], ready: false };
    const progress = (stage: DirectorStage, module?: Moduled) => (event: { completed?: number; total?: number }) =>
      emit({ stage, ...(module && { implementation: module.info.implementation }), completed: event.completed ?? 0, total: event.total ?? 1 });

    // 1. Semantic segmentation.
    cancelled(signal, operation);
    const segmentation = modules.semanticSegmentation;
    progress("semanticSegmentation", segmentation)({ completed: 0, total: 1 });
    const segmented = await runModule(configuration, segmentation, { text }, { ...(signal && { signal }), direction,
      emit: (event) => progress("semanticSegmentation", segmentation)(event) });
    const proposed = this.#checkSegments(text, segmented as unknown as Record<string, unknown>, segmentation, direction.omissions === true);
    plan.modules.push(segmentation.info);
    plan.segments = proposed.map((segment, index): PlanSegment => {
      const derived = speechTextOf(text.slice(segment.start, segment.end));
      const before = index === 0 ? text.slice(0, segment.start) : text.slice(proposed[index - 1]!.end, segment.start);
      return { id: `s${index + 1}`, order: index + 1, start: segment.start, end: segment.end, text: derived.text, transforms: derived.transforms,
        kind: segment.kind, speaker: segment.kind === "dialogue" ? segment.speaker : null, character: null, language: language ?? segment.language ?? "und",
        paragraph: index > 0 && before.includes("\n"), origin: segment.origin ?? "analysis", delivery: {}, unsupported: [], issues: [],
        ...(segment.omit && { omitted: true }) };
    });
    if (plan.segments.every((segment) => segment.omitted)) {
      throw new FrameworkError("VALIDATION", operation, `${segmentation.info.implementation} proposed to leave out the whole text`);
    }
    const spoken = plan.segments.filter((segment) => !segment.omitted);
    // 2. Characters: narrator, deterministic lookup, analysis, verification.
    cancelled(signal, operation);
    const narrator = this.#narrator(request.narrator, characters);
    plan.characters.push(narrator);
    plan.narrator = narrator.ref;
    const mentions = [...new Set(spoken.filter((segment) => segment.kind === "dialogue" && segment.speaker).map((segment) => segment.speaker!))];
    let analyzed: AnalyzedCharacter[] = [];
    const analysis = modules.characterAnalysis;
    if (analysis && mentions.length) {
      progress("characterAnalysis", analysis)({ completed: 0, total: 1 });
      const output = await runModule(configuration, analysis, { text, segments: spoken.map((segment) => ({ id: segment.id,
        kind: segment.kind, speaker: segment.speaker, text: segment.text })), characters: characters.map(characterView), definitions },
      { ...(signal && { signal }), direction, emit: (event) => progress("characterAnalysis", analysis)(event) });
      analyzed = this.#checkCharacters(output as unknown as Record<string, unknown>, analysis);
      plan.modules.push(analysis.info);
    }
    this.#identify(plan, mentions, analyzed, characters);

    // 3. Voices: existing assignments first, then selection among eligible candidates.
    cancelled(signal, operation);
    await this.#cast(configuration, plan, characters, modules.voiceSelection, request, progress, direction);

    // 4. Speech direction mapped onto each voice's controls.
    cancelled(signal, operation);
    const directing = modules.speechDirection;
    if (directing) {
      progress("speechDirection", directing)({ completed: 0, total: 1 });
      const people = new Map(plan.characters.map((item) => [item.ref, item]));
      const controls = (segment: PlanSegment) => {
        const voice = segment.character ? people.get(segment.character)?.voice : undefined;
        const capabilities = voice ? configuration.speech.check(targetOf(voice, {})).capabilities : undefined;
        return { instructions: capabilities?.instructions === "supported", speed: !!capabilities?.parameters?.includes("speed") };
      };
      const input = spoken.map((segment, index) => {
        const character = segment.character ? people.get(segment.character) : undefined;
        return { id: segment.id, kind: segment.kind, text: segment.text, language: segment.language,
          character: character ? { ref: character.ref, name: character.name, description: character.proposal?.create?.description ??
            characters.find((item) => item.id === character.characterId)?.description ?? "" } : null,
          controls: controls(segment), before: spoken[index - 1]?.text.slice(-120) ?? "", after: spoken[index + 1]?.text.slice(0, 120) ?? "" };
      });
      const output = await runModule(configuration, directing, { segments: input }, { ...(signal && { signal }), direction,
        emit: (event) => progress("speechDirection", directing)(event) });
      const directions = this.#checkDirections(output as unknown as Record<string, unknown>, new Set(spoken.map((item) => item.id)), directing);
      plan.modules.push(directing.info);
      for (const item of directions) {
        const segment = plan.segments.find((entry) => entry.id === item.id)!;
        const { id: _id, ...rest } = item;
        if (Object.keys(rest).length) segment.direction = rest;
      }
      this.#deliver(configuration, plan);
    }

    if (direction.proposals.length) plan.contextProposals = direction.proposals;
    derive(configuration, this.#host.characters(), plan, "refresh", request.evidence);
    emit({ stage: "validation", completed: 1, total: 1 });
    return plan;
  }

  #narrator(requested: string | undefined, characters: readonly Character[]): PlanCharacter {
    if (requested !== undefined) {
      const found = characters.find((item) => item.id === requested);
      if (!found) throw new FrameworkError("VALIDATION", "director.plan", `Narrator "${requested}" is not a character of this workspace`);
      return { ref: found.id, characterId: found.id, name: found.name, status: "existing", resolution: "narrator", mentions: [], issues: [] };
    }
    const named = characters.filter((item) => item.id === "narrator" || [item.name, ...item.aliases].some((name) => narratorNames.includes(lower(name))));
    if (named.length === 1) return { ref: named[0]!.id, characterId: named[0]!.id, name: named[0]!.name, status: "existing", resolution: "narrator", mentions: [], issues: [] };
    const name = "Narrator";
    const free = !characters.some((item) => item.id === "narrator");
    return { ref: "new:narrator", name, status: "proposed", resolution: "narrator", mentions: [], issues: [],
      proposal: { create: { ...(free && { id: "narrator" }), name, description: "Narration" } } };
  }

  /** Resolve speaker mentions to plan characters. Existing characters are never merged on name overlap alone. */
  #identify(plan: SpeechPlan, mentions: string[], analyzed: AnalyzedCharacter[], characters: readonly Character[]) {
    const byMention = new Map<string, PlanCharacter>();
    const lookup = (name: string) => characters.filter((item) => [item.name, ...item.aliases].some((value) => lower(value) === lower(name)));
    const refs = new Set(plan.characters.map((item) => item.ref));
    const add = (character: PlanCharacter) => {
      const same = plan.characters.find((item) => item.characterId && item.characterId === character.characterId);
      if (same) {
        same.mentions = [...new Set([...same.mentions, ...character.mentions])];
        const seen = new Set(same.issues.map((issue) => `${issue.code}\n${issue.message}`));
        same.issues.push(...character.issues.filter((issue) => !seen.has(`${issue.code}\n${issue.message}`)));
        if (!same.proposal && character.proposal) same.proposal = character.proposal;
        return same;
      }
      plan.characters.push(character);
      refs.add(character.ref);
      return character;
    };
    const proposalAttributes = (values: { [id: string]: unknown } | undefined, keep?: Character) => {
      const valid: { [id: string]: CharacterAttributeValue } = {};
      const dropped: string[] = [];
      for (const [key, value] of Object.entries(values ?? {})) {
        if (keep && keep.attributes[key] !== undefined) { dropped.push(`${key}: already set`); continue; }
        if (!attributeValue(value)) { dropped.push(`${key}: expected a typed attribute value`); continue; }
        const problem = this.#host.checkAttributes({ [key]: value }).find((issue) =>
          issue.severity === "error" && issue.code !== "attribute.required");
        if (problem) { dropped.push(`${key}: ${problem.message}`); continue; }
        valid[key] = value;
      }
      return { valid, dropped };
    };
    for (const item of analyzed) {
      const names = [item.name, ...(item.aliases ?? []), ...item.mentions];
      let existing = item.existingId ? characters.find((character) => character.id === item.existingId) : undefined;
      let resolution: PlanCharacter["resolution"] = "analysis";
      let candidates: Character[] = [];
      if (!existing) {
        const byName = lookup(item.name);
        candidates = byName.length ? byName : [...new Map(names.flatMap(lookup).map((character) => [character.id, character])).values()];
        if (candidates.length === 1) { existing = candidates[0]; resolution = byName.length ? "name" : "alias"; }
      }
      let character: PlanCharacter;
      if (existing) {
        const known = new Set([existing.name, ...existing.aliases].map(lower));
        const aliases = [...new Set((item.aliases ?? []).map((name) => name.trim())
          .filter((name) => name && !known.has(lower(name))))];
        const { valid, dropped } = proposalAttributes(item.attributes, existing);
        const update = { ...(aliases.length && { aliases: [...existing.aliases, ...aliases] }), ...(Object.keys(valid).length && { attributes: valid }),
          ...(!existing.description && item.description && { description: item.description }) };
        character = add({ ref: existing.id, characterId: existing.id, name: existing.name, status: "existing", resolution, mentions: [...item.mentions],
          ...((Object.keys(update).length || dropped.length) && { proposal: { ...(Object.keys(update).length && { update }), ...(dropped.length && { dropped }) } }),
          issues: [] });
      } else if (candidates.length > 1) {
        character = add({ ref: `ambiguous:${slugOf(item.name) || refs.size}`, name: item.name, status: "ambiguous", resolution: "none",
          mentions: [...item.mentions], candidates: candidates.map((entry) => entry.id), issues: [] });
      } else {
        const { valid, dropped } = proposalAttributes(item.attributes);
        let ref = `new:${slugOf(item.name) || `character-${refs.size}`}`;
        while (refs.has(ref)) ref += "-2";
        const aliases = [...new Set((item.aliases ?? []).map((name) => name.trim())
          .filter((name) => name && lower(name) !== lower(item.name)))];
        character = add({ ref, name: item.name, status: "proposed", resolution: "new", mentions: [...item.mentions], issues: [],
          proposal: { create: { name: item.name, aliases, ...(item.description && { description: item.description }), attributes: valid },
            ...(dropped.length && { dropped }) } });
      }
      for (const mention of item.mentions) if (!byMention.has(mention)) byMention.set(mention, character);
    }
    // Mentions the analysis did not cover (or every mention, without an analysis module): deterministic name lookup.
    for (const mention of mentions.filter((item) => !byMention.has(item))) {
      const found = lookup(mention);
      let character: PlanCharacter;
      if (found.length === 1) {
        character = add({ ref: found[0]!.id, characterId: found[0]!.id, name: found[0]!.name, status: "existing",
          resolution: lower(found[0]!.name) === lower(mention) ? "name" : "alias", mentions: [mention], issues: [] });
      } else if (found.length > 1) {
        character = add({ ref: `ambiguous:${slugOf(mention) || refs.size}`, name: mention, status: "ambiguous", resolution: "none", mentions: [mention],
          candidates: found.map((item) => item.id), issues: [] });
      } else {
        let ref = `new:${slugOf(mention) || `character-${refs.size}`}`;
        while (refs.has(ref)) ref += "-2";
        character = add({ ref, name: mention, status: "proposed", resolution: "new", mentions: [mention], issues: [],
          proposal: { create: { name: mention, attributes: {} } } });
      }
      byMention.set(mention, character);
    }
    for (const segment of plan.segments) {
      segment.character = segment.kind === "narration" ? plan.narrator : segment.speaker ? byMention.get(segment.speaker)?.ref ?? null : null;
    }
    // Characters no segment uses (for example a merged duplicate) are dropped from the plan.
    const used = new Set(plan.segments.map((segment) => segment.character));
    plan.characters = plan.characters.filter((character) => used.has(character.ref) || character.ref === plan.narrator);
  }

  async #cast(configuration: ProjectConfiguration, plan: SpeechPlan, characters: readonly Character[], module: ResolvedModule<"voiceSelection"> | undefined,
    request: PlanRequest, progress: (stage: DirectorStage, module?: Moduled) => (event: { completed?: number; total?: number }) => void,
    direction: Direction) {
    const evidence = isRecord(request.evidence) ? { evidence: request.evidence as never } : {};
    const pending: PlanCharacter[] = [];
    for (const character of plan.characters) {
      const current = character.characterId ? characters.find((item) => item.id === character.characterId) : undefined;
      if (current?.voice) {
        const voice = voiceOf(configuration, current.voice);
        character.voice = { assignment: structuredClone(current.voice), origin: "assigned", ...(voice && { voiceId: voice.id }) };
      } else if (character.status === "existing" || character.status === "proposed") pending.push(character);
    }
    if (!module || !pending.length) return;
    const candidates: VoiceCandidate[] = candidatesOf(configuration, characters);
    const ready = new Map(candidates.map((candidate) => [candidate.id, configuration.speech.check(candidate.assignment as never, evidence).ready]));
    const definitions = configuration.attributes.list();
    const input = pending.map((character) => {
      const current = character.characterId ? characters.find((item) => item.id === character.characterId) : undefined;
      const stored = { ...(current?.attributes ?? {}), ...(character.proposal?.update?.attributes ?? {}), ...(character.proposal?.create?.attributes ?? {}) } as
        { [id: string]: CharacterAttributeValue };
      const attributes: { [id: string]: CharacterAttributeValue } = {};
      for (const definition of definitions) {
        const value = stored[definition.id] ?? definition.default;
        if (value !== undefined && value !== null) attributes[definition.id] = value as CharacterAttributeValue;
      }
      const mapped: { [key: string]: CharacterAttributeValue } = {};
      for (const definition of definitions) if (definition.voiceAttribute && attributes[definition.id] !== undefined) mapped[definition.voiceAttribute] = attributes[definition.id]!;
      const languages = [...new Set(plan.segments.filter((segment) => segment.character === character.ref).map((segment) => segment.language)
        .filter((language) => language !== "und"))];
      const eligible = candidates.filter((candidate) => {
        if (!ready.get(candidate.id)) return false;
        const voice = configuration.voices.get(candidate.voiceId)!;
        const facts = languageFacts(configuration, voice);
        const preset = "presetId" in candidate.assignment ? configuration.presets.get(candidate.assignment.presetId) : undefined;
        return languages.every((language) => languageFit(facts, language, preset?.parameters.language).status !== "incompatible");
      }).map((candidate) => candidate.id);
      return { ref: character.ref, name: character.name, description: character.proposal?.create?.description ?? current?.description ?? "",
        attributes, mapped, languages, eligible };
    });
    progress("voiceSelection", module)({ completed: 0, total: 1 });
    const output = await runModule(configuration, module, { characters: input, candidates }, { signal: this.#signal(request.signal), direction });
    const selections = this.#checkSelections(output as unknown as Record<string, unknown>, { characters: input, candidates }, module);
    plan.modules.push(module.info);
    for (const selection of selections) {
      const character = plan.characters.find((item) => item.ref === selection.ref)!;
      const candidate = selection.candidate ? candidates.find((item) => item.id === selection.candidate) : undefined;
      if (!candidate) {
        character.issues.push({ severity: "warning", code: "voice.selection", stage: "voiceSelection", character: character.ref,
          message: `No voice was selected for ${character.name}: ${selection.reason}` });
        continue;
      }
      const assignment = "voiceId" in candidate.assignment ? { type: "voice" as const, voiceId: candidate.assignment.voiceId }
        : { type: "preset" as const, presetId: (candidate.assignment as { presetId: string }).presetId };
      character.voice = { assignment, voiceId: candidate.voiceId, origin: "selected", reason: selection.reason,
        ...(selection.score !== undefined && { score: selection.score }) };
    }
  }

  /** Map each segment's direction onto its voice's controls (no-op without a direction). */
  #deliver(configuration: ProjectConfiguration, plan: SpeechPlan, only?: Set<string>) {
    const people = new Map(plan.characters.map((item) => [item.ref, item]));
    for (const segment of plan.segments) {
      if (only && !only.has(segment.id)) continue;
      const voice = segment.character ? people.get(segment.character)?.voice : undefined;
      if (!voice || !segment.direction) { segment.delivery = {}; segment.unsupported = []; continue; }
      const { delivery, unsupported } = directedDelivery(configuration, voice, segment.direction);
      segment.delivery = delivery;
      segment.unsupported = unsupported;
    }
  }

  /** Check a plan against the current configuration and workspace. A changed voice or setting is reported, never adopted. */
  validate(plan: SpeechPlan, options: { evidence?: unknown } = {}): PlanValidation {
    const operation = "director.validate";
    const configuration = this.#configuration(operation, false);
    const checked = derive(configuration, this.#host.characters(), this.#own(checkPlan(plan)), "check", options.evidence);
    return { ready: checked.ready, issues: allIssues(checked) };
  }
  #own(plan: SpeechPlan): SpeechPlan {
    if (plan.workspaceId !== this.#host.id) throw new FrameworkError("VALIDATION", "director.plan", "This plan belongs to another workspace");
    return plan;
  }

  /**
   * Apply corrections and adopt the current configuration and workspace state (assignments, settings). No LLM is
   * called; a corrected direction is mapped again onto the voice's controls.
   */
  revise(plan: SpeechPlan, changes: PlanRevision = {}): SpeechPlan {
    const operation = "director.revise";
    const configuration = this.#configuration(operation, false);
    const draft = this.#own(checkPlan(plan));
    if (!isRecord(changes)) throw new FrameworkError("VALIDATION", operation, "Expected { segments?, characters? }");
    const characters = this.#host.characters();
    const ensure = (ref: string): PlanCharacter => {
      const found = draft.characters.find((item) => item.ref === ref);
      if (found) return found;
      const existing = characters.find((item) => item.id === ref);
      if (!existing) throw new FrameworkError("VALIDATION", operation, `"${ref}" is neither a plan character nor a workspace character`);
      const added: PlanCharacter = { ref: existing.id, characterId: existing.id, name: existing.name, status: "existing", resolution: "manual", mentions: [], issues: [] };
      draft.characters.push(added);
      return added;
    };
    const redirected = new Set<string>();
    for (const change of Array.isArray(changes.characters) ? changes.characters : []) {
      if (!isRecord(change) || typeof change.ref !== "string") throw new FrameworkError("VALIDATION", operation, "A character change needs { ref }");
      const character = draft.characters.find((item) => item.ref === change.ref);
      if (!character) throw new FrameworkError("VALIDATION", operation, `"${change.ref}" is not a character of this plan`);
      if (change.characterId !== undefined && change.characterId !== character.characterId) {
        const existing = characters.find((item) => item.id === change.characterId);
        if (!existing) throw new FrameworkError("VALIDATION", operation, `Character "${String(change.characterId)}" does not exist in this workspace`);
        const target = draft.characters.find((item) => item.characterId === existing.id && item !== character);
        if (target) {
          // The plan character is this workspace character: move its lines there.
          for (const segment of draft.segments) if (segment.character === character.ref) segment.character = target.ref;
          target.mentions = [...new Set([...target.mentions, ...character.mentions])];
          draft.characters = draft.characters.filter((item) => item !== character);
          if (draft.narrator === character.ref) draft.narrator = target.ref;
          continue;
        }
        Object.assign(character, { characterId: existing.id, name: existing.name, status: "existing", resolution: "manual" });
        delete character.candidates;
        delete character.proposal;
        if (character.voice?.origin === "selected") delete character.voice;
      }
      if (change.voice !== undefined) {
        if (change.voice === null) delete character.voice;
        else {
          const input = change.voice as VoiceAssignmentInput;
          const assignment = isRecord(input) && typeof (input as { voiceId?: unknown }).voiceId === "string" ? { type: "voice" as const, voiceId: (input as { voiceId: string }).voiceId }
            : isRecord(input) && typeof (input as { presetId?: unknown }).presetId === "string" ? { type: "preset" as const, presetId: (input as { presetId: string }).presetId } : undefined;
          if (!assignment) throw new FrameworkError("VALIDATION", operation, "A voice is { voiceId } or { presetId }");
          const voice = voiceOf(configuration, assignment);
          if (!voice) throw new FrameworkError("VALIDATION", operation, `${assignment.type === "voice" ? "Voice" : "Preset"} "${"voiceId" in assignment ? assignment.voiceId : assignment.presetId}" does not exist`);
          character.voice = { assignment, voiceId: voice.id, origin: "manual" };
        }
        for (const segment of draft.segments) if (segment.character === character.ref) redirected.add(segment.id);
      }
    }
    for (const change of Array.isArray(changes.segments) ? changes.segments : []) {
      if (!isRecord(change) || typeof change.id !== "string") throw new FrameworkError("VALIDATION", operation, "A segment change needs { id }");
      const segment = draft.segments.find((item) => item.id === change.id);
      if (!segment) throw new FrameworkError("VALIDATION", operation, `Segment "${change.id}" is not in this plan`);
      if (change.kind !== undefined) {
        if (change.kind !== "narration" && change.kind !== "dialogue") throw new FrameworkError("VALIDATION", operation, "Kind is narration or dialogue");
        segment.kind = change.kind;
        if (change.kind === "narration" && change.character === undefined) segment.character = draft.narrator;
      }
      if (change.character !== undefined) {
        if (change.character !== null && typeof change.character !== "string") {
          throw new FrameworkError("VALIDATION", operation, "A segment's character is a character reference or null");
        }
        segment.character = change.character === null ? null : ensure(change.character as string).ref;
        segment.origin = "manual";
        redirected.add(segment.id);
      }
      if (change.language !== undefined) {
        const code = languageCode(change.language) ?? (typeof change.language === "string" && /^[a-z]{2,3}$/.test(change.language) ? change.language : undefined);
        if (!code) throw new FrameworkError("VALIDATION", operation, `"${String(change.language)}" is not a language code`);
        segment.language = code;
      }
      if (change.direction !== undefined) {
        if (change.direction === null) delete segment.direction;
        else {
          const direction = checkDirection(operation, change.direction);
          if (direction) segment.direction = direction; else delete segment.direction;
        }
        redirected.add(segment.id);
      }
      if (change.delivery !== undefined) {
        segment.delivery = change.delivery === null ? {} : parseDelivery(operation, change.delivery);
        segment.unsupported = [];
        redirected.delete(segment.id);
        delete segment.direction;
      }
    }
    if (redirected.size) this.#deliver(configuration, draft, redirected);
    const used = new Set(draft.segments.map((segment) => segment.character));
    draft.characters = draft.characters.filter((character) => used.has(character.ref) || character.ref === draft.narrator);
    draft.updatedAt = now();
    return derive(configuration, characters, draft, "refresh");
  }

  /**
   * Commit proposed characters. Existing characters may be enriched or assigned a voice only when explicitly selected.
   * Established values and voice assignments are preserved.
   */
  async apply(plan: SpeechPlan, options: ApplyOptions = {}): Promise<ApplyResult> {
    const operation = "director.apply";
    this.#configuration(operation, false);
    const draft = this.#own(checkPlan(plan));
    if (!isRecord(options)) throw new FrameworkError("VALIDATION", operation, "Expected { characters?, assignVoices? }");
    if (options.characters !== undefined && (!Array.isArray(options.characters) ||
        options.characters.some((ref) => typeof ref !== "string" || !draft.characters.some((character) => character.ref === ref)))) {
      throw new FrameworkError("VALIDATION", operation, "Select character references from this plan");
    }
    const wanted = options.characters === undefined ? undefined : new Set(options.characters);
    const assignVoices = options.assignVoices !== false;
    const result: ApplyResult = { plan: draft, created: [], updated: [], assigned: [], skipped: [] };
    const voiceInput = (voice: PlanVoice | undefined): VoiceAssignmentInput | undefined => !voice ? undefined
      : voice.assignment.type === "voice" ? { voiceId: voice.assignment.voiceId } : { presetId: voice.assignment.presetId };
    for (const character of draft.characters) {
      if (wanted && !wanted.has(character.ref)) continue;
      if (character.status === "ambiguous" || character.status === "unresolved") {
        result.skipped.push({ ref: character.ref, reason: "the identity is not resolved" });
        continue;
      }
      const persistVoice = assignVoices && character.voice && character.voice.origin !== "assigned" ? voiceInput(character.voice) : undefined;
      if (character.status === "proposed") {
        const create = character.proposal?.create;
        if (!create) { result.skipped.push({ ref: character.ref, reason: "nothing to create" }); continue; }
        const taken = new Set(this.#host.characters().map((item) => item.id));
        const input = { ...create, ...(create.id && taken.has(create.id) && { id: undefined }), voice: persistVoice };
        if (input.id === undefined) delete input.id;
        const created = await this.#host.create(input as never);
        const ref = character.ref;
        Object.assign(character, { ref: created.id, characterId: created.id, name: created.name, status: "existing" });
        delete character.proposal;
        if (persistVoice && character.voice) character.voice.origin = "assigned";
        for (const segment of draft.segments) if (segment.character === ref) segment.character = created.id;
        if (draft.narrator === ref) draft.narrator = created.id;
        result.created.push(created.id);
        if (persistVoice) result.assigned.push(created.id);
        continue;
      }
      const current = this.#host.characters().find((item) => item.id === character.characterId);
      if (!current) { result.skipped.push({ ref: character.ref, reason: "no longer in the workspace" }); continue; }
      const update = character.proposal?.update;
      if (!wanted) {
        if (update || (persistVoice && !current.voice)) {
          result.skipped.push({ ref: character.ref, reason: "Select this existing character to apply its changes" });
        }
        continue;
      }
      if (!update && !persistVoice) continue;
      const { updated, assigned } = await this.#host.enrich(current.id, update ?? {}, persistVoice);
      if (updated || assigned) delete character.proposal;
      if (assigned && character.voice) { character.voice.origin = "assigned"; result.assigned.push(current.id); }
      if (updated) result.updated.push(current.id);
    }
    draft.updatedAt = now();
    result.plan = derive(this.#host.configuration(operation), this.#host.characters(), draft, "refresh");
    return result;
  }

  // -------------------------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------------------------

  /**
   * Speak a valid plan (all or selected segments), or resume a run's incomplete segments. Segments are generated in
   * order (sequentially by default) through technical segmentation, the configuration's speech path and the workspace
   * cache. The assembled output exists only when every segment completed. With `save`, the run is written under
   * `runs/<id>/` as it progresses, so completed segments survive cancellation and failures.
   */
  async execute(request: ExecuteRequest): Promise<DirectorRun> {
    const operation = "director.execute";
    if (!isRecord(request as unknown) || (!request.plan === !request.run)) throw new FrameworkError("VALIDATION", operation, "Pass { plan } or { run }");
    if (request.concurrency !== undefined && (!Number.isInteger(request.concurrency) || request.concurrency < 1 || request.concurrency > 4)) {
      throw new FrameworkError("VALIDATION", operation, "concurrency must be a whole number from 1 to 4");
    }
    if (request.priority !== undefined && !Object.hasOwn(priorityRank, request.priority)) {
      throw new FrameworkError("VALIDATION", operation, "priority must be realtime, normal or background");
    }
    const configuration = this.#configuration(operation, false);
    const signal = request.signal;
    const emit = emitter(request);
    let run: DirectorRun;
    if (request.run) {
      run = structuredClone(request.run) as DirectorRun;
      if (run.format !== "voxspindle.director-run") throw new FrameworkError("VALIDATION", operation, "Not a Director run");
      if (run.saved) {
        const stored = await this.#host.runs.read(run.id);
        // Keep in-memory bytes of this object, the stored record otherwise.
        run = { ...stored, segments: stored.segments.map((segment) => {
          const memory = request.run!.segments.find((item) => item.id === segment.id);
          return memory?.audio?.bytes && memory.status === "completed" && memory.audio.path === segment.audio?.path ? { ...segment, audio: memory.audio } : segment;
        }) };
      }
      if (request.plan) throw new FrameworkError("VALIDATION", operation, "Pass { plan } or { run }");
    } else {
      run = newRun(configuration, this.#own(checkPlan(request.plan)), request.name);
    }
    if (request.range !== undefined) {
      if (request.segments !== undefined) throw new FrameworkError("VALIDATION", operation, "Pass segments or range, not both");
      request = { ...request, segments: segmentsIn(run.plan, request.range, operation) };
    }
    return this.#execute(configuration, run, request, emit, this.#signal(signal), operation);
  }

  async #execute(configuration: ProjectConfiguration, run: DirectorRun, request: ExecuteRequest & { regenerate?: boolean },
    emit: (progress: DirectorProgress) => void, signal: AbortSignal | undefined, operation: string): Promise<DirectorRun> {
    const plan = run.plan;
    const all = plan.segments.filter((segment) => !segment.omitted).map((segment) => segment.id);
    const selected = Array.isArray(request.segments) ? request.segments.map(String)
      : run.segments.filter((segment) => segment.status !== "completed").map((segment) => segment.id);
    const unknown = selected.find((id) => !all.includes(id));
    if (unknown) throw new FrameworkError("VALIDATION", operation, `Segment "${unknown}" is not a spoken segment of the plan`);
    if (!selected.length) return run;
    // Validate first: nothing is generated from an invalid, incomplete or stale plan.
    const checked = derive(configuration, this.#host.characters(), checkPlan(plan), "check");
    const people = new Map(checked.characters.map((item) => [item.ref, item]));
    const blocking = allIssues(checked).filter((issue) => issue.severity === "error" && (issue.segmentId ? selected.includes(issue.segmentId)
      : issue.character ? checked.segments.some((segment) => segment.character === issue.character && selected.includes(segment.id)) : true));
    if (blocking.length) {
      throw new FrameworkError("VALIDATION", operation, `The plan is not ready: ${notReady(configuration, checked, blocking)}`, { issues: asValidation(blocking) });
    }
    const technical = resolveModule(configuration, "technicalSegmentation")!;
    const audioModule = resolveModule(configuration, "audioProcessing")!;
    const pacing = effectivePacing(plan.pacing, audioModule.parameters);
    const mode = request.cache === "bypass" || request.cache === "refresh" ? request.cache : "use";
    const save = request.save === true || run.saved;
    run.status = "running";
    for (const id of selected) {
      const segment = run.segments.find((item) => item.id === id)!;
      segment.status = "pending";
      delete segment.error;
    }
    // `updatedAt` changes whenever the run's audio may have (saved or not), so a player can tell a new take from the last.
    const persist = async () => {
      run.updatedAt = now();
      if (!save) return;
      run.saved = true;
      await this.#host.runs.write(run);
    };
    await persist();
    let completed = 0;
    let failed = 0;
    const total = selected.length;
    emit({ stage: "speech", completed, total, failed });
    const concurrency = request.concurrency ?? 1;
    let next = 0;
    let stop = false;
    const work = async () => {
      while (!stop && next < selected.length) {
        const id = selected[next++]!;
        const segment = checked.segments.find((item) => item.id === id)!;
        const state = run.segments.find((item) => item.id === id)!;
        if (signal?.aborted) { state.status = "cancelled"; stop = true; break; }
        this.#host.configuration(operation);
        const voice = segmentVoice(checked, segment, people)!;
        state.attempts++;
        emit({ stage: "speech", segmentId: id, completed, total, failed });
        try {
          const synthesis = await synthesize(configuration, targetOf(voice, segment.delivery), segment.text, {
            limit: chunkLimit(configuration, technical, segment.settings?.serviceId), module: technical, cache: this.#host.cache, mode,
            ...(request.priority && { priority: request.priority }),
            ...(signal && { signal }), ...(segment.settings && { expected: segment.settings.fingerprint }),
            onChunk: (done, of) => emit({ stage: "speech", segmentId: id, completed, total, failed, message: `chunk ${done}/${of}` }) });
          const joined = await joinChunks(configuration, synthesis, signal, audioModule, pacing.technicalMs);
          const { reference: _reference, ...settings } = synthesis.settings;
          state.settings = { ...settings, ...(synthesis.settings.reference && { reference: { ...synthesis.settings.reference } }) };
          state.chunks = synthesis.chunks;
          const audio: NonNullable<RunSegment["audio"]> = { format: joined.format, mimeType: joined.mimeType, size: joined.bytes.length, durationSeconds: joined.durationSeconds,
            sampleRate: joined.sampleRate, channels: joined.channels, bytes: joined.bytes };
          if (save) audio.path = await this.#host.runs.writeAudio(run.id, id, joined.bytes, joined.format);
          state.audio = audio;
          state.status = "completed";
          state.completedAt = now();
          completed++;
        } catch (cause) {
          const error = cause instanceof FrameworkError ? cause : new FrameworkError("PROVIDER", operation, cause instanceof Error ? cause.message : "failed");
          if (error.code === "CANCELLED" || signal?.aborted) { state.status = "cancelled"; stop = true; }
          else if (error.code === "CLOSED") { state.status = "cancelled"; stop = true; run.diagnostics.push(`${id}: ${error.message}`); }
          else {
            state.status = "failed";
            failed++;
            const stage: DirectorStage = error.operation.startsWith("workspace.runs.") ? "persistence"
              : error.operation.startsWith("director.technical") ? "technicalSegmentation"
              : error.operation.startsWith("director.audio") ? "audioProcessing" : "speech";
            state.error = { code: error.code, message: error.message, stage };
          }
        }
        emit({ stage: "speech", segmentId: id, completed, total, failed });
        await persist().catch((cause) => { run.diagnostics.push(`Saving the run failed: ${cause instanceof Error ? cause.message : cause}`); });
      }
    };
    await Promise.all(Array.from({ length: concurrency }, work));
    for (const id of selected) {
      const state = run.segments.find((item) => item.id === id)!;
      if (state.status === "pending") state.status = "cancelled";
    }
    await completeRun(configuration, run, checked, pacing, { storage: this.#host.runs, save, signal, module: audioModule, emit });
    await persist();
    return run;
  }

  /**
   * Generate selected segments of a run again (a new take; by default without reusing the cache), keep the others and
   * reassemble. `plan` accepts a revised plan of the same source and segments, for example after a voice change.
   */
  async regenerate(run: DirectorRun, request: RegenerateRequest): Promise<DirectorRun> {
    const operation = "director.regenerate";
    if (!isRecord(run) || run.format !== "voxspindle.director-run") throw new FrameworkError("VALIDATION", operation, "Pass a Director run");
    if (!isRecord(request) || (request.range === undefined && (!Array.isArray(request.segments) || !request.segments.length)) ||
        (request.range !== undefined && request.segments !== undefined)) {
      throw new FrameworkError("VALIDATION", operation, "Name the segments to regenerate, or a range");
    }
    let next = structuredClone(run) as DirectorRun;
    if (request.plan) {
      const plan = this.#own(checkPlan(request.plan));
      if (plan.id !== run.plan.id || plan.source.sha256 !== run.plan.source.sha256 ||
          plan.segments.map((segment) => `${segment.id}:${segment.start}:${segment.end}`).join() !==
          run.plan.segments.map((segment) => `${segment.id}:${segment.start}:${segment.end}`).join()) {
        throw new FrameworkError("VALIDATION", operation, "The revised plan must be the run's plan with the same segments");
      }
      next.plan = plan;
    }
    if (next.saved) {
      const stored = await this.#host.runs.read(next.id);
      next = { ...stored, plan: next.plan, segments: stored.segments.map((segment) => {
        const memory = run.segments.find((item) => item.id === segment.id);
        return memory?.audio?.bytes && memory.audio.path === segment.audio?.path ? { ...segment, audio: memory.audio } : segment;
      }) };
    }
    const wanted = request as RegenerateRequest;
    const segments = wanted.range !== undefined ? segmentsIn(next.plan, wanted.range, operation) : wanted.segments!;
    if (wanted.priority !== undefined && !Object.hasOwn(priorityRank, wanted.priority)) {
      throw new FrameworkError("VALIDATION", operation, "priority must be realtime, normal or background");
    }
    return this.#execute(this.#configuration(operation, false), next, { segments, cache: wanted.cache ?? "refresh",
      ...(wanted.priority && { priority: wanted.priority }), regenerate: true }, emitter(wanted), this.#signal(wanted.signal), operation);
  }

  /**
   * Plan and execute when ready. Persist new characters only when explicitly requested with `apply: true`.
   */
  async speak(request: SpeakRequest): Promise<SpeakResult> {
    let plan = await this.plan(request);
    let applied: ApplyResult | undefined;
    if (plan.ready && request.apply === true) {
      cancelled(this.#signal(request.signal), "director.speak");
      applied = await this.apply(plan);
      plan = applied.plan;
    }
    if (!plan.ready) return { plan, ...(applied && { applied }) };
    const run = await this.execute({ plan, ...(request.save !== undefined && { save: request.save }), ...(request.name && { name: request.name }),
      ...(request.cache && { cache: request.cache }), ...(request.signal && { signal: request.signal }), ...(request.onProgress && { onProgress: request.onProgress }),
      ...(request.priority && { priority: request.priority }) });
    return { plan, ...(applied && { applied }), run };
  }

  /** Save an in-memory run (its audio and record) under `runs/<id>/`. A saved run is updated. */
  async save(run: DirectorRun, options: { name?: string } = {}): Promise<DirectorRun> {
    const operation = "workspace.runs.save";
    this.#configuration(operation, false);
    if (!isRecord(run) || run.format !== "voxspindle.director-run" || run.plan?.workspaceId !== this.#host.id) {
      throw new FrameworkError("VALIDATION", operation, "Only a run of this workspace can be saved here");
    }
    const next = structuredClone(run) as DirectorRun;
    if (typeof options.name === "string" && options.name.trim()) next.name = options.name.trim().slice(0, 200);
    for (const segment of next.segments) {
      if (segment.status !== "completed" || !segment.audio) continue;
      if (segment.audio.bytes) segment.audio.path = await this.#host.runs.writeAudio(next.id, segment.id, segment.audio.bytes, segment.audio.format);
      else if (!segment.audio.path) throw new FrameworkError("VALIDATION", operation, `Segment ${segment.id} has no audio to save`);
    }
    if (next.output?.bytes) next.output.path = await this.#host.runs.writeAudio(next.id, "output", next.output.bytes, next.output.format);
    next.saved = true;
    next.updatedAt = now();
    await this.#host.runs.write(next);
    return next;
  }
}

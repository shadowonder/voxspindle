// Application state and resource ownership only. All composition and execution go through the public SDK.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FrameworkError } from "@voxspindle/library";
import type { DirectorContext, DirectorProgress, DirectorRun, RunSummary, ProjectConfiguration, Script, SpeechPlan, ScriptStream, VoxSpindle, Workspace } from "@voxspindle/library";
import type { WorkbenchView, WorkbenchAction, ProgressiveView } from "../bridge/protocol.ts";

let checkedPlaybackTemp = false;
async function removeStalePlayback() {
  if (checkedPlaybackTemp) return;
  checkedPlaybackTemp = true;
  for (const name of await readdir(tmpdir())) {
    const match = /^voxspindle-playback-(\d+)-[\w-]+$/.exec(name);
    if (!match || Number(match[1]) === process.pid) continue;
    try {
      const pid = Number(match[1]);
      try { process.kill(pid, 0); continue; } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      const path = join(tmpdir(), name);
      if (Date.now() - (await stat(path)).mtimeMs > 24 * 60 * 60_000) await rm(path, { recursive: true, force: true });
    } catch { /* Another process may have removed it. */ }
  }
}

export class Workbench {
  readonly vox: VoxSpindle;
  workspace: Workspace;
  script: Script;
  opening = randomUUID();
  baseline: string;
  draftDirty = false;
  undo: Script[] = [];
  redo: Script[] = [];
  run?: DirectorRun;
  plan?: SpeechPlan;
  context?: DirectorContext;
  scripts: WorkbenchView["scripts"] = [];
  runs: RunSummary[] = [];
  cache: { entries: number; bytes: number } | null = null;
  proposal: unknown = null;
  job: WorkbenchView["job"] = null;
  error: string | null = null;
  /** The job the current `error` ended, so Studio attributes it (Director analysis versus generation) (M10 follow-up). */
  failed: WorkbenchView["failed"] = null;
  notices: string[] = [];
  #controller?: AbortController;
  #changed: () => void;
  #clean: (text: string) => string;
  #serial: Promise<unknown> = Promise.resolve();
  progressive: ProgressiveView = { context: randomUUID(), method: "sentence", active: false, outcome: "idle", total: 0,
    generated: 0, generating: 0, failed: 0, reused: 0, error: null, units: [] };
  #stream?: ScriptStream;
  #generation = 0;
  #audioDir?: string;
  #audioBytes = 0;
  #files = new Map<number, { path: string; mimeType: string }>();
  constructor(vox: VoxSpindle, changed: () => void, clean: (text: string) => string) {
    this.vox = vox; this.#changed = changed; this.#clean = clean;
    this.workspace = vox.workspaces.transient();
    this.script = vox.scripts.create({ text: "", name: "Untitled Script" });
    this.baseline = JSON.stringify(this.script);
  }
  get dirty() { return JSON.stringify(this.script) !== this.baseline; }
  idle() { if (this.job) throw new FrameworkError("CONFLICT", "studio.workbench", "Wait for the current operation or cancel it first."); }
  check(opening: string, digest: string) {
    if (opening !== this.opening || digest !== this.script.source.sha256) throw new FrameworkError("CONFLICT", "studio.workbench", "The Script changed. Select the text again.");
  }
  mutate(next: Script) {
    this.idle();
    const speech = (value: Script) => JSON.stringify([value.source.sha256, value.narrator, value.ranges, value.omissions, value.pauses, value.pacing]);
    if (speech(next) !== speech(this.script)) this.resetProgressive();
    this.undo.push(this.script); if (this.undo.length > 100) this.undo.shift(); this.redo = [];
    if (next.source.sha256 !== this.script.source.sha256) { this.plan = undefined; this.proposal = null; }
    this.script = next; this.run = undefined; this.error = null; this.failed = null;
    this.#changed();
  }
  useConfiguration(configuration: ProjectConfiguration) {
    this.cancel(true); this.resetProgressive(); this.workspace.useConfiguration(configuration); this.run = undefined; this.plan = undefined; this.proposal = null;
    this.opening = randomUUID(); this.#changed();
  }
  async refresh() {
    this.context = await this.workspace.context.get();
    this.scripts = this.workspace.transient ? [] : await this.workspace.scripts.list();
    this.runs = this.workspace.transient ? [] : await this.workspace.runs.list();
    this.cache = await this.workspace.cache.stats();
    this.#changed();
  }
  async replaceWorkspace(workspace: Workspace, script?: Script) {
    this.cancel(true); this.resetProgressive(); const previous = this.workspace;
    this.workspace = workspace; this.opening = randomUUID();
    this.script = script ?? this.vox.scripts.create({ text: "", name: "Untitled Script" });
    this.baseline = JSON.stringify(this.script); this.draftDirty = false; this.undo = []; this.redo = []; this.run = undefined; this.plan = undefined; this.proposal = null;
    if (previous !== workspace) await previous.close();
    await this.refresh();
  }
  async save() {
    this.idle(); this.script = await this.workspace.scripts.save(this.script);
    this.baseline = JSON.stringify(this.script);
    if (this.run && !this.run.saved) this.run = await this.workspace.director.save(this.run);
    await this.refresh();
  }
  async firstSave(destination: Workspace, decisions: Parameters<Workspace["import"]>[1]) {
    this.idle(); const source = this.workspace;
    const result = await destination.import(source, { ...decisions, scripts: [this.script] });
    const saved = result.scripts[0];
    if (!saved) throw new FrameworkError("CONFLICT", "studio.scriptSave", "The Script was skipped. Your draft is still open.");
    // Keep source and preview alive until both operations have succeeded, including on audio-storage failure.
    const preview = this.run ? structuredClone(this.run) : undefined;
    if (preview?.plan.script) preview.plan.script.id = saved.id;
    const run = preview ? await destination.runs.import(source, preview) : undefined;
    await this.replaceWorkspace(destination, saved); this.run = run; this.#changed();
  }
  cancel(invalidate = false) {
    this.#controller?.abort();
    if (invalidate) { this.#controller = undefined; this.job = null; }
    else if (this.job) this.job = { ...this.job, stage: "Cancelling…" };
  }
  stopProgressive() {
    this.#generation++;
    this.#stream?.cancel(); this.#stream = undefined;
    this.progressive = { ...this.progressive, active: false, generating: 0,
      outcome: this.progressive.outcome === "running" ? "stopped" : this.progressive.outcome };
    this.#changed();
  }
  resetProgressive(method = this.progressive.method) {
    this.stopProgressive();
    const directory = this.#audioDir;
    this.#audioDir = undefined; this.#audioBytes = 0; this.#files.clear();
    if (directory) void rm(directory, { recursive: true, force: true }).catch(() => {});
    this.progressive = { context: randomUUID(), method, active: false, outcome: "idle", total: 0,
      generated: 0, generating: 0, failed: 0, reused: 0, error: null, units: [] };
    this.#changed();
  }
  async dispose() {
    this.stopProgressive();
    const directory = this.#audioDir; this.#audioDir = undefined; this.#files.clear();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
  async unitAudio(context: string, unit: number) {
    if (context !== this.progressive.context) throw new FrameworkError("CONFLICT", "studio.playback", "The Script audio changed.");
    const file = this.#files.get(unit);
    if (!file) throw new FrameworkError("VALIDATION", "studio.playback", "This audio is not available.");
    return { mimeType: file.mimeType, bytes: await readFile(file.path) };
  }
  async beginProgressive() {
    if (this.progressive.active) return;
    if (this.job) this.idle();
    if (!this.workspace.configuration) throw new FrameworkError("VALIDATION", "studio.workbench", "Choose a Configuration with a Voice Preset to generate speech.");
    const method = this.progressive.method;
    if (method === "run") throw new FrameworkError("VALIDATION", "studio.workbench", "Complete run generates through Generate, not a progressive stream.");
    const context = this.progressive.context, generation = ++this.#generation;
    if (!this.#audioDir) { await removeStalePlayback(); this.#audioDir = await mkdtemp(join(tmpdir(), `voxspindle-playback-${process.pid}-`)); }
    if (context !== this.progressive.context || generation !== this.#generation) return;
    const stream = this.workspace.scripts.stream(this.script, { segmentation: method, order: "completion",
      concurrency: 2, buffer: 2, onProgress: (progress) => {
        if (context !== this.progressive.context || generation !== this.#generation) return;
        const states = this.#stream?.snapshot().units;
        this.progressive = { ...this.progressive, generated: Math.max(progress.completed, this.progressive.units.filter((unit) => unit.ready).length), generating: progress.units.active,
          failed: progress.failed, reused: progress.units.cached, units: this.progressive.units.map((unit) => {
            const status = states?.[unit.unit];
            return { ...unit, state: status?.state ?? unit.state, error: status?.error ? this.#clean(status.error.message) : unit.error };
          }) }; this.#changed();
      } });
    this.#stream = stream;
    this.progressive = { ...this.progressive, active: true, outcome: "running", reused: 0, error: null }; this.#changed();
    void (async () => {
      try {
        const manifest = await stream.manifest;
        if (context !== this.progressive.context || generation !== this.#generation) return;
        const units = manifest.units.map((item) => {
          const previous = this.progressive.units[item.unit];
          return { unit: item.unit, key: item.key, state: stream.snapshot().units[item.unit]?.state ?? "waiting" as const,
            ready: previous?.key === item.key && previous.ready === true,
            duration: previous?.key === item.key ? previous.duration : 0, pauseMs: item.pause.ms, source: item.sourceRange ?? null,
            text: item.text, characterId: item.characterId ?? null, error: null,
            target: item.settings.presetId ? { presetId: item.settings.presetId } : item.settings.voiceId ? { voiceId: item.settings.voiceId } : null };
        });
        if (this.progressive.units.some((item, i) => item.ready && item.key !== units[i]?.key)) this.resetProgressive();
        if (context !== this.progressive.context || generation !== this.#generation) return;
        this.progressive = { ...this.progressive, total: units.length, units }; this.#changed();
        for await (const item of stream) {
          if (context !== this.progressive.context || generation !== this.#generation) break;
          if (item.status !== "completed" || !item.bytes || item.durationSeconds === undefined) {
            if (item.status === "failed") {
              const reason = this.#clean(item.error?.message ?? "Audio generation failed.");
              this.progressive = { ...this.progressive, error: reason,
                units: this.progressive.units.map((unit) => unit.unit === item.unit ? { ...unit, state: "failed", error: reason } : unit) };
            }
            this.#changed(); continue;
          }
          const previous = this.progressive.units[item.unit];
          if (!previous || previous.key !== item.key) continue;
          if (!previous.ready) {
            if (this.#audioBytes + item.bytes.byteLength > 512 * 1024 * 1024) throw new FrameworkError("IO", "studio.playback", "Temporary playback audio reached the 512 MiB limit.");
            const path = join(this.#audioDir!, String(item.unit));
            await writeFile(path, item.bytes, { flag: "w", mode: 0o600 });
            if (context !== this.progressive.context || generation !== this.#generation) break;
            this.#files.set(item.unit, { path, mimeType: item.mimeType ?? "audio/wav" });
            this.#audioBytes += item.bytes.byteLength;
          }
          const units = this.progressive.units.map((unit, index) => index === item.unit
            ? { ...unit, ready: true, duration: item.durationSeconds! } : unit);
          this.progressive = { ...this.progressive, units, generated: Math.max(this.progressive.generated, units.filter((unit) => unit.ready).length) }; this.#changed();
        }
        const summary = await stream.done;
        if (context !== this.progressive.context || generation !== this.#generation) return;
        this.progressive = { ...this.progressive, active: false, generating: 0, reused: summary.units.cached,
          outcome: summary.status === "completed" ? "completed" : "failed",
          error: this.progressive.error ?? (summary.status === "completed" ? null : this.#clean(summary.error?.message ?? "Some audio could not be generated.")) };
      } catch (cause) {
        if (context !== this.progressive.context || generation !== this.#generation) return;
        stream.cancel();
        this.progressive = { ...this.progressive, active: false, generating: 0, outcome: "failed",
          error: this.#clean(cause instanceof Error ? cause.message : "Audio generation failed.") };
      } finally { if (this.#stream === stream) this.#stream = undefined; this.#changed(); }
    })();
  }
  start(kind: "analyse" | "generate" | "regenerate", work: (signal: AbortSignal, progress: (event: DirectorProgress) => void, owned: () => boolean) => Promise<void>) {
    this.idle(); const controller = new AbortController(); this.#controller = controller;
    const opening = this.opening;
    this.job = { kind, stage: kind, completed: 0, total: 0 }; this.error = null; this.failed = null;
    const current = () => this.#controller === controller && this.opening === opening && !controller.signal.aborted;
    const progress = (event: DirectorProgress) => {
      if (current()) { this.job = { kind, stage: event.stage, completed: event.completed, total: event.total }; this.#changed(); }
    };
    // Work callbacks also test the signal before publishing their results.
    void work(controller.signal, progress, () => this.#controller === controller && this.opening === opening).catch((cause) => {
      if (current()) { this.error = this.#clean(cause instanceof Error ? cause.message : "Operation failed."); this.failed = kind; }
    }).finally(() => {
      if (this.#controller === controller) { this.#controller = undefined; this.job = null; this.#changed(); }
    }); this.#changed();
  }
  enqueue(action: WorkbenchAction, data: Record<string, any>, opening: string, digest: string) {
    const result = this.#serial.then(() => { this.check(opening, digest); return this.action(action, data); });
    this.#serial = result.catch(() => {}); return result;
  }
  async action(action: WorkbenchAction, data: Record<string, any>) {
    const vox = this.vox; const script = this.script; const workspace = this.workspace;
    if (action === "cancel") { this.cancel(); this.#changed(); return; }
    if (action === "streamStop") { this.stopProgressive(); return; }
    if (action === "method") {
      if (data.method === this.progressive.method) return;
      // The new method replaces the Script generation context: an obsolete complete run is cancelled and its late result rejected.
      if (this.job && this.job.kind !== "analyse") this.cancel(true);
      this.resetProgressive(data.method); return;
    }
    if (action === "stream") { await this.beginProgressive(); return; }
    this.idle();
    switch (action) {
      case "text": {
        const text = data.text as string; const old = script.source.text;
        let start = 0; while (start < old.length && start < text.length && old[start] === text[start]) start++;
        // Never split an emoji when the common prefix/suffix ends between surrogate halves.
        if (start && /[\uD800-\uDBFF]/.test(old[start - 1]!)) start--;
        let end = old.length, nextEnd = text.length;
        while (end > start && nextEnd > start && old[end - 1] === text[nextEnd - 1]) { end--; nextEnd--; }
        if (end < old.length && /[\uDC00-\uDFFF]/.test(old[end]!)) { end++; nextEnd++; }
        const result = vox.scripts.edit(script, { start, end, text: text.slice(start, nextEnd) });
        this.mutate(result.script); this.notices = result.changes.map((change) => `${change.kind} ${change.action}`); break;
      }
      case "update": this.mutate(vox.scripts.update(script, data)); break;
      case "assign": this.mutate(vox.scripts.assign(script, data.range, data.assignment).script); break;
      case "clear": case "omit": case "restore": this.mutate(vox.scripts[action](script, data.range).script); break;
      case "pause": this.mutate(vox.scripts.pause(script, data.at, data.ms)); break;
      case "undo": case "redo": {
        const from = action === "undo" ? this.undo : this.redo, to = action === "undo" ? this.redo : this.undo;
        const next = from.pop(); if (next) { this.resetProgressive(); to.push(script); this.script = { ...next, revision: script.revision }; this.run = undefined; this.plan = undefined; this.proposal = null; } break;
      }
      case "new": this.resetProgressive(); this.script = vox.scripts.create({ text: "", name: "Untitled Script", ...(script.narrator && { narrator: script.narrator }) });
        this.baseline = JSON.stringify(this.script); this.opening = randomUUID(); this.undo = []; this.redo = []; this.run = undefined; this.plan = undefined; this.proposal = null; break;
      case "open": this.resetProgressive(); this.script = await workspace.scripts.get(data.id); this.baseline = JSON.stringify(this.script);
        this.opening = randomUUID(); this.undo = []; this.redo = []; this.run = undefined; this.plan = undefined; this.proposal = null; break;
      case "openRun": this.run = await workspace.runs.get(data.id); this.error = null; this.failed = null; break;
      case "deleteRun": await workspace.runs.delete(data.id); if (this.run?.id === data.id) this.run = undefined; await this.refresh(); break;
      case "delete": await workspace.scripts.delete(data.id); if (data.id === script.id) await this.action("new", {}); await this.refresh(); break;
      case "dismiss": this.plan = undefined; this.proposal = null; this.notices = []; break;
      case "generate": case "regenerate": {
        if (this.plan && vox.scripts.arrange(script, this.plan).skipped.length) throw new FrameworkError("VALIDATION", "studio.workbench", "Resolve and apply the Director's Characters, or explicitly dismiss its unapplied proposals before generating.");
        if (!workspace.configuration) throw new FrameworkError("VALIDATION", "studio.workbench", "Choose a Configuration with a Voice Preset to generate speech.");
        const previous = this.run;
        if (data.range && previous && previous.plan.source.sha256 !== script.source.sha256) throw new FrameworkError("VALIDATION", "studio.workbench", "This saved run used another source. Generate this Script before selecting a range to regenerate.");
        this.start(action, async (signal, onProgress, owned) => {
          const run = action === "regenerate" && previous
            ? await workspace.director.regenerate(previous, { ...(data.range ? { range: data.range } : { segments: previous.segments.map((item) => item.id) }), signal, onProgress })
            // Retry (M10): an incomplete run that still matches the current arrangement resumes only its unfinished parts.
            // Otherwise a new run executes; the speech cache still reuses every compatible finished part.
            : previous && !previous.output && this.#matches(previous) ? await workspace.director.execute({ run: previous, ...(data.range && { range: data.range }), signal, onProgress })
            : await workspace.scripts.execute(script, { ...(data.range && { range: data.range }), signal, onProgress });
          if (owned()) this.run = run;
        }); break;
      }
      case "analyse": {
        this.resetProgressive();
        this.start("analyse", async (signal, onProgress) => {
          const plan = await workspace.director.plan({ text: script.source.text, omissions: data.omissions === true, proposeContext: true, signal, onProgress });
          if (signal.aborted) return;
          this.plan = plan; this.proposal = plan.contextProposals ?? null;
          const arranged = vox.scripts.arrange(script, plan, { replaceManual: data.replaceManual === true });
          this.undo.push(script); this.redo = []; this.script = arranged.script; this.run = undefined;
          this.notices = arranged.skipped.map((item) => item.reason);
        }); break;
      }
      case "apply": {
        this.resetProgressive();
        if (!this.plan) break;
        const result = await workspace.director.apply(this.plan, { characters: data.characters, assignVoices: true });
        this.plan = result.plan;
        const arranged = vox.scripts.arrange(script, result.plan);
        this.undo.push(script); this.redo = []; this.script = arranged.script; this.run = undefined;
        this.notices = arranged.skipped.map((item) => item.reason); await this.refresh(); break;
      }
      case "cast": this.resetProgressive(); await workspace.characters.update(data.id, { voice: data.target }); this.run = undefined; await this.refresh(); break;
      case "resolve": {
        if (!this.plan) break;
        this.plan = workspace.director.revise(this.plan, { characters: [{ ref: data.ref, ...(data.characterId ? { characterId: data.characterId } : {}), ...(data.target ? { voice: data.target } : {}) }] }); break;
      }
      case "context": if (data.clear) await workspace.context.clear(); else await workspace.context.update(data.content); await this.refresh(); break;
      case "proposal": if (data.accept && this.proposal) await workspace.context.update(data.content); this.proposal = null; await this.refresh(); break;
    }
    this.#changed();
  }
  async audio(segmentId: string | null = null) {
    const part = segmentId ? this.run?.segments.find((item) => item.id === segmentId)?.audio : this.run?.output;
    if (!part) throw new FrameworkError("VALIDATION", "studio.workbench", "Generate assembled speech first.");
    if (part.bytes) return part;
    return this.workspace.runs.audio(this.run!.id, segmentId ?? undefined);
  }
  /** Whether a run executed exactly what the current Script would speak now (source, arrangement, pacing, voice settings). */
  #matches(run: DirectorRun): boolean {
    if (run.plan.source.sha256 !== this.script.source.sha256 || (run.plan.script && run.plan.script.id !== this.script.id)) return false;
    try {
      const current = this.workspace.scripts.plan(this.script);
      const audible = (plan: SpeechPlan) => JSON.stringify({ narration: plan.narration, pacing: plan.pacing,
        segments: plan.segments.map(({ start, end, text, character, target, delivery, omitted, pauseBeforeMs, settings }) =>
          ({ start, end, text, character, target, delivery, omitted, pauseBeforeMs, settings })) });
      return this.workspace.director.validate(run.plan).ready && audible(current) === audible(run.plan);
    } catch { return false; }
  }
  /**
   * Whether text would be spoken by the default narration target and the Script has none: the SDK's own readiness check
   * (no network), evaluated only while no narrator is chosen. Analysis never needs it; generation does.
   */
  #narratorNeeded(): boolean {
    if (this.script.narrator || !this.workspace.configuration) return false;
    try { return this.workspace.scripts.check(this.script).issues.some((issue) => issue.code === "speaker.unresolved"); } catch { return false; }
  }
  view(): WorkbenchView {
    const run = this.run;
    const matchesScript = !!run && this.#matches(run);
    return { opening: this.opening, script: this.script, dirty: this.dirty, undo: this.undo.length > 0, redo: this.redo.length > 0,
      workspace: this.workspace.transient ? null : { id: this.workspace.id, name: this.workspace.metadata.name }, scripts: this.scripts, runs: this.runs,
      sentences: this.vox.scripts.sentences(this.script.source.text), context: this.context?.content ?? "", proposal: this.proposal,
      characters: this.workspace.characters.list().map((item) => ({ id: item.id, name: item.name, voice: item.voice ?? null })),
      pendingRanges: this.plan?.segments.filter((item) => item.character && item.character !== this.plan!.narrator && this.plan!.characters.some((person) => person.ref === item.character && person.status !== "existing")).map((item) => ({ start: item.start, end: item.end })) ?? [],
      plan: this.plan ? { issues: this.plan.issues.map((issue) => this.#clean(issue.message)), modules: this.plan.modules.map((item) => ({ slot: item.slot, implementation: item.implementation, calls: item.calls, elapsedMs: item.elapsedMs, diagnostics: item.diagnostics.map(this.#clean) })), characters: this.plan.characters.filter((item) => item.ref !== this.plan!.narrator).map((item) => ({ proposal: item.proposal ? [this.#clean(JSON.stringify(item.proposal))] : [], ref: item.ref, name: item.name, status: item.status, characterId: item.characterId ?? null, actor: item.voice ? {
        presetId: item.voice.assignment.type === "preset" ? item.voice.assignment.presetId : null,
        name: item.voice.assignment.type === "preset"
          ? this.workspace.configuration?.presets.get(item.voice.assignment.presetId)?.name ?? item.voice.assignment.presetId
          : this.workspace.configuration?.voices.get(item.voice.assignment.voiceId)?.name ?? item.voice.assignment.voiceId,
      } : null, issues: item.issues.map((issue) => this.#clean(issue.message)) })) } : null,
      job: this.job, error: this.error, failed: this.failed, notices: this.notices, progressive: this.progressive, narratorNeeded: this.#narratorNeeded(),
      run: run ? { matchesScript, id: run.id, name: run.name, updatedAt: run.updatedAt, status: run.status, saved: run.saved, output: !!run.output, duration: run.output?.durationSeconds ?? 0,
        parts: run.segments.filter((item) => item.audio).map((item) => ({ id: item.id, text: run.plan.segments.find((segment) => segment.id === item.id)?.text ?? "" })),
        completed: run.segments.filter((item) => item.status === "completed").length, total: run.segments.length,
        failed: run.segments.flatMap((item) => {
          if (item.status !== "failed" && item.status !== "cancelled") return [];
          const segment = run.plan.segments.find((entry) => entry.id === item.id);
          return [{ id: item.id, status: item.status, text: segment?.text.slice(0, 160) ?? "", start: segment?.start ?? 0, end: segment?.end ?? 0,
            message: item.error ? this.#clean(item.error.message) : null }];
        }) } : null };
  }
}

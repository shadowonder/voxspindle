// Scripts and the script runtime, through the packaged Library's public entry only.
//
//   1. Immediate single-voice speech without a persisted Workspace (a transient runtime; nothing is written).
//   2. A manual multi-actor Script without AI: Characters on arbitrary ranges, a reversible omission, an explicit pause,
//      a text edit, execution and regeneration of one range.
//   3. AI-assisted: Directing Instructions in the configuration, Director Context and persistent Casting in a Workspace;
//      the Director plans the Script's text once, its plan is applied and arranged into the Script, and the Script is
//      executed without any further LLM request.
//   4. Persistence: the transient draft is saved into the Workspace with explicit conflict decisions; the Workspace and
//      configuration are reopened, several Scripts are listed, and Script documents stay apart from their runs.
//
//   (no variables)                 offline: in-process TTS and a scripted LLM (deterministic)
//   VOXSPINDLE_CONSUMER_SCRIPTS=1  live TTS: the Qwen3-TTS server (VOXSPINDLE_CONSUMER_QWEN, default http://127.0.0.1:8000/v1);
//                                  live LLM when reachable (VOXSPINDLE_CONSUMER_LLM, default http://127.0.0.1:11434/v1,
//                                  model VOXSPINDLE_CONSUMER_LLM_MODEL, default qwen3:8b), else the scripted LLM, and it says so
//   VOXSPINDLE_EXAMPLE_OUTPUT      folder for the configuration, workspace and audio (default: a temporary folder)
//
// The checks establish structure, routing, persistence and valid audio, never voice quality. A failed check ends the
// process with status 1; nothing is reported as passed that did not run.
import { createVoxSpindle, type ImportRequest, type LlmProvider, type ProviderRegistration, type Script, type TtsProvider } from "@voxspindle/library";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const live = process.env.VOXSPINDLE_CONSUMER_SCRIPTS === "1";
const qwenEndpoint = process.env.VOXSPINDLE_CONSUMER_QWEN ?? "http://127.0.0.1:8000/v1";
const llmEndpoint = process.env.VOXSPINDLE_CONSUMER_LLM ?? "http://127.0.0.1:11434/v1";
const llmModel = process.env.VOXSPINDLE_CONSUMER_LLM_MODEL ?? "qwen3:8b";
const output = process.env.VOXSPINDLE_EXAMPLE_OUTPUT ?? await mkdtemp(join(tmpdir(), "voxspindle-scripts-"));
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const started = Date.now();
const log = (text: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(6)} s] ${text}`);
const between = (text: string, start: string, end?: string) => {
  const from = text.indexOf(start);
  if (from < 0) return "";
  const rest = text.slice(from + start.length);
  const to = end ? rest.indexOf(end) : -1;
  return (to < 0 ? rest : rest.slice(0, to)).trim();
};
const rangeOf = (text: string, part: string) => {
  const start = text.indexOf(part);
  assert.ok(start >= 0, `"${part}" is in the text`);
  return { start, end: start + part.length };
};

// ---------------------------------------------------------------------------------------------------------------
// Offline stand-ins, registered through the public extension mechanism: a TTS that returns a short tone per request
// and a scripted LLM that reads the built-in prompts. Both count their calls.
// ---------------------------------------------------------------------------------------------------------------
const calls = { tts: 0, llm: 0 };
function tone(text: string, rate = 24_000): Uint8Array {
  const frames = Math.round(rate * Math.min(2, 0.2 + [...text].length / 30));
  const bytes = new Uint8Array(44 + frames * 2), view = new DataView(bytes.buffer);
  const tag = (at: number, value: string) => [...value].forEach((char, index) => { bytes[at + index] = char.charCodeAt(0); });
  tag(0, "RIFF"); view.setUint32(4, 36 + frames * 2, true); tag(8, "WAVE"); tag(12, "fmt "); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, frames * 2, true);
  for (let index = 0; index < frames; index++) view.setInt16(44 + index * 2, Math.round(Math.sin(2 * Math.PI * 220 * index / rate) * 4000), true);
  return bytes;
}
const offlineTts: ProviderRegistration<TtsProvider> = { implementationId: "offline-tts", version: "1", label: "Offline TTS", validateConfig() {},
  modelCapabilities: (_config, model) => ({ model, sources: ["configured"], voiceSources: { native: "supported", reference: "unsupported" },
    instructions: "supported", languages: ["Chinese", "English"], speakerLanguages: "all", parameters: ["language"] }),
  async create({ instanceId }) {
    return { id: instanceId, capabilities: { operations: ["synthesize"], abort: "none" }, async test() { return { available: true, diagnostics: [] }; },
      async close() {}, async synthesize(request) { calls.tts++; return { bytes: tone(request.text), format: "wav", mimeType: "audio/wav" }; } };
  } };
// Speakers by quotation, attributions to leave out when omissions are allowed, and a context proposal.
const speakers: [RegExp, string][] = [[/哥，你真的/, "小雨"], [/放心/, "李凡"], [/路上小心/, "小雨"]];
function scriptedAnswer(prompt: string): string {
  if (prompt.includes("Units to label:")) {
    const omit = prompt.includes("\"omit\": true");
    const units = between(prompt, "Units to label:\n").split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)] as const);
    return JSON.stringify({ units: units.map(([id, text]) => /^\s*[“"]/.test(text)
      ? { id, kind: "dialogue", speaker: speakers.find(([pattern]) => pattern.test(text))?.[1] ?? null }
      : { id, kind: "narration", speaker: null, ...(omit && /^(小雨问|李凡笑着说)。$/.test(text) && { omit: true }) }) });
  }
  if (prompt.includes("Speakers to identify")) {
    const mentions = between(prompt, "Speakers to identify, as the text refers to them:\n", "\n\nText:").split("\n").filter(Boolean);
    return JSON.stringify({ characters: mentions.map((mention) => mention === "李凡" ? { mentions: [mention], existingId: "li-fan", name: "李凡" }
      : { mentions: [mention], existingId: null, name: mention, description: "李凡的妹妹", attributes: { gender: "female" } }),
    ...(prompt.includes("\"context\" field") && { context: "小雨是李凡的妹妹，两人在小镇车站告别。" }) });
  }
  if (prompt.includes("Lines (with context):")) {
    const lines = between(prompt, "Lines (with context):\n", "\n\nFor every line").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: string; text: string });
    return JSON.stringify({ directions: lines.map((line) => /路上小心/.test(line.text) ? { id: line.id, emotion: "tender", intensity: "low",
      instruction: "低声、关切地说。" } : { id: line.id }) });
  }
  return "{}";
}
const offlineLlm: ProviderRegistration<LlmProvider> = { implementationId: "offline-llm", version: "1", label: "Scripted LLM", validateConfig() {},
  async create({ instanceId }) {
    return { id: instanceId, capabilities: { operations: ["complete"], abort: "none" }, async test() { return { available: true, diagnostics: [] }; },
      async close() {}, async analyze() { return {}; },
      async complete(request) { calls.llm++; return { text: scriptedAnswer(request.messages.at(-1)!.content), model: request.model, finishReason: "stop" }; } };
  } };

const vox = await createVoxSpindle({ implementations: { tts: [offlineTts], llm: [offlineLlm] } });
try {
  const liveLlm = live && (await vox.services.detect({ endpoint: llmEndpoint, kind: "llm" })).reachable;
  if (live) {
    if (!(await vox.services.detect({ endpoint: qwenEndpoint })).reachable) {
      console.log(`SKIPPED: Qwen3-TTS is unreachable at ${qwenEndpoint}; the live Script example was not run`);
      process.exit(2);
    }
    log(liveLlm ? `Live: Qwen3-TTS at ${qwenEndpoint}, LLM ${llmModel} at ${llmEndpoint}`
      : `Live: Qwen3-TTS at ${qwenEndpoint}; LLM unreachable at ${llmEndpoint}, so part 3 uses the scripted LLM (live analysis NOT verified)`);
  } else log("Offline: in-process TTS and scripted LLM");

  // A configuration: voices only. Director is added in part 3.
  const config = vox.configurations.create({ name: "Scripts" });
  if (live) config.services.create({ id: "tts", name: "Qwen3-TTS", kind: "tts", implementation: "qwen-mlx", endpoint: qwenEndpoint,
    model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", timeoutMs: 900_000 });
  else config.services.create({ id: "tts", name: "Offline TTS", kind: "tts", implementation: "offline-tts", model: "offline" });
  config.attributes.create({ id: "gender", name: "Gender", type: "select", options: ["male", "female"], voiceAttribute: "gender" });
  for (const [id, speaker, gender] of [["ryan", "Ryan", "male"], ["vivian", "Vivian", "female"], ["serena", "Serena", "female"]] as const) {
    config.voices.create({ id, name: speaker, serviceId: "tts", source: { type: "native", speaker }, attributes: { gender } });
  }
  config.presets.create({ id: "narration", name: "Narration", voiceId: "serena", parameters: { language: "Chinese" } });

  // -------------------------------------------------------------------------------------------------------------
  // 1. Immediate single-voice speech: a transient runtime, one Script with a default narration preset.
  // -------------------------------------------------------------------------------------------------------------
  const draft = vox.workspaces.transient({ configuration: config, name: "Draft" });
  assert.equal(draft.transient, true);
  const note = vox.scripts.create({ name: "Note", text: "今天下午三点开会。Please bring the quarterly report.", narrator: { presetId: "narration" } });
  const quick = await draft.scripts.execute(note);
  assert.equal(quick.status, "completed");
  assert.ok(quick.output?.bytes?.length);
  await vox.audio.save({ bytes: quick.output!.bytes! }, join(output, "1-immediate.wav"));
  assert.deepEqual(await readdir(output), ["1-immediate.wav"], "the transient runtime wrote nothing");
  log(`1. Immediate speech: ${quick.segments.length} segment, ${quick.output!.durationSeconds?.toFixed(2)} s, nothing persisted`);

  // -------------------------------------------------------------------------------------------------------------
  // 2. A manual multi-actor Script without AI.
  // -------------------------------------------------------------------------------------------------------------
  await draft.characters.create({ id: "li-fan", name: "李凡", voice: { voiceId: "ryan" } });
  await draft.characters.create({ id: "xiao-yu", name: "小雨", voice: { voiceId: "vivian" } });
  const station = "清晨，车站很安静。\n“哥，你真的要走吗？”小雨问。\n“放心，我很快回来。”李凡笑着说。\n[作者注：本章完]";
  let manual: Script = vox.scripts.create({ name: "Station (manual)", text: station, narrator: { presetId: "narration" }, pacing: { paragraphMs: 600 } });
  manual = vox.scripts.assign(manual, rangeOf(station, "“哥，你真的要走吗？”"), { characterId: "xiao-yu" }).script;
  manual = vox.scripts.assign(manual, rangeOf(station, "“放心，我很快回来。”"), { characterId: "li-fan", delivery: { instructions: "轻松、温和地说。" } }).script;
  // Part of a line in another voice: any range, not only whole segments.
  manual = vox.scripts.assign(manual, rangeOf(station, "车站很安静"), { target: { voiceId: "vivian" } }).script;
  manual = vox.scripts.omit(manual, rangeOf(station, "[作者注：本章完]")).script;
  manual = vox.scripts.pause(manual, station.indexOf("“放心"), 1200);
  // An edit keeps every annotation in place (shifted or resized) and reports what it touched.
  const edit = vox.scripts.edit(manual, { ...rangeOf(station, "很快"), text: "过几天就" });
  manual = edit.script;
  assert.equal(manual.ranges.find((range) => range.characterId === "li-fan") && manual.source.text.slice(
    manual.ranges.find((range) => range.characterId === "li-fan")!.start, manual.ranges.find((range) => range.characterId === "li-fan")!.end), "“放心，我过几天就回来。”");
  assert.deepEqual(edit.changes.map((change) => change.action), ["resized"]);
  assert.equal(draft.scripts.check(manual).ready, true);
  const llmBefore = calls.llm;
  const manualRun = await draft.scripts.execute(manual);
  assert.equal(manualRun.status, "completed");
  assert.equal(manualRun.plan.segments.filter((segment) => segment.omitted).length, 1);
  assert.ok(manualRun.output!.parts.some((part) => part.pause?.rule === "override" && part.pause.ms === 1200));
  const retake = await draft.director.regenerate(manualRun, { range: rangeOf(manual.source.text, "放心") });
  assert.equal(retake.status, "completed");
  assert.equal(calls.llm, llmBefore, "no LLM request without Director");
  await vox.audio.save({ bytes: retake.output!.bytes! }, join(output, "2-manual.wav"));
  log(`2. Manual Script: ${manualRun.segments.length} spoken segments, voices ${[...new Set(manualRun.plan.segments.filter((s) => !s.omitted)
    .map((s) => s.settings?.voiceId ?? "?"))].join(", ")}, pauses ${manualRun.output!.parts.map((part) => part.pause ? `${part.pause.rule}:${part.pause.ms}` : "end").join(" ")}`);

  // -------------------------------------------------------------------------------------------------------------
  // 3. AI-assisted: Directing Instructions, Director Context and persistent Casting.
  // -------------------------------------------------------------------------------------------------------------
  if (liveLlm) config.services.create({ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: llmEndpoint, model: llmModel, timeoutMs: 600_000 });
  else config.services.create({ id: "llm", name: "Scripted LLM", kind: "llm", implementation: "offline-llm", model: "scripted" });
  config.director.update({ enabled: true, serviceId: "llm", settings: { reasoning: "none", maxTokens: 4096, temperature: 0.2 },
    instructions: "不要朗读“小雨问”“李凡笑着说”这类说话人提示语。" });
  config.modules.set("semanticSegmentation", { implementation: "llm-segmentation" });
  config.modules.set("characterAnalysis", { implementation: "llm-character-analysis" });
  config.modules.set("voiceSelection", { implementation: "attribute-matching" });
  config.modules.set("speechDirection", { implementation: "llm-speech-direction" });
  const configPath = join(output, "story.vox");
  await config.save(configPath);
  assert.equal((await vox.configurations.inspect(configPath)).schemaVersion, 4, "Directing Instructions need schema 4");

  const workspaceDir = join(output, "novel");
  await mkdir(workspaceDir);
  const ws = await vox.workspaces.create(workspaceDir, { configuration: config, name: "Novel" });
  await ws.characters.create({ id: "li-fan", name: "李凡", aliases: ["凡哥"], attributes: { gender: "male" }, voice: { voiceId: "ryan" } });
  await ws.context.update("李凡在城里工作，周末回小镇看望家人。");
  const chapterText = "清晨，车站很安静。\n“哥，你真的要走吗？”小雨问。\n“放心，我很快回来。”李凡笑着说。\n“路上小心。”";
  let chapter = vox.scripts.create({ name: "Chapter 1", text: chapterText, narrator: { presetId: "narration" } });
  const llmStart = calls.llm;
  const plan = await ws.director.plan({ text: chapter.source.text, omissions: true, proposeContext: true });
  const applied = await ws.director.apply(plan);
  const arranged = vox.scripts.arrange(chapter, applied.plan);
  chapter = await ws.scripts.save(arranged.script);
  const llmAfterPlan = calls.llm;
  log(`3. Director: ${plan.segments.length} segments (${plan.segments.filter((s) => s.omitted).length} omitted), created ${applied.created.join(", ") || "none"}, ` +
    `${chapter.ranges.length} ranges arranged, ${arranged.skipped.length} skipped, ${plan.contextProposals?.length ?? 0} context proposal(s)`);
  if (!liveLlm) {
    assert.deepEqual(chapter.omissions.map((item) => chapterText.slice(item.start, item.end)), ["小雨问。", "李凡笑着说。"]);
    assert.ok(chapter.ranges.some((range) => range.characterId === "li-fan" && range.origin === "director"));
    assert.ok(llmAfterPlan > llmStart);
  }
  // A proposal becomes part of the Director Context only by the consumer's explicit update.
  if (plan.contextProposals?.length) {
    const current = await ws.context.get();
    await ws.context.update(`${typeof current?.content === "string" ? current.content : ""}\n${plan.contextProposals.map((item) => item.text).join("\n")}`.trim());
  }
  const chapterRun = await ws.scripts.execute(chapter, { save: true });
  assert.equal(chapterRun.status, "completed");
  assert.equal(calls.llm, llmAfterPlan, "execution repeats no analysis");
  await vox.audio.save({ bytes: chapterRun.output!.bytes! }, join(output, "3-ai-assisted.wav"));

  // -------------------------------------------------------------------------------------------------------------
  // 4. Persistence: save the transient draft into the Workspace, then reopen everything.
  // -------------------------------------------------------------------------------------------------------------
  const { conflicts } = await ws.checkImport(draft, { scripts: [manual] });
  // The consumer decides every conflict: reuse the Workspace's existing Characters.
  const decisions: NonNullable<ImportRequest["decisions"]> = { characters: {} };
  for (const conflict of conflicts) {
    if (conflict.kind === "character") decisions.characters![conflict.id!] = { use: conflict.matches?.[0] ?? conflict.id! };
  }
  const saved = await ws.import(draft, { scripts: [manual], decisions });
  log(`4. First save: ${conflicts.length} conflict(s) decided, Characters ${JSON.stringify(saved.characters)}, ${saved.scripts.length} Script(s), context ${saved.context}`);
  const ttsBeforeTransfer = calls.tts;
  const transferred = await ws.runs.import(draft, retake);
  assert.equal(transferred.saved, true);
  assert.equal(calls.tts, ttsBeforeTransfer, "first save transfers audio without another TTS request");
  assert.deepEqual((await ws.runs.audio(transferred.id)).bytes, retake.output!.bytes!);
  await draft.close();
  await ws.close();

  const reopenedConfig = await vox.configurations.open(configPath);
  assert.equal(reopenedConfig.director.get().instructions, config.director.get().instructions);
  const reopened = await vox.workspaces.open(workspaceDir, { configuration: reopenedConfig });
  const scripts = await reopened.scripts.list();
  assert.deepEqual(scripts.map((item) => item.name).sort(), ["Chapter 1", "Station (manual)"]);
  assert.ok(reopened.characters.list().some((item) => item.id === "li-fan" && item.voice));
  const context = await reopened.context.get();
  assert.ok(context);
  const runs = await reopened.runs.list({ scriptId: chapter.id });
  assert.deepEqual(runs.map((item) => item.id), [chapterRun.id], "runs are records apart from the Script document");
  // Re-executing the reopened Script uses the persistent speech cache: no new TTS or LLM request.
  const ttsBefore = calls.tts, llmBeforeReplay = calls.llm;
  const replay = await reopened.scripts.execute(await reopened.scripts.get(chapter.id));
  assert.equal(replay.status, "completed");
  if (!live) assert.equal(calls.tts, ttsBefore, "served from the speech cache");
  assert.equal(calls.llm, llmBeforeReplay);
  assert.deepEqual((await reopened.runs.audio(transferred.id)).bytes, retake.output!.bytes!, "transferred preview reopens");
  const stationCopy = await reopened.scripts.get(saved.scripts[0]!.id);
  assert.equal(reopened.scripts.check(stationCopy).ready, true);
  log(`4. Reopened: ${scripts.length} Scripts, ${reopened.characters.list().length} Characters, ${runs.length} run of Chapter 1, context ${context.bytes} bytes`);
  await reopened.close();
  reopenedConfig.close();
  console.log(`Script example passed (${live ? "live TTS" : "offline"}${live && !liveLlm ? ", scripted LLM" : ""}); output in ${output}`);
} finally {
  await vox.close();
}

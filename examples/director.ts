// An independent TypeScript consumer of the packaged Library opens an existing configuration and
// workspace, lets the configured Director modules analyse a realistic multi-character text into a Speech Plan,
// inspects and corrects the plan, applies its proposals explicitly, generates and assembles speech through Qwen and
// Kokoro voices, reuses and invalidates the speech cache, regenerates a segment, persists runs, reopens everything
// and finally speaks a long text with one voice without Director.
//
//   (no variables)                  offline: in-process LLM and TTS implementations (deterministic, scripted)
//   VOXSPINDLE_CONSUMER_DIRECTOR=1  live: Ollama (qwen3:8b), the Qwen3-TTS MLX server and the MLX Audio server (Kokoro)
//   VOXSPINDLE_CONSUMER_LLM         default http://127.0.0.1:11434/v1
//   VOXSPINDLE_CONSUMER_LLM_MODEL   default qwen3:8b
//   VOXSPINDLE_CONSUMER_QWEN        default http://127.0.0.1:8000/v1
//   VOXSPINDLE_CONSUMER_MLX_AUDIO   default http://127.0.0.1:8001/v1
//   VOXSPINDLE_EXAMPLE_OUTPUT       folder for the configuration, workspaces, plans and audio (default: a temporary folder)
//
// Live: every required server must be reachable, otherwise the process stops with what it could not verify. A failed
// check ends the process with status 1. Nothing is reported as passed that did not run. No listening was done: the
// checks establish structure, routing and valid audio, never voice quality, emotion or pronunciation.
import { createVoxSpindle, FrameworkError, type DirectorRun, type LlmProvider, type ModelCapabilities, type PlanRevision,
  type ProjectConfiguration, type ProviderRegistration, type SpeechPlan, type TtsProvider, type VoxSpindle, type Workspace } from "@voxspindle/library";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const live = process.env.VOXSPINDLE_CONSUMER_DIRECTOR === "1";
const llmEndpoint = process.env.VOXSPINDLE_CONSUMER_LLM ?? "http://127.0.0.1:11434/v1";
const llmModel = process.env.VOXSPINDLE_CONSUMER_LLM_MODEL ?? "qwen3:8b";
const qwenEndpoint = process.env.VOXSPINDLE_CONSUMER_QWEN ?? "http://127.0.0.1:8000/v1";
const mlxEndpoint = process.env.VOXSPINDLE_CONSUMER_MLX_AUDIO ?? "http://127.0.0.1:8001/v1";
const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const kokoro = "mlx-community/Kokoro-82M-bf16";
const output = process.env.VOXSPINDLE_EXAMPLE_OUTPUT ?? await mkdtemp(join(tmpdir(), "voxspindle-director-"));
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const started = Date.now();
const log = (text: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(6)} s] ${text}`);
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const saveFile = async (name: string, bytes: Uint8Array | string) => { await writeFile(join(output, name), bytes); return join(output, name); };

// ---------------------------------------------------------------------------------------------------------------
// Offline stand-ins: a scripted LLM that reads the built-in prompts, and two TTS implementations with the
// capabilities of Qwen3-TTS (instructions, every speaker speaks every language) and Kokoro (no instructions, a
// speed parameter, each voice speaks its own language). The same Library code runs as with the real services.
// ---------------------------------------------------------------------------------------------------------------
const between = (text: string, start: string, end?: string) => {
  const from = text.indexOf(start);
  if (from < 0) return "";
  const rest = text.slice(from + start.length);
  const to = end ? rest.indexOf(end) : -1;
  return (to < 0 ? rest : rest.slice(0, to)).trim();
};
const jsonLines = (block: string): Record<string, any>[] => block && block !== "(none)" ? block.split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const speakers: [RegExp, string][] = [[/哥，你真的/, "小雨"], [/放心/, "凡哥"], [/年轻人/, "老陈"], [/路上小心/, "队长"], [/Let's meet/, "李凡"],
  [/Who wrote/, "Emma"], [/My sister|worries/, "Li Fan"], [/Sisters always/, "Emma"]];
const people: Record<string, Record<string, unknown>> = {
  小雨: { name: "小雨", existingId: "xiao-yu" }, 李凡: { name: "李凡", existingId: "li-fan" }, "Li Fan": { name: "Li Fan", existingId: "li-fan" },
  凡哥: { name: "凡哥" }, 队长: { name: "队长" },
  老陈: { name: "老陈", description: "小镇车站的站长，白发老人", attributes: { gender: "male", age: "elderly" } },
  Emma: { name: "Emma", description: "A traveller on the evening train", attributes: { gender: "female", age: "adult" } },
};
const directions: [RegExp, Record<string, string>][] = [[/快上车/, { emotion: "urgent", intensity: "high", pace: "fast", instruction: "大声而急切地喊。" }],
  [/路上小心/, { emotion: "tender", intensity: "low", instruction: "低声、关切地说。" }], [/^清晨/, { emotion: "calm", intensity: "low", pace: "slow" }],
  [/Sisters always/, { emotion: "amused", intensity: "medium", instruction: "Say it warmly, with a light laugh." }]];
function scriptedAnswer(prompt: string): string {
  if (prompt.includes("Units to label:")) {
    const units = between(prompt, "Units to label:\n").split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)] as const);
    return JSON.stringify({ units: units.map(([id, text]) => /^\s*["“「]/.test(text)
      ? { id, kind: "dialogue", speaker: speakers.find(([pattern]) => pattern.test(text))?.[1] ?? null } : { id, kind: "narration", speaker: null }) });
  }
  if (prompt.includes("Speakers to identify")) {
    const mentions = between(prompt, "Speakers to identify, as the text refers to them:\n", "\n\nText:").split("\n").filter(Boolean);
    return JSON.stringify({ characters: mentions.map((mention) => ({ mentions: [mention], existingId: null, aliases: [], attributes: {}, ...(people[mention] ?? { name: mention }) })) });
  }
  if (prompt.includes("You cast voices")) {
    const characters = jsonLines(between(prompt, "Characters:\n", "\n\nCandidates:"));
    const candidates = jsonLines(between(prompt, "Candidates:\n", "\n\nAnswer with"));
    return JSON.stringify({ selections: characters.map((character) => {
      const score = (candidate: Record<string, any>) => Object.entries(character.attributes as Record<string, unknown>)
        .filter(([key, value]) => candidate.voice?.[key] === value).length * 2 + (candidate.usedBy.length ? 0 : 1);
      const best = (character.eligible as string[]).map((id) => candidates.find((candidate) => candidate.id === id)!)
        .sort((a, b) => score(b) - score(a))[0];
      return { ref: character.ref, candidate: best?.id ?? null, reason: "scripted: matching attributes, unused first" };
    }) });
  }
  if (prompt.includes("Lines (with context):")) {
    return JSON.stringify({ directions: jsonLines(between(prompt, "Lines (with context):\n", "\n\nFor every line")).map((line) =>
      ({ id: line.id, ...(directions.find(([pattern]) => pattern.test(line.text))?.[1] ?? {}) })) });
  }
  return "{}";
}
const offlineLlm: ProviderRegistration<LlmProvider> = {
  implementationId: "offline-llm", version: "1", label: "Offline scripted LLM", validateConfig() {},
  async create({ instanceId }) {
    return { id: instanceId, capabilities: { operations: ["complete"], abort: "none" }, async test() { return { available: true, diagnostics: [] }; },
      async close() {}, async analyze() { return {}; },
      async complete(request) { return { text: scriptedAnswer(request.messages.at(-1)!.content), model: request.model, finishReason: "stop" }; } };
  },
};
const offlineRequests: { implementation: string; text: string; voice?: string; instructions?: string; settings: Record<string, unknown> }[] = [];
function tone(text: string, speaker: string, rate: number): Uint8Array {
  const frames = Math.round(rate * Math.min(3, 0.25 + [...text].length / 25));
  const bytes = new Uint8Array(44 + frames * 2), view = new DataView(bytes.buffer);
  const tag = (at: number, value: string) => [...value].forEach((char, index) => { bytes[at + index] = char.charCodeAt(0); });
  tag(0, "RIFF"); view.setUint32(4, 36 + frames * 2, true); tag(8, "WAVE"); tag(12, "fmt "); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, frames * 2, true);
  const pitch = 110 + (speaker.charCodeAt(0) % 24) * 12;
  for (let index = 0; index < frames; index++) view.setInt16(44 + index * 2, Math.round(Math.sin(2 * Math.PI * pitch * index / rate) * 5000), true);
  return bytes;
}
function offlineTts(id: string, rate: number, capabilities: Omit<ModelCapabilities, "model" | "sources">): ProviderRegistration<TtsProvider> {
  return { implementationId: id, version: "1", label: id, validateConfig() {},
    modelCapabilities: (_config, model) => ({ model, sources: ["configured"], ...capabilities }),
    async create({ instanceId }) {
      return { id: instanceId, capabilities: { operations: ["synthesize"], abort: "none" }, async test() { return { available: true, diagnostics: [] }; },
        async close() {}, async synthesize(request) {
          offlineRequests.push({ implementation: id, text: request.text, ...(request.voice && { voice: request.voice }),
            ...(request.instructions && { instructions: request.instructions }), settings: { ...request.settings } });
          return { bytes: tone(request.text, request.voice ?? "x", rate), format: "wav", mimeType: "audio/wav" };
        } };
    } };
}
const offline = {
  llm: [offlineLlm],
  tts: [offlineTts("offline-qwen", 24_000, { voiceSources: { native: "supported", reference: "unsupported" }, instructions: "supported",
    languages: ["Chinese", "English"], speakerLanguages: "all", parameters: ["language"] }),
  offlineTts("offline-kokoro", 22_050, { voiceSources: { native: "supported", reference: "unsupported" }, instructions: "unsupported",
    languages: ["Chinese", "English"], speakerLanguages: "own", parameters: ["language", "speed"] })],
};
const context = () => createVoxSpindle(live ? {} : { implementations: offline });

// ---------------------------------------------------------------------------------------------------------------
// Authored earlier (by Studio or another tool): the configuration and a workspace with established characters.
// ---------------------------------------------------------------------------------------------------------------
const configPath = join(output, "story.vox");
const workspaceDir = join(output, "novel");
{
  const author = await context();
  try {
    if (live) {
      const missing: string[] = [];
      for (const [name, endpoint] of [["Ollama LLM", llmEndpoint], ["Qwen3-TTS", qwenEndpoint], ["MLX Audio", mlxEndpoint]] as const) {
        if (!(await author.services.detect({ endpoint })).reachable) missing.push(`${name} (${endpoint})`);
      }
      if (missing.length) {
        console.log(`SKIPPED: unreachable ${missing.join(", ")}; the live Director example was not run`);
        process.exit(2);
      }
    }
    const config = author.configurations.create({ name: "Story", description: "Authored before the Director runtime" });
    config.attributes.create({ id: "gender", name: "Gender", type: "select", options: ["male", "female"], voiceAttribute: "gender" });
    config.attributes.create({ id: "age", name: "Age", type: "select", options: ["child", "young", "adult", "elderly"], voiceAttribute: "age" });
    if (live) {
      config.services.create({ id: "llm", name: "Ollama", kind: "llm", implementation: "openai-chat", endpoint: llmEndpoint, model: llmModel, timeoutMs: 600_000 });
      config.services.create({ id: "qwen", name: "Qwen3-TTS", kind: "tts", implementation: "qwen-mlx", endpoint: qwenEndpoint, model: customVoice, timeoutMs: 900_000 });
      config.services.create({ id: "kokoro", name: "Kokoro", kind: "tts", implementation: "mlx-audio", endpoint: mlxEndpoint, model: kokoro, timeoutMs: 600_000 });
    } else {
      config.services.create({ id: "llm", name: "Offline LLM", kind: "llm", implementation: "offline-llm", model: "scripted" });
      config.services.create({ id: "qwen", name: "Offline Qwen-like", kind: "tts", implementation: "offline-qwen", model: "qwen-like" });
      config.services.create({ id: "kokoro", name: "Offline Kokoro-like", kind: "tts", implementation: "offline-kokoro", model: "kokoro-like" });
    }
    for (const [id, speaker, gender, age] of [["ryan", "Ryan", "male", "young"], ["vivian", "Vivian", "female", "young"],
      ["uncle-fu", "Uncle_Fu", "male", "elderly"], ["serena", "Serena", "female", "adult"]] as const) {
      config.voices.create({ id, name: speaker, serviceId: "qwen", source: { type: "native", speaker }, attributes: { gender, age } });
    }
    config.voices.create({ id: "xiaoxiao", name: "Xiaoxiao", serviceId: "kokoro", source: { type: "native", speaker: "zf_xiaoxiao" }, attributes: { gender: "female", languages: "Chinese" } });
    config.voices.create({ id: "heart", name: "Heart", serviceId: "kokoro", source: { type: "native", speaker: "af_heart" }, attributes: { gender: "female", languages: "English" } });
    config.presets.create({ id: "vivian-zh", name: "Vivian Chinese", voiceId: "vivian", prompt: "语气温柔。", parameters: { language: "Chinese" } });
    config.presets.create({ id: "xiaoxiao-zh", name: "Xiaoxiao narration", voiceId: "xiaoxiao", parameters: { language: "Chinese" } });
    config.presets.create({ id: "heart-en", name: "Heart narration", voiceId: "heart", parameters: { language: "English" } });
    if (live) {
      // A reference voice for Qwen3-TTS Base, cloned from a CustomVoice sample whose transcript is its input text.
      const transcript = "今天的天气很好，我们一起去公园散步吧。路边的花都开了。";
      const sample = await config.speech.generate({ voiceId: "serena", text: transcript });
      const requirements = config.services.capabilities("qwen", { model: base }).referenceAudio;
      const prepared = await author.audio.prepare(sample.bytes, { ...(requirements && { requirements }), normalize: true });
      config.voices.create({ id: "storyteller", name: "Storyteller", serviceId: "qwen", model: base, source: { type: "reference", audio: prepared.bytes, transcript } });
    }
    config.director.update({ enabled: true, serviceId: "llm", settings: { reasoning: "none", maxTokens: 4096, temperature: 0.2 } });
    config.modules.set("semanticSegmentation", { implementation: "llm-segmentation" });
    config.modules.set("characterAnalysis", { implementation: "llm-character-analysis" });
    config.modules.set("voiceSelection", { implementation: "llm-voice-selection" });
    config.modules.set("speechDirection", { implementation: "llm-speech-direction" });
    config.modules.set("technicalSegmentation", { implementation: "sentence-chunking", parameters: { maxCharacters: 48 } });
    config.modules.set("audioProcessing", { implementation: "wav-concatenation", parameters: { silenceMs: 250, paragraphSilenceMs: 600 } });
    assert.deepEqual(config.validate().issues.filter((issue) => issue.severity === "error"), []);
    await config.save(configPath);
    const workspace = await author.workspaces.create(workspaceDir, { configuration: config, name: "Novel" });
    await workspace.characters.create({ id: "li-fan", name: "李凡", aliases: ["凡哥", "Li Fan"], attributes: { gender: "male", age: "young" }, voice: { voiceId: "ryan" } });
    await workspace.characters.create({ id: "xiao-yu", name: "小雨", description: "李凡的妹妹", attributes: { gender: "female", age: "young" }, voice: { presetId: "vivian-zh" } });
    await workspace.characters.create({ id: "narrator", name: "旁白", voice: { presetId: "xiaoxiao-zh" } });
    await workspace.characters.create({ id: "narrator-en", name: "English narrator", voice: { presetId: "heart-en" } });
    await workspace.characters.create({ id: "captain-wang", name: "王队长", aliases: ["队长"], attributes: { gender: "male", age: "adult" }, voice: { voiceId: "uncle-fu" } });
    await workspace.characters.create({ id: "captain-zhou", name: "周队长", aliases: ["队长"], attributes: { gender: "female", age: "adult" }, voice: { voiceId: "serena" } });
    await workspace.close();
  } finally { await author.close(); }
}
const configDigest = sha(await readFile(configPath));

// ---------------------------------------------------------------------------------------------------------------
// The texts
// ---------------------------------------------------------------------------------------------------------------
const chapterOne = [
  "清晨，雾气还没有散去，小镇的石板路上只有零星的脚步声。李凡背着旧书包，站在车站门口，望着远处慢慢驶来的公交车，心里既期待又有些不舍。",
  "“哥，你真的要走吗？”小雨拉住他的袖子。",
  "凡哥笑了笑：“放心，我每个月都会回来。”",
  "一位白发老人从车站里走出来，他叫老陈，是这里的站长。",
  "“年轻人，车要开了，快上车吧！”老陈大声喊道。",
  "队长从人群后面走过来，低声说：“路上小心。”",
  "李凡回头挥手：“Let's meet again next spring, OK?”",
].join("\n");
const chapterTwo = [
  "Later that evening, Li Fan sat by the train window and opened a letter from his sister.",
  "\"Who wrote to you?\" asked a woman across the aisle. Her name was Emma, and she was travelling to the coast.",
  "\"My sister,\" Li Fan said. \"She worries too much.\"",
  "Emma laughed. \"Sisters always do.\"",
].join("\n");
const longText = "远方的群山之中，沉睡着一位古老的神明。传说每过一百年，他会醒来一次，看看山下的人们过得怎么样。" +
  "那一年春天，雪化得特别早，河水涨得很高，村里的孩子们第一次在三月里看见了燕子。老人们说，这是神明要醒来的征兆。" +
  "于是家家户户都在门前挂起了红灯笼，等待着那个传说中的夜晚。";

/** Resolve what the plan cannot decide alone: ambiguous names, unknown speakers and characters without a voice. */
function resolve(workspace: Workspace, plan: SpeechPlan, label: string): SpeechPlan {
  const changes: Required<PlanRevision> = { characters: [], segments: [] };
  for (const character of plan.characters) {
    if (character.status === "ambiguous" && character.candidates?.length) {
      changes.characters.push({ ref: character.ref, characterId: character.candidates[0]! });
      log(`   ${label}: "${character.name}" is ambiguous (${character.candidates.join(", ")}) → chosen ${character.candidates[0]}`);
    }
  }
  for (const segment of plan.segments) {
    if (segment.issues.some((issue) => issue.code === "speaker.unresolved")) {
      changes.segments.push({ id: segment.id, character: plan.narrator });
      log(`   ${label}: ${segment.id} has no identified speaker → narrator`);
    } else if (segment.issues.some((issue) => issue.code === "voice.language") && segment.character !== plan.narrator) {
      // The model gave the line to a character whose voice cannot speak its language (a confirmed incompatibility).
      changes.segments.push({ id: segment.id, character: plan.narrator });
      log(`   ${label}: ${segment.id} ("${segment.text.slice(0, 32)}", ${segment.language}) cannot be spoken by its voice → narrator`);
    }
  }
  let next = changes.characters.length || changes.segments.length ? workspace.director.revise(plan, changes) : plan;
  const voiceless = next.characters.filter((character) => character.status !== "ambiguous" && !character.voice &&
    next.segments.some((segment) => segment.character === character.ref));
  if (voiceless.length) {
    next = workspace.director.revise(next, { characters: voiceless.map((character) => ({ ref: character.ref, voice: { voiceId: "serena" } })) });
    log(`   ${label}: no voice for ${voiceless.map((character) => character.name).join(", ")} → manual choice serena`);
  }
  return next;
}
const errors = (plan: SpeechPlan) => [...plan.issues, ...plan.characters.flatMap((item) => item.issues), ...plan.segments.flatMap((item) => item.issues)]
  .filter((issue) => issue.severity === "error");
const describe = (plan: SpeechPlan) => plan.segments.map((segment) => {
  const character = plan.characters.find((item) => item.ref === segment.character);
  return `   ${segment.id} ${segment.kind.padEnd(9)} ${segment.language} ${(character?.name ?? "?").padEnd(16)} ${(character?.voice?.voiceId ?? "-").padEnd(9)} ` +
    `${segment.delivery.instructions ? `[${segment.delivery.instructions}] ` : ""}${segment.delivery.parameters ? JSON.stringify(segment.delivery.parameters) + " " : ""}` +
    `${segment.unsupported.length ? `(unsupported: ${segment.unsupported.join(", ")}) ` : ""}${segment.text.slice(0, 40)}`;
}).join("\n");
const speechCount = (run: DirectorRun) => run.segments.reduce((sum, segment) => sum + segment.chunks.filter((chunk) => !chunk.cached).length, 0);
const chunkCount = (run: DirectorRun) => run.segments.reduce((sum, segment) => sum + segment.chunks.length, 0);

// ---------------------------------------------------------------------------------------------------------------
// The runtime
// ---------------------------------------------------------------------------------------------------------------
let vox: VoxSpindle = await context();
let config: ProjectConfiguration;
let workspace: Workspace;
let chapterRun: DirectorRun;
let englishRun: DirectorRun;
let chapterDigest = "";
try {
  // 1. Open the existing configuration and workspace.
  config = await vox.configurations.open(configPath);
  workspace = await vox.workspaces.open(workspaceDir, { configuration: config });
  log(`1. opened ${config.metadata.name} (${config.voices.list().length} voices, Director ${config.director.get().enabled ? "on" : "off"}) and workspace ` +
    `${workspace.metadata.name} with ${workspace.characters.list().length} characters (${live ? `live: ${llmModel}, Qwen3-TTS, Kokoro` : "offline stand-ins"})`);

  // 2–4. A realistic multi-character text through the configured Director modules into an inspectable plan.
  const stages = new Set<string>();
  let plan = await workspace.director.plan({ text: chapterOne, narrator: "narrator", onProgress: (event) => stages.add(event.stage) });
  await saveFile("chapter-1.plan.json", JSON.stringify(plan, null, 2));
  log(`2–3. ${[...chapterOne].length} characters of mixed Chinese/English text → modules ${plan.modules.map((module) =>
    `${module.implementation} (${module.calls} call${module.calls === 1 ? "" : "s"}, ${module.elapsedMs} ms)`).join(", ")}`);
  log(`4. plan ${plan.id}: ${plan.segments.length} segments, ${plan.characters.length} characters, ready ${plan.ready}, ` +
    `${errors(plan).length} errors\n${describe(plan)}`);
  assert.equal(plan.source.text, chapterOne);
  for (let index = 1; index < plan.segments.length; index++) {
    assert(plan.segments[index]!.start >= plan.segments[index - 1]!.end, "segments are ordered and do not overlap");
    assert.equal(chapterOne.slice(plan.segments[index - 1]!.end, plan.segments[index]!.start).trim(), "", "nothing is lost between segments");
  }
  assert(stages.has("semanticSegmentation") && stages.has("characterAnalysis") && stages.has("voiceSelection") && stages.has("speechDirection"));
  for (const module of plan.modules) for (const line of module.diagnostics) log(`   ${module.implementation}: ${line}`);

  // 5–8. Existing characters, aliases, new characters, established assignments.
  const known = plan.characters.filter((character) => character.status === "existing");
  log(`5. existing: ${known.map((character) => `${character.name} ← ${character.mentions.join("/") || "narration"}`).join("; ")}`);
  const liFan = plan.characters.find((character) => character.characterId === "li-fan");
  assert(liFan, "李凡 is recognized as the workspace's character");
  log(`6. aliases: 李凡's mentions in this text: ${liFan.mentions.join(", ")}`);
  if (!live) assert(liFan.mentions.includes("凡哥"), "the alias 凡哥 resolves to li-fan");
  const proposed = plan.characters.filter((character) => character.status === "proposed");
  log(`7. new: ${proposed.map((character) => `${character.name} ${JSON.stringify(character.proposal?.create?.attributes ?? {})}` +
    `${character.proposal?.dropped?.length ? ` (dropped: ${character.proposal.dropped.join("; ")})` : ""}`).join("; ") || "none"}`);
  if (!live) assert.deepEqual(proposed.map((character) => character.name), ["老陈"]);
  for (const character of known) {
    const stored = workspace.characters.get(character.characterId!)!;
    if (stored.voice && character.voice) {
      assert.equal(character.voice.origin, "assigned", `${character.name} keeps the assignment`);
      assert.deepEqual(character.voice.assignment, stored.voice);
    }
  }
  log(`8. established assignments kept: ${known.filter((character) => character.voice?.origin === "assigned").map((character) =>
    `${character.name} → ${character.voice!.assignment.type === "voice" ? character.voice!.assignment.voiceId : character.voice!.assignment.presetId}`).join(", ")}`);

  // 9. A configured voice for each new character, validated (never an invented ID).
  for (const character of proposed) {
    log(`9. ${character.name}: ${character.voice ? `${character.voice.voiceId} (${character.voice.origin}: ${character.voice.reason ?? ""})` : "no voice selected"}`);
    if (character.voice) assert(config.voices.get(character.voice.voiceId!), "a configured voice");
  }
  if (!live) assert.equal(proposed[0]!.voice?.voiceId, "uncle-fu", "male, elderly → Uncle_Fu");

  // 10. What the plan cannot decide is surfaced and corrected explicitly.
  const blocking = errors(plan);
  log(`10. ${blocking.length} blocking issues: ${[...new Set(blocking.map((issue) => issue.code))].join(", ") || "none"}`);
  if (!live) assert(blocking.some((issue) => issue.code === "character.ambiguous"), "队长 matches two captains");
  if (!plan.ready) {
    await assert.rejects(workspace.director.execute({ plan }), (error: unknown) => error instanceof FrameworkError && error.code === "VALIDATION");
    log("   execution of the unresolved plan was refused before any speech request");
  }
  plan = resolve(workspace, plan, "10");
  assert.equal(plan.ready, true, JSON.stringify(errors(plan)));

  // 11. Contextual direction mapped onto what each voice can do.
  const directed = plan.segments.filter((segment) => segment.direction);
  log(`11. direction on ${directed.length} segments; Qwen instructions on ${plan.segments.filter((segment) => segment.delivery.instructions).length}, ` +
    `speed on ${plan.segments.filter((segment) => segment.delivery.parameters).length}, unsupported reported on ` +
    `${plan.segments.filter((segment) => segment.unsupported.length).length}\n${describe(plan)}`);
  if (!live) {
    assert(plan.segments.some((segment) => segment.delivery.instructions === "大声而急切地喊。"));
    assert(plan.segments.some((segment) => segment.unsupported.includes("emotion")), "Kokoro narration cannot take the calm emotion");
  }

  // Apply proposals explicitly (nothing was persisted until now).
  assert.deepEqual(workspace.characters.list().map((character) => character.id).sort(), ["captain-wang", "captain-zhou", "li-fan", "narrator", "narrator-en", "xiao-yu"]);
  const applied = await workspace.director.apply(plan);
  plan = applied.plan;
  log(`   applied: created ${applied.created.join(", ") || "none"}; updated ${applied.updated.join(", ") || "none"}; assigned ${applied.assigned.join(", ") || "none"}`);

  // 12–15, 19. Execute and persist: Qwen and Kokoro voices, long segments in chunks, assembled output.
  const progress: string[] = [];
  chapterRun = await workspace.director.execute({ plan, save: true, name: "Chapter 1",
    onProgress: (event) => { if (event.stage === "speech" && event.segmentId) progress.push(`${event.segmentId}:${event.completed}/${event.total}`); } });
  assert.equal(chapterRun.status, "completed", JSON.stringify(chapterRun.segments.filter((segment) => segment.error)));
  const services = new Set(chapterRun.segments.map((segment) => segment.settings?.serviceId));
  assert(services.has("qwen") && services.has("kokoro"), "both providers spoke");
  const longest = chapterRun.segments.reduce((best, segment) => segment.chunks.length > best.chunks.length ? segment : best);
  assert(longest.chunks.length > 1, "a long segment was split by technical segmentation");
  log(`12–13. run ${chapterRun.id}: ${chapterRun.segments.length} segments completed through ${[...services].join(" and ")} ` +
    `(${speechCount(chapterRun)} speech requests; progress events ${progress.length})`);
  log(`14. ${longest.id} (${[...plan.segments.find((segment) => segment.id === longest.id)!.text].length} characters) spoken in ${longest.chunks.length} chunks: ` +
    longest.chunks.map((chunk) => `${[...chunk.text].length}`).join(" + "));
  const chapterAudio = await workspace.runs.audio(chapterRun.id);
  const facts = await vox.audio.inspect(chapterAudio.bytes);
  assert(facts.format === "wav" && (facts.durationSeconds ?? 0) > 3, "a playable assembled WAV");
  log(`15. assembled ${facts.durationSeconds} s, ${facts.sampleRate} Hz, ${facts.channels} ch → ${await saveFile("chapter-1.wav", chapterAudio.bytes)}`);
  for (const segment of chapterRun.segments) {
    const audio = await workspace.runs.audio(chapterRun.id, segment.id);
    const segmentFacts = await vox.audio.inspect(audio.bytes);
    assert((segmentFacts.durationSeconds ?? 0) > 0.2, `${segment.id}: audio too short`);
  }
  log(`19. persisted under ${join(workspaceDir, "runs", chapterRun.id)}: run.json, ${chapterRun.segments.length} segment files and output.wav`);

  // 17. The same plan again: every chunk comes from the workspace cache.
  const cached = await workspace.director.execute({ plan });
  assert.equal(cached.status, "completed");
  assert.equal(speechCount(cached), 0, "nothing generated again");
  log(`17. repeated: ${chunkCount(cached)} chunks reused from the cache, 0 speech requests`);

  // 16. Regenerate one segment of the saved run (refreshing its cache entry).
  const english = plan.segments.find((segment) => /Let's meet/.test(segment.text)) ?? plan.segments.at(-1)!;
  const regenerated = await workspace.director.regenerate(chapterRun, { segments: [english.id] });
  assert.equal(regenerated.status, "completed");
  assert.equal(regenerated.segments.find((segment) => segment.id === english.id)!.attempts, 2);
  assert(regenerated.segments.find((segment) => segment.id === english.id)!.chunks.every((chunk) => !chunk.cached), "generated again, not reused");
  chapterRun = regenerated;
  const regeneratedAudio = (await workspace.runs.audio(chapterRun.id)).bytes;
  chapterDigest = sha(regeneratedAudio);
  log(`16. regenerated ${english.id} ("${english.text}"); the run was re-assembled and saved → ${await saveFile("chapter-1-regenerated.wav", regeneratedAudio)}`);

  // 18. A changed synthesis setting makes the plan stale and invalidates only the affected cache entries.
  config.presets.update("vivian-zh", { prompt: "语气活泼，带一点撒娇。" });
  const stale = workspace.director.validate(plan);
  const staleSegments = [...new Set(stale.issues.filter((issue) => issue.code === "plan.stale").map((issue) => issue.segmentId))];
  assert(!stale.ready && staleSegments.length > 0);
  await assert.rejects(workspace.director.execute({ plan }), { code: "VALIDATION" });
  const refreshed = workspace.director.revise(plan);
  const rerun = await workspace.director.execute({ plan: refreshed });
  const generated = rerun.segments.filter((segment) => segment.chunks.some((chunk) => !chunk.cached)).map((segment) => segment.id);
  assert.deepEqual(generated, staleSegments, "only segments with changed settings were generated again");
  log(`18. preset vivian-zh changed in memory: plan stale for ${staleSegments.join(", ")}; after revising, only those were generated again`);

  // Recurring characters in another passage (English narration on Kokoro, Li Fan on Qwen).
  let second = await workspace.director.plan({ text: chapterTwo, narrator: "narrator-en" });
  log(`   chapter 2: ${second.segments.length} segments; characters ${second.characters.map((character) => `${character.name} (${character.status}` +
    `${character.voice ? `, ${character.voice.voiceId} ${character.voice.origin}` : ""})`).join(", ")}`);
  assert(second.characters.some((character) => character.characterId === "li-fan" && character.voice?.origin === "assigned"), "Li Fan recurs with his voice");
  second = resolve(workspace, second, "chapter 2");
  second = (await workspace.director.apply(second)).plan;
  englishRun = await workspace.director.execute({ plan: second, save: true, name: "Chapter 2" });
  assert.equal(englishRun.status, "completed");
  log(`   chapter 2 run ${englishRun.id}: ${englishRun.output!.durationSeconds} s\n${describe(second)}`);

  // 15. Combining generated audio outside any run.
  const book = await vox.audio.concatenate([{ bytes: (await workspace.runs.audio(chapterRun.id)).bytes, pauseAfterMs: 1200 },
    { bytes: (await workspace.runs.audio(englishRun.id)).bytes }]);
  log(`15. both chapters combined: ${book.durationSeconds} s at ${book.sampleRate} Hz → ${await saveFile("book.wav", book.bytes)}`);
  await workspace.close();
} finally { await vox.close(); }

// 20–21. Close and reopen everything in a new context; isolation and configuration integrity.
vox = await context();
try {
  config = await vox.configurations.open(configPath);
  workspace = await vox.workspaces.open(workspaceDir, { configuration: config });
  const runs = await workspace.runs.list();
  assert.deepEqual(runs.map((run) => run.name).sort(), ["Chapter 1", "Chapter 2"]);
  assert.equal(sha((await workspace.runs.audio(chapterRun.id)).bytes), chapterDigest, "the saved output reads back intact");
  const regeneratedOutput = await workspace.runs.get(chapterRun.id);
  assert.equal(regeneratedOutput.status, "completed");
  const characters = workspace.characters.list().map((character) => character.id);
  log(`20. reopened: ${runs.length} runs (${runs.map((run) => `${run.name} ${run.status} ${run.completed}/${run.segments}`).join(", ")}), ` +
    `${characters.length} characters, cache ${(await workspace.cache.stats()).entries} entries`);
  const other = await vox.workspaces.create(join(output, "other"), { configuration: config, name: "Other" });
  await assert.rejects(other.director.execute({ plan: regeneratedOutput.plan }), { code: "VALIDATION" });
  assert.deepEqual([other.characters.list().length, (await other.runs.list()).length, (await other.cache.stats()).entries], [0, 0, 0]);
  await other.close();
  const state = JSON.parse(await readFile(join(workspaceDir, "workspace.json"), "utf8"));
  assert.equal(state.version, 1);
  assert.equal(sha(await readFile(configPath)), configDigest, "the configuration file is byte-identical");
  assert.equal(config.dirty, false);
  log("21. another workspace cannot run this workspace's plan and shares no characters, runs or cache; workspace.json is still version 1; " +
    "the configuration file is byte-identical");

  // 22. Long text with one voice, no Director and no LLM.
  const voiceId = live ? "storyteller" : "serena";
  const before = live ? 0 : offlineRequests.length;
  const long = await config.speech.generateLong({ voiceId, text: longText, onProgress: ({ completed, total }) => log(`   chunk ${completed}/${total}`) });
  assert(long.chunks.length > 1 && long.durationSeconds > 3);
  if (!live) assert.equal(offlineRequests.length - before, long.chunks.length);
  log(`22. ${[...longText].length} characters with ${voiceId} (${long.settings.source}) in ${long.chunks.length} requests → ${long.durationSeconds} s ` +
    `→ ${await saveFile("long-single-voice.wav", long.bytes)}`);
  await workspace.close();
} finally { await vox.close(); }

if (!live) {
  // Offline routing evidence: Kokoro never received instructions; Qwen received the mapped ones.
  assert(offlineRequests.filter((request) => request.implementation === "offline-kokoro").every((request) => !request.instructions));
  assert(offlineRequests.some((request) => request.implementation === "offline-qwen" && request.instructions?.includes("急切")));
}
log(`Output: ${output}`);
log(`director example passed (${live ? "live" : "offline"})`);

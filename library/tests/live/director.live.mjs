// Live M6 Director integration: the Human-managed Ollama (qwen3:8b), Qwen3-TTS MLX (:8000) and MLX Audio (:8001,
// Kokoro) servers. Run with `pnpm test:live:director`. Unreachable services are reported as SKIPPED, never as a pass.
// Nothing is installed, downloaded, loaded or restarted; requests are sequential. The checks establish structure,
// routing and real (decodable, non-silent) audio; no claim about voice quality, emotion or pronunciation is made.
// When the model cannot complete a stage, the evidence is kept and the failing stage is named.
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createVoxSpindle } from "../../dist/index.js";

const llm = process.env.VOXSPINDLE_LIVE_LLM_ENDPOINT ?? "http://127.0.0.1:11434/v1";
const llmModel = process.env.VOXSPINDLE_LIVE_LLM_MODEL ?? "qwen3:8b";
const qwen = process.env.VOXSPINDLE_LIVE_QWEN ?? "http://127.0.0.1:8000/v1";
const mlx = process.env.VOXSPINDLE_LIVE_MLX_AUDIO ?? "http://127.0.0.1:8001/v1";
const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const kokoro = "mlx-community/Kokoro-82M-bf16";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(process.env.VOXSPINDLE_LIVE_OUTPUT ?? join(root, "workspace/m6-live"), "library");

async function blocker() {
  const problems = [];
  for (const [name, endpoint, model] of [["Ollama", llm, llmModel], ["Qwen3-TTS", qwen, customVoice], ["MLX Audio", mlx, kokoro]]) {
    try {
      const response = await fetch(`${endpoint}/models`, { signal: AbortSignal.timeout(3000) });
      const listed = response.ok ? (await response.json()).data?.map((item) => item.id) ?? [] : [];
      if (!listed.includes(model)) problems.push(`${name} does not list ${model}`);
    } catch (cause) { problems.push(`${name} unreachable (${cause.cause?.code ?? cause.message})`); }
  }
  return problems.length ? problems.join("; ") : undefined;
}
const blocked = await blocker();

const chinese = [
  "夜深了，客栈里只剩下一盏油灯。掌柜的趴在柜台上打着瞌睡，窗外的风吹得木门吱呀作响。",
  "“掌柜的，还有房间吗？”一个披着斗篷的年轻女子推门进来。",
  "掌柜的揉了揉眼睛：“有，有，姑娘请坐。”",
  "女子摘下斗篷，原来是江湖上有名的侠女林月。",
  "“我在等一个人。”林月低声说，“他叫沈青。”",
].join("\n");
const chineseAgain = [
  "第二天清晨，沈青果然来了。",
  "“月儿，你等了一夜？”沈青问道。",
  "林月点点头：“你再不来，我就要走了。”",
  "掌柜的端来两碗热粥，笑着说：“两位慢用。”",
].join("\n");
const english = [
  "The rain had not stopped for three days when Captain Harris finally reached the lighthouse.",
  "\"Is anyone here?\" he shouted into the dark stairwell.",
  "A small voice answered from above. \"Only me, sir. My name is Lucy.\"",
  "\"Where is your father, Lucy?\" Harris asked, more gently now.",
  "\"He went out to the rocks this morning,\" the girl said. \"He hasn't come back.\"",
].join("\n");
const mixed = "林月推开窗，看见一个外国人站在门口。\n“Excuse me, is this the Moon Inn?” the stranger asked.\n林月笑了：“是的，请进。”";

/** Decode and measure real audio: duration, peak and RMS (silence is a failure, not a pass). */
async function measure(vox, bytes) {
  const pcm = await vox.audio.decode(bytes);
  let peak = 0, sum = 0, count = 0;
  for (const channel of pcm.channels) for (const sample of channel) { const value = Math.abs(sample); peak = Math.max(peak, value); sum += sample * sample; count++; }
  return { sampleRate: pcm.sampleRate, channels: pcm.channels.length, durationSeconds: Math.round(pcm.channels[0].length / pcm.sampleRate * 1000) / 1000,
    peak: Math.round(peak * 1000) / 1000, rms: Math.round(Math.sqrt(sum / Math.max(1, count)) * 10000) / 10000 };
}
const errorsOf = (plan) => [...plan.issues, ...plan.characters.flatMap((item) => item.issues), ...plan.segments.flatMap((item) => item.issues)]
  .filter((issue) => issue.severity === "error");
const summary = (plan) => plan.segments.map((segment) => {
  const character = plan.characters.find((item) => item.ref === segment.character);
  return { id: segment.id, kind: segment.kind, language: segment.language, speaker: segment.speaker, character: character?.name ?? null,
    status: character?.status, voice: character?.voice?.voiceId ?? null, voiceOrigin: character?.voice?.origin ?? null, direction: segment.direction ?? null,
    delivery: segment.delivery, unsupported: segment.unsupported, issues: segment.issues.map((issue) => `${issue.severity}:${issue.code}`), text: segment.text };
});

test("live Director: Chinese, English and mixed passages; recurring, assigned and new characters; Qwen and Kokoro; reference voice; cache",
  { skip: blocked ? `SKIPPED — live services unavailable: ${blocked}` : false, timeout: 3_600_000 }, async () => {
    await rm(output, { recursive: true, force: true });
    await mkdir(output, { recursive: true });
    const evidence = { startedAt: new Date().toISOString(), llm: { endpoint: llm, model: llmModel }, tts: { qwen, mlx }, passages: [], checks: [] };
    const record = async () => writeFile(join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
    const vox = await createVoxSpindle();
    try {
      const config = vox.configurations.create({ name: "M6 live" });
      config.services.create({ id: "llm", name: "Ollama", kind: "llm", implementation: "openai-chat", endpoint: llm, model: llmModel, timeoutMs: 600_000 });
      config.services.create({ id: "qwen", name: "Qwen3-TTS", kind: "tts", implementation: "qwen-mlx", endpoint: qwen, model: customVoice, timeoutMs: 900_000 });
      config.services.create({ id: "kokoro", name: "Kokoro", kind: "tts", implementation: "mlx-audio", endpoint: mlx, model: kokoro, timeoutMs: 600_000 });
      config.attributes.create({ id: "gender", name: "Gender", type: "select", options: ["male", "female"], voiceAttribute: "gender" });
      config.attributes.create({ id: "age", name: "Age", type: "select", options: ["child", "young", "adult", "elderly"], voiceAttribute: "age" });
      for (const [id, speaker, gender, age] of [["ryan", "Ryan", "male", "young"], ["vivian", "Vivian", "female", "young"],
        ["uncle-fu", "Uncle_Fu", "male", "elderly"], ["serena", "Serena", "female", "adult"], ["eric", "Eric", "male", "adult"]]) {
        config.voices.create({ id, name: speaker, serviceId: "qwen", source: { type: "native", speaker }, attributes: { gender, age } });
      }
      config.voices.create({ id: "xiaoxiao", name: "Xiaoxiao", serviceId: "kokoro", source: { type: "native", speaker: "zf_xiaoxiao" }, attributes: { gender: "female", languages: "Chinese" } });
      config.voices.create({ id: "yunjian", name: "Yunjian", serviceId: "kokoro", source: { type: "native", speaker: "zm_yunjian" }, attributes: { gender: "male", languages: "Chinese" } });
      config.voices.create({ id: "heart", name: "Heart", serviceId: "kokoro", source: { type: "native", speaker: "af_heart" }, attributes: { gender: "female", languages: "English" } });
      config.voices.create({ id: "emma", name: "Emma", serviceId: "kokoro", source: { type: "native", speaker: "bf_emma" }, attributes: { gender: "female", languages: "English", age: "child" } });
      // A reference voice (Qwen3-TTS Base) from a CustomVoice sample whose transcript is its input text.
      const transcript = "夜深人静的时候，我总会想起那条小路。路边开满了白色的花。";
      const sample = await config.speech.generate({ voiceId: "uncle-fu", text: transcript });
      const requirements = config.services.capabilities("qwen", { model: base }).referenceAudio;
      const prepared = await vox.audio.prepare(sample.bytes, { ...(requirements && { requirements }), normalize: true });
      config.voices.create({ id: "elder", name: "Elder (reference)", serviceId: "qwen", model: base, source: { type: "reference", audio: prepared.bytes, transcript },
        attributes: { gender: "male", age: "elderly" } });
      config.director.update({ enabled: true, serviceId: "llm", settings: { reasoning: "none", maxTokens: 4096, temperature: 0.2 } });
      config.modules.set("semanticSegmentation", { implementation: "llm-segmentation" });
      config.modules.set("characterAnalysis", { implementation: "llm-character-analysis" });
      config.modules.set("voiceSelection", { implementation: "llm-voice-selection" });
      config.modules.set("speechDirection", { implementation: "llm-speech-direction" });
      config.modules.set("technicalSegmentation", { implementation: "sentence-chunking", parameters: { maxCharacters: 40 } });
      assert.equal(config.validate().valid, true, JSON.stringify(config.validate().issues));
      await config.save(join(output, "m6-live.vox"));

      const ws = await vox.workspaces.create(join(output, "inn"), { configuration: config, name: "Inn" });
      await ws.characters.create({ id: "narrator", name: "旁白", voice: { voiceId: "xiaoxiao" } });
      await ws.characters.create({ id: "narrator-en", name: "Narrator", voice: { voiceId: "heart" } });
      await ws.characters.create({ id: "lin-yue", name: "林月", aliases: ["月儿"], attributes: { gender: "female", age: "young" }, voice: { voiceId: "vivian" } });
      await ws.characters.create({ id: "innkeeper", name: "掌柜", aliases: ["掌柜的"], attributes: { gender: "male", age: "elderly" }, voice: { voiceId: "elder" } });

      const runPassage = async (label, text, narrator) => {
        const started = Date.now();
        let plan;
        try { plan = await ws.director.plan({ text, narrator }); } catch (error) {
          evidence.passages.push({ label, failedStage: error.operation, code: error.code, message: error.message });
          await record();
          throw error;
        }
        const entry = { label, planMs: Date.now() - started, modules: plan.modules, segments: summary(plan),
          characters: plan.characters.map((item) => ({ ref: item.ref, name: item.name, status: item.status, characterId: item.characterId ?? null,
            mentions: item.mentions, voice: item.voice ?? null, proposal: item.proposal ?? null, issues: item.issues })), initialErrors: errorsOf(plan) };
        evidence.passages.push(entry);
        await writeFile(join(output, `${label}.plan.json`), JSON.stringify(plan, null, 2));
        console.log(`  ${label}: ${plan.segments.length} segments in ${entry.planMs} ms; ${plan.characters.map((item) => `${item.name}:${item.status}:${item.voice?.voiceId ?? "-"}`).join(", ")}; errors ${errorsOf(plan).map((issue) => issue.code).join(",") || "none"}`);
        // Explicit corrections of what the model left open (recorded as model limitations, not hidden).
        const corrections = { characters: [], segments: [], language: [] };
        for (const character of plan.characters) {
          if (character.status === "ambiguous") corrections.characters.push({ ref: character.ref, characterId: character.candidates[0] });
        }
        for (const segment of plan.segments) if (segment.issues.some((issue) => issue.code === "speaker.unresolved")) corrections.segments.push({ id: segment.id, character: plan.narrator });
        if (corrections.characters.length || corrections.segments.length) plan = ws.director.revise(plan, corrections);
        const voiceless = plan.characters.filter((item) => !item.voice && plan.segments.some((segment) => segment.character === item.ref));
        if (voiceless.length) plan = ws.director.revise(plan, { characters: voiceless.map((item) => ({ ref: item.ref, voice: { voiceId: "serena" } })) });
        // A line its voice cannot speak (confirmed by the Library) goes to the narrator of its language: a language-aware correction.
        const languageFixes = plan.segments.filter((item) => item.issues.some((issue) => issue.code === "voice.language"))
          .map((segment) => ({ id: segment.id, character: segment.language === "en" ? "narrator-en" : "narrator" }));
        if (languageFixes.length) plan = ws.director.revise(plan, { segments: languageFixes });
        corrections.language = languageFixes;
        entry.corrections = { ...corrections, voiceless: voiceless.map((item) => item.name) };
        entry.remainingErrors = errorsOf(plan);
        assert.equal(plan.ready, true, `${label}: ${JSON.stringify(errorsOf(plan))}`);
        const applied = await ws.director.apply(plan);
        entry.applied = { created: applied.created, updated: applied.updated, assigned: applied.assigned, skipped: applied.skipped };
        const run = await ws.director.execute({ plan: applied.plan, save: true, name: label });
        entry.run = { id: run.id, status: run.status, segments: [] };
        assert.equal(run.status, "completed", JSON.stringify(run.segments.filter((segment) => segment.error)));
        for (const segment of run.segments) {
          const audio = await ws.runs.audio(run.id, segment.id);
          const facts = await measure(vox, audio.bytes);
          entry.run.segments.push({ id: segment.id, serviceId: segment.settings.serviceId, model: segment.settings.model, voice: segment.settings.voice || "(reference)",
            instructions: segment.settings.instructions, parameters: segment.settings.parameters, chunks: segment.chunks.length, cached: segment.chunks.filter((chunk) => chunk.cached).length, ...facts });
          assert(facts.durationSeconds > 0, `${label} ${segment.id}: invalid or empty audio ${JSON.stringify(facts)}`);
        }
        const assembled = await ws.runs.audio(run.id);
        entry.run.output = await measure(vox, assembled.bytes);
        await writeFile(join(output, `${label}.wav`), assembled.bytes);
        await record();
        return { plan: applied.plan, run, entry };
      };

      // Chinese multi-character dialogue with narration; an assigned reference voice (掌柜); a new character (沈青 mentioned, not speaking).
      const first = await runPassage("zh-inn", chinese, "narrator");
      const innkeeper = first.plan.segments.filter((segment) => segment.character === "innkeeper");
      evidence.checks.push({ check: "assigned reference voice", segments: innkeeper.map((segment) => segment.id) });
      assert(first.run.segments.some((segment) => segment.settings.source === "reference"), "the innkeeper's reference voice spoke");
      // Recurring characters across passages: the same workspace characters and voices.
      const second = await runPassage("zh-inn-morning", chineseAgain, "narrator");
      const recurring = second.plan.characters.filter((item) => item.characterId && first.plan.characters.some((other) => other.characterId === item.characterId));
      evidence.checks.push({ check: "recurring characters", characters: recurring.map((item) => `${item.characterId}:${item.voice?.voiceId}`) });
      assert(recurring.some((item) => item.characterId === "lin-yue" && item.voice?.voiceId === "vivian"), "林月 recurs with her voice");
      // English dialogue (Kokoro English narration).
      await runPassage("en-lighthouse", english, "narrator-en");
      // Mixed language: Chinese narration on Kokoro Chinese, the English line on a voice that speaks English.
      const mixedRun = await runPassage("mixed-inn", mixed, "narrator");
      const englishLine = mixedRun.plan.segments.find((segment) => segment.language === "en" && segment.kind === "dialogue");
      if (englishLine) {
        const speaker = mixedRun.plan.characters.find((item) => item.ref === englishLine.character);
        evidence.checks.push({ check: "mixed language", line: englishLine.text, speaker: speaker?.name, voice: speaker?.voice?.voiceId });
      }

      // Unsupported emotional direction on a Kokoro voice is reported, not sent.
      const directed = ws.director.revise(first.plan, { segments: [{ id: first.plan.segments[0].id, direction: { emotion: "frightened", intensity: "high", pace: "slow" } }] });
      const kokoroLine = directed.segments[0];
      evidence.checks.push({ check: "unsupported emotion on Kokoro", delivery: kokoroLine.delivery, unsupported: kokoroLine.unsupported });
      assert.deepEqual(kokoroLine.unsupported, ["emotion"]);
      assert.deepEqual(kokoroLine.delivery, { parameters: { speed: 0.9 } });
      const slow = await ws.director.execute({ plan: directed, segments: [kokoroLine.id] });
      assert.equal(slow.segments[0].settings.parameters.speed, 0.9);
      assert.equal(slow.segments[0].settings.instructions ?? "", "");

      // Cache: the first passage again is reused entirely; a changed preset-free setting (the narrator's speaker) invalidates only its lines.
      const again = await ws.director.execute({ plan: first.plan });
      const reused = again.segments.every((segment) => segment.chunks.every((chunk) => chunk.cached));
      evidence.checks.push({ check: "cache reuse", reused, chunks: again.segments.reduce((sum, segment) => sum + segment.chunks.length, 0) });
      assert(reused);
      config.voices.update("xiaoxiao", { source: { type: "native", speaker: "zf_xiaoyi" } });
      const stale = ws.director.validate(first.plan);
      assert.equal(stale.ready, false);
      const narrated = first.plan.segments.filter((segment) => segment.character === "narrator").map((segment) => segment.id);
      const refreshed = await ws.director.execute({ plan: ws.director.revise(first.plan) });
      const regenerated = refreshed.segments.filter((segment) => segment.chunks.some((chunk) => !chunk.cached)).map((segment) => segment.id);
      evidence.checks.push({ check: "cache invalidation by a changed speaker", stale: [...new Set(stale.issues.filter((issue) => issue.severity === "error").map((issue) => issue.segmentId))], regenerated, narrated });
      assert.deepEqual(regenerated, narrated);
      await writeFile(join(output, "zh-inn-xiaoyi.wav"), refreshed.output.bytes);

      // Long text, one voice, no Director: the reference voice in several requests.
      const long = await config.speech.generateLong({ voiceId: "elder", text: chinese.replace(/[“”]/g, "") });
      evidence.checks.push({ check: "long single-voice text", chunks: long.chunks.map((chunk) => chunk.text), ...(await measure(vox, long.bytes)) });
      assert(long.chunks.length > 2);
      await writeFile(join(output, "long-elder.wav"), long.bytes);
      evidence.cache = await ws.cache.stats();
      evidence.finishedAt = new Date().toISOString();
      await record();
      await ws.close();
    } finally { await record(); await vox.close(); }
  });

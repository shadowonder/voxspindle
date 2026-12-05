// An independent TypeScript consumer of the packaged Library opens an existing project
// configuration, establishes its own workspaces, maintains characters, assigns voices and presets explicitly,
// generates speech, persists selected results, and closes, relocates and reopens everything without Studio.
//
//   (no variables)                   offline: an in-process TTS implementation (deterministic)
//   VOXSPINDLE_CONSUMER_WORKSPACE=1  live: the Qwen3-TTS MLX server and the MLX Audio server (Kokoro), each optional
//   VOXSPINDLE_CONSUMER_QWEN         default http://127.0.0.1:8000/v1
//   VOXSPINDLE_CONSUMER_MLX_AUDIO    default http://127.0.0.1:8001/v1
//   VOXSPINDLE_EXAMPLE_OUTPUT        folder for the configuration, workspaces and audio (default: a temporary folder)
//
// A server that cannot be reached is reported as SKIPPED with what it leaves unverified; a failed check ends the
// process with status 1. Nothing is reported as passed that did not run.
import { createVoxSpindle, FrameworkError, type ProjectConfiguration, type ProviderRegistration, type TtsProvider,
  type VoxSpindle, type Workspace } from "@voxspindle/library";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const live = process.env.VOXSPINDLE_CONSUMER_WORKSPACE === "1";
const qwenEndpoint = process.env.VOXSPINDLE_CONSUMER_QWEN ?? "http://127.0.0.1:8000/v1";
const mlxEndpoint = process.env.VOXSPINDLE_CONSUMER_MLX_AUDIO ?? "http://127.0.0.1:8001/v1";
const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const kokoro = "mlx-community/Kokoro-82M-bf16";
const output = process.env.VOXSPINDLE_EXAMPLE_OUTPUT ?? await mkdtemp(join(tmpdir(), "voxspindle-workspace-"));
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const log = (text: string) => console.log(text);
const digest = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
const files = async (folder: string) => (await readdir(folder, { recursive: true })).sort();
const skipped: string[] = [];

/** Offline stand-in for a TTS API: a short 16-bit mono WAV whose pitch depends on the speaker. */
function tone(text: string, speaker: string): Uint8Array {
  const rate = 16_000, frames = Math.round(rate * Math.min(2, 0.2 + text.length / 30));
  const bytes = new Uint8Array(44 + frames * 2), view = new DataView(bytes.buffer);
  const tag = (at: number, value: string) => [...value].forEach((char, index) => { bytes[at + index] = char.charCodeAt(0); });
  tag(0, "RIFF"); view.setUint32(4, 36 + frames * 2, true); tag(8, "WAVE"); tag(12, "fmt "); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, frames * 2, true);
  const pitch = 100 + (speaker.charCodeAt(0) % 20) * 15;
  for (let index = 0; index < frames; index++) view.setInt16(44 + index * 2, Math.round(Math.sin(2 * Math.PI * pitch * index / rate) * 6000), true);
  return bytes;
}
const offlineTts: ProviderRegistration<TtsProvider> = {
  implementationId: "offline-tts", version: "1", label: "Offline example TTS", validateConfig() {},
  async create({ instanceId }) {
    return { id: instanceId, capabilities: { operations: ["synthesize"], abort: "none" }, async test() { return { available: true, diagnostics: [] }; },
      async close() {}, async synthesize(request) { return { bytes: tone(request.text, request.voice ?? "x"), format: "wav", mimeType: "audio/wav" }; } };
  },
};
const context = () => createVoxSpindle(live ? {} : { implementations: { tts: [offlineTts] } });

// ------------------------------------------------------------------------------------------------ the configuration
// Authored earlier (by Studio or another tool): services, voices, presets and character attribute definitions.
const configPath = join(output, "fantasy.vox");
const reachable = { qwen: !live, mlx: !live };
{
  const author = await context();
  try {
    const config = author.configurations.create({ name: "Fantasy", description: "Authored before the runtime" });
    config.attributes.create({ id: "gender", name: "Gender", type: "select", options: ["male", "female"], required: true, voiceAttribute: "gender" });
    config.attributes.create({ id: "age", name: "Age", type: "number", minimum: 0, maximum: 150 });
    config.attributes.create({ id: "role", name: "Role", type: "select", options: ["hero", "sister", "narrator"], default: "hero" });
    if (live) {
      reachable.qwen = (await author.services.detect({ endpoint: qwenEndpoint })).reachable;
      reachable.mlx = (await author.services.detect({ endpoint: mlxEndpoint })).reachable;
      config.services.create({ id: "qwen", name: "Qwen3-TTS", kind: "tts", implementation: "qwen-mlx", endpoint: qwenEndpoint, model: customVoice, timeoutMs: 900_000 });
      config.services.create({ id: "kokoro", name: "Kokoro", kind: "tts", implementation: "mlx-audio", endpoint: mlxEndpoint, model: kokoro, timeoutMs: 600_000 });
      config.voices.create({ id: "ryan", name: "Ryan", serviceId: "qwen", source: { type: "native", speaker: "Ryan" }, attributes: { gender: "male" } });
      config.voices.create({ id: "vivian", name: "Vivian", serviceId: "qwen", source: { type: "native", speaker: "Vivian" }, attributes: { gender: "female" } });
      config.voices.create({ id: "heart", name: "Heart", serviceId: "kokoro", source: { type: "native", speaker: "af_heart" }, attributes: { gender: "female" } });
      config.voices.create({ id: "xiaoxiao", name: "Xiaoxiao", serviceId: "kokoro", source: { type: "native", speaker: "zf_xiaoxiao" }, attributes: { gender: "female" } });
      config.presets.create({ id: "vivian-zh", name: "Vivian Chinese", voiceId: "vivian", prompt: "语气温柔。", parameters: { language: "Chinese" } });
      config.presets.create({ id: "heart-en", name: "Heart English", voiceId: "heart", parameters: { language: "English" }, attributes: { usage: "narration" } });
      config.presets.create({ id: "xiaoxiao-zh", name: "Xiaoxiao Chinese", voiceId: "xiaoxiao", parameters: { language: "Chinese" } });
      if (reachable.qwen) {
        // A reference voice for Qwen3-TTS Base, cloned from a CustomVoice sample whose transcript is its input text.
        const transcript = "今天的天气很好，我们一起去公园散步吧。路边的花都开了。";
        const sample = await config.speech.generate({ presetId: "vivian-zh", text: transcript });
        const requirements = config.services.capabilities("qwen", { model: base }).referenceAudio;
        const prepared = await author.audio.prepare(sample.bytes, { ...(requirements && { requirements }), normalize: true });
        config.voices.create({ id: "storyteller", name: "Storyteller", serviceId: "qwen", model: base,
          source: { type: "reference", audio: prepared.bytes, transcript } });
      }
    } else {
      config.services.create({ id: "offline", name: "Offline", kind: "tts", implementation: "offline-tts", model: "demo" });
      for (const [id, speaker, gender] of [["ryan", "Ryan", "male"], ["vivian", "Vivian", "female"], ["heart", "Heart", "female"]] as const) {
        config.voices.create({ id, name: speaker, serviceId: "offline", source: { type: "native", speaker }, attributes: { gender } });
      }
      config.presets.create({ id: "vivian-zh", name: "Vivian Chinese", voiceId: "vivian", parameters: { language: "Chinese" } });
      config.presets.create({ id: "heart-en", name: "Heart English", voiceId: "heart", attributes: { usage: "narration" } });
    }
    await config.save(configPath);
  } finally { await author.close(); }
}
const configDigest = await digest(configPath);
log(live ? `live configuration ${configPath} (Qwen ${reachable.qwen ? "reachable" : "SKIPPED"}, MLX Audio ${reachable.mlx ? "reachable" : "SKIPPED"})`
  : `offline configuration ${configPath} (in-process TTS; no server involved)`);
if (live && !reachable.qwen) skipped.push("Qwen3-TTS server unreachable: Qwen voice, Qwen preset and reference-voice speech not verified");
if (live && !reachable.mlx) skipped.push("MLX Audio server unreachable: Kokoro English and Mandarin speech not verified");

// ------------------------------------------------------------------------------------------------ the runtime
const vox: VoxSpindle = await context();
const workspaceDir = join(output, "novel");
const saved: { id: string; bytes: string }[] = [];
let config: ProjectConfiguration;
let workspace: Workspace;
try {
  // 1. Open the existing configuration.
  config = await vox.configurations.open(configPath);
  log(`1. opened ${config.metadata.name}: ${config.voices.list().length} voices, ${config.presets.list().length} presets, ` +
    `${config.attributes.list().length} character attributes`);
  // 2. A workspace in a caller-selected folder.
  workspace = await vox.workspaces.create(workspaceDir, { configuration: config, name: "Novel" });
  log(`2. workspace ${workspace.directory} (${workspace.id})`);
  // 3. Characters with the configuration's attribute definitions.
  await workspace.characters.create({ id: "li-fan", name: "李凡", aliases: ["凡哥"], attributes: { gender: "male", age: 19 } });
  await workspace.characters.create({ id: "xiao-yu", name: "小雨", attributes: { gender: "female", role: "sister" } });
  await workspace.characters.create({ id: "narrator", name: "Narrator", attributes: { gender: "female", role: "narrator" } });
  await workspace.characters.create({ id: "stranger", name: "Stranger" });
  log(`3. characters: ${workspace.characters.list().map((item) => `${item.id} (${item.name})`).join(", ")}`);
  // 4. Attribute validation: wrong values are refused with their reason; a missing required value is reported.
  await assert.rejects(workspace.characters.create({ name: "Bad", attributes: { gender: "unknown" } }),
    (error: unknown) => error instanceof FrameworkError && error.code === "VALIDATION" && /Gender must be one of/.test(error.message));
  await assert.rejects(workspace.characters.create({ name: "Bad", attributes: { mood: "angry" } }), { code: "VALIDATION" });
  const missing = workspace.characters.validate("stranger").map((issue) => issue.code);
  assert.deepEqual(missing, ["attribute.required"]);
  assert.deepEqual(workspace.characters.resolve("li-fan").attributes.character, { gender: "male", age: 19, role: "hero" });
  log(`4. refused gender "unknown" and attribute "mood"; Stranger reported: ${missing.join(", ")}; defaults applied (role hero)`);
  // 5–6. A direct voice and a preset assignment.
  await workspace.characters.assign("li-fan", { voiceId: "ryan" });
  await workspace.characters.assign("xiao-yu", { presetId: "vivian-zh" });
  await workspace.characters.assign("narrator", { presetId: "heart-en" });
  const narrator = workspace.characters.resolve("narrator");
  assert.deepEqual([narrator.assignment?.voiceId, narrator.attributes.voice, narrator.attributes.preset], ["heart", { gender: "female" }, { usage: "narration" }]);
  log("5–6. li-fan → voice ryan; xiao-yu → preset vivian-zh; narrator → preset heart-en (character, voice and preset attributes apart)");
  // 7. An unassigned character is valid but not ready.
  assert.deepEqual(workspace.speech.check({ characterId: "stranger" }).issues.map((issue) => issue.code), ["voice.unassigned"]);
  await assert.rejects(workspace.speech.generate({ characterId: "stranger", text: "…" }), { code: "VALIDATION" });
  log("7. stranger: voice.unassigned; generation refused before any request");

  // 8–10. Character speech: previews write nothing; selected results are saved with their records.
  const lines: { characterId: string; text: string; needs: keyof typeof reachable }[] = [
    { characterId: "li-fan", text: "This life, I will go further.", needs: "qwen" },
    { characterId: "xiao-yu", text: "哥，我饿了。", needs: "qwen" },
    { characterId: "narrator", text: "The fog settled over the quiet street.", needs: "mlx" },
  ];
  for (const line of lines) {
    if (!reachable[line.needs]) { log(`8. ${line.characterId}: SKIPPED (server unreachable)`); continue; }
    const before = await files(workspaceDir);
    const preview = await workspace.speech.generate({ characterId: line.characterId, text: line.text });
    assert.deepEqual(await files(workspaceDir), before, "a preview writes nothing");
    const facts = await vox.audio.inspect(preview.bytes);
    assert(preview.format === "wav" && (facts.durationSeconds ?? 0) > 0.2, `${line.characterId}: invalid audio`);
    const record = await workspace.generations.save(preview);
    saved.push({ id: record.id, bytes: createHash("sha256").update(preview.bytes).digest("hex") });
    log(`8–10. ${line.characterId} via ${record.serviceId}/${record.model} (${record.voice}${record.presetId ? `, preset ${record.presetId}` : ""}): ` +
      `${facts.durationSeconds} s, ${facts.sampleRate} Hz → ${record.audio.path}`);
  }
  if (live && reachable.mlx) {
    await workspace.characters.create({ id: "xiaoxiao", name: "晓晓", attributes: { gender: "female" }, voice: { presetId: "xiaoxiao-zh" } });
    const zh = await workspace.speech.generate({ characterId: "xiaoxiao", text: "今天的天气很好，我们一起去公园散步吧。", save: true });
    saved.push({ id: zh.record!.id, bytes: createHash("sha256").update(zh.bytes).digest("hex") });
    log(`8. Kokoro Mandarin (zf_xiaoxiao, Chinese): ${zh.audio?.durationSeconds} s → ${zh.record!.audio.path}`);
  }
  if (live && reachable.qwen) {
    await workspace.characters.create({ id: "storyteller", name: "Storyteller", attributes: { gender: "female" }, voice: { voiceId: "storyteller" } });
    const told = await workspace.speech.generate({ characterId: "storyteller", text: "远方的群山之中，沉睡着一位古老的神明。", save: true });
    assert.equal(told.record!.source, "reference");
    saved.push({ id: told.record!.id, bytes: createHash("sha256").update(told.bytes).digest("hex") });
    log(`8. reference voice (Qwen3-TTS Base): ${told.audio?.durationSeconds} s → ${told.record!.audio.path}`);
  }
  assert(saved.length > 0, "no speech could be generated");
  // 11. Close the workspace and the context; nothing in the configuration changed.
  assert.equal(config.dirty, false);
  await workspace.close();
} finally { await vox.close(); }

const again = await context();
try {
  config = await again.configurations.open(configPath);
  // 11–13. Reopen: characters, assignments and saved audio are as they were.
  workspace = await again.workspaces.open(workspaceDir, { configuration: config });
  assert.deepEqual(workspace.characters.get("li-fan")?.voice, { type: "voice", voiceId: "ryan" });
  assert.deepEqual(workspace.characters.get("xiao-yu")?.voice, { type: "preset", presetId: "vivian-zh" });
  for (const item of saved) {
    const audio = await workspace.generations.audio(item.id);
    assert.equal(createHash("sha256").update(audio.bytes).digest("hex"), item.bytes, `${item.id}: saved audio differs`);
  }
  assert.deepEqual(await workspace.generations.verify(), { missing: [] });
  log(`11–13. reopened in a new context: ${workspace.characters.list().length} characters with their assignments; ${saved.length} saved generations read back intact`);

  // 14–15. A second workspace on the same configuration is independent.
  const second = await again.workspaces.create(join(output, "short-story"), { configuration: config, name: "Short story" });
  await second.characters.create({ id: "li-fan", name: "Li Fan (another story)", attributes: { gender: "male" }, voice: { presetId: "heart-en" } });
  assert.deepEqual([second.characters.list().length, second.generations.list().length, workspace.characters.get("li-fan")?.name], [1, 0, "李凡"]);
  log("14–15. second workspace: its own li-fan (preset heart-en), no generations; the first workspace is unchanged");
  await second.close();
  await workspace.close();

  // 16. Relocate the workspace and the configuration; reopen by supplying the moved configuration explicitly.
  const moved = join(output, "moved");
  await mkdir(moved);
  await rename(workspaceDir, join(moved, "novel"));
  const movedConfigPath = join(moved, "fantasy-copy.vox");
  await config.saveCopy(movedConfigPath);
  const movedConfig = await again.configurations.open(movedConfigPath);
  const relocated = await again.workspaces.open(join(moved, "novel"), { configuration: movedConfig });
  assert.equal((await relocated.generations.audio(saved[0]!.id)).bytes.length > 0, true);
  log(`16. relocated to ${relocated.directory}, opened with ${movedConfigPath}: ${relocated.association.changed ? "configuration change reported" : "same configuration recognized"}`);

  // 17. References the supplied configuration no longer has are reported; characters keep them, nothing is replaced.
  movedConfig.presets.delete("vivian-zh");
  movedConfig.voices.delete("ryan");
  const issues = relocated.validate().issues.map((issue) => `${issue.path}: ${issue.code}`);
  assert(issues.includes("characters/li-fan/voice: assignment.voice.missing") && issues.includes("characters/xiao-yu/voice: assignment.preset.missing"), issues.join("; "));
  assert.deepEqual(relocated.speech.check({ characterId: "xiao-yu" }).issues.map((issue) => issue.code), ["assignment.preset.missing"]);
  assert.deepEqual(relocated.characters.get("li-fan")?.voice, { type: "voice", voiceId: "ryan" });
  log(`17. unresolved after removing voice ryan and preset vivian-zh (in memory only): ${issues.filter((item) => item.includes("assignment")).join("; ")}`);
  await relocated.close();
} finally { await again.close(); }

// 18. The original configuration file was never modified.
assert.equal(await digest(configPath), configDigest);
log("18. the original configuration file is byte-identical");
log(`Output: ${output}`);
if (skipped.length) log(`SKIPPED (not verified): ${skipped.join("; ")}`);
log(skipped.length ? "workspace example passed for the reachable servers only" : `workspace example passed (${live ? "live" : "offline"})`);

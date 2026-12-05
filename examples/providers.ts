// Cross-provider example: an independent TypeScript consumer of the packaged Library builds one portable
// project with three provider implementations — qwen-mlx (Qwen3-TTS MLX server), openai-speech on the same server
// (the legacy Qwen compatibility path) and mlx-audio (official MLX Audio server with Kokoro) — plus a service that
// cannot be reached. It identifies the servers, selects providers explicitly, discovers models and voices, imports
// voices, creates presets, speaks through every provider with the same call, saves the project and speaks again from
// the reopened file. No Studio involved.
//
//   VOXSPINDLE_CONSUMER_QWEN        Qwen3-TTS MLX server (default http://127.0.0.1:8000/v1)
//   VOXSPINDLE_CONSUMER_MLX_AUDIO   official MLX Audio server with Kokoro loaded (default http://127.0.0.1:8001/v1)
//   VOXSPINDLE_EXAMPLE_OUTPUT       folder for the generated files (default: a temporary folder)
//
// Each server is optional: an unreachable one is reported as SKIPPED and the others still run; the two servers never
// need to run at the same time. A failed check or generation is reported as FAILED and makes the process exit with
// status 1; nothing is reported as passed that did not run.
import { createVoxSpindle, FrameworkError, type Json, type ProjectConfiguration, type VoxSpindle } from "@voxspindle/library";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const qwenEndpoint = process.env.VOXSPINDLE_CONSUMER_QWEN ?? "http://127.0.0.1:8000/v1";
const english = "The weather is lovely today; let us take a walk in the park.";
const mandarin = "今天的天气很好，我们一起去公园散步吧。";
type Preset = readonly [id: string, speaker: string, parameters: { [key: string]: Json }, text: string];
interface Server { id: string; endpoint: string; implementation: string; detected: string; model: string; speakers: readonly string[];
  presets: readonly Preset[] }
const servers: readonly Server[] = [
  { id: "qwen", endpoint: qwenEndpoint, implementation: "qwen-mlx", detected: "qwen-mlx",
    model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", speakers: ["Vivian", "Ryan"],
    presets: [["qwen-zh", "Vivian", { language: "Chinese" }, mandarin], ["qwen-en", "Ryan", { language: "English" }, english]] },
  // The same server through the generic adapter: the exact Qwen3-TTS model IDs keep their legacy profile there.
  // Detection still recommends qwen-mlx; the explicit choice decides.
  { id: "legacy", endpoint: qwenEndpoint, implementation: "openai-speech", detected: "qwen-mlx",
    model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", speakers: ["Serena"],
    presets: [["legacy-zh", "Serena", { language: "Chinese" }, "旧的服务配置依然可以正常生成语音。"]] },
  { id: "kokoro", endpoint: process.env.VOXSPINDLE_CONSUMER_MLX_AUDIO ?? "http://127.0.0.1:8001/v1", implementation: "mlx-audio",
    detected: "mlx-audio", model: "mlx-community/Kokoro-82M-bf16", speakers: ["af_heart", "zf_xiaoxiao"],
    presets: [["kokoro-en", "af_heart", { language: "English" }, english], ["kokoro-zh", "zf_xiaoxiao", { language: "Chinese" }, mandarin],
      ["kokoro-fast", "af_heart", { speed: 1.3 }, "This sentence is spoken a little faster."]] },
];

const output = process.env.VOXSPINDLE_EXAMPLE_OUTPUT ?? await mkdtemp(join(tmpdir(), "voxspindle-providers-"));
await mkdir(output, { recursive: true });
const failures: string[] = [];
const log = (text: string) => console.log(text);
const message = (error: unknown) => error instanceof FrameworkError ? `${error.code}: ${error.message}` : String(error);
const check = (ok: boolean, what: string) => { if (!ok) { failures.push(what); log(`    FAILED — ${what}`); } };

/** Speak one preset and check the result: what was sent belongs to the preset's own service, model, voice and
 * parameters, and the audio is a valid, non-empty WAV. */
async function speak(vox: VoxSpindle, config: ProjectConfiguration, presetId: string, text: string, file: string) {
  try {
    const preset = config.presets.list().find((item) => item.id === presetId)!;
    const voice = config.voices.list().find((item) => item.id === preset.voiceId)!;
    const service = config.services.list().find((item) => item.id === voice.serviceId)!;
    const audio = await config.speech.generate({ presetId, text });
    const sent = audio.settings;
    check(sent.serviceId === service.id && sent.implementation === service.implementation &&
      sent.model === (voice.model ?? service.model) && voice.source.type === "native" && sent.voice === voice.source.speaker,
      `${presetId}: resolved to ${sent.serviceId}/${sent.implementation}/${sent.model}/${sent.voice}`);
    check(JSON.stringify(sent.parameters) === JSON.stringify(preset.parameters ?? {}),
      `${presetId}: sent parameters ${JSON.stringify(sent.parameters)} instead of the preset's ${JSON.stringify(preset.parameters ?? {})}`);
    const facts = await vox.audio.inspect(audio.bytes);
    check(audio.format === "wav" && audio.bytes.length > 44 && (facts.durationSeconds ?? 0) > 0.2 && (facts.sampleRate ?? 0) > 0,
      `${presetId}: invalid audio (${audio.format}, ${audio.bytes.length} bytes, ${facts.durationSeconds} s)`);
    await vox.audio.save(audio, join(output, file), { overwrite: true });
    log(`    ${presetId} via ${sent.serviceId} (${sent.implementation}, ${sent.voice}, ${JSON.stringify(sent.parameters)}): ` +
      `${facts.durationSeconds} s, ${facts.sampleRate} Hz in ${audio.elapsedMs} ms → ${file}`);
  } catch (error) {
    failures.push(`${presetId}: ${message(error)}`);
    log(`    ${presetId}: FAILED — ${message(error)}`);
  }
}

const vox = await createVoxSpindle();
const path = join(output, "providers.vox");
const active: Server[] = [];
const skipped: string[] = [];
let voicesBefore = "";
try {
  const config = vox.configurations.create({ name: "Three providers", description: "Built without Studio" });
  // A service that cannot be reached stays in the project; it must not stop any other service.
  config.services.create({ id: "down", name: "Down", kind: "tts", implementation: "mlx-audio", endpoint: "http://127.0.0.1:9/v1",
    model: "mlx-community/Kokoro-82M-bf16", timeoutMs: 5_000 });
  config.voices.create({ id: "offline", name: "Offline", serviceId: "down", source: { type: "native", speaker: "af_heart" } });
  config.presets.create({ id: "offline", name: "Offline", voiceId: "offline" });
  for (const server of servers) {
    log(`${server.id}: ${server.implementation} at ${server.endpoint}`);
    // 1. Identify the provider from read-only metadata.
    const detected = await vox.services.detect({ endpoint: server.endpoint });
    if (!detected.reachable) { skipped.push(server.id); log(`  SKIPPED — not reachable: ${detected.diagnostics.join(" ")}`); continue; }
    log(`  1. detection: ${detected.status}, recommended ${detected.recommended ?? "none"} — ${detected.candidates[0]?.reasons.join(" ") ?? ""}`);
    check(detected.recommended === server.detected, `${server.id}: detection recommended ${detected.recommended}`);
    // 2. Explicit selection always decides; the recommendation is only advice.
    config.services.create({ id: server.id, name: server.id, kind: "tts", implementation: server.implementation, endpoint: server.endpoint,
      model: server.model, timeoutMs: 900_000 });
    // 3–4. Models and native voices (remote listing where the API has one, known profiles otherwise).
    const models = await config.services.discover(server.id);
    log(`  2–3. ${models.models.map((item) => `${item.model} (native ${item.capabilities.voiceSources.native}, ` +
      `reference ${item.capabilities.voiceSources.reference})`).join("; ")}`);
    const voices = await config.services.discoverVoices(server.id);
    log(`  4. ${voices.voices.length} voices (${voices.source}): ${voices.voices.slice(0, 8).map((item) => item.voice).join(", ")}…`);
    // 5. Import the selected voices as Voice Identities, 6. presets on them.
    const imported = config.voices.import(server.id, { voices: voices.voices, speakers: [...server.speakers] });
    log(`  5. imported ${imported.created.map((item) => item.id).join(", ")}`);
    for (const [id, speaker, parameters] of server.presets) {
      const voice = config.voices.list({ serviceId: server.id }).find((item) => item.source.type === "native" && item.source.speaker === speaker)!;
      config.presets.create({ id, name: id, voiceId: voice.id, parameters: { ...parameters } });
    }
    log(`  6. presets ${server.presets.map(([id]) => id).join(", ")}`);
    // 7. Unsupported operations are refused before any request.
    const draft = config.speech.check({ voice: { serviceId: server.id, source: { type: "reference", audio: new Uint8Array(64), transcript: "x" } } });
    log(`  7. reference voice on ${server.model}: ${draft.issues.map((issue) => issue.code).join(", ") || "ready"}`);
    active.push(server);
  }
  if (!active.length) throw new Error("No TTS server was reachable");
  check(config.validate().valid, "the project does not validate");

  // 8. Provider-specific parameters stay with their provider: Kokoro's speed is refused on qwen-mlx before any request.
  const qwenVoice = config.voices.list({ serviceId: "qwen" })[0];
  if (qwenVoice) {
    const issues = config.speech.check({ voiceId: qwenVoice.id, parameters: { speed: 1.3 } }).issues.map((issue) => issue.code);
    check(issues.includes("parameter.unsupported"), `qwen-mlx accepted speed: ${issues.join(", ") || "ready"}`);
    log(`8. speed on qwen-mlx: ${issues.join(", ")}`);
  }

  // 9. Speech through the same call for every provider; the unreachable service fails on its own first.
  voicesBefore = JSON.stringify(config.toJSON().voices);
  try {
    await config.speech.generate({ presetId: "offline", text: english });
    check(false, "the unreachable service produced audio");
  } catch (error) {
    check(error instanceof FrameworkError && error.code === "UNAVAILABLE", `offline: ${message(error)}`);
    log(`9. offline preset: ${message(error)}`);
  }
  for (const server of active) for (const [id, , , text] of server.presets) await speak(vox, config, id, text, `${id}.wav`);
  check(JSON.stringify(config.toJSON().voices) === voicesBefore, "speaking changed a Voice Identity");

  // 10. Save, close, reopen in a fresh context: identities unchanged, and each provider speaks from the file.
  await config.save(path, { overwrite: true });
  await vox.close();
  const fresh = await createVoxSpindle();
  try {
    const reopened = await fresh.configurations.open(path);
    log(`10. reopened ${path}: ${reopened.services.list().map((item) => `${item.id}=${item.implementation}`).join(", ")}`);
    check(JSON.stringify(reopened.toJSON().voices) === voicesBefore, "Voice Identities changed through save and reopen");
    for (const server of active) {
      const [id, , , text] = server.presets[0]!;
      await speak(fresh, reopened, id, text, `${id}-reopened.wav`);
    }
  } finally { await fresh.close(); }
} finally { await vox.close(); }

log(`Output: ${output}`);
log(`Verified: ${active.map((item) => `${item.id} (${item.implementation})`).join(", ") || "none"}` +
  (skipped.length ? `; SKIPPED (not verified): ${skipped.join(", ")}` : ""));
if (failures.length) {
  console.error(`FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
log(skipped.length ? "cross-provider example passed for the reachable servers only" : "cross-provider example passed");

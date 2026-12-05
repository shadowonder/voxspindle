// M10 follow-up: capability-aware Director delivery. Director's provider-independent direction is resolved against the
// current voice, preset and model on every run; unsupported or disallowed optional controls are dropped and never block
// speech; explicit user settings are still validated. No network beyond 127.0.0.1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";
import { startMlxAudio } from "./fixtures/provider-servers.mjs";
import { referenceWav } from "./fixtures/audio.mjs";

const qwen = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const kokoro = "mlx-community/Kokoro-82M-bf16";
const angry = { emotion: "angry", intensity: "high", pace: "fast", instruction: "Shout angrily." };

async function setup(t) {
  const server = await startFakeSpeechServer({ models: [qwen, base] });
  const mlx = await startMlxAudio();
  const vox = await createVoxSpindle();
  t.after(async () => { await vox.close(); await server.close(); await mlx.close(); });
  const config = vox.configurations.create({ name: "Delivery" });
  config.services.create({ id: "qwen", name: "Qwen", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model: qwen });
  config.services.create({ id: "kokoro", name: "Kokoro", kind: "tts", implementation: "mlx-audio", endpoint: mlx.endpoint, model: kokoro });
  config.voices.create({ id: "serena", name: "Serena", serviceId: "qwen", source: { type: "native", speaker: "Serena" } });
  config.voices.create({ id: "heart", name: "Heart", serviceId: "kokoro", source: { type: "native", speaker: "af_heart" } });
  config.voices.create({ id: "cloned", name: "Cloned", serviceId: "qwen", model: base,
    source: { type: "reference", audio: referenceWav(4), transcript: "远方的群山之中。" } });
  config.presets.create({ id: "qwen-actor", name: "Qwen actor", voiceId: "serena" });
  config.presets.create({ id: "base-actor", name: "Base actor", voiceId: "cloned", parameters: { language: "Chinese" } });
  config.presets.create({ id: "kokoro-actor", name: "Kokoro actor", voiceId: "heart", parameters: { speed: 1.2 } });
  const ws = vox.workspaces.transient({ configuration: config });
  const qwenBodies = () => server.speechRequests().map((item) => item.body);
  const kokoroBodies = () => mlx.speech().map((item) => item.body);
  return { vox, config, ws, qwenBodies, kokoroBodies };
}
const text = "She stood up. Get out of here!";
const line = { start: text.indexOf("Get"), end: text.length };

test("a Director direction follows the current actor: recasting recomputes delivery; unsupported controls never block", async (t) => {
  const { vox, ws, qwenBodies, kokoroBodies } = await setup(t);
  let script = vox.scripts.create({ text, narrator: { presetId: "qwen-actor" } });
  script = vox.scripts.assign(script, line, { target: { presetId: "kokoro-actor" }, direction: angry, origin: "director" }).script;
  assert.equal(script.version, 2, "a direction needs Script version 2");
  // Kokoro has speed but no instructions: pace becomes speed relative to the preset's own speed; emotion is dropped.
  let plan = ws.scripts.plan(script);
  const directed = () => plan.segments.find((segment) => segment.text.startsWith("Get"));
  assert.equal(plan.ready, true, JSON.stringify(plan.segments.flatMap((segment) => segment.issues)));
  assert.deepEqual(directed().delivery, { parameters: { speed: 1.32 } });
  assert.deepEqual(directed().unsupported, ["emotion"]);
  assert.equal((await ws.scripts.execute(script)).status, "completed");
  assert.deepEqual(kokoroBodies().map((body) => [body.input, body.speed, body.instruct]), [["Get out of here!", 1.32, undefined]]);
  // Recast the same range to the Qwen CustomVoice actor exactly as the Actor Palette does (a target only): Director's
  // intent is kept, the instruction is sent and no stale speed is.
  script = vox.scripts.assign(script, line, { target: { presetId: "qwen-actor" } }).script;
  assert.deepEqual(script.ranges.map((item) => [item.origin, item.target, item.direction]), [["manual", { presetId: "qwen-actor" }, angry]]);
  plan = ws.scripts.plan(script);
  assert.deepEqual(directed().delivery, { instructions: "Shout angrily." });
  assert.deepEqual(directed().unsupported, ["pace"], "unsupported pace is reported even when instructions are supported");
  assert.equal((await ws.scripts.execute(script)).status, "completed");
  const sent = qwenBodies().find((body) => body.input === "Get out of here!");
  assert.equal(sent.instructions, "Shout angrily.");
  assert.equal(sent.speed, undefined);
  // Recast to a Qwen3-TTS Base (reference voice) actor: no instruction and no speed reach the model; nothing blocks.
  script = vox.scripts.assign(script, line, { target: { presetId: "base-actor" } }).script;
  plan = ws.scripts.plan(script);
  assert.equal(plan.ready, true, JSON.stringify(plan.segments.flatMap((segment) => segment.issues)));
  assert.deepEqual([directed().delivery, directed().unsupported], [{}, ["emotion", "pace"]]);
  assert.equal((await ws.scripts.execute(script)).status, "completed");
  const cloned = qwenBodies().filter((body) => body.input === "Get out of here!").at(-1);
  assert.deepEqual([cloned.model, cloned.instructions, cloned.speed, typeof cloned.ref_audio], [base, undefined, undefined, "string"]);
  // Clearing restores default narration without the direction: the Script returns to version 1.
  assert.equal(vox.scripts.clear(script, line).script.version, 1);
});

test("recasting keeps Director intent only on the text it covers; an explicit delivery replaces it", async (t) => {
  const { vox } = await setup(t);
  const calm = { emotion: "calm" };
  let script = vox.scripts.create({ text, narrator: { presetId: "qwen-actor" } });
  script = vox.scripts.assign(script, { start: 0, end: 13 }, { characterId: "a", direction: calm, origin: "director" }).script;
  script = vox.scripts.assign(script, line, { characterId: "b", direction: angry, origin: "director" }).script;
  // One recast across both Director ranges and the space between them: each part keeps its own direction.
  const recast = vox.scripts.assign(script, { start: 6, end: 18 }, { target: { presetId: "kokoro-actor" } });
  assert.deepEqual(recast.script.ranges.map((item) => [text.slice(item.start, item.end), item.target?.presetId ?? item.characterId, item.direction ?? null]),
    [["She st", "a", calm], ["ood up.", "kokoro-actor", calm], [" ", "kokoro-actor", null], ["Get ", "kokoro-actor", angry], ["out of here!", "b", angry]]);
  assert.deepEqual(recast.changes.map((item) => item.action), ["trimmed", "trimmed"]);
  // An assignment with its own delivery (or direction) is the user's explicit choice and replaces the intent.
  const explicit = vox.scripts.assign(script, line, { target: { presetId: "qwen-actor" }, delivery: { instructions: "Whisper." } }).script;
  assert.deepEqual(explicit.ranges.at(-1), { ...line, target: { presetId: "qwen-actor" }, delivery: { instructions: "Whisper." }, origin: "manual" });
});

test("preset permissions limit what Director may change; supported controls are allowed by default", async (t) => {
  const { vox, config, ws, kokoroBodies, qwenBodies } = await setup(t);
  const directedScript = (presetId) => vox.scripts.assign(vox.scripts.create({ text, narrator: { presetId: "qwen-actor" } }), line,
    { target: { presetId }, direction: angry, origin: "director" }).script;
  config.presets.update("qwen-actor", { director: { instructions: false } });
  config.presets.update("kokoro-actor", { director: { speed: false, instructions: true } });
  assert.deepEqual(config.presets.get("kokoro-actor").director, { speed: false }, "only disallowed controls are stored");
  let plan = ws.scripts.plan(directedScript("qwen-actor"));
  let directed = plan.segments.find((segment) => segment.text.startsWith("Get"));
  assert.deepEqual([directed.delivery, directed.unsupported], [{}, ["emotion (not allowed for this preset)", "pace"]]);
  plan = ws.scripts.plan(directedScript("kokoro-actor"));
  directed = plan.segments.find((segment) => segment.text.startsWith("Get"));
  assert.deepEqual([directed.delivery, directed.unsupported], [{}, ["emotion", "pace (not allowed for this preset)"]]);
  assert.equal((await ws.scripts.execute(directedScript("kokoro-actor"))).status, "completed");
  assert.equal(kokoroBodies().at(-1).speed, 1.2, "the preset's own speed is used, unchanged by Director");
  await ws.scripts.execute(directedScript("qwen-actor"));
  assert.equal(qwenBodies().find((body) => body.input === "Get out of here!").instructions, undefined);
  // Restoring the default allows supported controls again.
  config.presets.update("qwen-actor", { director: null });
  assert.equal(config.presets.get("qwen-actor").director, undefined);
});

test("legacy Director deliveries are filtered to the current voice; explicit user delivery is still validated", async (t) => {
  const { vox, ws, kokoroBodies } = await setup(t);
  // A Script arranged by an earlier version stored a delivery resolved for an instruction-capable model.
  const legacy = vox.scripts.assign(vox.scripts.create({ text, narrator: { presetId: "qwen-actor" } }), line,
    { target: { presetId: "kokoro-actor" }, delivery: { instructions: "Shout angrily." }, origin: "director" }).script;
  assert.equal(legacy.version, 1);
  const plan = ws.scripts.plan(legacy);
  assert.equal(plan.ready, true, JSON.stringify(plan.segments.flatMap((segment) => segment.issues)));
  assert.deepEqual(plan.segments.find((segment) => segment.text.startsWith("Get")).unsupported, ["emotion"]);
  assert.equal((await ws.scripts.execute(legacy)).status, "completed");
  assert.equal(kokoroBodies().at(-1).instruct, undefined);
  // The same delivery set explicitly by the user is a meaningful error, not silently dropped.
  const manual = vox.scripts.assign(legacy, line, { target: { presetId: "kokoro-actor" }, delivery: { instructions: "Shout angrily." } }).script;
  const refused = ws.scripts.plan(manual);
  assert.equal(refused.ready, false);
  assert(refused.segments.some((segment) => segment.issues.some((issue) => issue.severity === "error" && /instruction|Voice Prompt/i.test(issue.message))),
    JSON.stringify(refused.segments.flatMap((segment) => segment.issues)));
  await assert.rejects(ws.scripts.execute(manual));
});

test("preset permissions need configuration schema 5, written only when used", async (t) => {
  const { vox, config } = await setup(t);
  assert.equal(config.schemaVersion, 3);
  config.presets.update("kokoro-actor", { director: { speed: false } });
  assert.equal(config.schemaVersion, 5);
  const document = config.toJSON();
  assert.equal(document.version, 5);
  const reopened = vox.configurations.load(document);
  assert.deepEqual(reopened.presets.get("kokoro-actor").director, { speed: false });
  assert.throws(() => vox.configurations.load({ ...document, version: 4 }), { code: "VALIDATION", message: /schema version 5/ });
  assert.throws(() => config.presets.update("kokoro-actor", { director: { speed: "no" } }), { code: "VALIDATION" });
  config.presets.update("kokoro-actor", { director: null });
  assert.equal(config.schemaVersion, 3);
});

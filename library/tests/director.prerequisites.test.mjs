// M10 follow-up (027): Director analysis and arrangement do not need a default narration target; generation does and
// says where. Choosing the narrator afterwards needs no new analysis. Director directions from any module, revision or
// caller plan are checked against SegmentDirection. A Schema 3 configuration and a scripted LLM; no network beyond
// 127.0.0.1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { scriptedDirector } from "./fixtures/fake-director.mjs";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const story = "山门外下着小雨。\n小明推开木门，轻声说：\n“师父，我回来了。”\n老人放下茶杯，看了他一眼。\n“回来就好。”\n雨声更大了。";

async function setup(t, options = {}) {
  const server = await startFakeSpeechServer({ model });
  const vox = await createVoxSpindle(options);
  t.after(async () => { await vox.close(); await server.close(); });
  const config = vox.configurations.create({ name: "Schema 3" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model });
  config.services.create({ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: server.endpoint, model: "test" });
  for (const speaker of ["Vivian", "Serena", "Uncle_Fu"]) {
    config.voices.create({ id: speaker.toLowerCase(), name: speaker, serviceId: "tts", source: { type: "native", speaker } });
    config.presets.create({ id: `${speaker.toLowerCase()}-preset`, name: `${speaker} preset`, voiceId: speaker.toLowerCase() });
  }
  config.director.update({ enabled: true, serviceId: "llm" });
  server.state.chat = scriptedDirector({ speakers: [[/师父/, "小明"], [/回来就好/, "师父"]],
    characters: { 小明: { name: "小明" }, 师父: { name: "师父" } },
    directions: [[/回来就好/, { emotion: "warm", pace: "slow", instruction: "温和地说。" }]] });
  return { server, vox, config, ws: vox.workspaces.transient({ configuration: config }) };
}

test("analysis and arrangement need no narrator; generation names the missing narration and choosing one needs no reanalysis", async (t) => {
  const { server, vox, config, ws } = await setup(t);
  assert.equal(config.schemaVersion, 3);
  let script = vox.scripts.create({ text: story });
  const plan = await ws.director.plan({ text: script.source.text });
  assert.equal(server.chatRequests().length, 3, "segmentation, Characters, direction");
  const applied = await ws.director.apply(plan, { characters: plan.characters.filter((item) => item.status === "proposed" && item.ref !== plan.narrator).map((item) => item.ref) });
  const arranged = vox.scripts.arrange(script, applied.plan);
  assert.deepEqual(arranged.skipped, []);
  script = arranged.script;
  assert.equal(script.narrator, undefined);
  assert.deepEqual(script.ranges.map((item) => story.slice(item.start, item.end)), ["“师父，我回来了。”", "“回来就好。”"]);
  assert.equal(script.version, 2, "Director's direction is kept on the arranged range");
  // The readiness check reports exactly the narration without an actor, before any request.
  const check = ws.scripts.check(script);
  assert.equal(check.ready, false);
  assert.deepEqual([...new Set(check.issues.filter((item) => item.severity === "error").map((item) => item.code))], ["speaker.unresolved"]);
  const requests = server.speechRequests().length;
  await assert.rejects(ws.scripts.execute(script), (error) => {
    assert.equal(error.code, "VALIDATION");
    assert.match(error.message, /^The plan is not ready: No default narration target; choose a Voice Preset or Voice for the Script — part 1 “山门外下着小雨。”, and 3 more parts$/);
    assert.equal(error.issues.filter((item) => item.code === "speaker.unresolved").length, 4);
    return true;
  });
  assert.equal(server.speechRequests().length, requests, "nothing is sent from a plan that is not ready");
  // The user chooses a narrator: the arrangement and direction are untouched and no LLM request is repeated.
  script = vox.scripts.update(script, { narrator: { presetId: "vivian-preset" } });
  assert.equal(script.ranges.length, 2);
  const run = await ws.scripts.execute(script);
  assert.equal(run.status, "completed");
  assert(run.output);
  assert.equal(server.chatRequests().length, 3, "no reanalysis");
  const inputs = server.speechRequests().map((item) => [item.body.input, item.body.instructions ?? null]);
  assert(inputs.some(([input, instructions]) => input.includes("回来就好") && instructions === "温和地说。"), JSON.stringify(inputs));
});

test("a rejected explicit setting names the part, the actor and where the setting comes from", async (t) => {
  const { vox, config, ws } = await setup(t);
  const text = "第一句。第二句。";
  config.presets.create({ id: "fast", name: "Fast narrator", voiceId: "vivian" });
  const manual = vox.scripts.assign(vox.scripts.create({ text, narrator: { presetId: "fast" } }), { start: 4, end: 8 },
    { target: { presetId: "serena-preset" }, delivery: { parameters: { speed: 1.3 } } }).script;
  await assert.rejects(ws.scripts.execute(manual), (error) => {
    assert.match(error.message, /Unsupported generation parameter "speed" for .+ \(set on this text\) — part 2 “第二句。”, preset “Serena preset”$/);
    return true;
  });
  // A preset cannot take the same unsupported parameter in the first place: the change is refused.
  assert.throws(() => config.presets.update("fast", { parameters: { speed: 1.3 } }), { code: "VALIDATION" }, "presets refuse it on change");
});

test("directions from a replaced module, a revision or a caller's plan are checked, never trusted", async (t) => {
  const sloppy = { module: "speechDirection", implementationId: "sloppy-direction", version: "1", runtime: "available", service: "none",
    prompt: "none", label: "Sloppy", run: async ({ segments }) => ({ directions: segments.map((item) => ({ id: item.id, emotion: 3, reason: "x" })) }) };
  const { vox, config, ws } = await setup(t, { implementations: { modules: [sloppy] } });
  config.modules.set("speechDirection", { implementation: "sloppy-direction" });
  await assert.rejects(ws.director.plan({ text: story }), { code: "VALIDATION", message: /sloppy-direction returned an unusable direction for s1: "reason" is not part of a direction/ });
  config.modules.delete("speechDirection");
  const plan = await ws.director.plan({ text: "雨声更大了。" });
  const id = plan.segments[0].id;
  assert.throws(() => ws.director.revise(plan, { segments: [{ id, direction: { pace: "quick" } }] }), { code: "VALIDATION", message: /direction.pace/ });
  const revised = ws.director.revise(plan, { segments: [{ id, direction: { pace: "slow", emotion: "" } }] });
  assert.deepEqual(revised.segments[0].direction, { pace: "slow" });
  const forged = structuredClone(plan);
  forged.segments[0].direction = { emotion: 7 };
  assert.throws(() => ws.director.validate(forged), { code: "VALIDATION", message: /segment s1: direction.emotion/ });
  assert.throws(() => vox.scripts.arrange(vox.scripts.create({ text: "雨声更大了。" }), forged), { code: "VALIDATION" });
});

test("built-in LLM direction omits unusable optional metadata, keeps useful intent and validates every required ID", async (t) => {
  const { server, vox, ws } = await setup(t);
  const text = Array.from({ length: 14 }, (_, i) => `雨落在第${i + 1}扇窗前。`).join("\n");
  const fixture = scriptedDirector();
  let corrupt = "optional";
  server.state.chat = (request) => {
    const answer = JSON.parse(fixture(request));
    if (answer.directions) {
      if (corrupt === "optional") Object.assign(answer.directions[13], { pace: "leisurely", emotion: 12, intensity: null,
        instruction: "轻声说。", note: "x".repeat(301) });
      else if (corrupt === "missing") answer.directions.pop();
      else if (corrupt === "duplicate") answer.directions.push(answer.directions[0]);
      else if (corrupt === "unknown") answer.directions[13].id = "s999";
      else if (corrupt === "id-type") answer.directions[13].id = 14;
      else if (corrupt === "nonobject") answer.directions[13] = null;
    }
    return JSON.stringify(answer);
  };
  const plan = await ws.director.plan({ text });
  assert.deepEqual(plan.segments[13].direction, { instruction: "轻声说。" });
  const module = plan.modules.find((item) => item.slot === "speechDirection");
  assert.equal(module.calls, 1, "one batch, zero repair calls");
  assert.equal(module.diagnostics.length, 4);
  for (const field of ["pace", "emotion", "intensity", "note"]) assert(module.diagnostics.some((item) => item.includes(`optional ${field}`)));
  assert.equal(server.chatRequests().at(-1).body.response_format.type, "json_object", "existing adapter uses JSON mode, not schema constraints");
  const script = vox.scripts.update(vox.scripts.arrange(vox.scripts.create({ text }), plan).script, { narrator: { presetId: "vivian-preset" } });
  assert.equal((await ws.scripts.execute(script)).status, "completed", "optional failures do not block useful speech");
  for (corrupt of ["missing", "duplicate", "unknown", "id-type", "nonobject"]) {
    const before = server.chatRequests().length;
    await assert.rejects(ws.director.plan({ text }), { code: "VALIDATION" }, corrupt);
    assert.equal(server.chatRequests().length - before, 2, "required structure fails without repair or further calls");
  }
});

test("OpenAI reasoning models receive the supported completion cap; compatible legacy models keep max_tokens", async (t) => {
  const { server, config, ws } = await setup(t);
  for (const model of ["gpt-5.4-mini", "o3", "gpt-4.1-mini", "test"]) {
    config.services.update("llm", { model });
    config.director.update({ settings: { maxTokens: 4096 } });
    await ws.director.plan({ text: "雨落在窗前。" });
    const bodies = server.chatRequests().slice(-2).map((request) => request.body);
    for (const body of bodies) {
      const modern = model === "gpt-5.4-mini" || model === "o3";
      assert.equal(body.max_completion_tokens, modern ? 4096 : undefined);
      assert.equal(body.max_tokens, modern ? undefined : 4096);
    }
  }
});

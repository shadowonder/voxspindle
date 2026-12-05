// M10: non-speakable source ranges and partial-run recovery. A standalone punctuation-only paragraph is never sent to a
// TTS service as a request of its own; the Script, its offsets and annotations stay unchanged; pacing keeps one pause per
// join. A partial run keeps its completed audio and a retry generates only the failed parts. No network beyond 127.0.0.1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
async function setup(t) {
  const server = await startFakeSpeechServer({ model });
  const vox = await createVoxSpindle();
  t.after(async () => { await vox.close(); await server.close(); });
  const config = vox.configurations.create({ name: "Boundaries" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model });
  for (const [id, speaker] of [["ryan", "Ryan"], ["vivian", "Vivian"]]) config.voices.create({ id, name: speaker, serviceId: "tts", source: { type: "native", speaker } });
  return { server, vox, config, ws: vox.workspaces.transient({ configuration: config }) };
}
const inputs = (server) => server.speechRequests().map((item) => item.body.input);
const at = (text, part) => { const start = text.indexOf(part); assert.ok(start >= 0); return { start, end: start + part.length }; };

const story = "“实验已经结束了，接下来你想做什么就做什么吧……”\n\n塞西莉娅的话毫不客气。\n\n反思之后，他开始了新一轮的炼金……\n\n……\n\n……\n\n细碎的银色颗粒在容器中缓缓流动。";

test("standalone ellipsis paragraphs are not synthesized; punctuation inside speech, source, annotations and pacing are kept", async (t) => {
  const { server, vox, ws } = await setup(t);
  let script = vox.scripts.create({ text: story, narrator: { voiceId: "ryan" } });
  script = vox.scripts.assign(script, at(story, "“实验已经结束了，接下来你想做什么就做什么吧……”"), { target: { voiceId: "vivian" } }).script;
  // An annotation that covers only a standalone ellipsis paragraph stays in the Script but needs no request.
  const lone = story.indexOf("\n……\n") + 1;
  script = vox.scripts.assign(script, { start: lone, end: lone + 2 }, { target: { voiceId: "vivian" } }).script;
  const before = JSON.stringify(script);
  const plan = ws.scripts.plan(script);
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.segments.map((segment) => segment.text),
    ["实验已经结束了，接下来你想做什么就做什么吧……", "塞西莉娅的话毫不客气。", "反思之后，他开始了新一轮的炼金……", "细碎的银色颗粒在容器中缓缓流动。"]);
  const run = await ws.scripts.execute(script);
  assert.equal(JSON.stringify(script), before, "the Script is not changed by execution");
  assert.equal(run.status, "completed");
  assert.deepEqual(inputs(server), plan.segments.map((segment) => segment.text));
  assert.ok(inputs(server).every((input) => /[\p{L}\p{N}]/u.test(input)), "every request has something to speak");
  // One paragraph pause at each join, including the join across the two ellipsis paragraphs (never summed).
  assert.deepEqual(run.output.parts.slice(0, -1).map((part) => part.pause), Array(3).fill({ ms: 700, rule: "paragraph" }));
  // An explicit override placed inside the ellipsis paragraphs still applies to the next spoken join.
  const paused = vox.scripts.pause(script, story.lastIndexOf("……"), 1200);
  assert.deepEqual((await ws.scripts.execute(paused)).output.parts[2].pause, { ms: 1200, rule: "override" });
  // A range holding only punctuation has nothing to generate.
  await assert.rejects(ws.scripts.execute(script, { range: { start: lone, end: lone + 2 } }), { code: "VALIDATION", message: /Nothing is spoken/ });
});

test("zero paragraph pause and long text: punctuation-only technical chunks are dropped, never requested", async (t) => {
  const { server, vox, ws } = await setup(t);
  const text = `${"这是一个足够长的句子，用来触发技术分段。".repeat(4)}\n……\n${"后面还有更多的内容需要朗读。".repeat(4)}`;
  const script = vox.scripts.create({ text, narrator: { voiceId: "ryan" }, pacing: { paragraphMs: 0 } });
  const run = await ws.scripts.execute(script);
  assert.equal(run.status, "completed");
  assert.ok(inputs(server).length >= 1);
  assert.ok(inputs(server).every((input) => /[\p{L}\p{N}]/u.test(input) && input.trim() !== "……"), JSON.stringify(inputs(server)));
});

test("empty, whitespace-only and punctuation-only Scripts are refused truthfully without any request", async (t) => {
  const { server, vox, ws } = await setup(t);
  for (const text of ["", "   \n\n  ", "……", "......\n\n...", "！？", "…\n\n……"]) {
    const script = vox.scripts.create({ text, narrator: { voiceId: "ryan" } });
    assert.equal(ws.scripts.check(script).ready, false, JSON.stringify(text));
    assert.equal(ws.scripts.check(script).issues[0].code, "script.nothing");
    await assert.rejects(ws.scripts.execute(script), { code: "VALIDATION" });
  }
  // Ordinary speech with punctuation and digits is still spoken as written.
  await ws.scripts.execute(vox.scripts.create({ text: "我不知道……", narrator: { voiceId: "ryan" } }));
  await ws.scripts.execute(vox.scripts.create({ text: "2026！", narrator: { voiceId: "ryan" } }));
  assert.deepEqual(inputs(server), ["我不知道……", "2026！"]);
});

test("partial run: 20 of 22 parts complete, a retry generates only the failed parts and assembles the complete output", async (t) => {
  const { server, vox, ws } = await setup(t);
  const lines = Array.from({ length: 22 }, (_, index) => `第${index + 1}段：这是一段普通的叙述。`);
  const text = lines.join("\n\n");
  const script = vox.scripts.create({ text, narrator: { voiceId: "ryan" } });
  server.state.failInputs = ["第7段", "第15段"];
  const partial = await ws.scripts.execute(script);
  assert.equal(partial.status, "partial");
  assert.equal(partial.output, undefined, "no assembled output from a partial run");
  assert.equal(partial.segments.filter((segment) => segment.status === "completed").length, 20);
  const failed = partial.segments.filter((segment) => segment.status === "failed");
  assert.deepEqual(failed.map((segment) => partial.plan.segments.find((item) => item.id === segment.id).text), [lines[6], lines[14]]);
  assert.match(failed[0].error.message, /HTTP 500/);
  assert.ok(partial.segments.filter((segment) => segment.status === "completed").every((segment) => segment.audio?.bytes?.length));
  // The service recovers; resuming the same run requests only the two failed parts and never calls an LLM.
  server.state.failInputs = [];
  const count = server.speechRequests().length;
  const done = await ws.director.execute({ run: partial });
  assert.deepEqual(inputs(server).slice(count), [lines[6], lines[14]]);
  assert.equal(done.status, "completed");
  assert.equal(done.output.parts.length, 22);
  assert.deepEqual(done.output.parts.slice(0, -1).map((part) => part.pause.rule), Array(21).fill("paragraph"));
  assert.equal(server.chatRequests().length, 0);
  // Executing the unchanged Script again (a new run) reuses every cached part: no request at all.
  const again = await ws.scripts.execute(script);
  assert.equal(again.status, "completed");
  assert.equal(server.speechRequests().length, count + 2);
});

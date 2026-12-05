// M7 Director with Scripts: Directing Instructions (schema 4 only when set), Director Context and proposals in the same
// LLM calls, authorized omissions, and arranging a plan into a Script that is then executed without any LLM request.
// A scripted LLM and fake speech servers; no network beyond 127.0.0.1.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { scriptedDirector, promptKind } from "./fixtures/fake-director.mjs";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const story = 'John walked into the kitchen.\n"Good morning," he said.\nHannah looked up from her book. "You\'re late again."\n"I know," John replied.';
const storyScript = (extra = {}) => ({
  speakers: [[/Good morning|I know/, "John"], [/late again/, "Hannah"]],
  characters: {
    John: { name: "John", existingId: "john" },
    Hannah: { name: "Hannah", description: "John's flatmate", attributes: { gender: "female" } },
  },
  directions: [[/late again/, { emotion: "annoyed", intensity: "medium", pace: "fast", instruction: "Sound annoyed." }]],
  ...extra,
});

async function setup(t) {
  const server = await startFakeSpeechServer({ model });
  const folder = await mkdtemp(join(tmpdir(), "vox-m7d-"));
  const vox = await createVoxSpindle();
  t.after(async () => { await vox.close(); await server.close(); await rm(folder, { recursive: true, force: true }); });
  const config = vox.configurations.create({ name: "Directed" });
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model });
  config.services.create({ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: server.endpoint, model: "qwen3:8b" });
  config.attributes.create({ id: "gender", name: "Gender", type: "select", options: ["male", "female", "unknown"], voiceAttribute: "gender" });
  for (const [id, speaker, gender] of [["ryan", "Ryan", "male"], ["vivian", "Vivian", "female"], ["serena", "Serena", "female"]]) {
    config.voices.create({ id, name: speaker, serviceId: "tts", source: { type: "native", speaker }, attributes: { gender } });
  }
  config.director.update({ enabled: true, serviceId: "llm", settings: { reasoning: "none", maxTokens: 2048 } });
  config.modules.set("semanticSegmentation", { implementation: "llm-segmentation" });
  config.modules.set("characterAnalysis", { implementation: "llm-character-analysis" });
  config.modules.set("voiceSelection", { implementation: "attribute-matching" });
  config.modules.set("speechDirection", { implementation: "llm-speech-direction" });
  const directory = join(folder, "ws");
  await mkdir(directory);
  const ws = await vox.workspaces.create(directory, { configuration: config });
  await ws.characters.create({ id: "john", name: "John", attributes: { gender: "male" }, voice: { voiceId: "ryan" } });
  return { server, folder, directory, vox, config, ws };
}
const prompts = (director) => director.calls.map((call) => call.prompt);
const errorsOf = (plan) => [...plan.issues, ...plan.characters.flatMap((item) => item.issues), ...plan.segments.flatMap((item) => item.issues)]
  .filter((issue) => issue.severity === "error");

test("Directing Instructions: optional configuration text; schema 4 is written only while instructions are set", async (t) => {
  const { vox, config, folder } = await setup(t);
  assert.equal(config.schemaVersion, 3);
  assert.equal(config.director.get().instructions, undefined);
  config.director.update({ instructions: "Read slowly. Leave out speaker attributions such as “he said”." });
  assert.deepEqual([config.schemaVersion, config.toJSON().version], [4, 4]);
  const path = join(folder, "directed.vox");
  await config.save(path);
  assert.deepEqual([(await vox.configurations.inspect(path)).schemaVersion], [4]);
  const reopened = await vox.configurations.open(path);
  assert.equal(reopened.director.get().instructions, "Read slowly. Leave out speaker attributions such as “he said”.");
  reopened.director.update({ instructions: null });
  assert.equal(reopened.schemaVersion, 3, "clearing them returns to the schema older Libraries read");
  await reopened.save(path, { overwrite: true });
  assert.equal((await vox.configurations.inspect(path)).schemaVersion, 3);
  reopened.close();
  // Bounded text; schema 3 documents cannot carry them.
  assert.throws(() => config.director.update({ instructions: "x".repeat(8001) }), { code: "VALIDATION" });
  assert.throws(() => vox.configurations.load({ ...config.toJSON(), version: 3 }), { code: "VALIDATION", message: /schema version 4/ });
});

test("prompts: instructions and Director Context reach every LLM module in the same calls; without them the built-in prompts are unchanged", async (t) => {
  const { server, config, ws } = await setup(t);
  // Baseline: neither instructions nor context.
  let director = scriptedDirector(storyScript());
  server.state.chat = director;
  await ws.director.plan({ text: story });
  const baseline = prompts(director);
  assert.equal(baseline.some((prompt) => /Directing Instructions|Director Context/.test(prompt)), false);

  config.director.update({ instructions: "Keep John dry and understated." });
  await ws.context.update({ setting: "a shared flat in Leeds", period: "1990s" });
  director = scriptedDirector(storyScript());
  server.state.chat = director;
  const plan = await ws.director.plan({ text: story });
  assert.equal(director.calls.length, baseline.length, "no extra LLM call");
  for (const prompt of prompts(director)) {
    assert.match(prompt, /Directing Instructions from the user[^\n]*:\nKeep John dry and understated\./);
    assert.match(prompt, /Director Context[^\n]*:\n\{"setting":"a shared flat in Leeds","period":"1990s"\}/);
  }
  assert.equal(plan.segments.some((segment) => segment.omitted), false);
  assert.equal(plan.contextProposals, undefined);

});

/** The scripted LLM, marking segmentation units that match `pattern` as omitted and proposing a context sentence. */
function omittingDirector(pattern, proposal) {
  const director = scriptedDirector(storyScript());
  const answer = (body) => {
    const text = director(body);
    const prompt = body.messages.at(-1).content;
    const kind = promptKind(prompt);
    const value = JSON.parse(text);
    if (kind === "segmentation") {
      const lines = prompt.slice(prompt.indexOf("Units to label:\n") + 16).split("\n");
      for (const unit of value.units) {
        const line = lines.find((item) => item.startsWith(`${unit.id}: `));
        if (line && pattern.test(line.slice(unit.id.length + 2))) unit.omit = true;
      }
    }
    if (proposal && kind === "characters") value.context = proposal;
    return JSON.stringify(value);
  };
  answer.calls = director.calls;
  return answer;
}

test("omissions: proposed omissions are kept only when authorized; the source is unchanged and the omitted text is never spoken", async (t) => {
  const { server, config, ws } = await setup(t);
  config.director.update({ instructions: "Leave out speaker attributions such as “he said”." });
  const attribution = /^(he said|John replied)\.$/;

  // Not authorized: spoken in full, with a diagnostic.
  server.state.chat = omittingDirector(attribution);
  let plan = await ws.director.plan({ text: story });
  assert.equal(plan.segments.some((segment) => segment.omitted), false);
  assert.ok(plan.modules[0].diagnostics.some((item) => /not authorized/.test(item)));
  assert.equal(server.state.chat.calls[0].prompt.includes("\"omit\": true"), false);

  // Authorized: the segmentation prompt allows it, and the plan marks the segments.
  server.state.chat = omittingDirector(attribution);
  plan = await ws.director.plan({ text: story, omissions: true });
  assert.ok(server.state.chat.calls[0].prompt.includes("\"omit\": true"));
  assert.deepEqual(plan.segments.filter((segment) => segment.omitted).map((segment) => segment.text), ["he said.", "John replied."]);
  assert.equal(plan.source.text, story);
  const applied = (await ws.director.apply(plan)).plan;
  assert.equal(applied.ready, true);
  const before = server.speechRequests().length;
  const run = await ws.director.execute({ plan: applied });
  assert.equal(run.status, "completed");
  assert.equal(run.segments.length, 5);
  const spoken = server.speechRequests().slice(before).map((item) => item.body.input);
  assert.equal(spoken.some((input) => /he said|John replied/.test(input)), false);
});

test("arrange: a plan becomes Director ranges and omissions on the Script, manual work is kept, and execution needs no LLM", async (t) => {
  const { server, vox, config, ws } = await setup(t);
  config.director.update({ instructions: "Leave out speaker attributions." });
  await ws.context.update("John and Hannah share a flat.");
  let script = vox.scripts.create({ name: "Kitchen", text: story, narrator: { voiceId: "serena" } });
  // The consumer's own decision first: the first narration line in another voice.
  const first = { start: 0, end: story.indexOf("\n") };
  script = vox.scripts.assign(script, first, { target: { voiceId: "vivian" } }).script;

  server.state.chat = omittingDirector(/^(he said|John replied)\.$/, "John is always late in the mornings.");
  const plan = await ws.director.plan({ text: script.source.text, omissions: true, proposeContext: true });
  const llmCalls = server.chatRequests().length;
  assert.deepEqual(plan.contextProposals, [{ slot: "characterAnalysis", text: "John is always late in the mornings." }]);
  assert.equal((await ws.context.get()).content, "John and Hannah share a flat.", "proposals are not stored by themselves");

  // Before applying, Hannah is only proposed: her line is skipped, John's lines are arranged.
  let result = vox.scripts.arrange(script, plan);
  assert.deepEqual(result.skipped.map((item) => item.reason.startsWith("Hannah")), [true]);
  // Applying creates Hannah; arranging again replaces the earlier Director work.
  const applied = (await ws.director.apply(plan)).plan;
  result = vox.scripts.arrange(result.script, applied);
  assert.deepEqual(result.skipped, []);
  script = result.script;
  const hannah = ws.characters.list().find((item) => item.name === "Hannah").id;
  assert.deepEqual(script.ranges.map((range) => [story.slice(range.start, range.end), range.origin, range.characterId ?? range.target?.voiceId]), [
    ["John walked into the kitchen.", "manual", "vivian"], ['"Good morning,"', "director", "john"],
    [`"You're late again."`, "director", hannah], ['"I know,"', "director", "john"]]);
  // M10 follow-up: the Script keeps Director's provider-independent intent, never the delivery resolved for one model.
  assert.deepEqual(script.ranges[2].direction, { emotion: "annoyed", intensity: "medium", pace: "fast", instruction: "Sound annoyed." });
  assert.equal(script.ranges[2].delivery, undefined);
  assert.equal(script.version, 2);
  assert.deepEqual(script.omissions.map((item) => [story.slice(item.start, item.end), item.origin]), [["he said.", "director"], ["John replied.", "director"]]);
  assert.ok(result.changes.some((change) => change.action === "removed"), "earlier Director ranges are reported as replaced");

  // A manual change inside Director work survives the next arrangement; replaceManual overrides it.
  const late = { start: story.indexOf("You're"), end: story.indexOf("You're") + 6 };
  script = vox.scripts.assign(script, late, { target: { voiceId: "serena" } }).script;
  const again = vox.scripts.arrange(script, applied).script;
  assert.deepEqual(again.ranges.filter((range) => range.origin === "manual").map((range) => story.slice(range.start, range.end)),
    ["John walked into the kitchen.", "You're"]);
  assert.equal(vox.scripts.arrange(script, applied, { replaceManual: true }).script.ranges.some((range) => range.origin === "manual"), false);
  assert.equal(vox.scripts.arrange(script, applied, { omissions: false }).script.omissions.length, 2, "existing omissions are kept as they are");
  assert.throws(() => vox.scripts.arrange(vox.scripts.create({ text: "Other text." }), applied), { code: "VALIDATION", message: /another text/ });

  // The arranged Script executes, re-executes and regenerates without repeating analysis.
  const run = await ws.scripts.execute(again, { save: true });
  assert.equal(run.status, "completed");
  const redo = await ws.director.regenerate(run, { range: late });
  assert.equal(redo.status, "completed");
  assert.equal(server.chatRequests().length, llmCalls, "no LLM request after planning");
  const spoken = server.speechRequests().map((item) => item.body);
  assert.equal(spoken.some((body) => /he said|John replied/.test(body.input)), false);
  assert.ok(spoken.some((body) => body.voice === "Vivian" && body.input === "John walked into the kitchen."));
  assert.ok(spoken.some((body) => body.voice === "Ryan" && body.input === "Good morning,"));
  assert.ok(spoken.some((body) => body.voice === "Serena" && body.input === "You're"));
  // The Script and its run are separate records.
  const saved = await ws.scripts.save(again);
  assert.deepEqual((await ws.runs.list({ scriptId: saved.id })).map((item) => item.id), [run.id]);
  assert.equal(JSON.parse(await readFile(join(ws.directory, "scripts", `${saved.id}.json`), "utf8")).format, "voxspindle.script");
});

test("an imperfect but valid Director result is usable as is and corrected by a manual range, without engineering intervention", async (t) => {
  const { server, vox, ws } = await setup(t);
  // The model attributes Hannah's line to John: valid output, wrong semantics.
  server.state.chat = scriptedDirector(storyScript({ speakers: [[/Good morning|I know|late again/, "John"]] }));
  let script = vox.scripts.create({ text: story, narrator: { voiceId: "serena" } });
  const plan = await ws.director.plan({ text: story });
  assert.equal(plan.ready, true);
  assert.deepEqual(errorsOf(plan), []);
  script = vox.scripts.arrange(script, (await ws.director.apply(plan)).plan).script;
  const late = { start: story.indexOf('"You'), end: story.indexOf('again."') + 7 };
  assert.equal(script.ranges.find((range) => range.start === late.start).characterId, "john");
  // The user corrects it; the correction is manual and survives re-arranging the same plan.
  await ws.characters.create({ id: "hannah", name: "Hannah", voice: { voiceId: "vivian" } });
  script = vox.scripts.assign(script, late, { characterId: "hannah" }).script;
  script = vox.scripts.arrange(script, plan).script;
  assert.deepEqual(script.ranges.filter((range) => range.characterId === "hannah").map((range) => [range.start, range.end, range.origin]),
    [[late.start, late.end, "manual"]]);
  const run = await ws.scripts.execute(script);
  assert.equal(run.status, "completed");
  assert.ok(server.speechRequests().some((item) => item.body.voice === "Vivian" && item.body.input === "You're late again."));
});

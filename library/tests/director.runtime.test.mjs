// M6 Director runtime: planning, validation, correction, application, execution, runs and the speech cache, with a
// scripted LLM and fake speech servers. No network beyond 127.0.0.1.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { scriptedDirector } from "./fixtures/fake-director.mjs";
import { startFakeSpeechServer, wav } from "./fixtures/fake-speech-server.mjs";
import { startMlxAudio } from "./fixtures/provider-servers.mjs";

const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const kokoro = "mlx-community/Kokoro-82M-bf16";
const secret = "llm-secret-token-123";

const story = 'John walked into the kitchen.\n"Good morning," he said.\nHannah looked up from her book. "You\'re late again."\n"I know," John replied.';
const storyScript = () => ({
  speakers: [[/Good morning|I know/, "John"], [/late again/, "Hannah"]],
  characters: {
    John: { name: "John", existingId: "john" },
    Hannah: { name: "Hannah", description: "John's flatmate", attributes: { gender: "female", age: "teen", height: "tall" } },
  },
  directions: [[/late again/, { emotion: "annoyed", intensity: "medium", pace: "fast", instruction: "Sound annoyed." }]],
});

/** A configuration with four Qwen voices, two mapped attributes and (optionally) Director with all four modules. */
async function setup(t, { director = true, voiceSelection = "attribute-matching", workspace = true, cache } = {}) {
  const server = await startFakeSpeechServer({ model, token: secret });
  const folder = await mkdtemp(join(tmpdir(), "vox-m6-"));
  const vox = await createVoxSpindle();
  t.after(async () => { await vox.close(); await server.close(); await rm(folder, { recursive: true, force: true }); });
  const config = vox.configurations.create({ name: "Story" });
  config.credentials.set("key", secret);
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model,
    authentication: { mode: "bearer", credentialRef: "stored:key" } });
  config.services.create({ id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: server.endpoint, model: "qwen3:8b",
    authentication: { mode: "bearer", credentialRef: "stored:key" } });
  config.attributes.create({ id: "gender", name: "Gender", type: "select", options: ["male", "female", "unknown"], voiceAttribute: "gender" });
  config.attributes.create({ id: "age", name: "Age", type: "select", options: ["child", "young", "adult", "elderly"], voiceAttribute: "age" });
  for (const [id, speaker, gender, age] of [["ryan", "Ryan", "male", "young"], ["vivian", "Vivian", "female", "young"],
    ["serena", "Serena", "female", "adult"], ["uncle-fu", "Uncle_Fu", "male", "elderly"]]) {
    config.voices.create({ id, name: speaker, serviceId: "tts", source: { type: "native", speaker }, attributes: { gender, age } });
  }
  if (director) {
    config.director.update({ enabled: true, serviceId: "llm", settings: { reasoning: "none", maxTokens: 2048 } });
    config.modules.set("semanticSegmentation", { implementation: "llm-segmentation" });
    config.modules.set("characterAnalysis", { implementation: "llm-character-analysis" });
    if (voiceSelection) config.modules.set("voiceSelection", { implementation: voiceSelection });
    config.modules.set("speechDirection", { implementation: "llm-speech-direction" });
  }
  const directory = join(folder, "ws");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(directory);
  const ws = workspace ? await vox.workspaces.create(directory, { configuration: config, ...(cache && { cache }) }) : undefined;
  if (ws) await ws.characters.create({ id: "john", name: "John", aliases: ["Johnny"], attributes: { gender: "male" }, voice: { voiceId: "ryan" } });
  return { server, folder, directory, vox, config, ws };
}
const chatBodies = (server) => server.chatRequests().map((item) => item.body);
const speechBodies = (server) => server.speechRequests().map((item) => item.body);
const errorsOf = (plan) => [...plan.issues, ...plan.characters.flatMap((item) => item.issues), ...plan.segments.flatMap((item) => item.issues)]
  .filter((issue) => issue.severity === "error");

test("plan: a narrative becomes seven ordered, covering segments with reused, proposed and narrator characters; nothing is saved", async (t) => {
  const { server, config, ws, directory } = await setup(t);
  const director = scriptedDirector(storyScript());
  server.state.chat = director;
  const before = await readFile(join(directory, "workspace.json"), "utf8");
  const configBefore = JSON.stringify(config.toJSON());
  const stages = [];
  const plan = await ws.director.plan({ text: story, onProgress: (event) => stages.push(event.stage) });

  // Segments: order, exact source ranges, explicit transforms, kinds and speakers.
  assert.equal(plan.segments.length, 7);
  assert.deepEqual(plan.segments.map((segment) => [segment.order, segment.kind, segment.text]), [
    [1, "narration", "John walked into the kitchen."], [2, "dialogue", "Good morning,"], [3, "narration", "he said."],
    [4, "narration", "Hannah looked up from her book."], [5, "dialogue", "You're late again."], [6, "dialogue", "I know,"],
    [7, "narration", "John replied."]]);
  for (const segment of plan.segments) {
    const source = story.slice(segment.start, segment.end);
    assert.equal(segment.transforms.includes("quotes") ? source.slice(1, -1).trim() : source.trim(), segment.text);
    assert.equal(segment.language, "und");
  }
  for (let index = 1; index < plan.segments.length; index++) {
    assert(plan.segments[index].start >= plan.segments[index - 1].end, "ordered, non-overlapping");
    assert.equal(story.slice(plan.segments[index - 1].end, plan.segments[index].start).trim(), "", "gaps are only whitespace");
  }
  assert.deepEqual([plan.source.text, plan.source.characters], [story, [...story].length]);

  // Characters: John reused (no proposal), Hannah proposed with validated attributes only, a proposed narrator.
  const byName = Object.fromEntries(plan.characters.map((character) => [character.name, character]));
  assert.deepEqual([byName.John.status, byName.John.characterId, byName.John.proposal], ["existing", "john", undefined]);
  assert.deepEqual(byName.Hannah.proposal.create.attributes, { gender: "female" }, "an invalid option and an unknown attribute are dropped");
  assert.equal(byName.Hannah.proposal.dropped.length, 2);
  assert.equal(byName.Hannah.status, "proposed");
  assert.equal(plan.narrator, byName.Narrator.ref);
  assert.equal(byName.Narrator.proposal.create.id, "narrator");
  assert.deepEqual(plan.segments.map((segment) => byName.John.ref === segment.character ? "J" : byName.Hannah.ref === segment.character ? "H" : "N").join(""), "NJNNHJN");

  // Voices: the existing assignment wins; Hannah is cast on an intrinsic female voice; the narrator gets an unused voice.
  assert.deepEqual([byName.John.voice.origin, byName.John.voice.voiceId], ["assigned", "ryan"]);
  assert.equal(byName.Hannah.voice.origin, "selected");
  assert.equal(config.voices.get(byName.Hannah.voice.voiceId).attributes.gender, "female");
  assert.notEqual(byName.Narrator.voice.voiceId, "ryan");

  // Direction: mapped onto a real control (Qwen CustomVoice instructions) as a per-segment override.
  const annoyed = plan.segments[4];
  assert.deepEqual(annoyed.direction, { emotion: "annoyed", intensity: "medium", pace: "fast", instruction: "Sound annoyed." });
  assert.deepEqual(annoyed.delivery, { instructions: "Sound annoyed." });
  assert.equal(plan.segments[0].direction, undefined, "no direction, no override");
  assert.deepEqual(plan.segments[0].delivery, {});

  // Ready, inspectable, with module provenance.
  assert.equal(plan.ready, true, JSON.stringify(errorsOf(plan)));
  assert.deepEqual(plan.modules.map((module) => [module.slot, module.implementation]), [["semanticSegmentation", "llm-segmentation"],
    ["characterAnalysis", "llm-character-analysis"], ["voiceSelection", "attribute-matching"], ["speechDirection", "llm-speech-direction"]]);
  assert(plan.modules.filter((module) => module.serviceId).every((module) => module.model === "qwen3:8b" && /^[0-9a-f]{64}$/.test(module.promptSha256)));
  assert(stages.includes("semanticSegmentation") && stages.includes("speechDirection") && stages.at(-1) === "validation");

  // The configured model and reasoning setting reach the LLM; credentials never reach the plan.
  assert.equal(director.calls.length, 3);
  assert(chatBodies(server).every((body) => body.model === "qwen3:8b" && body.reasoning_effort === "none"));
  assert.equal(JSON.stringify(plan).includes(secret), false);

  // Planning persisted nothing: no characters, no files, no configuration change.
  assert.deepEqual(ws.characters.list().map((item) => item.id), ["john"]);
  assert.equal(await readFile(join(directory, "workspace.json"), "utf8"), before);
  assert.deepEqual((await readdir(directory)).sort(), ["workspace.json"]);
  assert.equal(JSON.stringify(config.toJSON()), configBefore);
  assert.equal(server.speechRequests().length, 0);
  const validation = ws.director.validate(plan);
  assert.equal(validation.ready, true);
  assert.deepEqual(validation.issues.map((issue) => [issue.severity, issue.code, issue.segmentId]), [["warning", "direction.unsupported", "s5"]]);
});

test("apply, execute, cache, stale plans, regeneration, persistence and reopen", async (t) => {
  const { server, vox, config, ws, directory } = await setup(t);
  server.state.chat = scriptedDirector(storyScript());
  const plan = await ws.director.plan({ text: story });

  // Apply: proposals become characters with their selected voices; references are renamed to real IDs.
  const applied = await ws.director.apply(plan);
  assert.deepEqual(applied.created.sort(), ["hannah", "narrator"]);
  assert.deepEqual(applied.skipped, []);
  const hannah = ws.characters.get("hannah");
  assert.deepEqual([hannah.attributes, hannah.description, hannah.voice.type], [{ gender: "female" }, "John's flatmate", "voice"]);
  assert.equal(ws.characters.get("john").voice.voiceId, "ryan", "an existing assignment is never replaced");
  assert(applied.plan.characters.every((character) => character.status === "existing" && character.ref === character.characterId));
  assert.equal(applied.plan.narrator, "narrator");
  assert.equal(applied.plan.ready, true);

  // Execute with persistence.
  const progress = [];
  const run = await ws.director.execute({ plan: applied.plan, save: true, name: "Kitchen", onProgress: (event) => progress.push(event) });
  assert.equal(run.status, "completed");
  assert.equal(run.saved, true);
  assert(run.segments.every((segment) => segment.status === "completed" && segment.audio.size > 44 && segment.chunks.length === 1));
  assert.equal(run.output.format, "wav");
  assert.equal(run.output.parts.length, 7);
  assert.deepEqual(run.output.parts.map((part) => part.segmentId), plan.segments.map((segment) => segment.id));
  assert(run.output.durationSeconds > 7 * 0.1, "seven parts and their pauses");
  assert.equal(server.speechRequests().length, 7);
  const bodies = speechBodies(server);
  assert.equal(bodies[4].instructions, "Sound annoyed.", "the direction reached the request");
  assert.deepEqual(bodies.map((body) => body.voice), ["Ryan", "Ryan", "Ryan", "Ryan", "Ryan", "Ryan", "Ryan"].map((name, index) =>
    [0, 2, 3, 6].includes(index) ? config.voices.get(ws.characters.get("narrator").voice.voiceId).source.speaker
      : index === 4 ? config.voices.get(hannah.voice.voiceId).source.speaker : name));
  assert(progress.some((event) => event.stage === "speech" && event.segmentId === "s7"));
  const files = (await readdir(join(directory, "runs", run.id))).sort();
  assert.deepEqual(files, ["output.wav", "run.json", "s1.wav", "s2.wav", "s3.wav", "s4.wav", "s5.wav", "s6.wav", "s7.wav"]);
  const record = await readFile(join(directory, "runs", run.id, "run.json"), "utf8");
  assert.equal(record.includes(secret), false, "no credential in the run record");
  assert.equal(record.includes("\"bytes\":{"), false, "audio bytes are not stored in JSON");
  const state = JSON.parse(await readFile(join(directory, "workspace.json"), "utf8"));
  assert.equal(state.version, 1, "workspace.json keeps its M5 format");
  assert.equal(JSON.stringify(state).includes(run.id), false, "runs live outside workspace.json");

  // Cache: the same plan again reuses every chunk; nothing is requested.
  const again = await ws.director.execute({ plan: applied.plan });
  assert.equal(again.status, "completed");
  assert(again.segments.every((segment) => segment.chunks.every((chunk) => chunk.cached)));
  assert.equal(server.speechRequests().length, 7);
  const cacheFiles = await readdir(join(directory, "cache", "speech"));
  for (const name of cacheFiles.filter((file) => file.endsWith(".json"))) {
    assert.equal((await readFile(join(directory, "cache", "speech", name), "utf8")).includes(secret), false, "no credential in the cache");
  }
  assert.equal((await ws.cache.stats()).entries, 7);
  // Bypass: generated again, the cache is neither read nor written.
  await ws.director.execute({ plan: applied.plan, segments: ["s1"], cache: "bypass" });
  assert.equal(server.speechRequests().length, 8);

  // A configuration change makes the plan stale: validation says so and execution refuses it.
  config.voices.update("ryan", { source: { type: "native", speaker: "Eric" } });
  const stale = ws.director.validate(applied.plan);
  assert.equal(stale.ready, false);
  assert.deepEqual([...new Set(stale.issues.filter((issue) => issue.severity === "error").map((issue) => issue.code))], ["plan.stale"]);
  assert.deepEqual(stale.issues.filter((issue) => issue.code === "plan.stale").map((issue) => issue.segmentId), ["s2", "s6"]);
  await assert.rejects(ws.director.execute({ plan: applied.plan }), { code: "VALIDATION", message: /stale|changed/i });
  // Revising adopts the change; only John's lines are generated again (the cache key includes the speaker).
  const revised = ws.director.revise(applied.plan);
  assert.equal(revised.ready, true);
  const third = await ws.director.execute({ plan: revised });
  assert.equal(third.status, "completed");
  assert.equal(server.speechRequests().length, 10);
  assert.deepEqual(speechBodies(server).slice(-2).map((body) => [body.voice, body.input]), [["Eric", "Good morning,"], ["Eric", "I know,"]]);

  // Regenerate one segment of the saved run (it refreshes the cache by default) with the revised plan.
  const regenerated = await ws.director.regenerate(run, { segments: ["s5"], plan: revised });
  assert.equal(regenerated.status, "completed");
  assert.equal(server.speechRequests().length, 11);
  assert.equal(regenerated.segments.find((segment) => segment.id === "s5").attempts, 2);
  assert(regenerated.output);

  // Reopen: the run, its audio and the cache are still there.
  await ws.close();
  const reopened = await vox.workspaces.open(directory, { configuration: config });
  const runs = await reopened.runs.list();
  assert.deepEqual(runs.map((item) => [item.id, item.name, item.status, item.segments, item.completed]), [[run.id, "Kitchen", "completed", 7, 7]]);
  const loaded = await reopened.runs.get(run.id);
  assert.equal(loaded.segments[0].audio.bytes, undefined, "audio is read on demand");
  const output = await reopened.runs.audio(run.id);
  assert.equal(Buffer.from(output.bytes).toString("latin1", 0, 4), "RIFF");
  assert.equal((await reopened.runs.audio(run.id, "s5")).bytes.length, loaded.segments[4].audio.size);
  assert.equal((await reopened.cache.stats()).entries >= 7, true);
  // A resumed run of a completed run has nothing to do and makes no request.
  const resumed = await reopened.director.execute({ run: loaded });
  assert.equal(resumed.status, "completed");
  assert.equal(server.speechRequests().length, 11);
  await reopened.runs.delete(run.id);
  assert.deepEqual(await reopened.runs.list(), []);
  await assert.rejects(stat(join(directory, "runs", run.id)), { code: "ENOENT" });
  await reopened.close();
});

test("characters: aliases resolve, ambiguous names are never merged, unknown IDs are not trusted, corrections resolve them", async (t) => {
  const { server, ws, config } = await setup(t);
  await ws.characters.create({ id: "hannah-smith", name: "Hannah Smith", aliases: ["Hannah"], attributes: { gender: "female" }, voice: { voiceId: "vivian" } });
  await ws.characters.create({ id: "hannah-jones", name: "Hannah Jones", aliases: ["Hannah"], attributes: { gender: "female" }, voice: { voiceId: "serena" } });
  await ws.characters.create({ id: "narrator", name: "Narrator", voice: { voiceId: "uncle-fu" } });
  server.state.chat = scriptedDirector({
    speakers: [[/Good morning|I know/, "Johnny"], [/late again/, "Hannah"]],
    // The model names John by his alias without an ID, gives Hannah no ID, and invents an ID for nobody.
    characters: { Johnny: { name: "Johnny", existingId: "ghost-id" }, Hannah: { name: "Hannah", attributes: { gender: "male" } } },
  });
  const plan = await ws.director.plan({ text: story });
  const john = plan.characters.find((character) => character.mentions.includes("Johnny"));
  assert.deepEqual([john.characterId, john.status], ["john", "existing"], "the alias resolves; the invented ID is ignored");
  const hannah = plan.characters.find((character) => character.mentions.includes("Hannah"));
  assert.equal(hannah.status, "ambiguous");
  assert.deepEqual(hannah.candidates.sort(), ["hannah-jones", "hannah-smith"]);
  assert.equal(hannah.characterId, undefined);
  assert.equal(plan.narrator, "narrator", "a workspace narrator is reused");
  assert.equal(plan.ready, false);
  assert(errorsOf(plan).some((issue) => issue.code === "character.ambiguous"));
  await assert.rejects(ws.director.execute({ plan }), { code: "VALIDATION" });
  // apply skips what is ambiguous and never touches existing characters' set values.
  const applied = await ws.director.apply(plan);
  assert(applied.skipped.some((item) => item.ref === hannah.ref));
  assert.equal(ws.characters.get("hannah-smith").attributes.gender, "female");
  assert.equal(ws.characters.list().length, 4);
  // A correction picks the character; its own assignment is used.
  const fixed = ws.director.revise(plan, { characters: [{ ref: hannah.ref, characterId: "hannah-jones" }] });
  assert.equal(fixed.ready, true, JSON.stringify(errorsOf(fixed)));
  const chosen = fixed.characters.find((character) => character.characterId === "hannah-jones");
  assert.deepEqual([chosen.voice.origin, chosen.voice.voiceId], ["assigned", "serena"]);
  // Manual segment and voice corrections.
  const manual = ws.director.revise(fixed, { segments: [{ id: "s3", character: "john" }], characters: [{ ref: "narrator", voice: { voiceId: "vivian" } }] });
  assert.equal(manual.segments[2].character, "john");
  assert.equal(manual.segments[2].origin, "manual");
  assert.deepEqual([manual.characters.find((item) => item.ref === "narrator").voice.origin, manual.characters.find((item) => item.ref === "narrator").voice.voiceId], ["manual", "vivian"]);
  assert.throws(() => ws.director.revise(fixed, { segments: [{ id: "s99", character: "john" }] }), { code: "VALIDATION" });
  assert.throws(() => ws.director.revise(fixed, { characters: [{ ref: "narrator", voice: { voiceId: "nobody" } }] }), { code: "VALIDATION" });
  assert.throws(() => ws.director.revise(fixed, { segments: [{ id: "s3", character: 5 }] }), { code: "VALIDATION" });
  // apply with a manual voice persists it only for a character without one.
  const result = await ws.director.apply(manual);
  assert.equal(ws.characters.get("narrator").voice.voiceId, "uncle-fu", "existing assignments are never replaced silently");
  assert.deepEqual(result.created, []);
  assert.equal(config.dirty, true, "only the test's own edits; Director never saves the configuration");
});

test("invalid model output fails at its stage and repair is explicit and bounded", async (t) => {
  const { server, ws, config } = await setup(t, { voiceSelection: "llm-voice-selection" });
  const script = storyScript();
  script.override = (kind) => kind === "segmentation" ? "{ broken" : undefined;
  server.state.chat = scriptedDirector(script);
  await assert.rejects(ws.director.plan({ text: story }), { code: "VALIDATION", operation: "director.semanticSegmentation" });
  assert.equal(server.chatRequests().length, 1);
  config.modules.set("semanticSegmentation", { implementation: "llm-segmentation", parameters: { retries: 1 } });
  await assert.rejects(ws.director.plan({ text: story }), { code: "VALIDATION", operation: "director.semanticSegmentation" });
  assert.equal(server.chatRequests().length, 3);

  script.override = (kind, prompt) => kind === "voices" && !prompt.includes("could not be used")
    ? JSON.stringify({ selections: [{ ref: "new:hannah", candidate: "voice:imaginary" }, { ref: "new:narrator", candidate: null }] })
    : undefined;
  server.state.chat = scriptedDirector(script);
  await assert.rejects(ws.director.plan({ text: story }), { code: "VALIDATION", operation: "director.voiceSelection" });
  config.modules.set("voiceSelection", { implementation: "llm-voice-selection", parameters: { retries: 1 } });
  const good = await ws.director.plan({ text: story });
  assert.equal(good.modules.find((module) => module.slot === "voiceSelection").calls, 2);
  assert.equal(good.ready, true, JSON.stringify(errorsOf(good)));

  for (const [kind, stage] of [["characters", "characterAnalysis"], ["direction", "speechDirection"]]) {
    script.override = (current) => current === kind ? "[]" : undefined;
    server.state.chat = scriptedDirector(script);
    await assert.rejects(ws.director.plan({ text: story }), { code: "VALIDATION", operation: `director.${stage}` });
  }
});

test("LLM failures are stage-specific: service errors, timeouts and cancellation; no silent fallback, nothing saved", async (t) => {
  const { server, ws, config, directory } = await setup(t);
  server.state.chat = { status: 500, detail: "model crashed" };
  await assert.rejects(ws.director.plan({ text: story }), (error) => error.operation === "director.semanticSegmentation" &&
    error.code === "PROVIDER" && !error.message.includes(secret));
  assert.equal(server.chatRequests().length, 1, "service failures are not retried");
  // Failure in a later stage names that stage.
  const base = scriptedDirector(storyScript());
  server.state.chat = (body) => { server.state.chat = { status: 503, detail: "overloaded" }; return base(body); };
  await assert.rejects(ws.director.plan({ text: story }), (error) => error.operation === "director.characterAnalysis");
  // Timeout.
  config.services.update("llm", { timeoutMs: 1000 });
  server.state.chat = base;
  server.state.delayMs = 3000;
  await assert.rejects(ws.director.plan({ text: story }), (error) => error.operation === "director.semanticSegmentation" && error.code === "TIMEOUT");
  // Cancellation.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(ws.director.plan({ text: story, signal: controller.signal }), { code: "CANCELLED" });
  server.state.delayMs = 0;
  assert.deepEqual(ws.characters.list().map((item) => item.id), ["john"]);
  assert.deepEqual((await readdir(directory)).sort(), ["workspace.json"]);
});

test("prompts (M10): Director runs with built-in defaults and no saved template; a consumer module's own prompt runs through context.prompt", async (t) => {
  const { server, ws, config } = await setup(t);
  for (const slot of ["semanticSegmentation", "characterAnalysis", "voiceSelection", "speechDirection"]) config.modules.delete(slot);
  assert.equal(config.director.readiness().state, "ready");
  server.state.chat = scriptedDirector(storyScript());
  const plan = await ws.director.plan({ text: story });
  assert.deepEqual(plan.modules.map((item) => item.implementation),
    ["llm-segmentation", "llm-character-analysis", "attribute-matching", "llm-speech-direction"]);
  assert.equal(plan.ready, true);

  // The retained primitive: a registered implementation declares its own built-in prompt and calls it.
  const custom = { module: "semanticSegmentation", implementationId: "whole-text", version: "1", runtime: "available", service: "required",
    prompt: "optional", label: "Whole text", defaultPrompt: { name: "Whole", description: "", content: "MY OWN PROMPT {{units}}",
      variables: [{ name: "units", description: "", required: true }], output: { format: "json" }, settings: { temperature: 0.3 } },
    run: async ({ text }, context) => {
      const answer = await context.prompt({ units: text });
      context.log(`answer ${JSON.stringify(answer.output)}`);
      return { segments: [{ start: 0, end: text.length, kind: "narration", speaker: null }] };
    } };
  const vox = await createVoxSpindle({ implementations: { modules: [custom] } });
  t.after(() => vox.close());
  const own = vox.configurations.load(config.toJSON());
  own.credentials.set("key", secret);
  own.modules.set("semanticSegmentation", { implementation: "whole-text" });
  const transient = vox.workspaces.transient({ configuration: own });
  const before = server.chatRequests().length;
  server.state.chat = (body) => body.messages.at(-1).content.startsWith("MY OWN PROMPT") ? JSON.stringify({ ok: true })
    : scriptedDirector(storyScript())(body);
  const result = await transient.director.plan({ text: "A short narration." });
  const first = server.chatRequests()[before].body;
  assert(first.messages.at(-1).content.startsWith("MY OWN PROMPT A short narration."));
  assert.equal(first.temperature, 0.3);
  assert.equal(result.modules[0].implementation, "whole-text");
  assert(result.modules[0].diagnostics.includes('answer {"ok":true}'));
  config.director.update({ enabled: false });
  await assert.rejects(ws.director.plan({ text: story }), { code: "CONFLICT" });
});

/** A PCM16 WAV with `channels` channels. */
function pcmWav(frames, sampleRate, channels) {
  const data = frames * channels * 2;
  const bytes = Buffer.alloc(44 + data);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + data, 4); bytes.write("WAVE", 8); bytes.write("fmt ", 12);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(channels, 22); bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * channels * 2, 28); bytes.writeUInt16LE(channels * 2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(data, 40);
  for (let index = 0; index < frames * channels; index++) bytes.writeInt16LE(Math.round(Math.sin(index / 5) * 2000), 44 + index * 2);
  return new Uint8Array(bytes);
}

test("languages and delivery across providers: confirmed incompatibility blocks, unknown warns, unsupported direction is reported", async (t) => {
  const { server, config, ws } = await setup(t);
  const mlx = await startMlxAudio();
  t.after(() => mlx.close());
  config.services.create({ id: "kokoro", name: "Kokoro", kind: "tts", implementation: "mlx-audio", endpoint: mlx.endpoint, model: kokoro });
  config.voices.create({ id: "heart", name: "Heart", serviceId: "kokoro", source: { type: "native", speaker: "af_heart" }, attributes: { languages: "English", gender: "female" } });
  config.voices.create({ id: "adam", name: "Adam", serviceId: "kokoro", source: { type: "native", speaker: "am_adam" }, attributes: { gender: "male" } });
  await ws.characters.create({ id: "narrator", name: "旁白", voice: { voiceId: "vivian" } });
  await ws.characters.create({ id: "anna", name: "Anna", voice: { voiceId: "heart" } });
  await ws.characters.create({ id: "bob", name: "Bob", voice: { voiceId: "adam" } });
  const text = "故事开始了。\nAnna said, \"Get out of here!\"\n\"我不懂。\"Anna低声说。\nBob said, \"Hello there.\"";
  server.state.chat = scriptedDirector({
    speakers: [[/Get out|我不懂/, "Anna"], [/Hello/, "Bob"]],
    characters: { Anna: { name: "Anna", existingId: "anna" }, Bob: { name: "Bob", existingId: "bob" } },
    directions: [[/Get out/, { emotion: "angry", intensity: "high", pace: "fast" }], [/故事/, { emotion: "calm", instruction: "平静地讲述。" }]],
  });
  const draft = await ws.director.plan({ text });
  assert(draft.segments.every((segment) => segment.language === "und"));
  const plan = ws.director.revise(draft, { segments: draft.segments.map((segment) => ({
    id: segment.id, language: /[故事我不懂]/.test(segment.text) ? "zh" : "en",
  })) });
  const line = (words) => plan.segments.find((segment) => segment.text.includes(words));
  assert.deepEqual([line("故事").language, line("Get out").language, line("我不懂").language, line("Hello").language], ["zh", "en", "zh", "en"]);
  // An English-only Kokoro voice cannot speak Chinese: an error, not a silent substitute.
  assert(line("我不懂").issues.some((issue) => issue.code === "voice.language" && issue.severity === "error"));
  assert.equal(plan.characters.find((item) => item.ref === "anna").voice.voiceId, "heart");
  // A Kokoro voice without a recorded language: unknown, a warning.
  assert(line("Hello").issues.some((issue) => issue.code === "voice.language.unknown" && issue.severity === "warning"));
  // Kokoro has no instructions: the emotion is reported unsupported, the pace becomes its speed parameter.
  assert.deepEqual(line("Get out").delivery, { parameters: { speed: 1.1 } });
  assert.deepEqual(line("Get out").unsupported, ["emotion"]);
  assert(line("Get out").issues.some((issue) => issue.code === "direction.unsupported" && issue.severity === "warning"));
  // Qwen narration takes the instruction.
  assert.deepEqual(line("故事").delivery, { instructions: "平静地讲述。" });
  assert.equal(plan.ready, false);
  // Correct the Chinese line to the narrator; execution then reaches both providers with the mapped controls.
  const fixed = ws.director.revise(plan, { segments: [{ id: line("我不懂").id, character: "narrator" }] });
  assert.equal(fixed.ready, true, JSON.stringify(errorsOf(fixed)));
  const run = await ws.director.execute({ plan: fixed });
  assert.equal(run.status, "completed");
  const kokoroBodies = mlx.speech().map((item) => item.body);
  assert.deepEqual(kokoroBodies.map((body) => [body.input, body.voice, body.speed, body.lang_code, body.instruct]), [
    ["Get out of here!", "af_heart", 1.1, "a", undefined], ["Hello there.", "am_adam", undefined, "a", undefined]]);
  assert.equal(speechBodies(server).find((body) => body.input === "故事开始了。").instructions, "平静地讲述。");
  assert.equal(run.output.channels, 1);
  // A direction correction is mapped again without an LLM.
  const calm = ws.director.revise(fixed, { segments: [{ id: line("Get out").id, direction: { pace: "slow" } }] });
  assert.deepEqual(calm.segments.find((segment) => segment.text.includes("Get out")).delivery, { parameters: { speed: 0.9 } });
  // Voice selection never offers a voice that cannot speak the character's language.
  const chats = server.chatRequests().length;
  server.state.chat = scriptedDirector({ speakers: [[/./, "Mei"]], characters: { Mei: { name: "Mei", attributes: { gender: "female" } } } });
  const mei = await ws.director.plan({ text: "“你好。”", language: "zh" });
  assert(server.chatRequests().length > chats);
  const cast = mei.characters.find((item) => item.name === "Mei");
  assert.notEqual(cast.voice.voiceId, "heart");
  assert.equal(config.voices.get(cast.voice.voiceId).serviceId, "tts");
});

test("voice selection: intrinsic voice attributes outrank preset attributes; no fit means no voice, never a substitute", async (t) => {
  const { server, config, ws } = await setup(t);
  config.presets.create({ id: "deep-vivian", name: "Deep Vivian", voiceId: "vivian", attributes: { gender: "male", age: "elderly" } });
  server.state.chat = scriptedDirector({
    speakers: [[/Evening/, "Tom"], [/Morning/, "Grace"]],
    characters: { Tom: { name: "Tom", attributes: { gender: "male", age: "elderly" } }, Grace: { name: "Grace", attributes: { gender: "female", age: "elderly" } } },
  });
  const text = "\"Evening.\"\n\"Morning.\"";
  const plan = await ws.director.plan({ text });
  const tom = plan.characters.find((item) => item.name === "Tom");
  assert.deepEqual([tom.voice.voiceId, tom.voice.assignment.type, tom.voice.score], ["uncle-fu", "voice", 1]);
  // Grace (female, elderly): no voice is both; at the default 0.5 a half match is accepted with its reason…
  const grace = plan.characters.find((item) => item.name === "Grace");
  assert.equal(config.voices.get(grace.voice.voiceId).attributes.gender, "female");
  assert.match(grace.voice.reason, /1\/2/);
  // …and with a minimum of 1 nothing fits: unresolved, an error, no fallback voice.
  config.modules.set("voiceSelection", { implementation: "attribute-matching", parameters: { minimumScore: 1 } });
  const strict = await ws.director.plan({ text });
  const unresolved = strict.characters.find((item) => item.name === "Grace");
  assert.equal(unresolved.voice, undefined);
  assert(unresolved.issues.some((issue) => issue.code === "voice.unresolved"));
  assert.equal(strict.ready, false);
  // A manual choice resolves it; a preset is a valid assignment.
  const fixed = ws.director.revise(strict, { characters: [{ ref: unresolved.ref, voice: { presetId: "deep-vivian" } }] });
  assert.equal(fixed.ready, true);
  assert.deepEqual(fixed.characters.find((item) => item.ref === unresolved.ref).voice.assignment, { type: "preset", presetId: "deep-vivian" });
  // Without a binding the built-in attribute matching (default minimum 0.5) applies again (M10 effective defaults).
  config.modules.delete("voiceSelection");
  const defaults = await ws.director.plan({ text });
  assert.match(defaults.characters.find((item) => item.name === "Grace").voice.reason, /1\/2/);
});

test("technical segmentation, long single-voice speech and assembly work without Director or an LLM", async (t) => {
  const { server, config, ws, vox } = await setup(t, { director: false });
  const long = "第一句话很短。第二句话稍微长一点，但也不算太长。第三句话结束了这一段。\n" +
    "The fourth sentence is English. The fifth one, too, is here to make the text long enough to split.";
  const segmented = config.speech.segment({ text: long, maxCharacters: 40 });
  const chunks = (await segmented).chunks;
  assert(chunks.length >= 4);
  assert(chunks.every((chunk) => [...chunk.text].length <= 40 && chunk.text === long.slice(chunk.start, chunk.end).trim()));
  for (let index = 1; index < chunks.length; index++) assert.equal(long.slice(chunks[index - 1].end, chunks[index].start).trim(), "");
  assert.equal((await config.speech.segment({ text: "短。" })).chunks.length, 1);
  await assert.rejects(config.speech.segment({ text: "   " }), { code: "VALIDATION" });
  const punctuation = await config.speech.segment({ text: "abc!", maxCharacters: 3 });
  assert.deepEqual(punctuation.chunks.map((chunk) => chunk.text), ["abc"], "punctuation never expands a full chunk and is never a request of its own (M10)");
  // The configured module and its limit are used by default.
  config.modules.set("technicalSegmentation", { implementation: "sentence-chunking", parameters: { maxCharacters: 50 } });
  assert.equal((await config.speech.segment({ text: long })).maxCharacters, 50);

  const progress = [];
  const speech = await config.speech.generateLong({ voiceId: "ryan", text: long, maxCharacters: 40, onProgress: (event) => progress.push(event) });
  assert.equal(server.speechRequests().length, speech.chunks.length);
  assert.deepEqual(speechBodies(server).map((body) => body.input), speech.chunks.map((chunk) => chunk.text));
  assert.equal(progress.at(-1).completed, speech.chunks.length);
  assert.equal(Buffer.from(speech.bytes).toString("latin1", 0, 4), "RIFF");
  assert(speech.durationSeconds > speech.chunks.length * 0.1, "every chunk plus pauses");
  assert.equal(speech.settings.voice, "Ryan");
  assert.equal(server.chatRequests().length, 0);
  // Character speech of a workspace uses its cache: the second time nothing is requested.
  const first = await ws.speech.generateLong({ characterId: "john", text: long });
  const requests = server.speechRequests().length;
  const second = await ws.speech.generateLong({ characterId: "john", text: long });
  assert.equal(server.speechRequests().length, requests);
  assert(second.chunks.every((chunk) => chunk.cached) && first.chunks.every((chunk) => !chunk.cached));
  assert.deepEqual(second.bytes, first.bytes);
  // A character's long speech is a character result: nothing is written until it is saved as a generation.
  assert.deepEqual([first.characterId, first.characterName, first.assignment, first.text, first.textLength, first.audio.durationSeconds],
    ["john", "John", { type: "voice", voiceId: "ryan" }, long, [...long].length, first.durationSeconds]);
  assert.equal(ws.generations.list().length, 0);
  const record = await ws.generations.save(first);
  assert.deepEqual([record.characterId, record.text, record.audio.format, record.audio.durationSeconds], ["john", long, "wav", first.durationSeconds]);
  assert.deepEqual((await ws.generations.audio(record.id)).bytes, first.bytes);
  await assert.rejects(ws.generations.save(first), { code: "CONFLICT" });
  const saved = await ws.speech.generateLong({ characterId: "john", text: "四。", save: true });
  assert.equal(saved.record.characterId, "john");
  assert.equal(ws.generations.list().length, 2);

  // Assembly on its own: sample rate and channels are normalized upward, pauses inserted.
  const assembled = await vox.audio.concatenate([{ bytes: pcmWav(2400, 24000, 1), pauseAfterMs: 100 }, { bytes: pcmWav(1600, 16000, 2) }]);
  assert.deepEqual([assembled.sampleRate, assembled.channels, assembled.format], [24000, 2, "wav"]);
  assert(Math.abs(assembled.durationSeconds - 0.3) < 0.01, String(assembled.durationSeconds));
  assert.deepEqual(assembled.parts.map((part) => part.resampled), [false, true]);
  assert(Math.abs(assembled.parts[1].startSeconds - 0.2) < 0.01);
  await assert.rejects(vox.audio.concatenate([]), { code: "VALIDATION" });
  await assert.rejects(vox.audio.concatenate([{ bytes: new Uint8Array([1, 2, 3]) }]), (error) => ["VALIDATION", "AUDIO", "DEPENDENCY"].includes(error.code));
  await assert.rejects(vox.audio.concatenate([{ bytes: wav() }], { silenceMs: -1 }), { code: "VALIDATION" });
});

test("execution: partial failure keeps completed segments, resume retries only failures, cancellation, bounded concurrency", async (t) => {
  const { server, config, ws, directory } = await setup(t);
  const down = await startFakeSpeechServer({ model });
  t.after(() => down.close());
  config.services.create({ id: "tts2", name: "TTS 2", kind: "tts", implementation: "openai-speech", endpoint: down.endpoint, model });
  config.voices.create({ id: "eric", name: "Eric", serviceId: "tts2", source: { type: "native", speaker: "Eric" }, attributes: { gender: "male" } });
  await ws.characters.update("john", { voice: { voiceId: "eric" } });
  server.state.chat = scriptedDirector(storyScript());
  const { plan } = await ws.director.apply(await ws.director.plan({ text: story }));
  assert.equal(plan.ready, true);

  // John's provider fails: his two lines fail, the rest complete; no assembled output; never "completed".
  down.state.mode = "status500";
  const run = await ws.director.execute({ plan, save: true });
  assert.equal(run.status, "partial");
  assert.equal(run.output, undefined);
  assert.deepEqual(run.segments.filter((segment) => segment.status === "failed").map((segment) => segment.id), ["s2", "s6"]);
  assert(run.segments.filter((segment) => segment.status === "failed").every((segment) => segment.error.stage === "speech" && !segment.audio));
  assert.equal(run.segments.filter((segment) => segment.status === "completed").length, 5);
  assert.equal((await ws.runs.get(run.id)).status, "partial", "the saved record says partial too");
  // Resume: only the failed segments are requested again; the run completes with its output.
  down.state.mode = "ok";
  const before = server.speechRequests().length;
  const resumed = await ws.director.execute({ run });
  assert.equal(resumed.status, "completed");
  assert.equal(down.speechRequests().filter((item) => item.body).length, 4, "two failed + two retried");
  assert.equal(server.speechRequests().length, before, "completed segments are not generated again");
  assert.equal(resumed.output.parts.length, 7);
  assert(await stat(join(directory, "runs", run.id, "output.wav")));

  // Cancellation after the first segment: completed work is kept, nothing after it runs, status cancelled.
  const controller = new AbortController();
  const cancelled = await ws.director.execute({ plan, cache: "bypass", save: true, signal: controller.signal,
    onProgress: (event) => { if (event.stage === "speech" && event.completed === 1) controller.abort(); } });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.output, undefined);
  assert(cancelled.segments.filter((segment) => segment.status === "completed").length >= 1);
  assert(cancelled.segments.some((segment) => segment.status === "pending" || segment.status === "cancelled"));
  assert.equal((await ws.runs.get(cancelled.id)).status, "cancelled");

  // Bounded concurrency: same results in plan order; out-of-range values are refused.
  server.state.mode = "slow"; server.state.delayMs = 30; down.state.mode = "slow"; down.state.delayMs = 30;
  const parallel = await ws.director.execute({ plan, cache: "bypass", concurrency: 3 });
  assert.equal(parallel.status, "completed");
  assert.deepEqual(parallel.output.parts.map((part) => part.segmentId), plan.segments.map((segment) => segment.id));
  await assert.rejects(ws.director.execute({ plan, concurrency: 9 }), { code: "VALIDATION" });
  // Selected segments only: no assembled output for a subset.
  const subset = await ws.director.execute({ plan, segments: ["s1", "s5"] });
  assert.deepEqual(subset.segments.filter((segment) => segment.status === "completed").map((segment) => segment.id), ["s1", "s5"]);
  assert.notEqual(subset.status, "completed");
  await assert.rejects(ws.director.execute({ plan, segments: ["nope"] }), { code: "VALIDATION" });
});

test("isolation: plans belong to their workspace; a closed workspace refuses work and late results are not written", async (t) => {
  const { server, vox, config, ws, folder } = await setup(t);
  server.state.chat = scriptedDirector(storyScript());
  const { plan } = await ws.director.apply(await ws.director.plan({ text: story }));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(folder, "other"));
  const other = await vox.workspaces.create(join(folder, "other"), { configuration: config });
  assert.throws(() => other.director.validate(plan), { code: "VALIDATION", message: /another workspace/ });
  await assert.rejects(other.director.execute({ plan }), { code: "VALIDATION" });
  // Close while generating: the run stops and nothing is written after close.
  server.state.mode = "slow"; server.state.delayMs = 80;
  const running = ws.director.execute({ plan, save: true, cache: "bypass" });
  await new Promise((resolve) => setTimeout(resolve, 120));
  await ws.close();
  await assert.rejects(running, (error) => ["CLOSED", "CANCELLED"].includes(error.code));
  const runs = join(ws.directory ?? join(folder, "ws"), "runs");
  const listed = await readdir(runs).catch(() => []);
  const snapshot = JSON.stringify(await Promise.all(listed.map(async (id) => (await readdir(join(runs, id))).sort())));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(JSON.stringify(await Promise.all(listed.map(async (id) => (await readdir(join(runs, id))).sort()))), snapshot, "no late writes");
  await assert.rejects(ws.director.plan({ text: story }), { code: "CLOSED" });
  await assert.rejects(ws.runs.list(), { code: "CLOSED" });
  await other.close();
});

test("cache: bounded, validated on read, damaged entries removed and regenerated; runs: damaged records fail closed", async (t) => {
  const { server, ws, directory } = await setup(t, { director: false, cache: { maxEntries: 2 } });
  for (const text of ["一。", "二。", "三。", "四。"]) await ws.speech.generateLong({ characterId: "john", text });
  const stats = await ws.cache.stats();
  assert.deepEqual([stats.entries, stats.maxEntries], [2, 2]);
  // The two most recent are kept; damaging one makes it a miss that is removed and regenerated.
  const folder = join(directory, "cache", "speech");
  const audio = (await readdir(folder)).filter((name) => name.endsWith(".wav"));
  assert.equal(audio.length, 2);
  for (const name of audio) await writeFile(join(folder, name), "broken");
  const requests = server.speechRequests().length;
  const again = await ws.speech.generateLong({ characterId: "john", text: "四。" });
  assert.equal(again.chunks[0].cached, false);
  assert.equal(server.speechRequests().length, requests + 1);
  assert((await ws.cache.stats()).problems.length >= 1);
  assert.equal((await ws.speech.generateLong({ characterId: "john", text: "四。" })).chunks[0].cached, true);
  // Refresh regenerates and replaces; clear removes only cache files.
  assert.equal((await ws.speech.generateLong({ characterId: "john", text: "四。", cache: "refresh" })).chunks[0].cached, false);
  await writeFile(join(folder, "notes.txt"), "mine");
  const cleared = await ws.cache.clear();
  assert(cleared.removed >= 1);
  assert.deepEqual(await readdir(folder), ["notes.txt"], "files the cache does not own are left alone");
  await assert.rejects(ws.cache.prune({ maxEntries: -1 }), { code: "VALIDATION" });

  // A damaged run record is listed with its problem and refused, never deleted automatically.
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(directory, "runs", "20261203-000000-deadbeef"), { recursive: true });
  await writeFile(join(directory, "runs", "20261203-000000-deadbeef", "run.json"), "{ not json");
  const listed = await ws.runs.list();
  assert.equal(listed.length, 1);
  assert(listed[0].problem);
  await assert.rejects(ws.runs.get("20261203-000000-deadbeef"), (error) => error.code !== undefined);
  await assert.rejects(ws.runs.get("../../etc"), { code: "VALIDATION" });
  assert(await stat(join(directory, "runs", "20261203-000000-deadbeef", "run.json")));
});

test("plans are validated as data: tampering, other versions, and long inputs keep exact coverage across chunks", async (t) => {
  const { server, ws, config } = await setup(t);
  config.modules.set("semanticSegmentation", { implementation: "llm-segmentation", parameters: { chunkCharacters: 300 } });
  const director = scriptedDirector({ speakers: [[/./, "Li"]], characters: { Li: { name: "李雷", attributes: { gender: "male" } } } });
  server.state.chat = director;
  const paragraph = "他推开门，看见外面下着雨。“今天还要出去吗？”他问自己。雨点打在窗上，声音很轻。";
  const text = Array.from({ length: 24 }, (_, index) => `第${index + 1}段。${paragraph}`).join("\n\n");
  const plan = await ws.director.plan({ text });
  const segmentationCalls = director.calls.filter((call) => call.kind === "segmentation");
  assert(segmentationCalls.length >= 3, "long input is labeled in chunks");
  assert(segmentationCalls.slice(1).every((call) => !call.prompt.includes("Earlier units (context only, do not label them):\n(none)")), "later chunks carry context");
  assert.equal(plan.segments.length, 24 * 3);
  assert.equal(plan.segments.filter((segment) => segment.kind === "dialogue").length, 24);
  assert(plan.segments.filter((segment) => segment.paragraph).length >= 23);
  for (let index = 1; index < plan.segments.length; index++) {
    assert.equal(text.slice(plan.segments[index - 1].end, plan.segments[index].start).trim(), "");
  }
  assert.equal(plan.ready, true, JSON.stringify(errorsOf(plan).slice(0, 3)));
  // Tampering is detected; the source cannot be changed under the plan.
  const tampered = structuredClone(plan);
  tampered.segments[1].text = "完全不同的话。";
  assert.throws(() => ws.director.validate(tampered), { code: "VALIDATION" });
  const moved = structuredClone(plan);
  moved.source.text = moved.source.text.replace("第1段", "第一段");
  assert.throws(() => ws.director.validate(moved), { code: "VALIDATION" });
  assert.throws(() => ws.director.validate({ ...structuredClone(plan), version: 3 }), { code: "VERSION" });
  assert.throws(() => ws.director.validate({ format: "something" }), { code: "VALIDATION" });
  // Plans survive JSON round trips.
  assert.equal(ws.director.validate(JSON.parse(JSON.stringify(plan))).ready, true);
});

test("individual modules run on their own, and speak() goes from text to a saved run in one call", async (t) => {
  const { server, ws, config } = await setup(t);
  server.state.chat = scriptedDirector(storyScript());
  const segmented = await ws.director.run("semanticSegmentation", { text: story });
  assert.equal(segmented.segments.length, 7);
  assert.equal(segmented.module.implementation, "llm-segmentation");
  const technical = await ws.director.run("technicalSegmentation", { text: "一。二。三。", maxCharacters: 3 });
  assert.equal(technical.chunks.length, 3);
  const matched = await ws.director.run("voiceSelection", { characters: [{ ref: "x", name: "X", description: "", attributes: {},
    mapped: { gender: "female" }, languages: [], eligible: ["voice:vivian", "voice:ryan"] }],
  candidates: [{ id: "voice:vivian", assignment: { voiceId: "vivian" }, voiceId: "vivian", name: "Vivian", voiceAttributes: { gender: "female" },
    presetAttributes: {}, serviceId: "tts", model, languages: [], usedBy: [] }, { id: "voice:ryan", assignment: { voiceId: "ryan" }, voiceId: "ryan",
    name: "Ryan", voiceAttributes: { gender: "male" }, presetAttributes: {}, serviceId: "tts", model, languages: [], usedBy: [] }] });
  assert.deepEqual(matched.selections.map((item) => item.candidate), ["voice:vivian"]);
  await assert.rejects(ws.director.run("semanticSegmentation", "text"), { code: "VALIDATION" });

  const result = await ws.director.speak({ text: story, apply: true, save: true, name: "One call" });
  assert.equal(result.plan.ready, true);
  assert.deepEqual(result.applied.created.sort(), ["hannah", "narrator"]);
  assert.equal(result.run.status, "completed");
  assert.equal(result.run.saved, true);
  assert.deepEqual((await ws.runs.list()).map((item) => item.name), ["One call"]);
  // Not ready → no generation; the plan comes back to be corrected.
  config.voices.delete("serena");
  config.voices.delete("vivian");
  config.voices.delete("uncle-fu");
  await ws.characters.update("hannah", { voice: null });
  await ws.characters.update("narrator", { voice: null });
  const requests = server.speechRequests().length;
  const blocked = await ws.director.speak({ text: story, apply: false });
  assert.equal(blocked.plan.ready, false);
  assert.equal(blocked.run, undefined);
  assert.equal(server.speechRequests().length, requests);
});

test("valid classifications survive and existing character changes require selection", async (t) => {
  const { server, config, ws } = await setup(t);
  config.attributes.create({ id: "count", name: "Count", type: "number" });
  config.attributes.create({ id: "notes", name: "Notes", type: "text" });
  const text = '"The door is open." A line outside quotes.';
  server.state.chat = scriptedDirector({
    characters: { Witness: { name: "The Witness", aliases: ["the witness"], existingId: "john",
      attributes: { count: "3", notes: "未知", gender: "female" } } },
    override: (kind) => kind === "segmentation" ? JSON.stringify({ units: [
      { id: "u1", kind: "dialogue", speaker: "Witness", language: "fr" },
      { id: "u2", kind: "dialogue", speaker: "Witness" },
    ] }) : undefined,
  });
  const plan = await ws.director.plan({ text });
  const john = plan.characters.find((item) => item.characterId === "john");
  assert.deepEqual(plan.segments.map((segment) => [segment.kind, segment.language]), [["dialogue", "fr"], ["dialogue", "und"]]);
  assert.deepEqual(john.proposal.update.aliases, ["Johnny", "the witness"]);
  assert.deepEqual(john.proposal.update.attributes, { notes: "未知" });
  assert(john.proposal.dropped.some((item) => item.startsWith("count:")));
  const before = ws.characters.get("john");
  const normal = await ws.director.speak({ text });
  assert.equal(normal.run.status, "completed");
  assert.equal(normal.applied, undefined);
  await ws.director.apply(plan);
  assert.deepEqual(ws.characters.get("john"), before);
  await ws.director.apply(plan, { characters: ["john"] });
  assert.deepEqual(ws.characters.get("john").aliases, ["Johnny", "the witness"]);
  assert.deepEqual(ws.characters.get("john").attributes, { gender: "male", notes: "未知" });
  assert.deepEqual(ws.characters.get("john").voice, before.voice);
});

test("independent audio dispatch invokes a configured runner once and validates output", async (t) => {
  let calls = 0;
  let invalid = false;
  const vox = await createVoxSpindle({ implementations: { modules: [{
    module: "audioProcessing", implementationId: "count-audio", version: "1", runtime: "available",
    async run({ parts }, context) {
      calls++;
      assert(context.signal instanceof AbortSignal);
      const audio = await vox.audio.concatenate(parts);
      return invalid ? { ...audio, bytes: new Uint8Array() } : audio;
    },
  }] } });
  const folder = await mkdtemp(join(tmpdir(), "vox-audio-runner-"));
  t.after(async () => { await vox.close(); await rm(folder, { recursive: true, force: true }); });
  const configuration = vox.configurations.create();
  configuration.modules.set("audioProcessing", { implementation: "count-audio" });
  const ws = await vox.workspaces.create(folder, { configuration });
  const input = { parts: [{ bytes: wav() }] };
  assert.equal((await ws.director.run("audioProcessing", input)).module.implementation, "count-audio");
  assert.equal(calls, 1);
  invalid = true;
  await assert.rejects(ws.director.run("audioProcessing", input), { code: "VALIDATION" });
  assert.equal(calls, 2);
});

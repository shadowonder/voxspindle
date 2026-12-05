// M5 workspace runtime through the public SDK: lifecycle and storage safety, characters and typed attributes, voice and
// preset assignments, character speech, explicit persistence of generated audio, isolation, relocation and integrity
// of the configuration. Speech goes to a fake OpenAI-style server.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { referenceWav } from "./fixtures/audio.mjs";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";

async function setup(t) {
  const server = await startFakeSpeechServer({ model: customVoice, models: [customVoice, base] });
  const folder = await mkdtemp(join(tmpdir(), "vox-workspace-"));
  const vox = await createVoxSpindle();
  t.after(async () => { await vox.close(); await server.close(); await rm(folder, { recursive: true, force: true }); });
  const config = vox.configurations.create({ name: "Fantasy" });
  config.services.create({ id: "qwen", name: "Qwen", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model: customVoice });
  config.voices.create({ id: "ryan", name: "Ryan", serviceId: "qwen", source: { type: "native", speaker: "Ryan" }, attributes: { timbre: "bright" } });
  config.voices.create({ id: "vivian", name: "Vivian", serviceId: "qwen", source: { type: "native", speaker: "Vivian" }, attributes: { gender: "female" } });
  config.voices.create({ id: "clone", name: "Clone", serviceId: "qwen", model: base, source: { type: "reference", audio: referenceWav(4), transcript: "参考。" } });
  config.presets.create({ id: "ryan-calm", name: "Ryan calm", voiceId: "ryan", prompt: "Calm.", parameters: { language: "English" }, attributes: { usage: "narration" } });
  config.attributes.create({ id: "gender", name: "Gender", type: "select", options: ["male", "female"], required: true, voiceAttribute: "gender" });
  config.attributes.create({ id: "age", name: "Age", type: "number", minimum: 0, maximum: 200 });
  config.attributes.create({ id: "traits", name: "Traits", type: "multiselect", options: ["brave", "kind", "sly"], default: ["kind"] });
  config.attributes.create({ id: "noble", name: "Noble", type: "boolean" });
  config.attributes.create({ id: "background", name: "Background", type: "text" });
  const path = join(folder, "fantasy.vox");
  await config.save(path);
  return { server, folder, vox, config, path };
}
const listing = async (folder) => (await readdir(folder, { recursive: true })).sort();

test("workspace lifecycle: create in a caller folder, versioned state, inspect, reopen; caller files are never touched", async (t) => {
  const { folder, vox, config } = await setup(t);
  const directory = join(folder, "novel");
  await mkdir(directory);
  await writeFile(join(directory, "screenshot.png"), "caller data");
  const workspace = await vox.workspaces.create(directory, { configuration: config, name: "Novel", description: "Chapter one" });
  assert.deepEqual(await listing(directory), ["screenshot.png", "workspace.json"], "no empty folders, nothing else touched");
  const state = JSON.parse(await readFile(join(directory, "workspace.json"), "utf8"));
  assert.deepEqual([state.format, state.version, state.metadata.name, state.configuration.name, state.configuration.fileName, state.characters, state.generations],
    ["voxspindle.workspace", 1, "Novel", "Fantasy", "fantasy.vox", [], []]);
  assert.equal(JSON.stringify(state).includes(folder), false, "no absolute path is stored");
  await assert.rejects(vox.workspaces.create(directory, { configuration: config }), { code: "CONFLICT", message: /already contains a workspace/ });
  await assert.rejects(vox.workspaces.create(join(folder, "missing", "deep"), { configuration: config }), { code: "VALIDATION", message: /parent folder/ });
  // M7 (D-03): a workspace needs no configuration to be created; operations that resolve voices or attributes ask for one.
  await mkdir(join(folder, "x"));
  const bare = await vox.workspaces.create(join(folder, "x"), {});
  assert.equal(bare.configuration, undefined);
  assert.equal(JSON.parse(await readFile(join(folder, "x", "workspace.json"), "utf8")).configuration, undefined);
  await assert.rejects(bare.characters.create({ name: "Needs config" }), { code: "VALIDATION", message: /configuration/ });
  bare.useConfiguration(config);
  await bare.characters.create({ name: "Now fine" });
  await bare.close();
  await workspace.characters.create({ id: "li-fan", name: "李凡", attributes: { gender: "male" } });
  await workspace.close();
  await assert.rejects(workspace.characters.create({ name: "Late" }), { code: "CLOSED" });

  const info = await vox.workspaces.inspect(directory);
  assert.deepEqual([info.name, info.description, info.counts, info.configuration.name], ["Novel", "Chapter one", { characters: 1, generations: 0 }, "Fantasy"]);
  const reopened = await vox.workspaces.open(directory, { configuration: config });
  assert.deepEqual([reopened.id, reopened.characters.list().map((item) => item.name), reopened.association.changed], [state.id, ["李凡"], false]);
  assert.equal(await readFile(join(directory, "screenshot.png"), "utf8"), "caller data");
});

test("workspace storage fails closed: missing, malformed, unsupported, symbolic links and changes by another writer", async (t) => {
  const { folder, vox, config } = await setup(t);
  await assert.rejects(vox.workspaces.open(join(folder, "nowhere"), { configuration: config }), { code: "VALIDATION", message: /does not exist/ });
  await mkdir(join(folder, "empty"));
  await assert.rejects(vox.workspaces.open(join(folder, "empty"), { configuration: config }), { code: "VALIDATION", message: /not a VoxSpindle workspace/ });
  const broken = join(folder, "broken");
  await mkdir(broken);
  await writeFile(join(broken, "workspace.json"), "{ not json");
  await assert.rejects(vox.workspaces.open(broken, { configuration: config }), { code: "VALIDATION", message: /damaged/ });
  assert.equal(await readFile(join(broken, "workspace.json"), "utf8"), "{ not json", "damaged state is never reset");
  await writeFile(join(broken, "workspace.json"), JSON.stringify({ format: "voxspindle.workspace", version: 9 }));
  await assert.rejects(vox.workspaces.open(broken, { configuration: config }), { code: "VERSION" });
  await writeFile(join(broken, "workspace.json"), JSON.stringify({ format: "something.else", version: 1 }));
  await assert.rejects(vox.workspaces.open(broken, { configuration: config }), { code: "VERSION" });
  await writeFile(join(broken, "workspace.json"), JSON.stringify({ format: "voxspindle.workspace", version: 1, id: "x", metadata: {}, characters: [{}], generations: [] }));
  await assert.rejects(vox.workspaces.open(broken, { configuration: config }), (error) => error.code === "VALIDATION" && error.issues.length > 0);

  const good = await vox.workspaces.create(join(folder, "good"), { configuration: config });
  const linked = join(folder, "linked");
  await mkdir(linked);
  await symlink(join(folder, "good", "workspace.json"), join(linked, "workspace.json"));
  await assert.rejects(vox.workspaces.open(linked, { configuration: config }), { code: "VALIDATION", message: /regular file/ });
  // Another writer changed the file: the next write is refused instead of overwriting it.
  const second = await vox.workspaces.open(join(folder, "good"), { configuration: config });
  await second.characters.create({ name: "From the second object", attributes: { gender: "female" } });
  await assert.rejects(good.characters.create({ name: "Stale", attributes: { gender: "male" } }), { code: "CONFLICT", message: /changed by another/ });
  assert.deepEqual((await vox.workspaces.inspect(join(folder, "good"))).counts.characters, 1);
});

test("characters: CRUD, typed attribute values from the configuration's definitions, defaults, required values and name lookup", async (t) => {
  const { folder, vox, config } = await setup(t);
  const workspace = await vox.workspaces.create(join(folder, "w"), { configuration: config });
  const hero = await workspace.characters.create({ id: "li-fan", name: "李凡", aliases: ["凡哥", "Fan"], description: "Hero",
    attributes: { gender: "male", age: 19, traits: ["brave"], noble: false, background: "Village" } });
  assert.deepEqual([hero.id, hero.voice, hero.aliases], ["li-fan", undefined, ["凡哥", "Fan"]], "a character exists before any voice");
  const narrator = await workspace.characters.create({ name: "Narrator" });
  assert.equal(narrator.id, "narrator");
  assert.equal((await workspace.characters.create({ name: "小翠", attributes: { gender: "female" } })).id, "character", "IDs derive from the name");

  // Refused: unknown attributes, wrong types, values outside options or bounds, duplicate IDs.
  const refuse = (attributes, pattern) => assert.rejects(workspace.characters.create({ name: "Bad", attributes }), { code: "VALIDATION", message: pattern });
  await refuse({ mood: "angry" }, /"mood" is not a character attribute/);
  await refuse({ gender: "other" }, /Gender must be one of male, female/);
  await refuse({ age: 300 }, /Age must be at most 200/);
  await refuse({ age: "19" }, /Age must be a number/);
  await refuse({ traits: ["brave", "brave"] }, /lists a value twice/);
  await refuse({ traits: ["evil"] }, /may only contain/);
  await refuse({ noble: "yes" }, /Noble must be true or false/);
  await refuse({ background: { nested: true } }, /must be text, a number/);
  await assert.rejects(workspace.characters.create({ id: "li-fan", name: "Again" }), { code: "CONFLICT" });

  // A missing required value is reported, not refused; defaults apply to values never set.
  assert.deepEqual(workspace.characters.validate("narrator").map((issue) => issue.code), ["attribute.required"]);
  assert.deepEqual(workspace.characters.checkAttributes({ gender: "male", age: -1 }).map((issue) => issue.code), ["attribute.invalid"]);
  assert.deepEqual(workspace.characters.resolve("narrator").attributes.character, { traits: ["kind"] });
  assert.deepEqual(workspace.characters.resolve("li-fan").mappings, [{ attributeId: "gender", voiceAttribute: "gender", value: "male" }]);

  // Updates merge; null removes a value; unrelated stored values never block an update.
  const updated = await workspace.characters.update("li-fan", { name: "李凡 (少年)", attributes: { age: 20, background: null } });
  assert.deepEqual([updated.name, updated.attributes.age, "background" in updated.attributes], ["李凡 (少年)", 20, false]);
  assert.deepEqual(workspace.characters.list({ name: "fan" }).map((item) => item.id), ["li-fan"], "alias, case-insensitive");
  assert.deepEqual(workspace.characters.list({ name: "nobody" }), []);
  await workspace.characters.create({ name: "Second Fan", aliases: ["fan"], attributes: { gender: "male" } });
  assert.equal(workspace.characters.list({ name: "FAN" }).length, 2, "every match is returned; nothing is chosen");
  await workspace.characters.delete("character");
  assert.equal(workspace.characters.get("character"), undefined);

  // The configuration's definitions change later: stored values are kept and reported, then corrected explicitly.
  config.attributes.update("gender", { options: ["man", "woman"] });
  config.attributes.delete("noble");
  const issues = workspace.characters.validate("li-fan");
  assert.deepEqual(issues.map((issue) => [issue.path, issue.code, issue.severity]).sort(), [
    ["characters/li-fan/attributes/gender", "attribute.invalid", "error"], ["characters/li-fan/attributes/noble", "attribute.undefined", "warning"]]);
  assert.deepEqual([workspace.characters.get("li-fan").attributes.gender, workspace.characters.get("li-fan").attributes.noble], ["male", false]);
  assert.equal(workspace.validate().valid, false);
  await workspace.characters.update("li-fan", { attributes: { gender: "man", noble: null } });
  assert.deepEqual(workspace.characters.validate("li-fan"), []);
});

test("assignments: voice or preset by reference, unassigned characters, missing targets kept and reported, attributes apart", async (t) => {
  const { folder, vox, config, server } = await setup(t);
  const workspace = await vox.workspaces.create(join(folder, "w"), { configuration: config });
  await workspace.characters.create({ id: "hero", name: "Hero", attributes: { gender: "male" }, voice: { presetId: "ryan-calm" } });
  await workspace.characters.create({ id: "heroine", name: "Heroine", attributes: { gender: "female" } });
  assert.deepEqual(workspace.speech.check({ characterId: "heroine" }).issues.map((issue) => issue.code), ["voice.unassigned"]);
  assert.deepEqual(workspace.speech.check({ characterId: "ghost" }).issues.map((issue) => issue.code), ["character.missing"]);
  await assert.rejects(workspace.speech.generate({ characterId: "heroine", text: "Hi" }), { code: "VALIDATION", message: /has no voice yet/ });
  await assert.rejects(workspace.characters.assign("heroine", { voiceId: "nobody" }), { code: "VALIDATION", message: /does not exist/ });
  await assert.rejects(workspace.characters.assign("heroine", { voiceId: "vivian", presetId: "ryan-calm" }), { code: "VALIDATION" });
  await workspace.characters.assign("heroine", { voiceId: "vivian" });
  assert.deepEqual(workspace.characters.get("heroine").voice, { type: "voice", voiceId: "vivian" });
  assert.equal(workspace.speech.check({ characterId: "heroine" }).ready, true);
  assert.equal(server.speechRequests().length, 0, "readiness makes no request");

  // Character, voice and preset attributes are separate; the preset resolves its own voice.
  const resolved = workspace.characters.resolve("hero");
  assert.deepEqual([resolved.attributes.character.gender, resolved.attributes.voice, resolved.attributes.preset, resolved.assignment.voiceId,
    resolved.assignment.resolved], ["male", { timbre: "bright" }, { usage: "narration" }, "ryan", true]);

  // The preset disappears from the configuration: the character and its assignment stay, reported, never replaced.
  config.presets.delete("ryan-calm");
  assert.deepEqual(workspace.characters.get("hero").voice, { type: "preset", presetId: "ryan-calm" });
  assert.deepEqual(workspace.speech.check({ characterId: "hero" }).issues.map((issue) => issue.code), ["assignment.preset.missing"]);
  assert.equal(workspace.characters.resolve("hero").assignment.resolved, false);
  assert.deepEqual(workspace.validate().issues.map((issue) => issue.code), ["assignment.preset.missing"]);
  await assert.rejects(workspace.speech.generate({ characterId: "hero", text: "Hi" }), { code: "VALIDATION", message: /ryan-calm/ });
  await workspace.characters.assign("hero", null);
  assert.equal(workspace.characters.get("hero").voice, undefined);
  assert.equal(server.speechRequests().length, 0);
});

test("character speech: previews write nothing, saving writes audio then its record, reopen, delete, failures and cancellation", async (t) => {
  const { folder, vox, config, server, path } = await setup(t);
  const directory = join(folder, "w");
  const workspace = await vox.workspaces.create(directory, { configuration: config });
  await workspace.characters.create({ id: "hero", name: "Hero", attributes: { gender: "male" }, voice: { presetId: "ryan-calm" } });
  await workspace.characters.create({ id: "cloned", name: "Cloned", attributes: { gender: "female" }, voice: { voiceId: "clone" } });
  const before = await listing(directory);
  const preview = await workspace.speech.generate({ characterId: "hero", text: "This is a preview." });
  assert.deepEqual([preview.characterId, preview.characterName, preview.assignment, preview.settings.presetId, preview.settings.voice,
    preview.format, preview.record], ["hero", "Hero", { type: "preset", presetId: "ryan-calm" }, "ryan-calm", "Ryan", "wav", undefined]);
  const sent = server.speechRequests().at(-1).body;
  assert.deepEqual([sent.voice, sent.instructions, sent.language, sent.input], ["Ryan", "Calm.", "English", "This is a preview."]);
  assert.deepEqual(await listing(directory), before, "a preview writes nothing");
  assert.equal(workspace.generations.list().length, 0);

  const record = await workspace.generations.save(preview);
  assert.match(record.audio.path, /^audio\/[0-9]{8}-[0-9]{6}-[0-9a-f]{8}\.wav$/);
  assert.deepEqual([record.characterId, record.voiceId, record.presetId, record.serviceId, record.implementation, record.model, record.voice,
    record.prompt, record.parameters, record.text, record.audio.format, record.audio.bytes], ["hero", "ryan", "ryan-calm", "qwen", "openai-speech",
    customVoice, "Ryan", "Calm.", { language: "English" }, "This is a preview.", "wav", preview.bytes.length]);
  assert.deepEqual(new Uint8Array(await readFile(join(directory, record.audio.path))), preview.bytes);
  await assert.rejects(workspace.generations.save(preview), { code: "CONFLICT", message: /already saved/ });
  // A reference voice assignment, generated and saved in one call.
  const cloned = await workspace.speech.generate({ characterId: "cloned", text: "参考声音。", save: true });
  assert.deepEqual([cloned.record.source, cloned.record.voice, typeof cloned.record.reference.sha256, cloned.record.model], ["reference", "", "string", base]);
  assert.equal(JSON.stringify(await readFile(join(directory, "workspace.json"), "utf8")).includes("ref_audio"), false, "no request bodies");

  // Records describe what happened: later changes to the character or configuration never rewrite them.
  await workspace.characters.update("hero", { name: "Renamed hero", voice: { voiceId: "vivian" } });
  await workspace.close();
  const reopened = await vox.workspaces.open(directory, { configuration: config });
  const kept = reopened.generations.get(record.id);
  assert.deepEqual([kept.characterName, kept.voiceId, reopened.generations.list().map((item) => item.id)], ["Hero", "ryan", [cloned.record.id, record.id]]);
  assert.deepEqual((await reopened.generations.audio(record.id)).bytes, preview.bytes);
  assert.equal(reopened.generations.audioPath(record.id), join(await import("node:fs/promises").then((fs) => fs.realpath(directory)), record.audio.path));
  assert.deepEqual(reopened.generations.list({ characterId: "cloned" }).map((item) => item.id), [cloned.record.id]);
  await assert.rejects(reopened.generations.save(preview), { code: "VALIDATION", message: /Only a result of this workspace/ });

  // A missing artifact is reported, never presented as audio; deleting a record removes only its own file.
  await rm(join(directory, cloned.record.audio.path));
  assert.deepEqual(await reopened.generations.verify(), { missing: [cloned.record.id] });
  await assert.rejects(reopened.generations.audio(cloned.record.id), { code: "VALIDATION", message: /missing/ });
  await writeFile(join(directory, "audio", "mine.wav"), "caller audio");
  await reopened.generations.delete(record.id);
  assert.deepEqual((await readdir(join(directory, "audio"))).sort(), ["mine.wav"]);

  // Failures and cancellation write nothing, even with save.
  const files = await listing(directory);
  server.state.mode = "status500";
  await assert.rejects(reopened.speech.generate({ characterId: "cloned", text: "Fails.", save: true }), { code: "PROVIDER" });
  server.state.mode = "garbage";
  await assert.rejects(reopened.speech.generate({ characterId: "cloned", text: "Not audio.", save: true }), { code: "PROVIDER" });
  server.state.mode = "hang";
  const controller = new AbortController();
  const pending = reopened.speech.generate({ characterId: "cloned", text: "Cancelled.", save: true, signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, { code: "CANCELLED" });
  assert.deepEqual(await listing(directory), files);
  assert.equal(reopened.generations.list().length, 1);

  // The configuration was only read: not dirty, its file unchanged.
  assert.equal(config.dirty, false);
  const reread = await vox.configurations.open(path);
  assert.equal(JSON.stringify(reread.toJSON()), JSON.stringify(config.toJSON()));
});

test("isolation and relocation: two workspaces share a configuration; a moved workspace opens with a moved configuration", async (t) => {
  const { folder, vox, config, path } = await setup(t);
  const one = await vox.workspaces.create(join(folder, "one"), { configuration: config });
  const two = await vox.workspaces.create(join(folder, "two"), { configuration: config });
  await one.characters.create({ id: "hero", name: "Hero in one", attributes: { gender: "male" }, voice: { voiceId: "ryan" } });
  await two.characters.create({ id: "hero", name: "Hero in two", attributes: { gender: "female" }, voice: { voiceId: "vivian" } });
  const spoken = await one.speech.generate({ characterId: "hero", text: "One.", save: true });
  assert.deepEqual([one.characters.get("hero").name, two.characters.get("hero").name, one.generations.list().length, two.generations.list().length],
    ["Hero in one", "Hero in two", 1, 0]);
  await one.close();
  await two.close();

  // Move the workspace and the configuration; reopen by explicitly supplying the moved configuration.
  await mkdir(join(folder, "moved"));
  await rename(join(folder, "one"), join(folder, "moved", "one"));
  await rename(path, join(folder, "moved", "fantasy.vox"));
  const movedConfig = await vox.configurations.open(join(folder, "moved", "fantasy.vox"));
  const moved = await vox.workspaces.open(join(folder, "moved", "one"), { configuration: movedConfig });
  assert.deepEqual((await moved.generations.audio(spoken.record.id)).bytes, spoken.bytes, "relative paths survive relocation");
  assert.equal(moved.association.changed, false);
  assert.equal((await moved.speech.generate({ characterId: "hero", text: "Still here." })).settings.voice, "Ryan");

  // A different configuration: accepted because it was supplied explicitly, and every unresolved reference is reported.
  const other = vox.configurations.create({ name: "Other" });
  const elsewhere = await vox.workspaces.open(join(folder, "moved", "one"), { configuration: other });
  assert.deepEqual([elsewhere.association.changed, elsewhere.association.recorded.name, elsewhere.association.current.name], [true, "Fantasy", "Other"]);
  assert.deepEqual(elsewhere.validate().issues.map((issue) => issue.code), ["configuration.changed", "attribute.undefined", "assignment.voice.missing"]);
  assert.deepEqual(elsewhere.characters.get("hero").voice, { type: "voice", voiceId: "ryan" }, "nothing is replaced");
  assert.equal(other.dirty, false);
});

test("closing the Library context closes its workspaces; a closed configuration stops workspace operations", async (t) => {
  const { folder, config } = await setup(t);
  const vox = await createVoxSpindle();
  const workspace = await vox.workspaces.create(join(folder, "w"), { configuration: config });
  await vox.close();
  assert.equal(workspace.closed, true);
  await assert.rejects(vox.workspaces.open(join(folder, "w"), { configuration: config }), { code: "CLOSED" });
  const again = await createVoxSpindle();
  t.after(() => again.close());
  const closing = again.configurations.create({ name: "Short-lived" });
  const short = await again.workspaces.create(join(folder, "short"), { configuration: closing });
  closing.close();
  assert.throws(() => short.validate(), { code: "CLOSED" });
  await assert.rejects(again.workspaces.open(join(folder, "short"), { configuration: closing }), { code: "CLOSED" });
});

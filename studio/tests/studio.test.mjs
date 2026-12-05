import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "@voxspindle/library";
import { createEditorHost, withoutPaths } from "../src/host/editor.ts";
import { createProjectIndex } from "../src/host/projects.ts";
import { createStudioClient } from "../src/bridge/client.ts";
import { startFakeSpeechServer } from "../../library/tests/fixtures/fake-speech-server.mjs";
import { tone } from "../../library/tests/fixtures/audio.mjs";
import { startMlxAudio } from "../../library/tests/fixtures/provider-servers.mjs";
import { scriptedDirector } from "../../library/tests/fixtures/fake-director.mjs";

const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const secret = "sk-studio-secret-0123456789";

/** A disposable stand-in for the operating system's credential store (M10); never the real Keychain. */
function memoryCredentials() {
  const items = new Map();
  return { items, async get(name) { return items.get(name); }, async set(name, value) { items.set(name, value); }, async delete(name) { items.delete(name); } };
}

async function setup(t, platform = {}) {
  const folder = await mkdtemp(join(tmpdir(), "vox-studio-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const notices = [];
  const asked = [];
  const calls = { revealed: [], copied: [] };
  const choose = { file: undefined, folder, audio: undefined, confirm: true };
  const index = createProjectIndex(join(folder, ".data", "projects.json"));
  const host = createEditorHost({
    // Like the native Host, `local:` references resolve from the platform credential store when one is supplied.
    createLibrary: () => createVoxSpindle(platform.credentials ? { secretResolver: { resolve: async (ref) =>
      /^local:/.test(ref) ? platform.credentials.get(ref.slice(6)) : undefined } } : {}),
    platform: {
      chooseConfigurationFile: async () => choose.file,
      chooseAudioFile: async () => choose.audio,
      chooseFolder: async () => choose.folder,
      confirm: async (question) => { asked.push(question.message); return choose.confirm; },
      reveal: (path) => calls.revealed.push(path),
      copyText: (text) => calls.copied.push(text),
      ...platform,
    },
    send: (notice) => notices.push(notice),
    index,
  });
  t.after(() => host.dispose());
  const request = (op, extra = {}) => host.dispatch({ version: 7, op, ...extra });
  const { session } = await request("connect");
  const call = (op, extra = {}) => request(op, { session, ...extra });
  const create = async (name, fileName = name.toLowerCase().replace(/\W+/g, "-")) => {
    const created = await call("newProject", { name, description: `${name} description`, fileName, discard: false });
    await call("refreshProjects"); // let the background recent-list refresh settle
    return created;
  };
  return { folder, host, request, call, session, notices, asked, calls, choose, index, create };
}

const service = (endpoint, extra = {}) => ({ id: "local-tts", name: "Local", kind: "tts", implementation: "openai-speech",
  endpoint, model, authentication: { mode: "none" }, timeoutMs: null, parameters: { maxInputCharacters: 1000 }, ...extra });
const preset = (extra = {}) => ({ id: "angry-female", name: "Angry Female", description: "", serviceId: "local-tts",
  model: null, voice: "Vivian", attributes: { gender: "female" }, prompt: "用愤怒的语气说话。", parameters: { language: "Chinese" }, ...extra });

async function settled(call) {
  for (let index = 0; index < 300; index++) {
    const { snapshot } = await call("snapshot");
    if (!snapshot.takes.some((take) => take.state === "running")) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("generation did not settle");
}
/** Everything the renderer received, minus the display-only folder fields. */
const withoutLocations = (value) => JSON.stringify(value, (key, item) => key === "location" ? undefined : item);

test("Host rejects unknown, malformed and path-carrying requests and foreign sessions; paths appear only as display locations", async (t) => {
  const { request, call, session, folder, create } = await setup(t);
  for (const bad of [
    { op: "readFile", session }, { op: "snapshot" }, { op: "connect", extra: 1 },
    { op: "saveProjectAs", session, fileName: "../escape" }, { op: "saveProjectAs", session, fileName: "/etc/passwd" },
    { op: "saveProjectAs", session, fileName: ".hidden" }, { op: "openProject", session, discard: true, path: folder },
    { op: "openRecent", session, id: folder, discard: false }, { op: "savePreset", session, preset: [], originalId: null },
    { op: "generate", session, presetId: "p" }, { op: "saveService", session, service: {}, originalId: null },
  ]) {
    assert.equal((await request(bad.op, bad)).error.code, "VALIDATION", JSON.stringify(bad));
  }
  assert.equal((await request("snapshot", { version: 2, session })).error.code, "VALIDATION");
  assert.equal((await request("snapshot", { session: "00000000-0000-0000-0000-000000000000" })).error.code, "FORBIDDEN");
  const initial = await call("snapshot");
  assert.equal(initial.snapshot.project, null, "Studio starts in the Project Manager");
  assert.equal((await call("saveProject", { upgrade: false })).error.code, "VALIDATION");
  const created = await create("Private");
  assert.deepEqual(created.result, { kind: "saved", label: "private.vox" });
  assert.equal(created.snapshot.project.fileName, "private.vox");
  assert.equal(created.snapshot.project.location, folder, "outside the home folder the location is shown in full");
  assert(!withoutLocations(created).includes(folder));
  const second = await request("connect");
  assert.equal((await call("snapshot")).error.code, "FORBIDDEN", "a newer connection invalidates the old session");
  assert.equal(second.snapshot.project.name, "Private");
  assert.equal(withoutPaths(`${folder}/x.vox changed; see http://127.0.0.1:8000/v1`), "x.vox changed; see http://127.0.0.1:8000/v1");
  assert.equal(withoutPaths("C:\\Users\\Name\\Voices\\x.vox and \\\\server\\share\\y.vox; see https://example.com/v1"),
    "x.vox and y.vox; see https://example.com/v1", "Windows paths are shortened too");
});

test("project manager: new, recent index, switch with unsaved guard, duplicate, export, save as, reveal, remove and relocate", async (t) => {
  const { call, folder, create, calls, choose, index } = await setup(t);
  await create("Alpha");
  const alpha = (await call("snapshot")).snapshot;
  assert.deepEqual([alpha.project.name, alpha.project.dirty, alpha.project.schemaVersion, alpha.project.origin], ["Alpha", false, 3, "container"]);
  assert.equal(alpha.project.document.metadata.description, "Alpha description");
  await create("Beta");
  let snapshot = (await call("snapshot")).snapshot;
  assert.deepEqual(snapshot.projects.map((item) => [item.name, item.current]), [["Beta", true], ["Alpha", false]]);
  assert.equal(snapshot.projects[1].facts.schemaVersion, 3);

  // The index holds locations, names and times only.
  const stored = JSON.parse(await readFile(index.file, "utf8"));
  assert.deepEqual(Object.keys(stored.projects[0]).sort(), ["id", "lastOpenedAt", "name", "path"]);
  assert.equal(stored.projects[0].path, join(folder, "beta.vox"));

  // Unsaved changes are never discarded silently.
  await call("updateMetadata", { name: "Beta edited", description: "" });
  const alphaId = snapshot.projects[1].id;
  assert.equal((await call("openRecent", { id: alphaId, discard: false })).error.code, "UNSAVED");
  assert.equal((await call("closeProject", { discard: false })).error.code, "UNSAVED");
  assert.equal((await call("newProject", { name: "x", description: "", fileName: "x", discard: false })).error.code, "UNSAVED");
  assert.equal((await call("snapshot")).snapshot.project.name, "Beta edited");
  const switched = await call("openRecent", { id: alphaId, discard: true });
  assert.equal(switched.snapshot.project.name, "Alpha");
  assert.notEqual(switched.snapshot.project.session, alpha.project.session, "every opening is a new project session");
  const betaEntry = switched.snapshot.projects.find((item) => item.fileName === "beta.vox");
  assert.equal(betaEntry.name, "Beta", "the discarded edit never reached the file or the index");

  // Duplicate (added to recents, current project unchanged) and export (not added).
  await mkdir(join(folder, "copies"));
  choose.folder = join(folder, "copies");
  const duplicate = await call("duplicateProject", { fileName: "alpha-copy", name: "Alpha copy" });
  assert.deepEqual(duplicate.result, { kind: "saved", label: "alpha-copy.vox" });
  assert.equal(duplicate.snapshot.project.fileName, "alpha.vox");
  await call("exportProject", { fileName: "alpha-shared" });
  snapshot = (await call("refreshProjects")).snapshot;
  assert.deepEqual(snapshot.projects.map((item) => item.name).sort(), ["Alpha", "Alpha copy", "Beta"]);
  assert.deepEqual((await readdir(join(folder, "copies"))).sort(), ["alpha-copy.vox", "alpha-shared.vox"]);

  // Save As moves the active project to a new file; the old file stays in the list.
  const saved = await call("saveProjectAs", { fileName: "alpha-v2" });
  assert.equal(saved.snapshot.project.fileName, "alpha-v2.vox");
  assert.equal(saved.snapshot.projects.find((item) => item.current).fileName, "alpha-v2.vox");

  // Reveal and copy path happen in the Host; the renderer only names the entry.
  const entry = saved.snapshot.projects.find((item) => item.fileName === "beta.vox");
  await call("revealProject", { id: entry.id });
  await call("copyProjectPath", { id: entry.id });
  assert.deepEqual([calls.revealed, calls.copied], [[join(folder, "beta.vox")], [join(folder, "beta.vox")]]);

  // A moved file is reported missing, can be relocated, and removal never deletes the file.
  await rename(join(folder, "beta.vox"), join(folder, "copies", "beta-moved.vox"));
  snapshot = (await call("refreshProjects")).snapshot;
  assert.equal(snapshot.projects.find((item) => item.id === entry.id).missing, true);
  const missing = await call("openRecent", { id: entry.id, discard: false });
  assert.deepEqual([missing.error.code, missing.error.message], ["IO", "beta.vox is missing. Locate it, or remove it from recent projects."]);
  choose.file = join(folder, "copies", "beta-moved.vox");
  const relocated = await call("relocateProject", { id: entry.id });
  const moved = relocated.snapshot.projects.find((item) => item.id === entry.id);
  assert.deepEqual([moved.missing, moved.fileName, moved.name], [false, "beta-moved.vox", "Beta"]);
  await call("removeRecent", { id: entry.id });
  assert(!(await call("snapshot")).snapshot.projects.some((item) => item.id === entry.id));
  await readFile(join(folder, "copies", "beta-moved.vox"));

  // A fresh Host (new app start) reads the same recent list.
  const again = createEditorHost({ createLibrary: () => createVoxSpindle(), index: createProjectIndex(index.file), send: () => {},
    platform: { chooseConfigurationFile: async () => undefined, chooseFolder: async () => undefined, confirm: async () => true,
      reveal() {}, copyText() {} } });
  t.after(() => again.dispose());
  const restarted = await again.dispatch({ version: 7, op: "connect" });
  assert.deepEqual(restarted.snapshot.projects.map((item) => item.fileName).sort(), ["alpha-copy.vox", "alpha-v2.vox", "alpha.vox"]);
});

test("configuration editing goes through the Library: services with stored credentials, presets, attributes, modules, Director readiness", async (t) => {
  const server = await startFakeSpeechServer({ model, token: secret });
  t.after(() => server.close());
  const { call, folder, create, choose } = await setup(t);
  await create("Content");
  const responses = [];
  const record = async (op, extra) => { const response = await call(op, extra); responses.push(response); return response; };
  const kinds = (await call("snapshot")).snapshot.implementations.map((item) => `${item.kind}:${item.id}`).sort();
  assert.deepEqual(kinds, ["llm:openai-chat", "tts:cosyvoice", "tts:elevenlabs", "tts:mlx-audio", "tts:openai-speech", "tts:qwen-mlx"],
    "mocks are hidden from users; every built-in provider is offered");

  const missing = await record("savePreset", { preset: preset(), originalId: null });
  // M4: the M3 preset fields name a native voice, whose service does not exist yet.
  assert.deepEqual([missing.error.code, missing.error.issues[0].path], ["VALIDATION", "voices/vivian/serviceId"]);
  const noValue = await record("saveService", { service: service(server.endpoint, { authentication: { mode: "bearer", credentialSource: "stored" } }),
    originalId: null, secret: null });
  assert.match(noValue.error.message, /Enter the credential/);
  const created = await record("saveService", { service: service(server.endpoint, { authentication: { mode: "bearer", credentialSource: "stored" } }),
    originalId: null, secret });
  assert.equal(created.snapshot.project.document.services[0].authentication.credentialRef, "stored:local-tts");
  assert.deepEqual(created.snapshot.project.credentials, [{ name: "local-tts", usedBy: ["service local-tts"] }]);
  const tested = await record("testService", { id: "local-tts" });
  assert.equal(tested.result.available, true);
  assert.equal(tested.snapshot.project.serviceStatus["local-tts"].available, true);
  // A failed update with a new secret leaves the previous credential in place.
  const rejected = await record("saveService", { service: service(server.endpoint, { timeoutMs: 5,
    authentication: { mode: "bearer", credentialSource: "stored" } }), originalId: "local-tts", secret: "sk-other" });
  assert.equal(rejected.error.code, "VALIDATION");
  assert.deepEqual((await call("snapshot")).snapshot.project.credentials.map((item) => item.name), ["local-tts"]);
  assert.equal((await record("testService", { id: "local-tts" })).result.available, true);

  // One-click presets: complete, distinct, immediately usable.
  for (let click = 0; click < 10; click++) {
    const generated = await record("generatePreset", { serviceId: null });
    assert.equal(generated.result.kind, "created");
  }
  let project = (await call("snapshot")).snapshot.project;
  assert.equal(project.document.presets.length, 10);
  assert.equal(new Set(project.document.presets.map((item) => `${item.voiceId}|${item.prompt}`)).size, 10);
  assert.equal(project.document.voices.length, 9, "presets use Voice Identities; delivery styles are not voices");
  assert.equal(project.voices["local-tts"].voices.length, 9);
  assert.equal(server.speechRequests().length, 0, "creating presets generates no audio");

  await record("saveAttribute", { attribute: { id: "gender", name: "Gender", type: "select", options: ["male", "female"], required: true,
    voiceAttribute: "gender" }, originalId: null });
  await record("saveAttribute", { attribute: { name: "Occupation", type: "text" }, originalId: null });
  await record("reorderAttributes", { ids: ["occupation", "gender"] });
  assert.equal((await record("saveAttribute", { attribute: { name: "Bad", type: "select" }, originalId: null })).error.code, "VALIDATION");
  await record("saveModule", { module: "technicalSegmentation", binding: { implementation: "sentence-chunking", parameters: { maxCharacters: 300 } } });
  const locked = await record("saveModule", { module: "characterAnalysis", binding: { implementation: "llm-character-analysis" } });
  assert.deepEqual([locked.error.code, /Director is disabled/.test(locked.error.message)], ["CONFLICT", true]);
  await record("saveService", { service: { id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: server.endpoint,
    model: "qwen3:8b", authentication: { mode: "bearer", credentialSource: "stored" } }, originalId: null, secret });
  assert.equal((await call("snapshot")).snapshot.project.director.state, "off");
  await record("updateDirector", { changes: { enabled: true, serviceId: "llm" } });
  project = (await call("snapshot")).snapshot.project;
  // M10: readiness comes from local facts; every Director module falls back to its built-in default.
  assert.deepEqual([project.director.state, project.director.serviceId, project.director.model], ["ready", "llm", "qwen3:8b"]);
  assert.equal(server.chatRequests?.().length ?? 0, 0, "readiness makes no model request");
  assert(project.director.modules.every((item) => item.source === "default" || item.slot === "technicalSegmentation"));
  // Prompt Templates are retired: their Bridge operations no longer exist.
  for (const op of ["savePrompt", "deletePrompt", "renderPrompt", "testPrompt"]) assert.equal((await record(op, { id: "who" })).error.code, "VALIDATION", op);
  assert.equal((await record("retirePromptTemplates")).ok, true, "the explicit migration is harmless when nothing is legacy");
  await record("updateDirector", { changes: { enabled: false } });
  assert.equal((await call("snapshot")).snapshot.project.director.state, "off");

  // Saving stored credentials needs a password; the file and every Bridge payload stay free of the secret.
  const unprotected = await record("saveProject", { upgrade: false });
  assert.match(unprotected.error.message, /Set a password/);
  await record("setPassword", { password: "project password 1" });
  assert.equal((await record("saveProject", { upgrade: false })).result.kind, "saved");
  assert(!(await readFile(join(folder, "content.vox"))).includes(Buffer.from(secret)));
  for (const response of responses) assert(!JSON.stringify(response).includes(secret));

  // Reopening a protected project asks for its password through pendingUnlock.
  const id = (await call("snapshot")).snapshot.projects[0].id;
  await call("closeProject", { discard: false });
  const locked2 = await call("openRecent", { id, discard: false });
  assert.equal(locked2.error.code, "LOCKED");
  const waiting = (await call("snapshot")).snapshot;
  assert.deepEqual(waiting.pendingUnlock, { fileName: "content.vox", purpose: "open" });
  assert.equal(waiting.projects[0].facts.protected, true);
  assert.equal((await call("unlockProject", { password: "wrong password" })).error.code, "LOCKED");
  const unlocked = await call("unlockProject", { password: "project password 1" });
  assert.equal(unlocked.snapshot.project.name, "Content");
  assert.equal(unlocked.snapshot.pendingUnlock, null);
  assert.equal((await call("testService", { id: "local-tts" })).result.available, true, "the stored secret works after reopening");
  choose.file = undefined;
});

test("M10: an API key kept securely on this computer saves without a password; another computer reports it missing", async (t) => {
  const server = await startFakeSpeechServer({ model, token: secret });
  t.after(() => server.close());
  const store = memoryCredentials();
  const { call, folder, create } = await setup(t, { credentials: store });
  await create("Keyed");
  const responses = [];
  const record = async (op, extra) => { const response = await call(op, extra); responses.push(response); return response; };
  const saved = await record("saveService", { service: service(server.endpoint, { authentication: { mode: "bearer", credentialSource: "local" } }),
    originalId: null, secret });
  const ref = saved.snapshot.project.document.services[0].authentication.credentialRef;
  assert.match(ref, /^local:vox-[0-9a-f-]{36}$/);
  assert.deepEqual([...store.items.values()], [secret], "the value is in the platform store");
  assert.deepEqual(saved.snapshot.project.credentials, [], "nothing is stored in the project file");
  assert.equal(saved.snapshot.project.credentialState["local-tts"], "local");
  assert.equal((await record("testService", { id: "local-tts" })).result.available, true, "the local credential authenticates");
  // Saving needs no password, and the file never contains the secret.
  assert.equal((await record("saveProject", { upgrade: false })).result.kind, "saved");
  const file = await readFile(join(folder, "keyed.vox"));
  assert(!file.includes(Buffer.from(secret)));
  assert(file.includes(Buffer.from(ref)), "only the reference is portable");
  // Reopening needs no password and the credential still works.
  const id = (await call("snapshot")).snapshot.projects[0].id;
  await call("closeProject", { discard: false });
  const reopened = await record("openRecent", { id, discard: false });
  assert.equal(reopened.ok, true, JSON.stringify(reopened.error));
  assert.equal((await record("testService", { id: "local-tts" })).result.available, true);
  // Another computer (an empty store): the reference is reported missing, never silently dropped.
  store.items.clear();
  await call("closeProject", { discard: false });
  await call("openRecent", { id, discard: false });
  let view;
  for (let attempt = 0; attempt < 50 && view?.credentialState["local-tts"] !== "missing"; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    view = (await call("snapshot")).snapshot.project;
  }
  assert.equal(view.credentialState["local-tts"], "missing");
  assert.equal(view.document.services[0].authentication.credentialRef, ref, "the reference is kept");
  assert.equal((await record("testService", { id: "local-tts" })).result.available, false);
  // Entering the key again stores it under a new local name.
  const again = await record("saveService", { service: service(server.endpoint, { authentication: { mode: "bearer", credentialSource: "local" } }),
    originalId: "local-tts", secret });
  assert.equal(again.snapshot.project.credentialState["local-tts"], "local");
  assert.equal((await record("testService", { id: "local-tts" })).result.available, true);
  // A rejected save rolls the new store item back.
  const before = store.items.size;
  const rejected = await record("saveService", { service: service(server.endpoint, { timeoutMs: 5, authentication: { mode: "bearer", credentialSource: "local" } }),
    originalId: "local-tts", secret: "sk-other-disposable" });
  assert.equal(rejected.error.code, "VALIDATION");
  assert.equal(store.items.size, before);
  for (const response of responses) assert(!JSON.stringify(response).includes(secret));
});

test("M10: without a platform credential store, choosing local storage is refused rather than silently saved", async (t) => {
  const { call, create } = await setup(t);
  await create("No store");
  const refused = await call("saveService", { service: service("http://127.0.0.1:9/v1", { authentication: { mode: "bearer", credentialSource: "local" } }),
    originalId: null, secret });
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /secure credential storage is not available/);
  assert.equal((await call("snapshot")).snapshot.project.document.services.length, 0);
});

test("M10 follow-up: preset Director permissions round-trip through the Host; only disallowed controls are stored", async (t) => {
  const server = await startFakeSpeechServer({ model });
  t.after(() => server.close());
  const { call, create } = await setup(t);
  await create("Permissions");
  await call("saveService", { service: service(server.endpoint), originalId: null, secret: null });
  const created = await call("savePreset", { preset: { ...preset(), director: { instructions: false } }, originalId: null });
  assert.equal(created.ok, true, JSON.stringify(created.error));
  let project = (await call("snapshot")).snapshot.project;
  assert.deepEqual(project.document.presets[0].director, { instructions: false });
  assert.equal(project.document.version, 5);
  const restored = await call("savePreset", { preset: { ...project.document.presets[0], director: null }, originalId: "angry-female" });
  assert.equal(restored.ok, true, JSON.stringify(restored.error));
  project = (await call("snapshot")).snapshot.project;
  assert.equal(project.document.presets[0].director, undefined);
  assert.equal(project.document.version, 3);
});

test("M4: discovery and import, voices, the Voice Lab and capability-aware previews all go through the Library", async (t) => {
  const server = await startFakeSpeechServer({ models: [model, base] });
  t.after(() => server.close());
  const { call, folder, create, choose } = await setup(t);
  await create("Voices");
  const responses = [];
  const record = async (op, extra) => { const response = await call(op, extra); responses.push(response); return response; };
  await record("saveService", { service: service(server.endpoint), originalId: null, secret: null });

  // Discovery shows each model's capabilities; importing speakers is explicit and never duplicates.
  const discovered = await record("discoverService", { id: "local-tts" });
  const models = discovered.snapshot.project.models["local-tts"];
  assert.deepEqual(models.map((item) => [item.model, item.listed, item.capabilities.native, item.capabilities.reference, item.capabilities.instructions]),
    [[model, true, "supported", "unsupported", "supported"], [base, true, "unsupported", "supported", "unsupported"]]);
  assert.equal(discovered.snapshot.project.discovery["local-tts"].reachable, true);
  assert.deepEqual((await record("importVoices", { serviceId: "local-tts", model, speakers: ["Vivian", "Serena"] })).result,
    { kind: "imported", created: ["vivian", "serena"], existing: [] });
  const all = await record("importVoices", { serviceId: "local-tts", model: null, speakers: null });
  assert.deepEqual([all.result.created.length, all.result.existing], [7, ["vivian", "serena"]]);
  assert.equal(all.snapshot.project.readiness.voices.vivian.ready, true);

  // The Library decides capabilities; Studio only relays them.
  const refused = await record("saveVoice", { voice: { name: "Wrong", serviceId: "local-tts", model: base, source: { type: "native", speaker: "Vivian" } },
    originalId: null });
  assert.equal(refused.error.code, "CAPABILITY");
  const check = await record("checkSpeech", { target: { voice: { serviceId: "local-tts", model: base, source: { type: "native", speaker: "Vivian" } } } });
  assert.deepEqual(check.result.readiness.issues.map((issue) => [issue.code, issue.kind]), [["voice.native.unsupported", "unsupported"]]);
  assert.equal((await record("saveVoice", { voice: { name: "Clone", serviceId: "local-tts", source: { type: "reference", audio: [1, 2] } },
    originalId: null })).error.code, "VALIDATION", "reference audio only arrives through the Voice Lab");

  // Voice Lab: the working audio stays in the Host until it is saved.
  const before = (await call("snapshot")).snapshot.project;
  choose.audio = join(folder, "take one.wav");
  await writeFile(choose.audio, tone({ seconds: 5, sampleRate: 48000, channels: 2, bits: 24, frequency: 330 }));
  const opened = await record("labOpen");
  const lab = opened.snapshot.project.lab;
  assert.deepEqual([lab.name, lab.source.sampleRate, lab.source.channels, lab.source.durationSeconds, lab.waveform.min.length, lab.prepared],
    ["take one.wav", 48000, 2, 5, 600, null]);
  const prepared = await record("labPrepare", { trimStart: 0.5, trimEnd: 4.5, normalize: true, serviceId: "local-tts", model: base });
  const result = prepared.snapshot.project.lab.prepared;
  assert.deepEqual([result.valid, result.info.sampleRate, result.info.channels, result.info.durationSeconds, result.steps.includes("resample")],
    [true, 24000, 1, 4, true]);
  const lacking = await record("checkSpeech", { target: { lab: { serviceId: "local-tts", model: base, transcript: "" } } });
  assert.deepEqual(lacking.result.readiness.issues.map((issue) => issue.code), ["reference.transcript.missing"]);
  const target = { lab: { serviceId: "local-tts", model: base, transcript: "这是一段参考录音。" }, parameters: { language: "Chinese" } };
  assert.equal((await record("checkSpeech", { target })).result.readiness.ready, true);
  await record("generate", { target, text: "远方的群山之中。", label: "Voice Lab: take one.wav" });
  const demo = (await settled(call)).takes[0];
  assert.deepEqual([demo.state, demo.kind, demo.voice], ["succeeded", "lab", "reference (4 s)"]);
  const sent = server.speechRequests().at(-1).body;
  assert.deepEqual([sent.model, sent.ref_text, sent.voice, sent.instructions, sent.language], [base, "这是一段参考录音。", undefined, undefined, "Chinese"]);
  let project = (await call("snapshot")).snapshot.project;
  assert.deepEqual([project.document.voices.length, project.document.assets.length, project.dirty], [9, 0, before.dirty], "a demo changes nothing");
  assert.equal((await record("labAudio", { which: "prepared" })).result.mimeType, "audio/wav");

  const saved = await record("labSave", { voice: { name: "Lab voice", description: "From a take", attributes: { gender: "female" }, serviceId: "local-tts",
    model: base, transcript: "这是一段参考录音。" }, replaceVoiceId: null });
  const voiceId = saved.result.id;
  project = saved.snapshot.project;
  assert.equal(project.lab, null, "saving clears the working audio");
  const voice = project.document.voices.find((item) => item.id === voiceId);
  assert.deepEqual([voice.source.type, voice.model, voice.attributes, project.document.assets.length], ["reference", base, { gender: "female" }, 1]);
  assert.equal(project.document.assets[0].name, "take one.wav");
  const played = await record("voiceAudio", { id: voiceId });
  assert.equal(Buffer.from(played.result.data, "base64").subarray(0, 4).toString(), "RIFF");

  // Presets on the reference voice: a Voice Prompt the model cannot use is refused; unsaved previews work.
  assert.equal((await record("savePreset", { preset: { name: "Lab angry", voiceId, prompt: "用愤怒的语气说话。" }, originalId: null })).error.code, "CAPABILITY");
  await record("savePreset", { preset: { id: "lab-narrator", name: "Lab narrator", voiceId, parameters: { language: "Chinese" } }, originalId: null });
  await record("generate", { target: { voiceId, parameters: { language: "Chinese" } }, text: "预览。", label: "Lab narrator (editor)" });
  assert.equal((await settled(call)).takes[0].kind, "voice");
  await record("generate", { target: { voice: { serviceId: "local-tts", model: base, source: { type: "reference", assetId: voice.source.assetId,
    transcript: "这是一段参考录音。" } } }, text: "草稿。", label: "Lab voice (voice editor)" });
  assert.equal((await settled(call)).takes[0].state, "succeeded");
  project = (await call("snapshot")).snapshot.project;
  assert.deepEqual([project.readiness.presets["lab-narrator"].ready, project.usage.voices[voiceId]], [true, ["lab-narrator"]]);
  assert.equal((await record("deleteVoice", { id: voiceId })).error.code, "CONFLICT");

  // Replace the reference audio from the Voice Lab; then switching projects discards any working audio.
  await record("labUseVoice", { id: voiceId });
  await record("labPrepare", { trimStart: 0, trimEnd: 3.5, normalize: false, serviceId: "local-tts", model: base });
  const replaced = await record("labSave", { voice: { serviceId: "local-tts", model: base, transcript: "新的参考。" }, replaceVoiceId: voiceId });
  const updated = replaced.snapshot.project.document.voices.find((item) => item.id === voiceId);
  assert.deepEqual([replaced.result.id, updated.source.transcript, replaced.snapshot.project.document.assets.length], [voiceId, "新的参考。", 1]);
  await record("labOpen");
  assert.notEqual((await call("snapshot")).snapshot.project.lab, null);
  await call("saveProject", { upgrade: false });
  await create("Elsewhere");
  assert.equal((await call("snapshot")).snapshot.project.lab, null, "working audio never follows into another project");
  for (const response of responses) assert(!withoutLocations(response).includes(folder), "no paths reach the renderer");
});

test("M4 follow-up: the Voice Lab of a migrated M2 project discovers Base by itself and never calls unchecked audio ready", async (t) => {
  const server = await startFakeSpeechServer({ models: [model, base] });
  t.after(() => server.close());
  const { call, folder, choose } = await setup(t);
  const listings = () => server.state.requests.filter((item) => item.url === "/v1/models").length;
  // An M2 project with one TTS service (default CustomVoice) and a second, unreachable one; no discovery yet.
  const m2 = { format: "voxspindle.configuration", version: 1, metadata: { name: "Old M2", description: "" },
    services: [service(server.endpoint, { timeoutMs: 600000 }), service("http://127.0.0.1:9/v1", { id: "offline-tts", name: "Offline", timeoutMs: 2000 })],
    presets: [{ ...preset(), model: undefined }] };
  choose.file = join(folder, "old.vox");
  await writeFile(choose.file, `${JSON.stringify(m2, null, 2)}\n`);
  const openResponse = await call("openProject", { discard: false });
  assert.ok(openResponse.ok, JSON.stringify(openResponse.error));
  const opened = openResponse.snapshot.project;
  assert.deepEqual([opened.migratedFrom, opened.models["local-tts"].map((item) => item.model), opened.discovery, opened.discovering],
    [1, [model], {}, []], "only the configured default model is known before discovery");
  const voicesBefore = opened.document.voices.length;

  // The Voice Lab asks for discovery; concurrent requests share one listing per service and answer at once.
  const started = await call("ensureDiscovery", { refresh: false });
  assert.deepEqual(started.snapshot.project.discovering.sort(), ["local-tts", "offline-tts"]);
  await call("ensureDiscovery", { refresh: false });
  let project;
  for (let index = 0; index < 300 && (project = (await call("snapshot")).snapshot.project).discovering.length; index++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(project.discovering.length, 0);
  assert.equal(listings(), 1, "one listing request despite two ensure calls");
  assert.deepEqual(project.models["local-tts"].map((item) => [item.model, item.isDefault, item.listed, item.capabilities.reference]),
    [[model, true, true, "unsupported"], [base, false, true, "supported"]]);
  assert.equal(project.models["local-tts"][1].capabilities.referenceAudio.minSeconds, 3);
  assert.deepEqual([project.discovery["offline-tts"].reachable, project.discovery["offline-tts"].listing], [false, true], "an unreachable service is reported");
  assert.deepEqual([project.document.services[0].model, project.document.voices.length, project.dirty], [model, voicesBefore, false],
    "discovery keeps the default model, imports nothing and changes nothing");
  await call("ensureDiscovery", { refresh: false });
  assert.equal(listings(), 1, "current results are reused");
  await call("ensureDiscovery", { refresh: true });
  for (let index = 0; index < 300 && (await call("snapshot")).snapshot.project.discovering.length; index++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(listings(), 2, "refresh asks again");

  // The reported recording: 2.56 s, 48 kHz mono. Decoding alone is reported as such, never as model readiness.
  choose.audio = join(folder, "short.wav");
  await writeFile(choose.audio, tone({ seconds: 2.56, sampleRate: 48000, channels: 1, frequency: 330 }));
  await call("labOpen");
  const generic = (await call("labPrepare", { trimStart: 0, trimEnd: null, normalize: true, serviceId: null, model: null })).snapshot.project.lab.prepared;
  assert.deepEqual([generic.checked, generic.valid, generic.info.sampleRate], ["audio", true, 48000]);
  const lab = { serviceId: "local-tts", model: base, transcript: "这是一段参考录音。" };
  assert.match((await call("checkSpeech", { target: { lab } })).error.message, /still being prepared for this model/,
    "audio prepared without a model is never used for one");
  const short = (await call("labPrepare", { trimStart: 0, trimEnd: null, normalize: true, serviceId: "local-tts", model: base })).snapshot.project.lab.prepared;
  assert.deepEqual([short.checked, short.valid, short.info.sampleRate, short.info.channels, short.info.durationSeconds, short.issues.map((issue) => issue.message)],
    ["requirements", false, 24000, 1, 2.56, ["The reference is 2.56 s; the model needs at least 3 s"]], "nothing padded to reach the minimum");
  const refused = await call("checkSpeech", { target: { lab } });
  assert.deepEqual(refused.result.readiness.issues.map((issue) => issue.code), ["reference.audio.tooShort"]);
  assert.equal((await call("generate", { target: { lab }, text: "你好。", label: "Lab" })).error.code, "VALIDATION");

  // A valid recording: the newest preparation wins over an older one still running.
  choose.audio = join(folder, "long.wav");
  await writeFile(choose.audio, tone({ seconds: 5, sampleRate: 44100, channels: 2, frequency: 330 }));
  await call("labOpen");
  const [older, newer] = await Promise.all([
    call("labPrepare", { trimStart: 0, trimEnd: null, normalize: true, serviceId: null, model: null }),
    call("labPrepare", { trimStart: 0, trimEnd: null, normalize: true, serviceId: "local-tts", model: base })]);
  assert.equal(older.result.kind, "cancelled");
  const good = newer.snapshot.project.lab.prepared;
  assert.deepEqual([good.model, good.checked, good.valid, good.info.sampleRate, good.info.channels], [base, "requirements", true, 24000, 1]);
  assert.deepEqual((await call("checkSpeech", { target: { lab: { ...lab, transcript: "" } } })).result.readiness.issues.map((issue) => issue.code),
    ["reference.transcript.missing"]);
  assert.equal((await call("checkSpeech", { target: { lab } })).result.readiness.ready, true);
  await call("generate", { target: { lab }, text: "你好。", label: "Lab" });
  assert.equal((await settled(call)).takes[0].state, "succeeded");
  assert.deepEqual([server.speechRequests().at(-1).body.model, server.speechRequests().at(-1).body.ref_text], [base, lab.transcript]);

  // Changing the service's connection drops its discovery (it is stale); a closed project's late result is discarded.
  const edited = { ...service(server.endpoint.replace("127.0.0.1", "localhost")), name: "Local (renamed)" };
  project = (await call("saveService", { service: edited, originalId: "local-tts", secret: null })).snapshot.project;
  assert.deepEqual([project.discovery["local-tts"], project.models["local-tts"].map((item) => item.model)], [undefined, [model]]);
  assert.deepEqual((await call("ensureDiscovery", { refresh: false })).snapshot.project.discovering, ["local-tts"],
    "only the changed service is discovered again; a failed result is not retried until a refresh");
  await call("closeProject", { discard: true });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await call("snapshot")).snapshot.project, null, "a discovery that finishes after closing is dropped");
});

test("M4 extension: AI Services detects the provider, lists remote voices through the shared discovery and imports them", async (t) => {
  const server = await startMlxAudio();
  t.after(() => server.close());
  const { call, create } = await setup(t);
  await create("Providers");
  const snapshot = (await call("snapshot")).snapshot;
  const mlx = snapshot.implementations.find((item) => item.id === "mlx-audio");
  assert.deepEqual([mlx.label, mlx.discovery, mlx.description.length > 0], ["MLX Audio server", { models: true, voices: true }, true]);

  // Detection for an endpoint being typed (no credential, read-only), then for the saved service.
  const typed = await call("detectProvider", { id: null, endpoint: server.endpoint, kind: "tts" });
  assert.ok(typed.ok, JSON.stringify(typed.error));
  assert.deepEqual([typed.result.detection.status, typed.result.detection.recommended, typed.result.detection.candidates.map((item) => item.id)],
    ["recognized", "mlx-audio", ["mlx-audio", "openai-speech"]]);
  // The user saves the service with an explicit (here: not the recommended) implementation; detection never switches it.
  const saved = await call("saveService", { service: { id: "kokoro", name: "Kokoro", kind: "tts", implementation: "openai-speech",
    endpoint: server.endpoint, model: "mlx-community/Kokoro-82M-bf16", authentication: { mode: "none" }, timeoutMs: null, parameters: {} },
    originalId: null, secret: null });
  assert.ok(saved.ok, JSON.stringify(saved.error));
  const advice = await call("detectProvider", { id: "kokoro", endpoint: "", kind: "tts" });
  assert.deepEqual([advice.result.detection.configured, advice.result.detection.recommended, advice.snapshot.project.document.services[0].implementation],
    ["openai-speech", "mlx-audio", "openai-speech"]);
  const switched = await call("saveService", { service: { ...advice.snapshot.project.document.services[0], implementation: "mlx-audio", timeoutMs: null },
    originalId: "kokoro", secret: null });
  assert.ok(switched.ok, JSON.stringify(switched.error));

  // Discover (shared coordination): models and, because mlx-audio declares it, the default model's voices.
  await call("discoverService", { id: "kokoro" });
  const project = (await call("snapshot")).snapshot.project;
  const [kokoro] = project.models.kokoro;
  assert.deepEqual([kokoro.remoteVoices, kokoro.capabilities.voices.length, kokoro.capabilities.reference, kokoro.capabilities.instructions],
    [true, 6, "unsupported", "unsupported"]);
  assert.equal(project.document.voices.length, 0, "discovery imports nothing");
  const imported = await call("importVoices", { serviceId: "kokoro", model: null, speakers: ["af_heart", "zf_xiaoxiao"] });
  assert.ok(imported.ok, JSON.stringify(imported.error));
  assert.deepEqual(imported.result.created, ["af-heart", "zf-xiaoxiao"]);
  const all = await call("importVoices", { serviceId: "kokoro", model: null, speakers: null });
  assert.deepEqual([all.result.created.length, all.result.existing.length], [4, 2]);
  assert.equal(server.requests.filter((item) => item.method !== "GET").length, 0, "no speech, no model loading");
  assert.deepEqual(server.state.loads, []);
});

test("M4 acceptance: an MLX Audio service without a default model lists its model's voices; stale Qwen selections are not ready", async (t) => {
  const kokoro = "mlx-community/Kokoro-82M-bf16";
  const mlx = await startMlxAudio();
  const qwen = await startFakeSpeechServer({ model, models: [model, base] });
  t.after(() => Promise.all([mlx.close(), qwen.close()]));
  const { call, create } = await setup(t);
  await create("Kokoro acceptance");
  const ok = async (op, extra) => { const reply = await call(op, extra); assert.ok(reply.ok, `${op}: ${JSON.stringify(reply.error)}`); return reply; };
  await ok("saveService", { service: service(qwen.endpoint, { id: "qwen", name: "Qwen" }), originalId: null, secret: null });
  // 1. The Human's service: mlx-audio, no default model.
  await ok("saveService", { service: { id: "mlx", name: "MLX Audio", kind: "tts", implementation: "mlx-audio", endpoint: mlx.endpoint, model: null,
    authentication: { mode: "none" }, timeoutMs: null, parameters: {} }, originalId: null, secret: null });
  await ok("importVoices", { serviceId: "qwen", model, speakers: ["Sohee"] });
  let project = (await call("snapshot")).snapshot.project;
  assert.equal(project.document.services.find((item) => item.id === "mlx").model, undefined, "no default model");
  const sohee = project.document.voices.find((item) => item.source.speaker === "Sohee");
  assert.deepEqual([sohee.serviceId, sohee.model], ["qwen", model]);
  assert.deepEqual(project.models.mlx, [], "nothing is known before discovery");

  // 2–3. Discover: the only loaded model, and its voices (one listing, for that model), without a default model.
  await ok("discoverService", { id: "mlx" });
  project = (await call("snapshot")).snapshot.project;
  const [kokoroView] = project.models.mlx;
  assert.deepEqual([kokoroView.model, kokoroView.listed, kokoroView.isDefault, kokoroView.remoteVoices, kokoroView.voiceCatalog.state,
    kokoroView.voiceCatalog.source, kokoroView.capabilities.voices.length], [kokoro, true, false, true, "available", "remote", 6]);
  assert.deepEqual(mlx.requests.filter((item) => item.path === "/v1/audio/voices").map((item) => item.query.model), [kokoro]);
  assert.equal(project.document.services.find((item) => item.id === "mlx").model, undefined, "discovery does not set a default model");
  assert.equal(project.document.voices.length, 1, "discovery imports nothing");

  // 4–5. Import selected voices of that model; a new native voice from the discovered model and speaker.
  const imported = await ok("importVoices", { serviceId: "mlx", model: kokoro, speakers: ["af_heart", "zf_xiaoxiao"] });
  assert.deepEqual(imported.result.created, ["af-heart", "zf-xiaoxiao"]);
  await ok("saveVoice", { voice: { name: "Adam", serviceId: "mlx", model: kokoro, source: { type: "native", speaker: "am_adam" }, attributes: {} },
    originalId: null });
  project = (await call("snapshot")).snapshot.project;
  for (const id of ["af-heart", "zf-xiaoxiao", "adam"]) assert.equal(project.readiness.voices[id].ready, true, id);
  assert.equal(project.document.voices.find((item) => item.id === "af-heart").model, kokoro);

  // 7–9. The saved Qwen voice switched (unsaved) to MLX Audio: the Qwen model and Sohee are not a ready combination.
  const check = async (voice) => (await ok("checkSpeech", { target: { voice } })).result.readiness;
  const codes = (readiness) => readiness.issues.map((issue) => issue.code);
  const staleModel = await check({ serviceId: "mlx", model, source: { type: "native", speaker: "Sohee" } });
  assert.deepEqual([staleModel.ready, codes(staleModel)], [false, ["model.unlisted"]]);
  assert.match(staleModel.issues[0].message, /does not list "Qwen\/Qwen3-TTS-12Hz-1\.7B-CustomVoice" \(listed: mlx-community\/Kokoro-82M-bf16\)/);
  const noModel = await check({ serviceId: "mlx", source: { type: "native", speaker: "Sohee" } });
  assert.equal(noModel.ready, false, "without a default model the draft names no model");
  const staleSpeaker = await check({ serviceId: "mlx", model: kokoro, source: { type: "native", speaker: "Sohee" } });
  assert.deepEqual([staleSpeaker.ready, codes(staleSpeaker)], [false, ["speaker.unlisted"]]);
  // 10. A valid Kokoro model and speaker: ready, and the unsaved preview speaks.
  const valid = { serviceId: "mlx", model: kokoro, source: { type: "native", speaker: "af_heart" } };
  assert.equal((await check(valid)).ready, true);
  await ok("generate", { target: { voice: valid }, text: "Hello.", label: "Preview" });
  let done = await settled(call);
  assert.equal(done.takes[0].state, "succeeded", JSON.stringify(done.takes[0].error));
  const saved = done.project.document.voices.find((item) => item.id === sohee.id);
  assert.deepEqual([saved.serviceId, saved.model, saved.source.speaker], ["qwen", model, "Sohee"], "checks and previews never change the saved voice");

  // 13. The provider's preflight still refuses a model the server has not loaded: no speech request, no load.
  const speechBefore = mlx.speech().length;
  await ok("generate", { target: { voice: { serviceId: "mlx", model, source: { type: "native", speaker: "Sohee" } } }, text: "Hi.", label: "Stale" });
  done = await settled(call);
  assert.deepEqual([done.takes[0].state, done.takes[0].error.code], ["failed", "DEPENDENCY"]);
  assert.match(done.takes[0].error.message, /is not loaded on the MLX Audio server/);
  assert.deepEqual([mlx.speech().length, mlx.state.loads, mlx.state.downloads], [speechBefore, [], []]);
});

test("M4 acceptance: voice catalogs per model — multiple models, listing on request, failures, unknown lists and stale answers", async (t) => {
  const kokoro = "mlx-community/Kokoro-82M-bf16";
  const other = "mlx-community/Other-TTS";
  const mlx = await startMlxAudio({ loaded: [kokoro, other] });
  const generic = await startFakeSpeechServer({ model: "my-tts", models: ["my-tts"] });
  t.after(() => Promise.all([mlx.close(), generic.close()]));
  const { call, create } = await setup(t);
  await create("Catalogs");
  const mlxService = { id: "mlx", name: "MLX Audio", kind: "tts", implementation: "mlx-audio", endpoint: mlx.endpoint, model: null,
    authentication: { mode: "none" }, timeoutMs: null, parameters: {} };
  await call("saveService", { service: mlxService, originalId: null, secret: null });
  const catalogs = async (id = "mlx") => Object.fromEntries((await call("snapshot")).snapshot.project.models[id]
    .map((item) => [item.model, [item.listed, item.voiceCatalog.state]]));
  const voiceRequests = () => mlx.requests.filter((item) => item.path === "/v1/audio/voices").map((item) => item.query.model);

  // Two loaded models and no default: discovery lists the models only; no voice request for every model.
  await call("discoverService", { id: "mlx" });
  assert.deepEqual(await catalogs(), { [kokoro]: [true, "unqueried"], [other]: [true, "unqueried"] });
  assert.deepEqual(voiceRequests(), []);
  // Model-specific listing on request: Kokoro's voices; the other model lists none (empty, not "unknown").
  assert.ok((await call("discoverVoices", { serviceId: "mlx", model: kokoro, refresh: false })).ok);
  assert.ok((await call("discoverVoices", { serviceId: "mlx", model: other, refresh: false })).ok);
  assert.ok((await call("discoverVoices", { serviceId: "mlx", model: kokoro, refresh: false })).ok, "cached");
  assert.deepEqual(await catalogs(), { [kokoro]: [true, "available"], [other]: [true, "empty"] });
  assert.deepEqual(voiceRequests(), [kokoro, other]);
  const project = (await call("snapshot")).snapshot.project;
  assert.deepEqual(project.models.mlx.map((item) => item.capabilities.voices?.length ?? 0), [6, 0], "each catalog belongs to its own model");
  assert.equal((await call("importVoices", { serviceId: "mlx", model: kokoro, speakers: ["am_adam"] })).result.created[0], "am-adam");

  // A failed listing is a failure state with the reason; a retry recovers.
  mlx.state.voicesMode = "error";
  await call("discoverVoices", { serviceId: "mlx", model: kokoro, refresh: true });
  const failed = (await call("snapshot")).snapshot.project.models.mlx.find((item) => item.model === kokoro).voiceCatalog;
  assert.deepEqual([failed.state, /HTTP 500/.test(failed.diagnostics.join(" "))], ["failed", true]);
  mlx.state.voicesMode = "ok";
  await call("discoverVoices", { serviceId: "mlx", model: kokoro, refresh: true });
  assert.equal((await catalogs())[kokoro][1], "available");

  // A stale answer: the connection changes while voices are listed; the late result is dropped.
  mlx.state.voicesMode = "slow";
  mlx.state.voicesDelayMs = 300;
  const late = call("discoverVoices", { serviceId: "mlx", model: other, refresh: true });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await catalogs())[other][1], "discovering");
  await call("saveService", { service: { ...mlxService, timeoutMs: 60_000 }, originalId: "mlx", secret: null });
  await late;
  assert.equal((await catalogs())[other], undefined, "models of the previous connection are not presented as known");
  mlx.state.voicesMode = "ok";
  await call("discoverService", { id: "mlx" });
  assert.deepEqual(await catalogs(), { [kokoro]: [true, "unqueried"], [other]: [true, "unqueried"] },
    "the late answer for the previous connection was dropped; catalogs of the old connection are not reused");

  // A service whose API cannot list voices and whose model has no known profile: the list is unknown (manual entry).
  await call("saveService", { service: service(generic.endpoint, { id: "generic", name: "Generic", model: "my-tts" }), originalId: null, secret: null });
  await call("discoverService", { id: "generic" });
  assert.deepEqual(await catalogs("generic"), { "my-tts": [true, "unknown"] });
  // Discovery and listing never changed the project's services or default models.
  const services = (await call("snapshot")).snapshot.project.document.services;
  assert.deepEqual(services.map((item) => [item.id, item.model ?? null]), [["mlx", null], ["generic", "my-tts"]]);
  assert.deepEqual([mlx.state.loads, mlx.state.downloads], [[], []]);
});

test("M4 usability: quick deletion keeps references, assets and every other voice and preset intact through save and reopen", async (t) => {
  const server = await startFakeSpeechServer({ model, models: [model, base] });
  t.after(() => server.close());
  const { call, create, choose, folder } = await setup(t);
  await create("Deletion");
  const ok = async (op, extra) => { const reply = await call(op, extra); assert.ok(reply.ok, `${op}: ${JSON.stringify(reply.error)}`); return reply; };
  await ok("saveService", { service: service(server.endpoint), originalId: null, secret: null });
  await ok("importVoices", { serviceId: "local-tts", model, speakers: ["Vivian", "Ryan", "Serena"] });
  // A reference voice with its embedded recording, through the Voice Lab.
  choose.audio = join(folder, "take.wav");
  await writeFile(choose.audio, tone({ seconds: 5, sampleRate: 24000, channels: 1, bits: 16, frequency: 330 }));
  await ok("labOpen");
  await ok("labPrepare", { trimStart: 0, trimEnd: null, normalize: true, serviceId: "local-tts", model: base });
  const lab = await ok("labSave", { voice: { name: "Recorded", description: "", attributes: {}, serviceId: "local-tts", model: base,
    transcript: "参考录音。" }, replaceVoiceId: null });
  const recorded = lab.result.id;
  await ok("savePreset", { preset: { id: "narrator", name: "Narrator", description: "Calm", voiceId: "vivian", attributes: { usage: "narration" },
    prompt: "用平静的语气。", parameters: { language: "Chinese" } }, originalId: null });
  await ok("savePreset", { preset: { id: "cloned", name: "Cloned", description: "", voiceId: recorded, attributes: {}, prompt: "",
    parameters: { language: "Chinese" } }, originalId: null });
  let project = (await call("snapshot")).snapshot.project;
  assert.equal(project.document.assets.length, 1);

  // A referenced voice is refused by the Library with its reason; nothing changes.
  const before = JSON.stringify(project.document);
  const refused = await call("deleteVoice", { id: "vivian" });
  assert.deepEqual([refused.error.code, /used by preset narrator/.test(refused.error.message)], ["CONFLICT", true]);
  assert.equal(JSON.stringify((await call("snapshot")).snapshot.project.document), before);
  // Unused items go at once; the reference voice's recording goes with it once its preset is gone. Nothing cascades.
  await ok("deleteVoice", { id: "ryan" });
  assert.equal((await call("deleteVoice", { id: recorded })).error.code, "CONFLICT");
  await ok("deletePreset", { id: "cloned" });
  await ok("deleteVoice", { id: recorded });
  project = (await call("snapshot")).snapshot.project;
  assert.deepEqual([project.document.voices.map((item) => item.id), project.document.presets.map((item) => item.id), project.document.assets.length],
    [["vivian", "serena"], ["narrator"], 0]);
  const kept = JSON.stringify({ voices: project.document.voices, presets: project.document.presets });

  // Save, open something else, reopen: the remaining voices and presets (attributes, prompt, parameters) are exactly as left.
  assert.equal((await ok("saveProject", { upgrade: false })).result.kind, "saved");
  const entry = (await call("snapshot")).snapshot.projects.find((item) => item.current).id;
  await create("Elsewhere");
  const reopened = (await ok("openRecent", { id: entry, discard: false })).snapshot.project;
  assert.equal(reopened.name, "Deletion");
  assert.equal(JSON.stringify({ voices: reopened.document.voices, presets: reopened.document.presets }), kept);
  assert.deepEqual(reopened.document.presets[0].attributes, { usage: "narration" }, "preset-level usage attributes are kept as stored");
});

test("M5 workspace: create and open by folder, characters, assignment, character speech saved on request, isolation and switching", async (t) => {
  const server = await startFakeSpeechServer({ model, models: [model, base] });
  t.after(() => server.close());
  const { call, create, choose, folder, host } = await setup(t);
  await create("Runtime");
  const ok = async (op, extra) => { const reply = await call(op, extra); assert.ok(reply.ok, `${op}: ${JSON.stringify(reply.error)}`); return reply; };
  await ok("saveService", { service: service(server.endpoint), originalId: null, secret: null });
  await ok("importVoices", { serviceId: "local-tts", model, speakers: ["Vivian", "Ryan"] });
  await ok("savePreset", { preset: { id: "ryan-calm", name: "Ryan calm", description: "", voiceId: "ryan", attributes: {}, prompt: "Calm.",
    parameters: { language: "English" } }, originalId: null });
  await ok("saveAttribute", { attribute: { id: "gender", name: "Gender", description: "", type: "select", options: ["male", "female"], required: true,
    default: null, minimum: null, maximum: null, voiceAttribute: "gender" }, originalId: null });
  let project = (await call("snapshot")).snapshot.project;
  assert.equal(project.workspace, null, "configuration editing needs no workspace");
  const configBefore = JSON.stringify(project.document);

  // Create in a chosen folder; the renderer only ever sees display locations.
  await mkdir(join(folder, "novel"));
  choose.folder = join(folder, "novel");
  const created = await ok("workspaceCreate", { name: "Novel" });
  assert.equal(created.result.label, "novel");
  project = created.snapshot.project;
  assert.deepEqual([project.workspace.name, project.workspace.folderName, project.workspace.characters], ["Novel", "novel", []]);
  assert.equal(JSON.stringify(created.snapshot).includes(join(folder, "novel")), false, "no absolute workspace path reaches the renderer");
  // Choosing the same folder again to create is refused; opening it works.
  assert.equal((await call("workspaceCreate", { name: "" })).error.code, "CONFLICT");

  // Characters through the Library: typed values, assignment, readiness.
  await ok("saveCharacter", { character: { id: "hero", name: "Hero", aliases: ["H"], attributes: { gender: "male" }, voice: { presetId: "ryan-calm" } }, originalId: null });
  await ok("saveCharacter", { character: { name: "Nobody", attributes: {}, voice: null }, originalId: null });
  const refused = await call("saveCharacter", { character: { name: "Bad", attributes: { gender: "robot" } }, originalId: null });
  assert.deepEqual([refused.error.code, /Gender must be one of/.test(refused.error.message)], ["VALIDATION", true]);
  project = (await call("snapshot")).snapshot.project;
  const [hero, nobody] = project.workspace.characters;
  assert.deepEqual([hero.readiness.ready, hero.speaks, nobody.readiness.issues.map((issue) => issue.code), nobody.issues.map((issue) => issue.code)],
    [true, "Ryan calm · Ryan — Local · Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice · speaker Ryan", ["voice.unassigned"], ["attribute.required"]]);
  assert.equal((await call("generate", { target: { characterId: "nobody" }, text: "Hi", label: "Nobody" })).error.code, "VALIDATION");

  // Character speech: a preview take, saved only on request, then played back from the workspace.
  await ok("generate", { target: { characterId: "hero" }, text: "Hello from the hero.", label: "Hero" });
  let take = (await settled(call)).takes[0];
  assert.deepEqual([take.state, take.kind, take.sourceId, take.saveable, take.savedAs], ["succeeded", "character", "hero", true, null]);
  assert.deepEqual((await readdir(join(folder, "novel"))).sort(), ["workspace.json"], "a preview writes nothing");
  const saved = await ok("saveTake", { take: take.id });
  take = saved.snapshot.takes[0];
  assert.deepEqual([take.saveable, take.savedAs], [false, saved.result.id]);
  assert.equal((await call("saveTake", { take: take.id })).error.code, "CONFLICT", "a take is saved once");
  const generation = saved.snapshot.project.workspace.generations[0];
  assert.deepEqual([generation.characterName, generation.assignment, generation.voice, generation.text], ["Hero", "preset ryan-calm", "Ryan", "Hello from the hero."]);
  const audio = await ok("generationAudio", { id: generation.id });
  assert.equal(Buffer.from(audio.result.data, "base64").subarray(0, 4).toString(), "RIFF");

  const opening = project.workspace.opening;
  host.reportCharacterDrafts({ opening, dirty: true });
  assert.equal(host.unsavedLabel(), "The workspace");
  assert.equal((await call("closeProject", { discard: false })).error.code, "UNSAVED");
  choose.confirm = false;
  assert.equal((await ok("workspaceClose")).result.kind, "cancelled");
  assert.equal((await ok("snapshot")).snapshot.project.workspace.opening, opening);
  choose.confirm = true;

  // A second workspace is independent; switching closes the first; reopening finds everything.
  await mkdir(join(folder, "other"));
  choose.folder = join(folder, "other");
  await ok("workspaceCreate", { name: "Other" });
  project = (await call("snapshot")).snapshot.project;
  assert.notEqual(project.workspace.opening, opening);
  host.reportCharacterDrafts({ opening, dirty: true });
  assert.equal(host.unsavedLabel(), "Runtime", "a previous opening cannot mark the current workspace dirty");
  assert.deepEqual([project.workspace.name, project.workspace.characters.length, project.workspace.generations.length], ["Other", 0, 0]);
  assert.equal((await ok("snapshot")).snapshot.takes.some((item) => item.kind === "character"), false,
    "switching workspaces releases completed character previews");
  assert.equal((await call("audioData", { take: take.id })).ok, false, "previous workspace audio is no longer exposed");
  assert.equal((await call("saveTake", { take: take.id })).error.code, "VALIDATION", "a take belongs to the workspace it was made in");
  choose.folder = join(folder, "novel");
  project = (await ok("workspaceOpen")).snapshot.project;
  assert.deepEqual([project.workspace.name, project.workspace.characters.map((item) => item.id), project.workspace.generations.length],
    ["Novel", ["hero", "nobody"], 1]);
  await ok("deleteGeneration", { id: generation.id });
  assert.deepEqual(await readdir(join(folder, "novel", "audio")), []);
  await ok("deleteCharacter", { id: "nobody" });

  // A late character result for a workspace that was closed meanwhile is dropped.
  server.state.mode = "slow";
  server.state.delayMs = 200;
  await ok("generate", { target: { characterId: "hero" }, text: "Late.", label: "Hero" });
  await ok("workspaceClose");
  const after = await settled(call);
  assert.equal(after.project.workspace, null);
  assert.equal(after.takes.some((item) => item.kind === "character"), false, "closing drops pending takes and late results");
  // The configuration was never changed by any workspace operation.
  assert.equal(JSON.stringify(after.project.document), configBefore);
});

/** Files under a folder, recursively, as relative paths. */
async function filesUnder(root, prefix = "") {
  const found = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await filesUnder(root, relative)); else found.push(relative);
  }
  return found;
}

test("generation runs in the background, plays from Host bytes, exports and cancels; switching projects drops late results", async (t) => {
  const server = await startFakeSpeechServer({ model });
  t.after(() => server.close());
  const { call, folder, notices, asked, create } = await setup(t);
  await create("Speech");
  await call("subscribe");
  await call("saveService", { service: service(server.endpoint), originalId: null, secret: null });
  await call("savePreset", { preset: preset(), originalId: null });
  server.state.mode = "slow";
  server.state.delayMs = 150;
  const started = await call("generate", { target: { presetId: "angry-female" }, text: "你为什么现在才回来？", label: "Angry Female" });
  assert.equal(started.snapshot.takes[0].state, "running", "the request returns before audio exists");
  assert.equal((await call("generate", { target: { presetId: "angry-female" }, text: "again", label: "Angry Female" })).error.code, "CONFLICT");
  const done = await settled(call);
  const take = done.takes[0];
  assert.deepEqual([take.state, take.audio.format, take.voice, take.prompt], ["succeeded", "wav", "Vivian", "用愤怒的语气说话。"]);
  assert(notices.some((notice) => notice.revision >= done.revision), "completion is announced");
  const audio = await call("audioData", { take: take.id });
  assert.equal(Buffer.from(audio.result.data, "base64").subarray(0, 4).toString(), "RIFF");
  assert.deepEqual((await call("exportAudio", { take: take.id, fileName: "angry" })).result, { kind: "saved", label: "angry.wav" });
  await call("exportAudio", { take: take.id, fileName: "angry.wav" });
  assert.deepEqual(asked, ["angry.wav already exists. Replace it?"]);
  server.state.mode = "hang";
  await call("generate", { target: { presetId: "angry-female" }, text: "测试", label: "Angry Female" });
  assert.equal((await call("cancelGeneration")).snapshot.takes[0].state, "cancelled");

  // Session isolation: a generation and a service test still running when the project changes.
  await call("saveService", { service: { id: "llm", name: "LLM", kind: "llm", implementation: "openai-chat", endpoint: server.endpoint,
    model: "qwen3:8b", authentication: { mode: "none" } }, originalId: null, secret: null });
  await call("saveProject", { upgrade: false });
  server.state.mode = "slow";
  server.state.delayMs = 300;
  await call("generate", { target: { presetId: "angry-female" }, text: "迟到的结果", label: "Angry Female" });
  server.state.modelsDelayMs = 300;
  const pendingTest = call("testService", { id: "llm" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await create("Other");
  const other = (await call("snapshot")).snapshot;
  assert.deepEqual([other.project.name, other.takes.length], ["Other", 0], "audio and takes stay with their project");
  const late = await pendingTest;
  assert.equal(late.ok, false);
  assert.equal(late.error.code, "STALE", JSON.stringify(late.error));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await call("snapshot")).snapshot.takes.length, 0, "the late result was not applied to the new project");
  await readFile(join(folder, "angry.wav"));
});

test("M2 JSON projects: open in place with an explicit upgrade, or import as a new file", async (t) => {
  const { call, folder, choose } = await setup(t);
  const m2 = { format: "voxspindle.configuration", version: 1, metadata: { name: "Old M2", description: "" },
    services: [service("http://localhost:8000/v1", { timeoutMs: 600000 })], presets: [{ ...preset(), model: undefined }] };
  const legacy = join(folder, "old.vox");
  const original = `${JSON.stringify(m2, null, 2)}\n`;
  await writeFile(legacy, original);
  choose.file = legacy;
  const opened = await call("openProject", { discard: false });
  assert.deepEqual([opened.snapshot.project.origin, opened.snapshot.project.migratedFrom], ["json", 1]);
  assert.deepEqual(opened.snapshot.project.document.presets[0].attributes, { gender: "female" });
  await call("updateMetadata", { name: "Old M2 (edited)", description: "" });
  const refused = await call("saveProject", { upgrade: false });
  assert.equal(refused.error.code, "VERSION");
  assert.equal(await readFile(legacy, "utf8"), original);

  // Import copies and upgrades into a chosen folder; the original stays as it was.
  await mkdir(join(folder, "imported"));
  choose.folder = join(folder, "imported");
  const imported = await call("importProject", { discard: true });
  assert.deepEqual([imported.snapshot.project.fileName, imported.snapshot.project.origin], ["old.vox", "container"]);
  assert.equal(await readFile(legacy, "utf8"), original);
  // Back to the M2 file: upgrade in place only on request.
  const legacyEntry = imported.snapshot.projects.find((item) => item.location === folder && item.fileName === "old.vox");
  await call("openRecent", { id: legacyEntry.id, discard: false });
  assert.equal((await call("saveProject", { upgrade: true })).result.kind, "saved");
  assert.equal((await readFile(legacy)).subarray(1, 4).toString(), "VOX");
});

test("client validates responses, reconciles after missed notices, unsubscribes and reconnects", async (t) => {
  const { host, notices, create } = await setup(t);
  await create("Client");
  const snapshots = [];
  const client = createStudioClient(host.dispatch, (snapshot) => snapshots.push(snapshot));
  t.after(() => client.disconnect().catch(() => {}));
  await client.connect();
  await client.call("updateMetadata", { name: "A", description: "" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const session = notices.at(-1).session;
  const moved = await host.dispatch({ version: 7, op: "updateMetadata", session, name: "B", description: "" });
  assert.equal(snapshots.at(-1).project.document.metadata.name, "A");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await client.notice(notices.at(-1));
  assert.equal(snapshots.at(-1).revision, moved.snapshot.revision);
  assert.equal(snapshots.at(-1).project.document.metadata.name, "B");
  await client.notice({ session: "00000000-0000-0000-0000-000000000000", revision: 9999 });
  assert.equal(snapshots.at(-1).project.document.metadata.name, "B", "foreign notices are ignored");
  await client.call("unsubscribe");
  const count = notices.length;
  await client.call("updateMetadata", { name: "C", description: "" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notices.length, count, "no notices after unsubscribe");
  const other = createStudioClient(host.dispatch, () => {});
  await other.connect();
  await assert.rejects(client.call("snapshot"), /no longer active/);
  await client.connect();
  assert.equal(snapshots.at(-1).project.document.metadata.name, "C");
  await client.disconnect();
  await assert.rejects(client.call("snapshot"), /connection is unavailable/);
  const broken = createStudioClient(async () => ({ ok: true, snapshot: {} }), () => {});
  await assert.rejects(broken.connect(), /invalid Host response/);
});

test("window disposal invalidates a pending native dialog and closes the Library cleanly", async (t) => {
  const pending = Promise.withResolvers();
  const folder = await mkdtemp(join(tmpdir(), "vox-studio-late-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const host = createEditorHost({
    createLibrary: () => createVoxSpindle(),
    index: createProjectIndex(join(folder, ".data", "projects.json")),
    platform: { chooseConfigurationFile: async () => undefined, chooseFolder: () => pending.promise, confirm: async () => true,
      reveal() {}, copyText() {} },
    send: () => assert.fail("Unexpected notice"),
  });
  const { session } = await host.dispatch({ version: 7, op: "connect" });
  const creating = host.dispatch({ version: 7, op: "newProject", session, name: "Late", description: "", fileName: "late", discard: false });
  const disposing = host.dispose();
  assert.equal(host.dispose(), disposing);
  pending.resolve(folder);
  assert.equal(await disposing, true);
  assert.equal((await creating).error.code, "UNAVAILABLE");
  assert.deepEqual((await readdir(folder)).filter((name) => name.endsWith(".vox")), [], "a late folder choice grants nothing");
  assert.equal((await host.dispatch({ version: 7, op: "connect" })).error.code, "UNAVAILABLE");
});

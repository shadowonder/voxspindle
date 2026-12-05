import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";
import { parseContainer, readContainer } from "./fixtures/container.mjs";

const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const secret = "sk-stored-0123456789abcdef";
const password = "correct horse battery staple";
async function context(t, options) {
  const vox = await createVoxSpindle(options);
  t.after(() => vox.close());
  return vox;
}
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "vox-container-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
const m2 = (endpoint = "http://localhost:8000/v1") => ({ format: "voxspindle.configuration", version: 1,
  metadata: { name: "M2 project", description: "from M2" },
  services: [{ id: "local-tts", name: "Local", kind: "tts", implementation: "openai-speech", endpoint, model,
    authentication: { mode: "none" }, timeoutMs: 600000, parameters: { maxInputCharacters: 1000 } }],
  presets: [{ id: "gentle", name: "Gentle", description: "", serviceId: "local-tts", voice: "Vivian", attributes: { gender: "female" },
    prompt: "用平静、温柔、安慰他人的语气说话。", parameters: { language: "Chinese" } }] });

/** Rewrite one byte and, optionally, recompute the integrity digest (a deliberate tamper rather than damage). */
function tamper(bytes, offset, recompute) {
  const copy = Buffer.from(bytes);
  copy[offset] ^= 0x01;
  if (recompute) createHash("sha256").update(copy.subarray(0, copy.length - 32)).digest().copy(copy, copy.length - 32);
  return copy;
}

test("container: documented layout, integrity, round trip and inspection without a password", async (t) => {
  const vox = await context(t);
  const root = await directory(t);
  const config = vox.configurations.load(m2());
  config.attributes.create({ id: "gender", name: "Gender", type: "select", options: ["male", "female"] });
  config.modules.set("audioProcessing", { implementation: "wav-concatenation" });
  const path = join(root, "project.vox");
  await config.save(path);
  const raw = await readFile(path);
  const parsed = parseContainer(raw);
  assert.deepEqual([parsed.signature, parsed.containerVersion, parsed.flags, parsed.schemaVersion, parsed.digestValid],
    ["\x89VOX\r\n\x1a\n", 2, 0, 3, true]);
  assert.deepEqual(parsed.header, { format: "voxspindle.configuration" });
  assert.deepEqual(parsed.payload, config.toJSON());
  assert.equal(parsed.section.length, 0);
  assert.equal(parsed.assets.length, 0);
  const reopened = await vox.configurations.open(path);
  assert.deepEqual(reopened.toJSON(), config.toJSON());
  assert.deepEqual([reopened.origin, reopened.migratedFrom, reopened.dirty], ["container", undefined, false]);
  assert.deepEqual(await vox.configurations.inspect(path), { encoding: "container", containerVersion: 2, schemaVersion: 3, assetBytes: 0,
    name: "M2 project", description: "from M2", protected: false, directorEnabled: false,
    counts: { services: 1, voices: 1, presets: 1, assets: 0, characterAttributes: 1, modules: 1 } });

  // Damage and unsupported versions fail closed with distinct, clear errors.
  const cases = [
    ["damaged", tamper(raw, 60, false), { code: "VALIDATION", message: /integrity check failed/ }],
    ["truncated", raw.subarray(0, raw.length - 10), { code: "VALIDATION", message: /damaged or incomplete/ }],
    ["tiny", raw.subarray(0, 12), { code: "VALIDATION", message: /too short/ }],
    ["future container", (() => { const copy = Buffer.from(raw); copy.writeUInt16BE(3, 8); return copy; })(), { code: "VERSION", message: /container version 3/ }],
    ["future schema", (() => { const copy = Buffer.from(raw); copy.writeUInt32BE(6, 12);
      createHash("sha256").update(copy.subarray(0, copy.length - 32)).digest().copy(copy, copy.length - 32); return copy; })(),
    { code: "VERSION", message: /schema version 6/ }],
    ["foreign", Buffer.from("PK\x03\x04 not a project"), { code: "VALIDATION", message: /not a VoxSpindle project/ }],
  ];
  for (const [name, bytes, expected] of cases) {
    const target = join(root, `${name}.vox`);
    await writeFile(target, bytes);
    await assert.rejects(vox.configurations.open(target), expected, name);
    await assert.rejects(vox.configurations.inspect(target), expected, name);
  }
});

test("M2 JSON files open and migrate in memory; the original is never replaced without an explicit upgrade", async (t) => {
  const vox = await context(t);
  const root = await directory(t);
  const legacy = join(root, "m2.vox");
  const original = `${JSON.stringify(m2(), null, 2)}\n`;
  await writeFile(legacy, original);
  assert.deepEqual(await vox.configurations.inspect(legacy), { encoding: "json", schemaVersion: 1, assetBytes: 0, name: "M2 project",
    description: "from M2", protected: false, directorEnabled: false,
    counts: { services: 1, voices: 1, presets: 1, assets: 0, characterAttributes: 0, modules: 0 } });
  const opened = await vox.configurations.open(legacy);
  assert.deepEqual([opened.origin, opened.migratedFrom, opened.schemaVersion, opened.dirty], ["json", 1, 3, false]);
  // M4: the M2 preset becomes a native Voice Identity plus a preset that keeps everything it defined.
  const [legacyPreset] = m2().presets;
  assert.deepEqual(opened.voices.list(), [{ id: "vivian", name: "Vivian", description: "", serviceId: "local-tts",
    source: { type: "native", speaker: "Vivian" }, attributes: {} }]);
  assert.deepEqual(opened.presets.list(), [{ id: legacyPreset.id, name: legacyPreset.name, description: legacyPreset.description, voiceId: "vivian",
    attributes: legacyPreset.attributes, prompt: legacyPreset.prompt, parameters: legacyPreset.parameters }]);
  opened.updateMetadata({ description: "edited in M3" });
  await assert.rejects(opened.save(), { code: "VERSION", message: /M2 format.*Save to a new file, or confirm the upgrade/ });
  assert.equal(await readFile(legacy, "utf8"), original, "the M2 file is untouched");

  // Explicit migration writes a new container and leaves the source alone.
  const migrated = await vox.configurations.migrate(legacy, join(root, "migrated.vox"));
  assert.deepEqual(migrated, { path: join(root, "migrated.vox"), migratedFrom: 1 });
  assert.equal(await readFile(legacy, "utf8"), original);
  assert.equal((await readContainer(migrated.path)).payload.presets[0].prompt, "用平静、温柔、安慰他人的语气说话。");
  await assert.rejects(vox.configurations.migrate(legacy, migrated.path), { code: "CONFLICT" });
  await assert.rejects(vox.configurations.migrate(legacy, legacy), { code: "VALIDATION" });

  // Saving elsewhere is fine; upgrading in place needs the flag and keeps stale-write protection.
  await opened.save(undefined, { upgrade: true });
  assert.equal(opened.origin, "container");
  assert.equal((await readContainer(legacy)).payload.metadata.description, "edited in M3");
  // After the upgrade the file is current: later saves need no flag.
  opened.updateMetadata({ description: "after the upgrade" });
  await opened.save();
  const again = await vox.configurations.open(legacy);
  assert.equal(again.migratedFrom, undefined);
  assert.equal(again.metadata.description, "after the upgrade");
});

test("stored credentials: encrypted with a password, never exposed, required to open, and used for real requests", async (t) => {
  const server = await startFakeSpeechServer({ model, token: secret });
  t.after(() => server.close());
  const resolved = [];
  const vox = await context(t, { secretResolver: { async resolve(ref) { resolved.push(ref); return undefined; } } });
  const root = await directory(t);
  const path = join(root, "protected.vox");
  const config = vox.configurations.create({ name: "Protected" });
  assert.throws(() => config.services.create({ id: "cloud", name: "Cloud", kind: "tts", implementation: "openai-speech",
    endpoint: server.endpoint, model, authentication: { mode: "bearer", credentialRef: "stored:cloud-key" } }),
  { code: "VALIDATION", message: /stored credential "cloud-key" is not in this project/ });
  assert.throws(() => config.credentials.set("bad name", secret), { code: "VALIDATION" });
  assert.throws(() => config.credentials.set("cloud-key", "line\nbreak"), { code: "VALIDATION" });
  assert.deepEqual(config.credentials.set("cloud-key", secret), { ref: "stored:cloud-key" });
  config.services.create({ id: "cloud", name: "Cloud", kind: "tts", implementation: "openai-speech",
    endpoint: server.endpoint, model, authentication: { mode: "bearer", credentialRef: "stored:cloud-key" } });
  config.presets.create({ id: "p", name: "P", serviceId: "cloud", voice: "Vivian" });
  assert.deepEqual(config.credentials.list(), [{ name: "cloud-key", ref: "stored:cloud-key", usedBy: ["service cloud"] }]);
  assert.deepEqual(config.protection, { storedCredentials: 1, passwordSet: false });
  // The stored secret is used for the request and never reaches the context's resolver.
  assert.equal((await config.speech.generate({ presetId: "p", text: "你好" })).format, "wav");
  assert.equal(server.speechRequests()[0].headers.authorization, `Bearer ${secret}`);
  assert.deepEqual(resolved, []);

  await assert.rejects(config.save(path), { code: "VALIDATION", message: /Set a password/ });
  await assert.rejects(config.setPassword("short"), { code: "VALIDATION", message: /8 and 1024/ });
  await config.setPassword(password);
  await config.save(path);
  const raw = await readFile(path);
  assert(!raw.includes(Buffer.from(secret)), "no plaintext secret in the file");
  assert(!raw.includes(Buffer.from(password)), "no password in the file");
  const parsed = parseContainer(raw);
  assert.equal(parsed.flags, 1);
  assert.deepEqual(Object.keys(parsed.header.credentials), ["cipher", "kdf"]);
  assert.deepEqual([parsed.header.credentials.cipher, parsed.header.credentials.kdf.name, parsed.header.credentials.kdf.N],
    ["aes-256-gcm", "scrypt", 131072]);
  assert.equal(parsed.payload.services[0].authentication.credentialRef, "stored:cloud-key");
  for (const view of [JSON.stringify(config.toJSON()), JSON.stringify(config.validate()), JSON.stringify(config.credentials.list())]) {
    assert(!view.includes(secret));
  }
  assert.equal((await vox.configurations.inspect(path)).protected, true);

  await assert.rejects(vox.configurations.open(path), { code: "LOCKED", message: /Enter its password/ });
  const wrong = await vox.configurations.open(path, { password: "not the password" }).catch((error) => error);
  assert.equal(wrong.code, "LOCKED");
  assert(!wrong.message.includes(secret));
  // Changing the payload and recomputing the digest is detected: the secrets are bound to this configuration.
  const forged = tamper(raw, raw.indexOf("Protected") + 1, true);
  await writeFile(join(root, "forged.vox"), forged);
  await assert.rejects(vox.configurations.open(join(root, "forged.vox"), { password }), { code: "LOCKED", message: /altered/ });

  const opened = await vox.configurations.open(path, { password });
  assert.deepEqual(opened.protection, { storedCredentials: 1, passwordSet: true });
  assert.equal((await opened.speech.generate({ presetId: "p", text: "再见" })).format, "wav");
  assert.equal(server.speechRequests()[1].headers.authorization, `Bearer ${secret}`);
  opened.updateMetadata({ description: "re-saved with the same key" });
  await opened.save();
  assert.equal((await vox.configurations.open(path, { password })).metadata.description, "re-saved with the same key");
  // A copy keeps the protection; removing the stored credential removes the need for a password.
  await opened.saveCopy(join(root, "copy.vox"), { metadata: { name: "Protected (copy)" } });
  assert.equal(opened.path, path);
  assert.equal((await vox.configurations.inspect(join(root, "copy.vox"))).name, "Protected (copy)");
  await assert.rejects(vox.configurations.open(join(root, "copy.vox")), { code: "LOCKED" });
  assert.throws(() => opened.credentials.delete("cloud-key"), { code: "CONFLICT", message: /service cloud/ });
  await assert.rejects(opened.setPassword(null), { code: "CONFLICT" });
  opened.services.update("cloud", { authentication: { mode: "none" } });
  opened.credentials.delete("cloud-key");
  await opened.setPassword(null);
  await opened.save();
  assert.equal(parseContainer(await readFile(path)).flags, 0);
  assert.equal((await vox.configurations.open(path)).protection.storedCredentials, 0);

  // close() releases the configuration: further work is refused and its secrets are forgotten.
  opened.close();
  assert.equal(opened.closed, true);
  assert.throws(() => opened.presets.list().length && opened.validate(), { code: "CLOSED" });
  await assert.rejects(opened.speech.generate({ presetId: "p", text: "x" }), { code: "CLOSED" });
});

test("basic authentication with a stored password, and close() aborts a call in flight", async (t) => {
  const server = await startFakeSpeechServer({ model, basic: `narrator:${secret}` });
  t.after(() => server.close());
  const vox = await context(t);
  const config = vox.configurations.create();
  config.credentials.set("pw", secret);
  config.services.create({ id: "tts", name: "TTS", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model,
    authentication: { mode: "basic", username: "narrator", credentialRef: "stored:pw" } });
  config.presets.create({ id: "p", name: "P", serviceId: "tts", voice: "Vivian" });
  assert.equal((await config.services.test("tts")).available, true);
  config.credentials.set("pw", "wrong-password-value");
  const denied = await config.speech.generate({ presetId: "p", text: "x" }).catch((error) => error);
  assert.equal(denied.code, "DEPENDENCY");
  assert(!denied.message.includes("wrong-password-value") && !denied.message.includes(Buffer.from("narrator:wrong-password-value").toString("base64")),
    denied.message);
  config.credentials.set("pw", secret);
  server.state.mode = "hang";
  const pending = config.speech.generate({ presetId: "p", text: "x" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  config.close();
  await assert.rejects(pending, { code: "CLOSED" });
});

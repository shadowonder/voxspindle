import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { referenceWav, tone } from "./fixtures/audio.mjs";
import { parseContainer, resealDigest } from "./fixtures/container.mjs";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function context(t) {
  const vox = await createVoxSpindle();
  t.after(() => vox.close());
  return vox;
}
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "vox-assets-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
function cloneProject(vox, endpoint = "http://127.0.0.1:9/v1") {
  const config = vox.configurations.create({ name: "Clones" });
  config.services.create({ id: "clone", name: "Clone", kind: "tts", implementation: "openai-speech", endpoint, model: base });
  return config;
}

test("assets: import, metadata, content, rename, replace, delete protection and integrity", async (t) => {
  const vox = await context(t);
  const config = cloneProject(vox);
  const audio = referenceWav(4);
  const asset = config.assets.import({ name: "/Users/someone/Recordings/take 1.wav", bytes: audio });
  assert.deepEqual(asset, { id: "take-1", name: "take 1.wav", kind: "audio", format: "wav", mimeType: "audio/wav", bytes: audio.length,
    sha256: sha(audio), audio: { sampleRate: 24000, channels: 1, bitsPerSample: 16, frames: 96000, durationSeconds: 4 } }, "no path is stored");
  assert.deepEqual(Buffer.from(config.assets.read("take-1")), Buffer.from(audio));
  const read = config.assets.read("take-1");
  read[100] ^= 0xff;
  assert.deepEqual(config.assets.verify(), [{ assetId: "take-1", ok: true }], "callers only get copies");
  assert.equal(config.validate().issues.find((issue) => issue.path === "assets/take-1")?.code, "asset.unused");
  assert.throws(() => config.assets.import({ bytes: new TextEncoder().encode("not audio") }), { code: "VALIDATION", message: /WAV file/ });
  assert.throws(() => config.assets.import({ bytes: tone({ seconds: 1, bits: 16 }).subarray(0, 40) }), { code: "VALIDATION" });

  const voice = config.voices.create({ name: "Narrator", serviceId: "clone", source: { type: "reference", assetId: "take-1", transcript: "这是一段参考录音。" } });
  assert.deepEqual(config.assets.references("take-1"), [voice.id]);
  assert.throws(() => config.assets.delete("take-1"), { code: "CONFLICT", message: /voice narrator/ });
  assert.equal(config.assets.update("take-1", { name: "narrator.wav" }).name, "narrator.wav");
  // Replacing keeps the ID; the voice now speaks with the new audio. Audio a voice cannot use is refused.
  const longer = referenceWav(6);
  assert.equal(config.assets.replace("take-1", { bytes: longer }).sha256, sha(longer));
  assert.equal(config.speech.resolve({ voiceId: voice.id }).reference.durationSeconds, 6);
  assert.throws(() => config.assets.replace("take-1", { bytes: referenceWav(1) }), { code: "VALIDATION", message: /at least 3 s/ });
  assert.throws(() => config.assets.replace("take-1", { bytes: tone({ seconds: 4, sampleRate: 48000 }) }), { code: "VALIDATION", message: /24000 Hz/ });
  assert.equal(config.assets.get("take-1").sha256, sha(longer));
  // Deleting the voice removes the asset it was the last user of.
  assert.deepEqual(config.voices.delete(voice.id), { removedAssets: ["take-1"] });
  assert.deepEqual(config.assets.list(), []);
});

test("the .vox container carries the audio: deduplicated, integrity-checked, unencrypted, portable", async (t) => {
  const vox = await context(t);
  const root = await directory(t);
  const config = cloneProject(vox);
  const audio = referenceWav(4);
  config.voices.create({ id: "a", name: "A", serviceId: "clone", source: { type: "reference", audio, transcript: "参考甲。", audioName: "a.wav" } });
  // The same recording again (another identity, transcript or name) is stored once.
  config.voices.create({ id: "b", name: "B", serviceId: "clone", source: { type: "reference", audio, transcript: "参考乙。" } });
  config.assets.import({ id: "spare", name: "spare.wav", bytes: audio });
  assert.deepEqual(config.voices.list().map((voice) => voice.source.assetId), ["a-reference", "a-reference"]);
  assert.equal(config.assets.list().length, 2);
  const path = join(root, "clones.vox");
  await config.save(path);
  const raw = await readFile(path);
  const parsed = parseContainer(raw);
  assert.deepEqual([parsed.containerVersion, parsed.flags, parsed.schemaVersion, parsed.digestValid], [2, 2, 3, true]);
  assert.deepEqual(parsed.header.assets, [{ sha256: sha(audio), offset: 0, length: audio.length }], "content stored once per digest");
  assert.deepEqual(Buffer.from(parsed.assets), Buffer.from(audio));
  assert(raw.includes(Buffer.from(audio.subarray(44, 200))), "assets are not encrypted");
  const info = await vox.configurations.inspect(path);
  assert.deepEqual([info.counts.voices, info.counts.assets, info.assetBytes, info.protected], [2, 2, audio.length, false]);

  // Copy the file elsewhere: everything needed travels with it, no original recording involved.
  const elsewhere = join(root, "moved", "copy.vox");
  await mkdir(join(root, "moved"));
  await copyFile(path, elsewhere);
  await rm(path);
  const moved = await vox.configurations.open(elsewhere);
  assert.deepEqual(Buffer.from(moved.assets.read("a-reference")), Buffer.from(audio));
  assert.deepEqual(moved.assets.verify().map((item) => item.ok), [true, true]);
  assert.equal(moved.speech.resolve({ voiceId: "b" }).reference.sha256, sha(audio));
  // Saving drops contents no asset names any more.
  moved.assets.delete("spare");
  moved.voices.delete("b");
  moved.voices.delete("a");
  await moved.save();
  assert.equal(parseContainer(await readFile(elsewhere)).assets.length, 0);

  // Damage in the asset section, a forged index and missing content all fail closed.
  const cases = [
    ["damaged audio", (() => { const copy = Buffer.from(raw); copy[parsed.assetStart + 100] ^= 1; return copy; })(), /integrity check failed/],
    ["forged audio", (() => { const copy = Buffer.from(raw); copy[parsed.assetStart + 100] ^= 1; return resealDigest(copy); })(),
      /embedded asset failed its integrity check/],
    ["missing content", (() => {
      const copy = Buffer.from(raw);
      copy.writeUInt32BE(0, 28); copy.writeUInt16BE(0, 10);
      const header = Buffer.from(JSON.stringify({ format: "voxspindle.configuration" }));
      const rebuilt = Buffer.concat([copy.subarray(0, 32), header, Buffer.from(JSON.stringify(parsed.payload)), Buffer.alloc(32)]);
      rebuilt.writeUInt32BE(header.length, 16); rebuilt.writeUInt32BE(Buffer.byteLength(JSON.stringify(parsed.payload)), 20);
      return resealDigest(rebuilt);
    })(), /audio of asset "a-reference" is missing/],
  ];
  for (const [name, bytes, message] of cases) {
    const target = join(root, `${name}.vox`);
    await writeFile(target, bytes);
    await assert.rejects(vox.configurations.open(target), { code: "VALIDATION", message }, name);
  }
});

test("protected projects bind the assets to the credentials; M3 files upgrade only on request", async (t) => {
  const server = await startFakeSpeechServer({ model: base });
  t.after(() => server.close());
  const vox = await context(t);
  const root = await directory(t);
  const config = vox.configurations.create();
  config.credentials.set("key", "sk-secret-value-123");
  config.services.create({ id: "clone", name: "Clone", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model: base,
    authentication: { mode: "bearer", credentialRef: "stored:key" } });
  config.voices.create({ id: "v", name: "V", serviceId: "clone", source: { type: "reference", audio: referenceWav(4), transcript: "参考。" } });
  await config.setPassword("correct horse battery staple");
  const path = join(root, "protected.vox");
  await config.save(path);
  const raw = await readFile(path);
  const parsed = parseContainer(raw);
  assert.equal(parsed.flags, 3);
  // The header (asset index) and payload (asset digests, transcripts) are authenticated by the credential encryption:
  // a changed transcript with a recomputed file digest fails to unlock.
  const forged = Buffer.from(raw);
  forged[raw.indexOf(Buffer.from('"transcript":"')) + 14] ^= 1;
  await writeFile(join(root, "forged.vox"), resealDigest(forged));
  await assert.rejects(vox.configurations.open(join(root, "forged.vox"), { password: "correct horse battery staple" }),
    { code: "LOCKED", message: /altered/ });
  const opened = await vox.configurations.open(path, { password: "correct horse battery staple" });
  assert.equal((await opened.speech.generate({ voiceId: "v", text: "你好" })).format, "wav");

  // An M3 container (container 1, schema 2) opens, migrates in memory and is replaced only with `upgrade`.
  const m3 = join(root, "m3.vox");
  const legacy = vox.configurations.create({ name: "M3" });
  legacy.services.create({ id: "qwen", name: "Qwen", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint,
    model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  const document = { ...legacy.toJSON(), version: 2, presets: [{ id: "p", name: "P", description: "", serviceId: "qwen", voice: "Vivian",
    attributes: { gender: "female" }, prompt: "", parameters: {} }] };
  delete document.voices; delete document.assets;
  const header = Buffer.from(JSON.stringify({ format: "voxspindle.configuration" }));
  const payload = Buffer.from(JSON.stringify(document));
  const v1 = Buffer.concat([Buffer.alloc(32), header, payload, Buffer.alloc(32)]);
  Buffer.from([0x89, 0x56, 0x4f, 0x58, 0x0d, 0x0a, 0x1a, 0x0a]).copy(v1, 0);
  v1.writeUInt16BE(1, 8); v1.writeUInt32BE(2, 12); v1.writeUInt32BE(header.length, 16); v1.writeUInt32BE(payload.length, 20);
  await writeFile(m3, resealDigest(v1));
  const upgraded = await vox.configurations.open(m3);
  assert.deepEqual([upgraded.origin, upgraded.migratedFrom, upgraded.schemaVersion], ["container", 2, 3]);
  assert.equal(upgraded.speech.resolve({ presetId: "p" }).voice, "Vivian");
  upgraded.updateMetadata({ description: "edited" });
  await assert.rejects(upgraded.save(), { code: "VERSION", message: /M3 format/ });
  assert.equal(parseContainer(await readFile(m3)).containerVersion, 1, "the M3 file is untouched");
  await upgraded.save(undefined, { upgrade: true });
  assert.deepEqual([parseContainer(await readFile(m3)).containerVersion, parseContainer(await readFile(m3)).schemaVersion], [2, 3]);
});

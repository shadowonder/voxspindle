import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { refusedEndpoint, startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";

async function setup(t, service = {}, presetValues = {}) {
  const server = await startFakeSpeechServer({ model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" });
  t.after(() => server.close());
  const vox = await createVoxSpindle();
  t.after(() => vox.close());
  const config = vox.configurations.create({ name: "Speech" });
  config.services.create({ id: "local-tts", name: "Local", kind: "tts", implementation: "openai-speech",
    endpoint: server.endpoint, model: server.model, ...service });
  config.presets.create({ id: "angry-female", name: "Angry Female", serviceId: "local-tts", voice: "Vivian",
    prompt: "用愤怒、急促、情绪起伏明显的语气说话。", parameters: { language: "Chinese" }, ...presetValues });
  return { server, vox, config };
}

test("direct speech maps preset fields to the exact OpenAI-style request and returns validated WAV", async (t) => {
  const { server, config } = await setup(t);
  // M4: the Qwen3-TTS model profile does not accept `speed` (the strict server rejects it), so it is refused before any request.
  assert.throws(() => config.presets.create({ id: "fast", name: "Fast", serviceId: "local-tts", voice: "Vivian", parameters: { speed: 1.1 } }),
    { code: "VALIDATION", message: /Unsupported generation parameter "speed"/ });
  config.presets.create({ id: "gentle-female", name: "Gentle Female", serviceId: "local-tts", voice: "Vivian",
    prompt: "用平静、温柔、安慰他人的语气说话。", parameters: { language: "Chinese", responseFormat: "wav" } });
  config.presets.create({ id: "plain", name: "Plain", serviceId: "local-tts", voice: "Serena" });
  const text = "你为什么现在才回来？我已经等了你很久了。";
  const angry = await config.speech.generate({ presetId: "angry-female", text });
  const gentle = await config.speech.generate({ presetId: "gentle-female", text });
  await config.speech.generate({ presetId: "plain", text: "Hi" });
  const [first, second, third] = server.speechRequests().map((request) => request.body);
  assert.deepEqual(first, { model: server.model, input: text, voice: "Vivian", response_format: "wav",
    instructions: "用愤怒、急促、情绪起伏明显的语气说话。", language: "Chinese" });
  assert.deepEqual(second, { model: server.model, input: text, voice: "Vivian", response_format: "wav",
    instructions: "用平静、温柔、安慰他人的语气说话。", language: "Chinese" });
  assert.deepEqual(third, { model: server.model, input: "Hi", voice: "Serena", response_format: "wav" });
  assert.equal(angry.format, "wav");
  assert.equal(angry.mimeType, "audio/wav");
  assert.deepEqual(angry.audio, { sampleRate: 24000, channels: 1, bitsPerSample: 16, durationSeconds: 0.1 });
  assert.equal(angry.textLength, [...text].length);
  assert.equal(angry.settings.instructions, "用愤怒、急促、情绪起伏明显的语气说话。");
  assert.equal(gentle.settings.voice, angry.settings.voice);
  assert.notEqual(gentle.settings.instructions, angry.settings.instructions);
  assert(Number.isInteger(angry.elapsedMs));
  assert.equal(server.state.requests.filter((request) => request.url === "/v1/chat/completions").length, 0);
});

test("error responses, JSON payloads and invalid bytes are never returned as audio", async (t) => {
  const { server, config } = await setup(t);
  const generate = () => config.speech.generate({ presetId: "angry-female", text: "测试" }).catch((error) => error);
  for (const [mode, code, pattern] of [
    ["json200", "PROVIDER", /application\/json instead of audio/],
    ["garbage", "PROVIDER", /not valid wav audio/],
    ["status500", "PROVIDER", /HTTP 500\): CUDA out of memory/],
  ]) {
    server.state.mode = mode;
    const error = await generate();
    assert.equal(error.code, code, mode);
    assert.match(error.message, pattern);
  }
  server.state.mode = "ok";
  // M4: a speaker outside the model's known speaker list is refused before any request is sent.
  const sent = server.speechRequests().length;
  assert.throws(() => config.presets.update("angry-female", { voice: "Nobody" }), { code: "VALIDATION", message: /"Nobody" is not a voice of/ });
  assert.equal(server.speechRequests().length, sent);
  // A model without a profile has no known speaker list: the service itself decides.
  config.presets.update("angry-female", { voice: "Vivian", model: "unknown/model" });
  assert.match((await generate()).message, /Requested model is not loaded/);
});

test("models without a profile keep the generic OpenAI-style settings, including speed", async (t) => {
  const server = await startFakeSpeechServer({ model: "test/model" });
  t.after(() => server.close());
  const vox = await createVoxSpindle();
  t.after(() => vox.close());
  const config = vox.configurations.create();
  config.services.create({ id: "generic", name: "Generic", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model: "test/model" });
  config.presets.create({ id: "fast", name: "Fast", serviceId: "generic", voice: "vivian", prompt: "Quickly.", parameters: { speed: 1.1 } });
  const capabilities = config.services.capabilities("generic");
  assert.deepEqual([capabilities.voiceSources, capabilities.instructions, capabilities.sources, capabilities.voices],
    [{ native: "supported", reference: "unknown" }, "unknown", [], undefined]);
  await config.speech.generate({ presetId: "fast", text: "Hi" });
  assert.deepEqual(server.speechRequests()[0].body, { model: "test/model", input: "Hi", voice: "vivian", response_format: "wav",
    instructions: "Quickly.", speed: 1.1 });
});

test("input limits and unsupported settings are rejected before any request is sent", async (t) => {
  const { server, config } = await setup(t, { parameters: { maxInputCharacters: 10 } });
  await assert.rejects(config.speech.generate({ presetId: "angry-female", text: "一二三四五六七八九十十一" }),
    { code: "VALIDATION", message: /12 characters; .* at most 10/ });
  await assert.rejects(config.speech.generate({ presetId: "angry-female", text: "   " }), { code: "VALIDATION" });
  await assert.rejects(config.speech.generate({ presetId: "nope", text: "hi" }), { code: "VALIDATION", message: /does not exist/ });
  assert.equal(server.speechRequests().length, 0);
});

test("timeouts report an unknown remote outcome, cancel works, and nothing is retried", async (t) => {
  const { server, config } = await setup(t, { timeoutMs: 1000 });
  server.state.mode = "hang";
  const started = Date.now();
  const timeout = await config.speech.generate({ presetId: "angry-female", text: "测试" }).catch((error) => error);
  assert.equal(timeout.code, "TIMEOUT");
  assert.match(timeout.message, /outcome is unknown; the request was not retried/);
  assert(Date.now() - started < 5000);
  assert.equal(server.speechRequests().length, 1);
  const controller = new AbortController();
  const pending = config.speech.generate({ presetId: "angry-female", text: "测试", signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  const cancelled = await pending.catch((error) => error);
  assert.equal(cancelled.code, "CANCELLED");
  assert.match(cancelled.message, /may still finish/);
  assert.equal(server.speechRequests().length, 2);
});

test("unavailable services fail with a clear message and connection tests report them", async (t) => {
  const endpoint = await refusedEndpoint();
  const vox = await createVoxSpindle();
  t.after(() => vox.close());
  const config = vox.configurations.create();
  config.services.create({ id: "down", name: "Down", kind: "tts", implementation: "openai-speech", endpoint, model: "m" });
  config.presets.create({ id: "p", name: "P", serviceId: "down", voice: "Serena" });
  const error = await config.speech.generate({ presetId: "p", text: "hi" }).catch((e) => e);
  assert.equal(error.code, "UNAVAILABLE");
  assert.match(error.message, /Cannot reach http:\/\/127\.0\.0\.1:\d+ \(connection refused\)/);
  const result = await config.services.test("down");
  assert.equal(result.available, false);
  assert.match(result.diagnostics[0], /connection refused/);
  await assert.rejects(config.services.models("down"), { code: "UNAVAILABLE" });
});

test("closing the Library during generation aborts it and releases the transient Provider", async (t) => {
  const { server, vox, config } = await setup(t);
  server.state.mode = "hang";
  const pending = config.speech.generate({ presetId: "angry-female", text: "测试" }).catch((error) => error);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(await vox.close(), { released: true, failedResources: 0 });
  assert.equal((await pending).code, "CLOSED");
  await assert.rejects(config.speech.generate({ presetId: "angry-female", text: "x" }), { code: "CLOSED" });
});

test("generated audio is saved explicitly without replacing existing files by default", async (t) => {
  const { vox, config } = await setup(t);
  const root = await mkdtemp(join(tmpdir(), "vox-audio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const audio = await config.speech.generate({ presetId: "angry-female", text: "测试" });
  const target = join(root, "angry.wav");
  assert.deepEqual(await vox.audio.save(audio, target), { path: target, bytes: audio.bytes.length });
  assert.deepEqual(new Uint8Array(await readFile(target)), audio.bytes);
  await assert.rejects(vox.audio.save(audio, target), { code: "CONFLICT" });
  await writeFile(target, "old");
  await vox.audio.save(audio, target, { overwrite: true });
  assert.equal((await readFile(target)).length, audio.bytes.length);
  await assert.rejects(vox.audio.save(audio, join(root, "missing-dir", "x.wav")), { code: "IO" });
  await assert.rejects(vox.audio.save({ bytes: new Uint8Array() }, join(root, "empty.wav")), { code: "VALIDATION" });
});

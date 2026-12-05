// Live TTS integration. Run with `pnpm test:live`. Requires the Human-managed local TTS server.
// An unreachable service is reported as SKIPPED, never as a pass or as a test failure.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createVoxSpindle } from "../../dist/index.js";

const fixtures = JSON.parse(await readFile(new URL("../fixtures/live-voices.json", import.meta.url), "utf8"));
const target = process.env.VOXSPINDLE_LIVE_TTS_ENDPOINT ?? fixtures.service.endpoint;
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(process.env.VOXSPINDLE_LIVE_OUTPUT ?? join(root, "workspace/m2-live-samples/library"));

async function reachable() {
  try {
    const response = await fetch(`${target}/models`, { signal: AbortSignal.timeout(3000) });
    return response.ok ? undefined : `GET ${target}/models answered HTTP ${response.status}`;
  } catch (cause) { return `${target} is unreachable (${cause.cause?.code ?? cause.message})`; }
}

/** A recording pass-through proxy: proves which fields actually reached the live server. */
async function recordingProxy() {
  const upstream = new URL(target);
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (body.length) requests.push({ url: request.url, body: JSON.parse(body.toString("utf8")) });
    const forwarded = await fetch(new URL(request.url.replace(/^\/v1/, upstream.pathname), upstream.origin), {
      method: request.method, headers: { "content-type": request.headers["content-type"] ?? "application/json" },
      ...(body.length && { body }),
    });
    response.writeHead(forwarded.status, { "content-type": forwarded.headers.get("content-type") ?? "" });
    response.end(Buffer.from(await forwarded.arrayBuffer()));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { endpoint: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((done) => server.close(done)) };
}

const blocker = await reachable();
const results = { endpoint: target, startedAt: new Date().toISOString(), samples: [], checks: [] };

test("live TTS: discovery, five presets, prompt comparison, persistence round trip and error handling",
  { skip: blocker ? `SKIPPED — live TTS unavailable: ${blocker}` : false, timeout: 3_600_000 }, async () => {
    await mkdir(output, { recursive: true });
    const proxy = await recordingProxy();
    const vox = await createVoxSpindle();
    try {
      const config = vox.configurations.create({ name: "M2 live voices", description: "Development fixtures" });
      config.services.create({ ...fixtures.service, endpoint: proxy.endpoint });
      for (const item of fixtures.presets) {
        config.presets.create({ id: item.id, name: item.name, serviceId: "local-tts", voice: item.voice,
          attributes: item.attributes, prompt: item.prompt, parameters: { language: fixtures.language } });
      }
      const probe = await config.services.test("local-tts");
      assert.equal(probe.available, true, probe.diagnostics.join(" "));
      const models = await config.services.models("local-tts");
      assert(models.includes(fixtures.service.model), models.join(", "));
      results.checks.push({ check: "connection test", diagnostics: probe.diagnostics, elapsedMs: probe.elapsedMs });
      results.checks.push({ check: "model discovery", models });

      // Persist, reopen, and generate everything from the reopened configuration.
      const file = join(output, "round-trip-through-proxy.vox");
      await config.save(file, { overwrite: true });
      const reopened = await vox.configurations.open(file);
      assert.deepEqual(reopened.toJSON(), config.toJSON());

      for (const item of fixtures.presets) {
        const text = fixtures.texts[item.text];
        const before = proxy.requests.length;
        const audio = await reopened.speech.generate({ presetId: item.id, text });
        const sent = proxy.requests.slice(before).find((request) => request.url === "/v1/audio/speech").body;
        assert.deepEqual(sent, { model: fixtures.service.model, input: text, voice: item.voice, response_format: "wav",
          instructions: item.prompt, language: fixtures.language });
        assert.equal(audio.format, "wav");
        assert(audio.bytes.length > 44);
        assert(audio.audio.durationSeconds > 0.3, `audio too short: ${audio.audio.durationSeconds}s`);
        const path = join(output, `${item.id}.wav`);
        await vox.audio.save(audio, path, { overwrite: true });
        results.samples.push({ preset: item.id, voice: item.voice, prompt: item.prompt, text, path, bytes: audio.bytes.length,
          ...audio.audio, generationMs: audio.elapsedMs, sentFields: Object.keys(sent) });
        console.log(`  ${item.id}: ${audio.audio.durationSeconds}s audio in ${audio.elapsedMs} ms → ${path}`);
      }
      // Same voice, different prompts: both requests reached the server with their own instructions.
      const angry = results.samples.find((sample) => sample.preset === "angry-female");
      const gentle = results.samples.find((sample) => sample.preset === "gentle-female");
      assert.equal(angry.voice, gentle.voice);
      assert.notEqual(angry.prompt, gentle.prompt);

      // M4: a speaker outside the model's documented list is refused before any request reaches the server.
      const before = proxy.requests.length;
      assert.throws(() => reopened.presets.update("young-male", { voice: "NoSuchVoice" }), { code: "VALIDATION", message: /not a voice of/ });
      assert.equal(proxy.requests.length, before);
      // Representative live error: a model the server has not loaded is reported with the server's own reason.
      reopened.presets.update("young-male", { model: "Qwen/Not-Loaded-Model" });
      const error = await reopened.speech.generate({ presetId: "young-male", text: "测试" }).catch((cause) => cause);
      assert.equal(error.code, "VALIDATION");
      assert.equal(error.status, 400);
      assert.match(error.message, /not loaded/);
      results.checks.push({ check: "unknown speaker refused locally; unloaded model error from the server", code: error.code,
        status: error.status, message: error.message });
      // A reusable copy for Studio and listening, pointing at the real endpoint.
      config.services.update("local-tts", { endpoint: target });
      await config.save(join(output, "m2-live-voices.vox"), { overwrite: true });
    } finally {
      await vox.close();
      await proxy.close();
      results.finishedAt = new Date().toISOString();
      await writeFile(join(output, "results.json"), `${JSON.stringify(results, null, 2)}\n`).catch(() => {});
    }
  });

// Provider detection: deterministic verdicts from bounded read-only evidence, never a change to a configuration.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { elevenLabs, openAiSpeech } from "../dist/providers/index.js";
import { refusedEndpoint, startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";
import { qwenMlxOpenApi } from "./fixtures/openapi.mjs";
import { startCosyVoice, startElevenLabs, startMlxAudio } from "./fixtures/provider-servers.mjs";

async function context(t, options) {
  const vox = await createVoxSpindle(options);
  t.after(() => vox.close());
  return vox;
}
const summary = (result) => [result.status, result.recommended, result.candidates.map((item) => `${item.implementationId}:${item.match}`)];

test("known servers are recognized from their own API description; the generic adapter is only a compatible fallback", async (t) => {
  const qwen = await startFakeSpeechServer({ models: ["Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", "Qwen/Qwen3-TTS-12Hz-1.7B-Base"],
    openapi: qwenMlxOpenApi });
  const mlx = await startMlxAudio();
  const cosy = await startCosyVoice();
  t.after(() => Promise.all([qwen.close(), mlx.close(), cosy.close()]));
  const vox = await context(t);

  const q = await vox.services.detect({ endpoint: qwen.endpoint });
  assert.deepEqual(summary(q), ["recognized", "qwen-mlx", ["qwen-mlx:recognized", "openai-speech:compatible"]]);
  assert.deepEqual([q.reachable, q.models.length, q.kind], [true, 2, "tts"]);
  assert.match(q.candidates[0].reasons[0], /Qwen3-TTS MLX Server/);

  const m = await vox.services.detect({ endpoint: mlx.endpoint });
  assert.deepEqual(summary(m), ["recognized", "mlx-audio", ["mlx-audio:recognized", "openai-speech:compatible"]]);
  assert.deepEqual(m.models, ["mlx-community/Kokoro-82M-bf16"]);

  const c = await vox.services.detect({ endpoint: cosy.endpoint });
  assert.deepEqual(summary(c), ["recognized", "cosyvoice", ["cosyvoice:recognized"]]);
  assert.deepEqual([c.models, c.reachable], [[], true]);

  // Detection used only bounded GETs: no speech, no model loading, no voice listing.
  for (const requests of [qwen.state.requests, mlx.requests, cosy.requests]) {
    assert(requests.every((item) => item.method === "GET"), JSON.stringify(requests.map((item) => item.method)));
  }
  assert.deepEqual(mlx.requests.map((item) => item.path).sort(), ["/openapi.json", "/v1/models"]);
  assert.deepEqual(mlx.state.loads, []);
});

test("model IDs alone do not establish the API; unknown endpoints stay unknown; hosts identify cloud APIs", async (t) => {
  // A plain OpenAI-style server that lists Qwen models but publishes no API description.
  const plain = await startFakeSpeechServer({ models: ["Qwen/Qwen3-TTS-12Hz-1.7B-Base"] });
  const silent = createServer((request, response) => { response.writeHead(404); response.end(); });
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => Promise.all([plain.close(), new Promise((resolve) => silent.close(resolve))]));
  const vox = await context(t);

  const uncertain = await vox.services.detect({ endpoint: plain.endpoint });
  assert.deepEqual(summary(uncertain), ["uncertain", undefined, ["openai-speech:compatible", "qwen-mlx:compatible"]]);
  assert.match(uncertain.candidates.find((item) => item.implementationId === "qwen-mlx").reasons[0], /model family, not the server's API/);

  const unknown = await vox.services.detect({ endpoint: `http://127.0.0.1:${silent.address().port}/api` });
  assert.deepEqual(summary(unknown), ["unknown", undefined, []]);
  assert.equal(unknown.reachable, false);
  assert(unknown.diagnostics.some((line) => /HTTP 404/.test(line)));

  const refused = await vox.services.detect({ endpoint: await refusedEndpoint() });
  assert.deepEqual([refused.status, refused.reachable], ["unknown", false]);
  assert(refused.diagnostics.some((line) => /connection refused/.test(line)));

  // Cloud APIs are identified by their host (judged offline here through the registrations' pure functions).
  const evidence = (host) => ({ endpoint: `https://${host}/v1`, host, diagnostics: [] });
  assert.equal(elevenLabs.recognize(evidence("api.elevenlabs.io")).match, "recognized");
  assert.equal(elevenLabs.recognize(evidence("api.eu.residency.elevenlabs.io")).match, "recognized");
  assert.equal(elevenLabs.recognize(evidence("elevenlabs.io.example.com")), undefined);
  assert.equal(openAiSpeech.recognize(evidence("api.openai.com")).match, "recognized");
  await assert.rejects(vox.services.detect({ endpoint: "not a url" }), { code: "VALIDATION" });
  await assert.rejects(vox.services.detect({}), { code: "VALIDATION" });
});

test("credentials go only to the endpoint's own listing; a saved service is never changed; explicit selection wins", async (t) => {
  const qwen = await startFakeSpeechServer({ models: ["Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice"], token: "secret-token", openapi: qwenMlxOpenApi });
  const eleven = await startElevenLabs({ key: "eleven-secret" });
  t.after(() => Promise.all([qwen.close(), eleven.close()]));
  const vox = await context(t, { secretResolver: { resolve: async (ref) => ({ "env:QWEN": "secret-token", "env:ELEVEN": "eleven-secret" })[ref] } });
  const config = vox.configurations.create();
  config.services.create({ id: "local", name: "Local", kind: "tts", implementation: "openai-speech", endpoint: qwen.endpoint,
    model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", authentication: { mode: "bearer", credentialRef: "env:QWEN" } });
  const before = JSON.stringify(config.toJSON());
  const revision = config.revision;

  const result = await config.services.detect("local");
  assert.deepEqual([result.status, result.recommended, result.configured], ["recognized", "qwen-mlx", "openai-speech"],
    "the legacy service is told about qwen-mlx; nothing is switched");
  assert.deepEqual([JSON.stringify(config.toJSON()), config.revision], [before, revision]);
  const [listing, document] = [qwen.state.requests.find((item) => item.url === "/v1/models"), qwen.state.requests.find((item) => item.url === "/openapi.json")];
  assert.equal(listing.headers.authorization, "Bearer secret-token");
  assert.equal(document.headers.authorization, undefined, "the OpenAPI probe never carries credentials");

  // A credential mode other than bearer reaches only its endpoint too; explicit selection is echoed back.
  const explicit = await vox.services.detect({ endpoint: eleven.endpoint, implementation: "openai-speech",
    authentication: { mode: "header", header: "xi-api-key", credentialRef: "env:ELEVEN" } });
  assert.deepEqual([explicit.configured, explicit.models], ["openai-speech", ["eleven_multilingual_v2", "eleven_flash_v2_5", "eleven_english_sts_v2"]]);
  assert.deepEqual(eleven.requests.map((item) => [item.path, item.headers["xi-api-key"]]), [["/v1/models", "eleven-secret"], ["/openapi.json", undefined]]);

  // Custom implementations take part through the same registration hook.
  const custom = { implementationId: "acme", version: "1", label: "Acme", validateConfig() {},
    recognize: (evidence) => evidence.models?.includes("Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice") ? { match: "recognized", reasons: ["Acme fleet"] } : undefined,
    async create() { throw new Error("unused"); } };
  const withCustom = await context(t, { implementations: { tts: [custom] },
    secretResolver: { resolve: async () => "secret-token" } });
  const both = await withCustom.services.detect({ endpoint: qwen.endpoint, authentication: { mode: "bearer", credentialRef: "env:QWEN" } });
  assert.deepEqual([both.status, both.recommended], ["uncertain", undefined], "two recognitions never pick one silently");
});

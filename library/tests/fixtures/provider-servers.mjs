// Strict fakes of the MLX Audio server (0.6.9), the CosyVoice FastAPI server (@3b449137) and the ElevenLabs REST API.
// They check request details the real services check (or that matter for the result) and record every request.
import { createServer } from "node:http";
import { wav } from "./fake-speech-server.mjs";
import { cosyVoiceOpenApi, mlxAudioOpenApi } from "./openapi.mjs";

async function serve(handler) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(request.url, "http://fake");
    const entry = { method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: request.headers, raw };
    requests.push(entry);
    const json = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    try { await handler({ request, response, url, entry, raw, json }); } catch (error) { json(500, { detail: String(error) }); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, requests, server, async close() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } };
}

const kokoroVoices = ["af_heart", "am_adam", "bf_emma", "zf_xiaoxiao", "zm_yunjian", "zm_yunxi"];
const kokoroCodes = ["a", "b", "e", "f", "h", "i", "p", "j", "z"];
const speechFields = ["model", "input", "instruct", "voice", "speed", "gender", "pitch", "lang_code", "ref_audio", "ref_text",
  "temperature", "top_p", "top_k", "repetition_penalty", "seed", "response_format", "stream", "streaming_interval", "max_tokens", "verbose"];

/**
 * MLX Audio server: `loaded` models; `mode` ok | empty (a failed generation answers 200 without a body) | garbage
 * (200 with a body that is not audio) | truncated (the connection breaks mid-body) | slow. `listing` ok | error (500)
 * | slow (after `delayMs`) governs GET /v1/models; `voicesMode` ok | error (500) | slow (after `voicesDelayMs`) governs
 * GET /v1/audio/voices; `state.loaded` can change between requests. No /health route (404).
 */
export async function startMlxAudio({ loaded = ["mlx-community/Kokoro-82M-bf16"] } = {}) {
  const state = { mode: "ok", listing: "ok", voicesMode: "ok", delayMs: 0, voicesDelayMs: 0, loaded, loads: [], downloads: [] };
  const fake = await serve(async ({ request, response, url, entry, raw, json }) => {
    const path = url.pathname;
    if (request.method === "GET" && path === "/") return json(200, { message: "Welcome to the MLX Audio API server!" });
    if (request.method === "GET" && path === "/openapi.json") return json(200, mlxAudioOpenApi);
    if (path === "/v1/models" && request.method === "GET") {
      if (state.listing === "error") return json(500, { detail: "Internal Server Error" });
      if (state.listing === "slow") await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      return json(200, { object: "list", data: state.loaded.map((id) => ({ id, object: "model", created: 1, owned_by: "system" })) });
    }
    if (path === "/v1/models") { state.loads.push(url.searchParams.get("model_name")); return json(200, { status: "success" }); }
    if (request.method === "GET" && path === "/v1/audio/voices") {
      const model = url.searchParams.get("model");
      if (!model) return json(400, { detail: "model query parameter is required" });
      if (state.voicesMode === "error") return json(500, { detail: "voice listing failed" });
      if (state.voicesMode === "slow") await new Promise((resolve) => setTimeout(resolve, state.voicesDelayMs));
      if (!state.loaded.includes(model)) state.downloads.push(model);
      return json(200, { object: "list", model, data: /kokoro/i.test(model) ? kokoroVoices.map((id) => ({ id, name: id })) : [] });
    }
    if (request.method === "POST" && path === "/v1/audio/speech") {
      const body = JSON.parse(raw.toString("utf8"));
      entry.body = body;
      if (typeof body.model !== "string" || typeof body.input !== "string") {
        return json(422, { detail: [{ loc: ["body", "input"], msg: "Field required", type: "missing" }] });
      }
      // Pydantic ignores unknown fields; the fake records them so tests can assert none are sent.
      entry.ignored = Object.keys(body).filter((key) => !speechFields.includes(key));
      if (!state.loaded.includes(body.model)) state.loads.push(body.model);
      if (state.mode === "slow") await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      const format = body.response_format ?? "mp3";
      const failed = state.mode === "empty" || (/kokoro/i.test(body.model) &&
        (!kokoroVoices.includes(body.voice ?? "af_heart") || !kokoroCodes.includes(body.lang_code ?? "a")));
      response.writeHead(200, { "content-type": `audio/${format}` });
      if (failed) return response.end();
      if (state.mode === "garbage") return response.end(Buffer.from("<html>not audio</html>"));
      if (state.mode === "truncated") { response.write(wav(48000, 24000).subarray(0, 4000)); return setTimeout(() => response.socket.destroy(), 20); }
      return response.end(format === "wav" ? wav(4800, 24000) : Buffer.from("ID3\u0003fake mp3"));
    }
    return json(404, { detail: "Not Found" });
  });
  return { ...fake, endpoint: `${fake.origin}/v1`, state, speech: () => fake.requests.filter((item) => item.path === "/v1/audio/speech") };
}

const cosyModes = {
  "/inference_sft": ["tts_text", "spk_id"], "/inference_instruct": ["tts_text", "spk_id", "instruct_text"],
  "/inference_zero_shot": ["tts_text", "prompt_text", "prompt_wav"], "/inference_cross_lingual": ["tts_text", "prompt_wav"],
};

/** CosyVoice FastAPI server: form requests, headerless 16-bit PCM responses (`sampleRate` frames of a tone per second). */
export async function startCosyVoice({ speakers = ["中文女", "英文男"], seconds = 0.5, sampleRate = 24000 } = {}) {
  const state = { mode: "ok" };
  const fake = await serve(async ({ request, response, url, entry, raw, json }) => {
    if (request.method === "GET" && url.pathname === "/openapi.json") return json(200, cosyVoiceOpenApi);
    const required = cosyModes[url.pathname];
    if (!required || request.method !== "POST") return json(404, { detail: "Not Found" });
    const form = await new Request("http://fake", { method: "POST", headers: { "content-type": request.headers["content-type"] ?? "" },
      body: raw }).formData().catch(() => undefined);
    const fields = {};
    for (const [key, value] of form ?? []) fields[key] = typeof value === "string" ? value : { name: value.name, type: value.type, bytes: Buffer.from(await value.arrayBuffer()) };
    entry.form = fields;
    const missing = required.filter((key) => fields[key] === undefined);
    if (missing.length) return json(422, { detail: missing.map((key) => ({ loc: ["body", key], msg: "Field required", type: "missing" })) });
    if (fields.prompt_wav && fields.prompt_wav.bytes.toString("latin1", 0, 4) !== "RIFF") return json(500, { detail: "prompt is not audio" });
    // An unknown speaker fails inside the stream: the status is already 200 and no audio follows.
    if (state.mode === "empty" || (fields.spk_id !== undefined && !speakers.includes(fields.spk_id))) { response.writeHead(200); return response.end(); }
    const frames = Math.round(seconds * sampleRate);
    const pcm = Buffer.alloc(frames * 2);
    for (let index = 0; index < frames; index++) pcm.writeInt16LE(Math.round(Math.sin(index / 9) * 3000), index * 2);
    response.writeHead(200);
    response.end(pcm);
  });
  return { ...fake, endpoint: fake.origin, state, speech: () => fake.requests.filter((item) => item.path.startsWith("/inference_")) };
}

const elevenModels = [
  { model_id: "eleven_multilingual_v2", name: "Eleven Multilingual v2", can_do_text_to_speech: true, languages: [{ language_id: "en", name: "English" }] },
  { model_id: "eleven_flash_v2_5", name: "Eleven Flash v2.5", can_do_text_to_speech: true, languages: [{ language_id: "zh", name: "Chinese" }] },
  { model_id: "eleven_english_sts_v2", name: "Eleven English v2 (STS)", can_do_text_to_speech: false, languages: [] },
];
const elevenVoices = Array.from({ length: 150 }, (_, index) => ({ voice_id: `voice${String(index).padStart(3, "0")}`, name: `Voice ${index}`,
  category: index < 3 ? "premade" : "cloned", description: index === 0 ? "Calm narrator" : null,
  labels: index === 0 ? { gender: "female", accent: "american", age: "young" } : {} }));
const elevenFormats = ["mp3_44100_128", "pcm_16000", "pcm_22050", "pcm_24000", "wav_16000", "wav_22050", "wav_24000", "wav_44100"];
const elevenBody = ["text", "model_id", "language_code", "voice_settings", "seed", "previous_text", "next_text", "apply_text_normalization"];

/** ElevenLabs REST API: `key` is the only accepted xi-api-key. */
export async function startElevenLabs({ key = "test-key" } = {}) {
  const fake = await serve(async ({ request, response, url, entry, raw, json }) => {
    if (request.headers["xi-api-key"] !== key) {
      return json(401, { detail: { status: "invalid_api_key", message: `Invalid API key: ${request.headers["xi-api-key"] ?? "missing"}` } });
    }
    if (request.method === "GET" && url.pathname === "/v1/models") return json(200, elevenModels);
    if (request.method === "GET" && url.pathname === "/v2/voices") {
      const size = Math.min(Number(url.searchParams.get("page_size") ?? 10), 100);
      const start = Number(url.searchParams.get("next_page_token") ?? 0);
      const page = elevenVoices.slice(start, start + size);
      const more = start + size < elevenVoices.length;
      return json(200, { voices: page, has_more: more, total_count: elevenVoices.length, next_page_token: more ? String(start + size) : null });
    }
    const match = /^\/v1\/text-to-speech\/([^/]+)$/.exec(url.pathname);
    if (request.method === "POST" && match) {
      const body = JSON.parse(raw.toString("utf8"));
      entry.body = body;
      const format = url.searchParams.get("output_format") ?? "mp3_44100_128";
      const extra = Object.keys(body).filter((item) => !elevenBody.includes(item));
      if (!body.text || !elevenFormats.includes(format) || extra.length) {
        return json(422, { detail: [{ loc: ["body", extra[0] ?? "text"], msg: "Invalid request", type: "value_error" }] });
      }
      if (!elevenVoices.some((voice) => voice.voice_id === decodeURIComponent(match[1]))) {
        return json(404, { detail: { status: "voice_not_found", message: "A voice with the voice_id was not found." } });
      }
      response.writeHead(200, { "content-type": format.startsWith("wav") ? "audio/wav" : "audio/mpeg" });
      return response.end(format.startsWith("wav") ? wav(2400, Number(format.split("_")[1])) : Buffer.from("ID3 fake"));
    }
    return json(404, { detail: { status: "not_found", message: "Not found" } });
  });
  return { ...fake, endpoint: `${fake.origin}/v1`, speech: () => fake.requests.filter((item) => item.path.startsWith("/v1/text-to-speech/")) };
}

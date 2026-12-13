import { createServer } from "node:http";

/** A tiny PCM WAV (mono, 16-bit) of `samples` silence-ish samples. */
export function wav(samples = 2400, sampleRate = 24000) {
  const data = samples * 2;
  const bytes = Buffer.alloc(44 + data);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + data, 4); bytes.write("WAVE", 8);
  bytes.write("fmt ", 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28); bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(data, 40);
  for (let index = 0; index < samples; index++) bytes.writeInt16LE(Math.round(Math.sin(index / 8) * 1000), 44 + index * 2);
  return bytes;
}

const allowed = ["model", "input", "voice", "language", "instructions", "response_format", "speed", "ref_audio", "ref_text"];
const voices = ["aiden", "dylan", "eric", "ono_anna", "ryan", "serena", "sohee", "uncle_fu", "vivian"];

/** The reference checks of the local Qwen3-TTS server: raw base64 of a 24 kHz mono PCM16 WAV of 3–30 s, at most 2 MiB. */
function referenceProblem(encoded) {
  if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return "ref_audio must contain raw base64 WAV data";
  const data = Buffer.from(encoded, "base64");
  if (!data.length || data.length > 2 * 1024 * 1024) return "Reference audio exceeds the 2 MiB limit or is empty";
  if (data.toString("latin1", 0, 4) !== "RIFF" || data.toString("latin1", 8, 12) !== "WAVE") return "Invalid reference WAV";
  let offset = 12;
  let format;
  while (offset + 8 <= data.length) {
    const id = data.toString("latin1", offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    if (id === "fmt ") format = { code: data.readUInt16LE(offset + 8), channels: data.readUInt16LE(offset + 10),
      rate: data.readUInt32LE(offset + 12), bits: data.readUInt16LE(offset + 22) };
    if (id === "data") {
      if (!format || format.code !== 1 || format.bits !== 16 || format.channels !== 1 || format.rate !== 24000) {
        return "Reference must be 24000 Hz mono PCM16 WAV";
      }
      const frames = Math.floor(Math.min(size, data.length - offset - 8) / 2);
      if (frames < 3 * 24000 || frames > 30 * 24000) return "Reference duration must be 3-30 seconds";
      return undefined;
    }
    offset += 8 + size + (size % 2);
  }
  return "Invalid reference WAV";
}

/**
 * Emulates the strict local Qwen3-TTS OpenAI-style server. `models` lists the loaded models; a model whose ID ends in
 * "-Base" clones from `ref_audio`/`ref_text` and refuses `voice`/`instructions`, others refuse references.
 * `mode` switches failure behavior: ok | json200 | garbage | status500 | slow | hang; `state.failInputs` fails matching inputs;
 * `state.modelsDelayMs` delays model listing (a still-running service test); `state.speechDelay(input)` may return a
 * delay in ms for one speech request (a deterministic slow answer that still succeeds).
 */
export async function startFakeSpeechServer({ model = "test/model", models = [model], token, basic, openapi } = {}) {
  // `chat` controls /chat/completions: undefined echoes the last message as JSON; a string or function gives the
  // assistant content; { status, detail } answers with an error.
  const state = { mode: "ok", requests: [], delayMs: 0, chat: undefined };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    state.requests.push({ method: request.method, url: request.url, headers: request.headers, body: body ? JSON.parse(body) : undefined });
    const json = (status, value) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    // Like the real server, the API description needs no credentials.
    if (request.method === "GET" && request.url === "/openapi.json") return openapi ? json(200, openapi) : json(404, { detail: "Not Found" });
    if (token && request.headers.authorization !== `Bearer ${token}`) {
      return json(401, { detail: `Invalid key ${request.headers.authorization ?? ""}` });
    }
    if (basic && request.headers.authorization !== `Basic ${Buffer.from(basic).toString("base64")}`) {
      return json(401, { detail: `Invalid credentials ${request.headers.authorization ?? ""}` });
    }
    if (request.method === "GET" && request.url === "/v1/models") {
      if (state.modelsDelayMs) await new Promise((resolve) => setTimeout(resolve, state.modelsDelayMs));
      return json(200, { object: "list", data: models.map((id) => ({ id, object: "model" })) });
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      const parsed = JSON.parse(body);
      if (state.chat && typeof state.chat === "object") return json(state.chat.status, { detail: state.chat.detail });
      if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      const content = typeof state.chat === "function" ? await state.chat(parsed)
        : typeof state.chat === "string" ? state.chat : JSON.stringify({ echoed: parsed.messages.at(-1).content });
      return json(200, { model: parsed.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
        usage: { prompt_tokens: 12, completion_tokens: 7 } });
    }
    if (request.method !== "POST" || request.url !== "/v1/audio/speech") return json(404, { detail: "Not Found" });
    const input = JSON.parse(body);
    const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
    if (unknown.length) {
      return json(422, { detail: unknown.map((key) => ({ loc: ["body", key], msg: "Extra inputs are not permitted", type: "extra_forbidden" })) });
    }
    if (!models.includes(input.model)) return json(400, { detail: "Requested model is not loaded" });
    if (/-base$/i.test(input.model)) {
      if (input.voice != null || (input.instructions ?? "").trim()) return json(400, { detail: "Base requires a reference voice, not voice or instructions" });
      if (!input.ref_audio || !input.ref_text || !input.ref_text.trim()) return json(400, { detail: "Base requires both ref_audio and ref_text" });
      const problem = referenceProblem(input.ref_audio);
      if (problem) return json(400, { detail: problem });
    } else {
      if (input.ref_audio != null || input.ref_text != null) return json(400, { detail: "CustomVoice does not accept reference audio or transcript" });
      if (!voices.includes(String(input.voice).toLowerCase())) {
        return json(400, { detail: `Unsupported speakers: ['${input.voice}']. Supported: ${JSON.stringify(voices)}` });
      }
    }
    if (state.mode === "hang") return; // never answers; the client must time out or cancel
    if (state.mode === "slow") await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    const delay = state.speechDelay?.(input);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (state.mode === "status500") return json(500, { detail: "CUDA out of memory" });
    // `failInputs`: inputs containing one of these strings fail like the real server's generic error (M10 recovery).
    if (state.failInputs?.some((part) => String(input.input).includes(part))) return json(500, { detail: "Speech generation failed" });
    if (state.mode === "json200") return json(200, { error: "model busy" });
    response.writeHead(200, { "content-type": "audio/wav" });
    response.end(state.mode === "garbage" ? Buffer.from("not audio at all") : wav());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  return {
    endpoint, state, model, models,
    speechRequests: () => state.requests.filter((item) => item.url === "/v1/audio/speech"),
    chatRequests: () => state.requests.filter((item) => item.url === "/v1/chat/completions"),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** An endpoint on a port that was just released: connections are refused. */
export async function refusedEndpoint() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}/v1`;
}

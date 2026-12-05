// Protocol tests of the built-in TTS providers through the public SDK, against strict fakes of each API.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoxSpindle } from "../dist/index.js";
import { referenceWav } from "./fixtures/audio.mjs";
import { startFakeSpeechServer } from "./fixtures/fake-speech-server.mjs";
import { startCosyVoice, startElevenLabs, startMlxAudio } from "./fixtures/provider-servers.mjs";

const kokoro = "mlx-community/Kokoro-82M-bf16";
const customVoice = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";

async function setup(t, options) {
  const vox = await createVoxSpindle(options);
  t.after(() => vox.close());
  return { vox, config: vox.configurations.create({ name: "Providers" }) };
}
const wavHeader = (bytes) => ({ riff: Buffer.from(bytes).toString("latin1", 0, 4), rate: Buffer.from(bytes).readUInt32LE(24),
  bits: Buffer.from(bytes).readUInt16LE(34), channels: Buffer.from(bytes).readUInt16LE(22) });

test("built-in providers are listed with their API description, discovery support and detection", async (t) => {
  const { vox } = await setup(t);
  const tts = vox.services.list().filter((item) => item.kind === "tts" && item.implementationId !== "mock");
  assert.deepEqual(tts.map((item) => [item.implementationId, item.discovery, item.detection]), [
    ["openai-speech", { models: true, voices: false }, true], ["qwen-mlx", { models: true, voices: false }, true],
    ["mlx-audio", { models: true, voices: true }, true], ["cosyvoice", { models: false, voices: false }, true],
    ["elevenlabs", { models: true, voices: true }, true]]);
  assert(tts.every((item) => item.label && item.description));
  assert.equal(vox.services.info("tts", "mlx-audio").label, "MLX Audio server");
  assert.equal(vox.services.info("tts", "nothing"), undefined);
  // The mock carries no declarations: discovery stays undeclared rather than claimed.
  assert.deepEqual([vox.services.info("tts", "mock").discovery, vox.services.info("tts", "mock").detection], [undefined, false]);
});

test("mlx-audio: models and remote voices, import of selected voices, Kokoro language codes, speed and WAV", async (t) => {
  const server = await startMlxAudio();
  t.after(() => server.close());
  const { config } = await setup(t);
  config.services.create({ id: "kokoro", name: "Kokoro", kind: "tts", implementation: "mlx-audio", endpoint: server.endpoint, model: kokoro });

  const capabilities = config.services.capabilities("kokoro");
  assert.deepEqual([capabilities.profile, capabilities.voiceSources, capabilities.instructions, capabilities.parameters, capabilities.voices],
    ["kokoro-82m", { native: "supported", reference: "unsupported" }, "unsupported", ["language", "speed"], undefined],
    "no speaker list is hardcoded; reference audio is never claimed");
  const discovery = await config.services.discover("kokoro");
  assert.deepEqual(discovery.models.map((item) => [item.model, item.listed, item.capabilities.sources]), [[kokoro, true, ["remote", "profile"]]]);

  const voices = await config.services.discoverVoices("kokoro");
  assert.deepEqual([voices.source, voices.listing, voices.reachable, voices.voices.length], ["remote", true, true, 6]);
  assert.deepEqual(voices.voices.find((item) => item.voice === "zf_xiaoxiao"),
    { voice: "zf_xiaoxiao", label: "zf_xiaoxiao", description: "", attributes: { language: "Chinese" }, parameters: {}, promptLanguage: "en" },
    "only the language prefix of the identifier is interpreted; nothing else is invented");
  assert.equal(config.toJSON().voices.length, 0, "discovery never changes the configuration");

  // Without the remote catalog the speakers are unknown; with it, only the selected voices are imported, without duplicates.
  assert.throws(() => config.voices.import("kokoro"), { code: "VALIDATION" });
  const imported = config.voices.import("kokoro", { voices: voices.voices, speakers: ["af_heart", "zf_xiaoxiao"] });
  assert.deepEqual(imported.created.map((item) => [item.source.speaker, item.model, item.attributes.language]),
    [["af_heart", kokoro, "American English"], ["zf_xiaoxiao", kokoro, "Chinese"]]);
  assert.deepEqual(config.voices.import("kokoro", { voices: voices.voices, speakers: ["AF_HEART"] }).existing.map((item) => item.id), ["af-heart"]);

  config.presets.create({ id: "en", name: "English", voiceId: "af-heart", parameters: { speed: 1.2 } });
  config.presets.create({ id: "zh", name: "Chinese", voiceId: "zf-xiaoxiao", parameters: { language: "Chinese" } });
  const english = await config.speech.generate({ presetId: "en", text: "Hello." });
  const chinese = await config.speech.generate({ presetId: "zh", text: "你好。" });
  assert.deepEqual([english.format, english.mimeType, wavHeader(english.bytes).riff, chinese.audio.sampleRate], ["wav", "audio/wav", "RIFF", 24000]);
  const [first, second] = server.speech().map((item) => item.body);
  assert.deepEqual(first, { model: kokoro, input: "Hello.", voice: "af_heart", response_format: "wav", lang_code: "a", speed: 1.2 },
    "the voice prefix gives lang_code when no language is set; WAV is always requested (the server defaults to mp3)");
  assert.deepEqual(second, { model: kokoro, input: "你好。", voice: "zf_xiaoxiao", response_format: "wav", lang_code: "z" });

  // Explicit language wins over the prefix; unsupported parameters and languages are refused before any request.
  assert.equal(config.speech.check({ voiceId: "af-heart", parameters: { language: "British English" } }).ready, true);
  const reasons = (target) => config.speech.check(target).issues.map((issue) => issue.code);
  assert.deepEqual(reasons({ voiceId: "af-heart", parameters: { responseFormat: "mp3" } }), ["parameter.unsupported"]);
  assert.deepEqual(reasons({ voiceId: "af-heart", parameters: { language: "Klingon" } }), ["settings.invalid"]);
  assert.deepEqual(reasons({ voiceId: "af-heart", prompt: "Whisper." }), ["instructions.unsupported"]);
  // Reference voices: the official server takes a server-side file path, so VoxSpindle never sends reference audio.
  const draft = { serviceId: "kokoro", source: { type: "reference", audio: referenceWav(4), transcript: "Hello." } };
  assert.deepEqual(reasons({ voice: draft }), ["voice.reference.unsupported"]);
  await assert.rejects(config.speech.generate({ voice: draft, text: "Hi" }), { code: "CAPABILITY" });
  assert.throws(() => config.services.update("kokoro", { parameters: { models: { [kokoro]: { reference: true } } } }), { code: "VALIDATION" });
  assert.equal(server.speech().length, 2);
  assert.deepEqual([server.state.loads, server.state.downloads, server.speech().flatMap((item) => item.ignored)], [[], [], []],
    "no model was loaded, no voice pack downloaded, no unknown field sent");
});

test("mlx-audio: empty answers are explained, unloaded models are not probed, timeouts and cancellation are honest", async (t) => {
  const server = await startMlxAudio();
  t.after(() => server.close());
  const { config } = await setup(t);
  config.services.create({ id: "kokoro", name: "Kokoro", kind: "tts", implementation: "mlx-audio", endpoint: server.endpoint, model: kokoro,
    timeoutMs: 1000 });
  config.voices.create({ id: "heart", name: "Heart", serviceId: "kokoro", source: { type: "native", speaker: "af_heart" } });

  // The server has no /health route; connectivity relies on the model listing it does have.
  assert.equal((await config.services.test("kokoro")).available, true);
  assert(!server.requests.some((item) => item.path === "/health" || item.path === "/v1/health"));

  // HTTP 200 alone is never success: an empty, malformed or interrupted body is a failed generation.
  server.state.mode = "empty";
  await assert.rejects(config.speech.generate({ voiceId: "heart", text: "Hi" }),
    (error) => error.code === "PROVIDER" && /answered without audio/.test(error.message) && /misaki/.test(error.message));
  server.state.mode = "garbage";
  await assert.rejects(config.speech.generate({ voiceId: "heart", text: "Hi" }),
    (error) => error.code === "PROVIDER" && /not valid wav/.test(error.message));
  server.state.mode = "truncated";
  await assert.rejects(config.speech.generate({ voiceId: "heart", text: "Hi" }),
    (error) => error.code === "PROVIDER" && /interrupted/.test(error.message));

  // Listing voices of a model the server has not loaded would make it download voice packs: refused, static fallback.
  const other = await config.services.discoverVoices("kokoro", { model: "mlx-community/Other-TTS" });
  assert.deepEqual([other.source, other.reachable, other.voices], ["none", false, []]);
  assert.match(other.diagnostics.join(" "), /not loaded/);
  assert.deepEqual(server.state.downloads, []);

  server.state.mode = "slow";
  server.state.delayMs = 1500;
  await assert.rejects(config.speech.generate({ voiceId: "heart", text: "Hi" }),
    (error) => error.code === "TIMEOUT" && /remote outcome is unknown/.test(error.message));
  const controller = new AbortController();
  const pending = config.speech.generate({ voiceId: "heart", text: "Hi", signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, { code: "CANCELLED" });
});

test("mlx-audio: speech is requested only for a model the server lists as loaded; otherwise nothing is sent", async (t) => {
  const server = await startMlxAudio();
  t.after(() => server.close());
  const { config } = await setup(t);
  const other = "mlx-community/Other-TTS";
  config.services.create({ id: "kokoro", name: "Kokoro", kind: "tts", implementation: "mlx-audio", endpoint: server.endpoint, model: kokoro,
    timeoutMs: 1000 });
  config.voices.create({ id: "heart", name: "Heart", serviceId: "kokoro", source: { type: "native", speaker: "af_heart" } });
  config.voices.create({ id: "elsewhere", name: "Elsewhere", serviceId: "kokoro", model: other, source: { type: "native", speaker: "x" } });
  const sent = () => server.speech().length;
  const tail = () => server.requests.slice(-2).map((item) => `${item.method} ${item.path}`);

  // Loaded: one read-only listing, then the speech request, which succeeds as before.
  const audio = await config.speech.generate({ voiceId: "heart", text: "Hello." });
  assert.deepEqual([audio.format, sent(), tail()], ["wav", 1, ["GET /v1/models", "POST /v1/audio/speech"]]);

  // Not loaded (including a model unloaded externally since the last generation): refused, no speech request.
  const unloaded = (error) => error.code === "DEPENDENCY" && error.message.includes(`"${other}" is not loaded`) &&
    /no speech was requested/.test(error.message) && /load it on the server/.test(error.message);
  await assert.rejects(config.speech.generate({ voiceId: "elsewhere", text: "Hello." }), unloaded);
  server.state.loaded = [];
  await assert.rejects(config.speech.generate({ voiceId: "heart", text: "Hello." }),
    (error) => error.code === "DEPENDENCY" && /\(loaded: none\)/.test(error.message));
  server.state.loaded = [kokoro];

  // The listing fails, times out or is cancelled: availability is not established, so nothing is generated.
  server.state.listing = "error";
  await assert.rejects(config.speech.generate({ voiceId: "heart", text: "Hello." }),
    (error) => error.code === "PROVIDER" && /^Could not confirm that ".+" is loaded.+no speech was requested\. Model discovery failed \(HTTP 500\)/.test(error.message));
  server.state.listing = "slow";
  server.state.delayMs = 1500;
  await assert.rejects(config.speech.generate({ voiceId: "heart", text: "Hello." }),
    (error) => error.code === "TIMEOUT" && /no speech was requested/.test(error.message) && !/remote outcome is unknown/.test(error.message));
  const controller = new AbortController();
  const pending = config.speech.generate({ voiceId: "heart", text: "Hello.", signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, (error) => error.code === "CANCELLED" && !/may still finish/.test(error.message));

  // The checks only read; the server never received another speech request and never loaded a model.
  assert.deepEqual([sent(), server.state.loads, server.state.downloads], [1, [], []]);
  server.state.listing = "ok";
  assert.equal((await config.speech.generate({ voiceId: "heart", text: "Again." })).format, "wav");
  assert.equal(sent(), 2);
});

test("speech.check takes discovery evidence: unlisted models and speakers are not ready; absent or failed evidence adds nothing", async (t) => {
  const server = await startMlxAudio();
  t.after(() => server.close());
  const { config } = await setup(t);
  // No default model: discovery and voice discovery name the model explicitly.
  config.services.create({ id: "mlx", name: "MLX", kind: "tts", implementation: "mlx-audio", endpoint: server.endpoint });
  const discovered = await config.services.discover("mlx");
  assert.deepEqual(discovered.models.map((item) => [item.model, item.listed]), [[kokoro, true]]);
  const voices = await config.services.discoverVoices("mlx", { model: kokoro });
  assert.deepEqual([voices.source, voices.voices.length], ["remote", 6]);
  const evidence = { services: [discovered], voices: [voices] };
  const draft = (model, speaker) => ({ voice: { serviceId: "mlx", model, source: { type: "native", speaker } } });
  const codes = (target, options) => config.speech.check(target, options).issues.map((issue) => issue.code);

  // Statically both are fine (no profile for a Qwen model on this API, no static Kokoro speaker list).
  assert.deepEqual(codes(draft(customVoice, "Sohee")), []);
  assert.deepEqual(codes(draft(kokoro, "Sohee")), []);
  // With what the service established: the model is not listed; the speaker is not among the model's voices.
  assert.deepEqual(codes(draft(customVoice, "Sohee"), { evidence }), ["model.unlisted"]);
  assert.deepEqual(codes(draft(kokoro, "Sohee"), { evidence }), ["speaker.unlisted"]);
  assert.deepEqual(codes(draft(kokoro, "AF_HEART"), { evidence }), [], "speaker identifiers compare without case");
  assert.equal(config.speech.check(draft(kokoro, "af_heart"), { evidence }).ready, true);
  // Inconclusive evidence establishes nothing: another service, a failed listing, voices of another model.
  assert.deepEqual(codes(draft(customVoice, "Sohee"), { evidence: { services: [{ ...discovered, serviceId: "other" }] } }), []);
  assert.deepEqual(codes(draft(customVoice, "Sohee"), { evidence: { services: [{ ...discovered, reachable: false }] } }), []);
  assert.deepEqual(codes(draft(kokoro, "Sohee"), { evidence: { voices: [{ ...voices, model: "other" }] } }), []);
  assert.deepEqual(codes(draft(kokoro, "Sohee"), { evidence: { voices: [{ ...voices, source: "none", reachable: false }] } }), []);
  assert.throws(() => config.speech.check(draft(kokoro, "x"), { evidence: 1 }), { code: "VALIDATION" });
  // Readiness never contacts the service; generation's own preflight remains the runtime protection.
  const before = server.requests.length;
  config.speech.check(draft(customVoice, "Sohee"), { evidence });
  assert.equal(server.requests.length, before);
  await assert.rejects(config.speech.generate({ ...draft(customVoice, "Sohee"), text: "Hi" }), { code: "DEPENDENCY" });
  assert.deepEqual([server.speech().length, server.state.loads], [0, []]);
});

test("qwen-mlx speaks the Qwen server's contract; openai-speech keeps the legacy Qwen profiles; switching keeps voices", async (t) => {
  const server = await startFakeSpeechServer({ model: customVoice, models: [customVoice, base] });
  t.after(() => server.close());
  const { config } = await setup(t);
  config.services.create({ id: "legacy", name: "Legacy", kind: "tts", implementation: "openai-speech", endpoint: server.endpoint, model: customVoice });
  config.services.create({ id: "qwen", name: "Qwen", kind: "tts", implementation: "qwen-mlx", endpoint: server.endpoint, model: customVoice });

  for (const id of ["legacy", "qwen"]) {
    const capabilities = config.services.capabilities(id, { model: base });
    assert.deepEqual([capabilities.profile, capabilities.voiceSources.reference, capabilities.referenceAudio.sampleRate], ["qwen3-tts-base", "supported", 24000]);
  }
  // The generic adapter assumes nothing about an unknown model; the Qwen server's own API carries ref_audio for any model.
  const unknownModel = { models: { "Qwen/Qwen3-TTS-Next": { reference: true } } };
  config.services.update("qwen", { parameters: unknownModel });
  assert.deepEqual(config.services.capabilities("qwen", { model: "Qwen/Qwen3-TTS-Next" }).referenceAudio.sampleRate, 24000);
  assert.equal(config.services.capabilities("legacy", { model: "Qwen/Qwen3-TTS-Next" }).voiceSources.reference, "unknown");
  config.services.update("qwen", { parameters: {} });
  // `speed` is not in the Qwen server's request schema; the generic adapter keeps accepting it for unknown models.
  assert.deepEqual(config.services.capabilities("qwen", { model: "vendor/x" }).parameters, ["language", "responseFormat"]);
  assert.equal(config.services.capabilities("legacy", { model: "vendor/x" }).parameters, undefined);

  // A reference voice and a native voice on the legacy service, then an explicit switch to qwen-mlx.
  config.voices.create({ id: "clone", name: "Clone", serviceId: "legacy", model: base,
    source: { type: "reference", audio: referenceWav(4), transcript: "Hello there." } });
  config.voices.create({ id: "vivian", name: "Vivian", serviceId: "legacy", source: { type: "native", speaker: "Vivian" } });
  config.presets.create({ id: "p-clone", name: "Clone", voiceId: "clone", parameters: { language: "English" } });
  config.presets.create({ id: "p-vivian", name: "Vivian", voiceId: "vivian", prompt: "Calm.", parameters: { language: "Chinese" } });
  await config.speech.generate({ presetId: "p-clone", text: "One." });
  const before = JSON.stringify(config.toJSON().voices);
  config.services.update("legacy", { implementation: "qwen-mlx" });
  assert.equal(JSON.stringify(config.toJSON().voices), before, "changing the provider never replaces a voice identity");
  assert.equal(config.validate().valid, true);
  await config.speech.generate({ presetId: "p-clone", text: "Two." });
  await config.speech.generate({ presetId: "p-vivian", text: "Three." });
  const bodies = server.speechRequests().map((item) => item.body);
  assert.deepEqual(Object.keys(bodies[0]).sort(), Object.keys(bodies[1]).sort(), "identical requests before and after the switch");
  assert.deepEqual(bodies[2], { model: customVoice, input: "Three.", response_format: "wav", voice: "Vivian", instructions: "Calm.", language: "Chinese" });
});

test("cosyvoice: sft, instruct, zero-shot and cross-lingual form requests; raw PCM becomes WAV at the model's rate", async (t) => {
  const server = await startCosyVoice({ sampleRate: 22050 });
  t.after(() => server.close());
  const { config } = await setup(t);
  config.services.create({ id: "sft", name: "SFT", kind: "tts", implementation: "cosyvoice", endpoint: server.endpoint,
    model: "pretrained_models/CosyVoice-300M-SFT", parameters: { voices: ["中文女", "英文男"] } });
  config.services.create({ id: "instruct", name: "Instruct", kind: "tts", implementation: "cosyvoice", endpoint: server.endpoint,
    model: "iic/CosyVoice-300M-Instruct" });
  config.services.create({ id: "clone", name: "Clone", kind: "tts", implementation: "cosyvoice", endpoint: server.endpoint,
    model: "FunAudioLLM/CosyVoice2-0.5B", parameters: { sampleRate: 22050 } });

  const sft = config.services.capabilities("sft");
  assert.deepEqual([sft.profile, sft.voiceSources, sft.instructions, sft.parameters, sft.voices.map((item) => item.voice)],
    ["cosyvoice-300m-sft", { native: "supported", reference: "unsupported" }, "unsupported", [], ["中文女", "英文男"]]);
  const clone = config.services.capabilities("clone");
  assert.deepEqual([clone.voiceSources, clone.referenceAudio], [{ native: "unknown", reference: "supported" },
    { formats: ["wav"], sampleFormat: "pcm16", sampleRate: 16000, channels: 1, maxSeconds: 30, transcript: "optional" }]);
  const discovery = await config.services.discover("sft");
  assert.deepEqual([discovery.listing, discovery.reachable], [false, false], "the FastAPI server has no model listing");
  assert.equal((await config.services.discoverVoices("sft")).source, "configured");
  assert.deepEqual((await config.services.test("sft")).available, true);

  const female = config.voices.import("sft").created.find((item) => item.source.speaker === "中文女").id;
  config.voices.create({ id: "teller", name: "Teller", serviceId: "instruct", source: { type: "native", speaker: "中文女" } });
  const sftAudio = await config.speech.generate({ voiceId: female, text: "你好。" });
  const instructAudio = await config.speech.generate({ voiceId: "teller", prompt: "Speak slowly.", text: "从前。" });
  const prompt = (await createVoxSpindle().then(async (vox) => { try {
    return await vox.audio.prepare(referenceWav(4), { requirements: clone.referenceAudio }); } finally { await vox.close(); } })).bytes;
  const zero = await config.speech.generate({ voice: { serviceId: "clone", source: { type: "reference", audio: prompt, transcript: "希望你以后做得更好。" } }, text: "测试。" });
  await config.speech.generate({ voice: { serviceId: "clone", source: { type: "reference", audio: prompt, transcript: "" } }, text: "Cross." });
  assert.deepEqual([sftAudio.format, wavHeader(sftAudio.bytes), Math.round(sftAudio.audio.durationSeconds * 10)],
    ["wav", { riff: "RIFF", rate: 22050, bits: 16, channels: 1 }, 5], "PCM wrapped unchanged at the profile's 22050 Hz");
  assert.equal(wavHeader(zero.bytes).rate, 22050, "the explicit sampleRate option applies");
  assert.equal(instructAudio.format, "wav");
  const calls = server.speech().map((item) => [item.path, Object.fromEntries(Object.entries(item.form)
    .map(([key, value]) => [key, typeof value === "string" ? value : `${value.type}:${value.bytes.length > 44}`]))]);
  assert.deepEqual(calls, [
    ["/inference_sft", { tts_text: "你好。", spk_id: "中文女" }],
    ["/inference_instruct", { tts_text: "从前。", spk_id: "中文女", instruct_text: "Speak slowly." }],
    ["/inference_zero_shot", { tts_text: "测试。", prompt_text: "希望你以后做得更好。", prompt_wav: "audio/wav:true" }],
    ["/inference_cross_lingual", { tts_text: "Cross.", prompt_wav: "audio/wav:true" }]]);

  // An unknown model has no known output rate: readiness says so instead of guessing.
  config.services.create({ id: "unknown", name: "Unknown", kind: "tts", implementation: "cosyvoice", endpoint: server.endpoint,
    model: "my/CustomCosy", parameters: { models: { "my/CustomCosy": { native: true } } } });
  const unknown = config.speech.check({ voice: { serviceId: "unknown", source: { type: "native", speaker: "中文女" } } });
  assert.deepEqual(unknown.issues.map((item) => item.code), ["settings.invalid"]);
  assert.match(unknown.issues[0].message, /sampleRate/);
  // Instructions on a model without them, parameters the API lacks, and failures inside the stream.
  assert.deepEqual(config.speech.check({ voiceId: female, prompt: "Loud." }).issues.map((item) => item.code), ["instructions.unsupported"]);
  assert.deepEqual(config.speech.check({ voiceId: female, parameters: { speed: 1.1 } }).issues.map((item) => item.code), ["parameter.unsupported"]);
  config.voices.create({ id: "ghost", name: "Ghost", serviceId: "instruct", source: { type: "native", speaker: "nobody" } });
  await assert.rejects(config.speech.generate({ voiceId: "ghost", text: "x" }), (error) => error.code === "PROVIDER" && /without audio/.test(error.message));
});

test("elevenlabs: xi-api-key, TTS models only, paged remote voices, selected import and parameter mapping", async (t) => {
  const server = await startElevenLabs({ key: "secret-eleven-key" });
  t.after(() => server.close());
  const { config } = await setup(t, { secretResolver: { resolve: async (ref) => ref === "env:ELEVEN" ? "secret-eleven-key" : undefined } });
  config.services.create({ id: "eleven", name: "ElevenLabs", kind: "tts", implementation: "elevenlabs", endpoint: server.endpoint,
    model: "eleven_multilingual_v2", authentication: { mode: "header", header: "xi-api-key", credentialRef: "env:ELEVEN" } });

  const capabilities = config.services.capabilities("eleven");
  assert.deepEqual([capabilities.voiceSources, capabilities.instructions, capabilities.parameters],
    [{ native: "supported", reference: "unsupported" }, "unsupported", ["language", "speed", "stability", "similarityBoost", "style"]]);
  const discovery = await config.services.discover("eleven");
  assert.deepEqual(discovery.models.map((item) => item.model), ["eleven_multilingual_v2", "eleven_flash_v2_5"], "speech-to-speech models are excluded");
  const voices = await config.services.discoverVoices("eleven");
  assert.deepEqual([voices.source, voices.voices.length], ["remote", 150], "all pages are read");
  assert.deepEqual(voices.voices[0], { voice: "voice000", label: "Voice 0", description: "Calm narrator",
    attributes: { gender: "female", accent: "american", age: "young", category: "premade" }, parameters: {}, promptLanguage: "en" });
  assert(server.requests.filter((item) => item.path === "/v2/voices").every((item) => item.query.page_size === "100"));

  const { created } = config.voices.import("eleven", { voices: voices.voices, speakers: ["voice000"] });
  config.presets.create({ id: "narrator", name: "Narrator", voiceId: created[0].id,
    parameters: { language: "Chinese", speed: 0.9, stability: 0.4, similarityBoost: 0.8, style: 0.1 } });
  const audio = await config.speech.generate({ presetId: "narrator", text: "你好。" });
  assert.deepEqual([audio.format, audio.audio.sampleRate], ["wav", 24000]);
  const [request] = server.speech();
  assert.deepEqual([request.path, request.query, request.headers["xi-api-key"], request.body], ["/v1/text-to-speech/voice000",
    { output_format: "wav_24000" }, "secret-eleven-key", { text: "你好。", model_id: "eleven_multilingual_v2", language_code: "zh",
      voice_settings: { speed: 0.9, stability: 0.4, similarity_boost: 0.8, style: 0.1 } }]);

  const reasons = (target) => config.speech.check(target).issues.map((issue) => issue.code);
  assert.deepEqual(reasons({ voiceId: created[0].id, parameters: { stability: 3 } }), ["settings.invalid"]);
  assert.deepEqual(reasons({ voiceId: created[0].id, parameters: { language: "Elvish" } }), ["settings.invalid"]);
  assert.deepEqual(reasons({ voice: { serviceId: "eleven", source: { type: "reference", audio: referenceWav(4), transcript: "x" } } }),
    ["voice.reference.unsupported"], "no inline cloning is claimed");
  // An unknown voice ID is the service's 404 (a missing dependency); a wrong key is reported without the key.
  config.voices.create({ id: "gone", name: "Gone", serviceId: "eleven", source: { type: "native", speaker: "deleted-voice" } });
  await assert.rejects(config.speech.generate({ voiceId: "gone", text: "x" }), (error) => error.code === "DEPENDENCY" && error.status === 404);
  config.services.update("eleven", { authentication: { mode: "header", header: "xi-api-key", credentialRef: "env:WRONG" } });
  await assert.rejects(config.speech.generate({ presetId: "narrator", text: "x" }), { code: "DEPENDENCY" });
  const wrongKey = await createVoxSpindle({ secretResolver: { resolve: async () => "wrong-key-value" } });
  t.after(() => wrongKey.close());
  const other = wrongKey.configurations.load(config.toJSON());
  const failure = await other.speech.generate({ presetId: "narrator", text: "x" }).catch((error) => error);
  assert.deepEqual([failure.code, failure.status], ["DEPENDENCY", 401]);
  assert(!failure.message.includes("wrong-key-value") && /Invalid API key/.test(failure.message), failure.message);
});

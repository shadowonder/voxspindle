import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDefaultAudioDecoder, createVoxSpindle } from "../dist/index.js";
import { referenceWav, tone } from "./fixtures/audio.mjs";

const qwenBase = { formats: ["wav"], sampleFormat: "pcm16", sampleRate: 24000, channels: 1, minSeconds: 3, maxSeconds: 30,
  maxBytes: 2097152, transcript: "required" };
async function context(t, options) {
  const vox = await createVoxSpindle(options);
  t.after(() => vox.close());
  return vox;
}
/** Dominant frequency by zero crossings, and peak, of one channel. */
function measure(samples, sampleRate) {
  let crossings = 0;
  let peak = 0;
  for (let index = 1; index < samples.length; index++) {
    if ((samples[index - 1] < 0) !== (samples[index] < 0)) crossings++;
    peak = Math.max(peak, Math.abs(samples[index]));
  }
  return { frequency: (crossings / 2) / (samples.length / sampleRate), peak };
}
const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(existsSync);

test("native WAV decoding: integer, float and extensible formats, mono and stereo", async (t) => {
  const vox = await context(t, { audio: { ffmpeg: false } });
  const variants = [
    [{ bits: 8 }, "pcm_u8"], [{ bits: 16 }, "pcm_s16le"], [{ bits: 24 }, "pcm_s24le"], [{ bits: 32 }, "pcm_s32le"],
    [{ bits: 32, float: true }, "pcm_f32le"], [{ bits: 64, float: true }, "pcm_f64le"],
    [{ bits: 16, extensible: true, channels: 2 }, "pcm_s16le"], [{ bits: 32, float: true, extensible: true }, "pcm_f32le"],
  ];
  for (const [options, codec] of variants) {
    const bytes = tone({ seconds: 0.5, sampleRate: 22050, frequency: 441, ...options });
    const info = await vox.audio.inspect(bytes);
    assert.deepEqual([info.format, info.codec, info.sampleRate, info.channels ?? 1, info.durationSeconds, info.decoder],
      ["wav", codec, 22050, options.channels ?? 1, 0.5, "native"], JSON.stringify(options));
    const audio = await vox.audio.decode(bytes);
    const { frequency, peak } = measure(audio.channels[0], audio.sampleRate);
    assert(Math.abs(frequency - 441) < 3 && Math.abs(peak - 0.5) < 0.02, `${JSON.stringify(options)}: ${frequency} Hz, peak ${peak}`);
  }
  assert.equal((await vox.audio.inspect(new TextEncoder().encode("hello"))).decoder, "unavailable");
  await assert.rejects(vox.audio.decode(new TextEncoder().encode("hello")), { code: "VALIDATION", message: /not a recognized audio file/ });
});

test("PCM operations: trim, mixdown, band-limited resampling, normalization, encoding and waveform", async (t) => {
  const vox = await context(t);
  const stereo = await vox.audio.decode(tone({ seconds: 2, sampleRate: 48000, channels: 2, bits: 32, float: true, frequency: 440, amplitude: 0.25 }));
  const trimmed = vox.audio.transform(stereo, { trim: { start: 0.5, end: 1.25 } });
  assert.equal(trimmed.channels[0].length, 36000);
  const mono = vox.audio.transform(trimmed, { channels: 1 });
  assert.equal(mono.channels.length, 1);
  assert.equal(mono.channels[0][10], (trimmed.channels[0][10] + trimmed.channels[1][10]) / 2);
  for (const [from, to] of [[48000, 24000], [44100, 24000], [16000, 24000], [22050, 24000]]) {
    const source = await vox.audio.decode(tone({ seconds: 1, sampleRate: from, frequency: 1000, amplitude: 0.5 }));
    const resampled = vox.audio.transform(source, { sampleRate: to });
    assert.equal(resampled.sampleRate, to);
    assert(Math.abs(resampled.channels[0].length - to) <= 1);
    // Measure away from the edges, where the filter has full support.
    const { frequency, peak } = measure(resampled.channels[0].subarray(200, -200), to);
    assert(Math.abs(frequency - 1000) < 3 && Math.abs(peak - 0.5) < 0.02, `${from}→${to}: ${frequency} Hz, peak ${peak}`);
  }
  // Content above the target's Nyquist frequency is filtered out instead of aliasing.
  const high = await vox.audio.decode(tone({ seconds: 1, sampleRate: 48000, frequency: 15000, amplitude: 0.5 }));
  assert(measure(vox.audio.transform(high, { sampleRate: 24000 }).channels[0].subarray(200, -200), 24000).peak < 0.01);
  const loud = vox.audio.transform(mono, { normalize: true });
  assert(Math.abs(measure(loud.channels[0], 48000).peak - 10 ** (-1 / 20)) < 0.001);
  const wav = vox.audio.encodeWav(loud);
  const info = await vox.audio.inspect(wav);
  assert.deepEqual([info.codec, info.sampleRate, info.channels, info.durationSeconds], ["pcm_s16le", 48000, 1, 0.75]);
  const envelope = await vox.audio.waveform(wav, { points: 100 });
  assert.equal(envelope.min.length, 100);
  assert(envelope.max.every((value, index) => value >= envelope.min[index] && value <= 1) && Math.max(...envelope.max) > 0.85);
  assert.equal((await vox.audio.waveform(wav, { points: 10, trim: { start: 0.25 } })).durationSeconds, 0.5);
  assert.throws(() => vox.audio.transform(mono, { trim: { start: 2, end: 1 } }), { code: "VALIDATION", message: /empty/ });
  assert.throws(() => vox.audio.transform({ sampleRate: 8000, channels: [] }), { code: "VALIDATION" });
});

test("prepare for a model's reference requirements; compliant audio passes through unchanged", async (t) => {
  const vox = await context(t);
  const ready = referenceWav(5);
  const kept = await vox.audio.prepare(ready, { requirements: qwenBase });
  assert.equal(kept.converted, false);
  assert.equal(kept.bytes, ready, "no unnecessary conversion");
  assert.equal(kept.validation.valid, true);
  const raw = tone({ seconds: 10, sampleRate: 48000, channels: 2, bits: 32, float: true, amplitude: 0.1 });
  const prepared = await vox.audio.prepare(raw, { requirements: qwenBase, trim: { start: 1, end: 6 }, normalize: true });
  assert.deepEqual(prepared.steps, ["decode", "trim", "mixdown", "resample", "normalize", "encode"]);
  assert.deepEqual([prepared.info.codec, prepared.info.sampleRate, prepared.info.channels, prepared.info.durationSeconds],
    ["pcm_s16le", 24000, 1, 5]);
  assert.deepEqual([prepared.source.sampleRate, prepared.source.channels, prepared.source.codec], [48000, 2, "pcm_f32le"]);
  assert.equal(prepared.validation.valid, true);
  const tooShort = await vox.audio.prepare(raw, { requirements: qwenBase, trim: { start: 0, end: 2 } });
  assert.deepEqual(tooShort.validation.issues.map((issue) => issue.code), ["audio.tooShort"]);
  assert.deepEqual([kept.validation.checked, prepared.validation.checked, tooShort.validation.checked], ["requirements", "requirements", "requirements"]);

  // M4 follow-up: the reported recording (2.56 s, 48 kHz mono). Without requirements only generic checks run, and the
  // result says so; it is never evidence of model compatibility. With Base's requirements it is refused, not padded.
  const reported = tone({ seconds: 2.56, sampleRate: 48000, channels: 1, frequency: 330 });
  const decodedOnly = await vox.audio.prepare(reported, { normalize: true });
  assert.deepEqual([decodedOnly.validation.checked, decodedOnly.validation.valid, decodedOnly.info.sampleRate], ["audio", true, 48000]);
  assert.equal((await vox.audio.validate(reported)).checked, "audio");
  const forBase = await vox.audio.prepare(reported, { requirements: qwenBase, normalize: true });
  assert.deepEqual([forBase.validation.checked, forBase.validation.valid, forBase.info.sampleRate, forBase.info.channels, forBase.info.durationSeconds],
    ["requirements", false, 24000, 1, 2.56]);
  assert.deepEqual(forBase.validation.issues.map((issue) => issue.message), ["The reference is 2.56 s; the model needs at least 3 s"]);
  const tooLong = await vox.audio.validate(tone({ seconds: 31, sampleRate: 24000 }), qwenBase);
  assert.deepEqual(tooLong.issues.map((issue) => issue.code), ["audio.tooLong"]);
  const wrong = await vox.audio.validate(raw, qwenBase);
  assert.deepEqual(wrong.issues.map((issue) => issue.code), ["audio.sampleFormat", "audio.sampleRate", "audio.channels", "audio.tooLarge"]);
  const silent = await vox.audio.validate(tone({ seconds: 4, silence: true }), qwenBase);
  assert.deepEqual(silent.issues.map((issue) => issue.code), ["audio.silent"]);
  await assert.rejects(vox.audio.prepare(ready, { requirements: { ...qwenBase, formats: ["mp3"] } }), { code: "CAPABILITY" });
  await assert.rejects(vox.audio.prepare(ready, { normalize: { peakDb: 3 } }), { code: "VALIDATION" });
});

test("other formats decode through FFmpeg when it exists; without it the reason is actionable and WAV still works", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vox-audio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source.wav");
  await writeFile(source, tone({ seconds: 4, sampleRate: 44100, channels: 2, frequency: 440, amplitude: 0.4 }));
  if (ffmpeg) {
    const vox = await context(t);
    const status = await vox.audio.decoders();
    assert.equal(status.external.available, true);
    assert.equal(status.formats.mp3, "external");
    for (const [name, args] of [["a.mp3", ["-c:a", "libmp3lame", "-b:a", "128k"]], ["a.flac", []], ["a.ogg", ["-c:a", "libopus"]],
      ["a.m4a", ["-c:a", "aac"]]]) {
      execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-i", source, ...args, join(root, name)]);
      const path = join(root, name);
      const info = await vox.audio.inspect(path);
      assert.equal(info.decoder, "external", name);
      assert(Math.abs(info.durationSeconds - 4) < 0.1, `${name}: ${info.durationSeconds}`);
      const prepared = await vox.audio.prepare(await readFile(path), { requirements: qwenBase });
      assert.equal(prepared.validation.valid, true, `${name}: ${JSON.stringify(prepared.validation.issues)}`);
      const decoded = await vox.audio.decode(prepared.bytes);
      const { frequency } = measure(decoded.channels[0].subarray(2400, -2400), 24000);
      assert(Math.abs(frequency - 440) < 5, `${name}: ${frequency} Hz`);
    }
    // The reported OGG/Opus recording: 48 kHz mono, 2.56 s. Decoded, then refused for Base by duration (not padded).
    const opus = join(root, "short.ogg");
    execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-i", source, "-t", "2.56", "-ar", "48000", "-ac", "1", "-c:a", "libopus", opus]);
    const facts = await vox.audio.inspect(opus);
    assert.deepEqual([facts.format, facts.sampleRate, facts.channels, Math.round(facts.durationSeconds * 100) / 100], ["ogg", 48000, 1, 2.56]);
    const decodedOnly = await vox.audio.prepare(await readFile(opus), {});
    assert.deepEqual([decodedOnly.validation.checked, decodedOnly.validation.valid, decodedOnly.info.sampleRate], ["audio", true, 48000]);
    const forBase = await vox.audio.prepare(await readFile(opus), { requirements: qwenBase, normalize: true });
    assert.deepEqual([forBase.validation.checked, forBase.validation.valid, forBase.info.sampleRate, forBase.validation.issues.map((issue) => issue.code)],
      ["requirements", false, 24000, ["audio.tooShort"]]);
    assert.match(forBase.validation.issues[0].message, /^The reference is 2\.5\d s; the model needs at least 3 s$/);
  } else t.diagnostic("FFmpeg is not installed: external decoding was not exercised");

  const mp3 = ffmpeg ? await readFile(join(root, "a.mp3")) : new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
  for (const audio of [{ ffmpeg: false }, { ffmpeg: join(root, "no-such-ffmpeg") }]) {
    const vox = await context(t, { audio });
    const status = await vox.audio.decoders();
    assert.deepEqual([status.formats.wav, status.formats.mp3, status.external.available], ["native", "unavailable", false]);
    const info = await vox.audio.inspect(mp3);
    assert.deepEqual([info.format, info.decoder], ["mp3", "unavailable"]);
    assert.match(info.problem, /needs FFmpeg/);
    await assert.rejects(vox.audio.decode(mp3), { code: "DEPENDENCY", message: /Decoding MP3 audio needs FFmpeg.*convert the file to WAV/ });
    await assert.rejects(vox.audio.prepare(mp3, { requirements: qwenBase }), { code: "DEPENDENCY" });
    assert.equal((await vox.audio.prepare(await readFile(source), { requirements: qwenBase })).validation.valid, true);
  }
});

test("the decoder is a replaceable strategy", async (t) => {
  const calls = [];
  const fallback = createDefaultAudioDecoder({ ffmpeg: false });
  const vox = await context(t, { behaviors: { audioDecoder: {
    status: async () => ({ formats: { wav: "native", mp3: "external" }, external: { name: "Our decoder", available: true } }),
    inspect: async (input) => { calls.push("inspect"); return fallback.inspect(input); },
    decode: async (input) => { calls.push("decode"); return fallback.decode({ bytes: tone({ seconds: 3.5, sampleRate: 24000 }) }); },
  } } });
  assert.equal((await vox.audio.decoders()).external.name, "Our decoder");
  const prepared = await vox.audio.prepare(new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0]), { requirements: qwenBase });
  assert.equal(prepared.info.durationSeconds, 3.5);
  assert.deepEqual(calls, ["decode"]);
  await assert.rejects(createVoxSpindle({ behaviors: { audioDecoder: { decode() {} } } }), { code: "VALIDATION" });
});

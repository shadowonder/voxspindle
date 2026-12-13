import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const cli = resolve(dirname(require.resolve("electrobun/package.json")), "bin/electrobun.cjs");
const [command, ...args] = process.argv.slice(2);
if (!["prepare", "build", "dev", "smoke"].includes(command)) {
  throw new Error("Expected prepare, build, dev or smoke");
}

const smoke = command === "smoke";
// Without VOXSPINDLE_STUDIO_SMOKE_TTS / _LLM the smoke uses a local fake of the OpenAI-style speech and chat
// servers, so it needs no model. Set them (for example http://localhost:8000/v1 and http://localhost:11434/v1)
// for a live end-to-end run.
let fake;
const model = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";
const base = "Qwen/Qwen3-TTS-12Hz-1.7B-Base";
if (smoke && (!process.env.VOXSPINDLE_STUDIO_SMOKE_TTS || !process.env.VOXSPINDLE_STUDIO_SMOKE_LLM)) {
  const { startFakeSpeechServer } = await import("../../library/tests/fixtures/fake-speech-server.mjs");
  fake = await startFakeSpeechServer({ models: [model, base] });
  // M6: the built-in Director prompts are answered like a model would (scripted); a text that contains “（慢）” is
  // answered slowly so Speech Studio's cancel can be exercised. Other prompts keep their M3 answers.
  const { scriptedDirector, promptKind } = await import("../../library/tests/fixtures/fake-director.mjs");
  const director = scriptedDirector({ speakers: [[/饿了/, "小姑娘"], [/马上就到/, "约翰"]],
    characters: { 小姑娘: { name: "小姑娘", description: "约翰的妹妹", attributes: { gender: "female" } },
      约翰: { name: "约翰", aliases: ["哥"], attributes: { gender: "male" } } },
    directions: [[/饿了/, { emotion: "weak", intensity: "low", pace: "slow", instruction: "虚弱、小声地说。" }]] });
  // 057: a Preset whose instructions contain “（慢）” is answered after 3 s, so a Casting Preview can be left pending.
  fake.state.speechDelay = (input) => String(input.instructions ?? "").includes("（慢）") ? 3_000 : 0;
  fake.state.chat = async (request) => {
    const prompt = request.messages.at(-1).content;
    if (prompt.includes("（慢）")) await new Promise((resolve) => setTimeout(resolve, 5_000));
    if (promptKind(prompt) !== "other") return director(request);
    return request.response_format
      ? JSON.stringify({ characters: [{ name: "约翰", gender: "male", age: "young" }, { name: "小姑娘", gender: "female", age: "child" }] })
      : "pong";
  };
}
// M4 extension: an official MLX Audio server for provider detection and remote voice discovery in AI Services (read-only;
// the smoke generates no speech through it). A fake unless VOXSPINDLE_STUDIO_SMOKE_MLX_AUDIO names a running server.
let fakeMlx;
if (smoke && !process.env.VOXSPINDLE_STUDIO_SMOKE_MLX_AUDIO) {
  const { startMlxAudio } = await import("../../library/tests/fixtures/provider-servers.mjs");
  fakeMlx = await startMlxAudio();
}
const mlxAudio = process.env.VOXSPINDLE_STUDIO_SMOKE_MLX_AUDIO || fakeMlx?.endpoint;
// A secret typed into the GUI during the smoke. After the run, no output file or log may contain it.
const smokeSecret = `sk-smoke-${randomBytes(12).toString("hex")}`;
const smokeFolder = smoke ? process.env.VOXSPINDLE_STUDIO_SMOKE_DIR || await mkdtemp(join(tmpdir(), "vox-studio-smoke-")) : "";
const tts = process.env.VOXSPINDLE_STUDIO_SMOKE_TTS || fake?.endpoint;
const llm = process.env.VOXSPINDLE_STUDIO_SMOKE_LLM || fake?.endpoint;
if (smoke) {
  // An M2 (schema version 1) JSON configuration, as M2 Studio saved it, to prove M2 projects stay usable.
  await writeFile(join(smokeFolder, "m2-legacy.vox"), `${JSON.stringify({ format: "voxspindle.configuration", version: 1,
    metadata: { name: "M2 legacy voices", description: "Saved by VoxSpindle M2" },
    services: [{ id: "local-tts", name: "Local Qwen3-TTS", kind: "tts", implementation: "openai-speech", endpoint: tts, model,
      authentication: { mode: "none" }, timeoutMs: 900000, parameters: { maxInputCharacters: 1000 } }],
    presets: [{ id: "gentle-female", name: "Gentle Female", description: "", serviceId: "local-tts", voice: "Vivian",
      attributes: { gender: "female", personality: "gentle" }, prompt: "用平静、温柔、安慰他人的语气说话。", parameters: { language: "Chinese" } }],
  }, null, 2)}\n`);
}
const live = Boolean(process.env.VOXSPINDLE_STUDIO_SMOKE_TTS || process.env.VOXSPINDLE_STUDIO_SMOKE_LLM);
// The Voice Lab's reference recording. Live: the CustomVoice model reads a fixed sentence (so the transcript is exactly that
// sentence), converted to 44.1 kHz stereo MP3 when FFmpeg exists. Fake: a 48 kHz stereo tone. Never a personal recording.
let reference = "";
// M4 follow-up: a 2.56 s 48 kHz mono recording (OGG/Opus with FFmpeg, else WAV), cut from the same source: too short for Base.
let shortReference = "";
const referenceText = "今天的天气很好，我们一起去公园散步吧。路边的花都开了，空气里有淡淡的香味。";
if (smoke) {
  const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find((path) => existsSync(path));
  if (process.env.VOXSPINDLE_STUDIO_SMOKE_TTS) {
    const response = await fetch(`${tts}/audio/speech`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: referenceText, voice: "Serena", language: "Chinese", response_format: "wav" }) });
    if (!response.ok) throw new Error(`Could not synthesize the smoke reference: HTTP ${response.status}`);
    await writeFile(join(smokeFolder, "reference-source.wav"), Buffer.from(await response.arrayBuffer()));
  } else {
    const { tone } = await import("../../library/tests/fixtures/audio.mjs");
    await writeFile(join(smokeFolder, "reference-source.wav"), tone({ seconds: 6, sampleRate: 48000, channels: 2, frequency: 220 }));
  }
  reference = "reference-source.wav";
  if (ffmpeg) {
    execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-i", join(smokeFolder, reference), "-ar", "44100", "-ac", "2", "-c:a", "libmp3lame",
      "-b:a", "160k", join(smokeFolder, "reference-source.mp3")]);
    reference = "reference-source.mp3";
    execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-i", join(smokeFolder, "reference-source.wav"), "-t", "2.56", "-ar", "48000", "-ac", "1",
      "-c:a", "libopus", join(smokeFolder, "short-reference.ogg")]);
    shortReference = "short-reference.ogg";
  } else {
    const { tone } = await import("../../library/tests/fixtures/audio.mjs");
    await writeFile(join(smokeFolder, "short-reference.wav"), tone({ seconds: 2.56, sampleRate: 48000, channels: 1, frequency: 220 }));
    shortReference = "short-reference.wav";
  }
}
const smokeTimeout = Number(process.env.VOXSPINDLE_STUDIO_SMOKE_TIMEOUT_MS) || (live ? 60 * 60_000 : 180_000);
const child = spawn(process.execPath, [cli, ...(smoke ? ["run", "--env=dev"] : [command, ...args])], {
  cwd: directory,
  env: {
    ...process.env,
    HUTCH_HOME: resolve(directory, ".hutch/toolchain"),
    VOXSPINDLE_STUDIO_SMOKE: smoke ? "1" : "0",
    ...(smoke && { VOXSPINDLE_STUDIO_SMOKE_TTS: tts, VOXSPINDLE_STUDIO_SMOKE_LLM: llm, VOXSPINDLE_STUDIO_SMOKE_DIR: smokeFolder,
      VOXSPINDLE_STUDIO_SMOKE_SECRET: smokeSecret, VOXSPINDLE_STUDIO_SMOKE_REFERENCE: reference, VOXSPINDLE_STUDIO_SMOKE_SHORT_REFERENCE: shortReference,
      VOXSPINDLE_STUDIO_SMOKE_REFERENCE_TEXT: referenceText, VOXSPINDLE_STUDIO_SMOKE_MLX_AUDIO: mlxAudio }),
  },
  detached: smoke && process.platform !== "win32",
  stdio: smoke ? ["ignore", "pipe", "inherit"] : "inherit",
});

let output = "";
child.stdout?.setEncoding("utf8");
child.stdout?.on("data", (chunk) => {
  output += chunk;
  process.stdout.write(chunk);
});

function stopSmoke(signal) {
  try {
    if (process.platform === "win32") child.kill(signal);
    else if (child.pid) process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

let timedOut = false;
let forceStop;
const timeout = smoke ? setTimeout(() => {
  timedOut = true;
  stopSmoke("SIGTERM");
  forceStop = setTimeout(() => stopSmoke("SIGKILL"), 2_000);
}, smokeTimeout) : undefined;
const signals = ["SIGINT", "SIGTERM"];
const forward = (signal) => { if (smoke) stopSmoke(signal); else child.kill(signal); };
for (const signal of signals) process.on(signal, forward);

try {
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve([code, signal]));
  });
  if (timedOut || signal || code !== 0 ||
      (smoke && !output.includes("VoxSpindle Studio editor smoke passed"))) {
    process.exitCode = code || 1;
    if (smoke) console.error("Studio smoke did not complete its project, configuration, generation, playback and clean exit checks.");
  } else if (smoke) {
    // The secret entered in the GUI must not appear in any project file, export, index or log.
    const leaks = [];
    async function scan(folder) {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) await scan(path);
        else if ((await readFile(path)).includes(Buffer.from(smokeSecret))) leaks.push(path);
      }
    }
    await scan(smokeFolder);
    if (output.includes(smokeSecret)) leaks.push("Studio output");
    if (leaks.length) {
      process.exitCode = 1;
      console.error(`Studio smoke: the GUI-entered secret leaked into ${leaks.join(", ")}`);
    } else console.log(`Studio smoke: secret scan clean (${smokeFolder})`);
  }
} finally {
  await fake?.close();
  await fakeMlx?.close();
  clearTimeout(timeout);
  clearTimeout(forceStop);
  for (const signal of signals) process.removeListener(signal, forward);
}

// The default audio decoding strategy: WAV natively; other formats through an FFmpeg executable when one exists.
// FFmpeg is optional. Nothing that opens a configuration or generates speech needs it.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { FrameworkError } from "../../contracts/index.js";
import type { AudioDecoderStatus, AudioDecoderStrategy, AudioInfo, OperationContext, PcmAudio } from "../../contracts/index.js";
import { decodeWav, sniffAudio, wavInfo, wavLayout } from "./wav.js";

/** Formats the default decoder hands to FFmpeg. */
export const externalFormats = ["mp3", "flac", "ogg", "m4a", "aac", "aiff", "webm"] as const;
const maxDecodedBytes = 256 * 1024 * 1024;
const decodeTimeoutMs = 120_000;
const labels: Record<string, string> = { mp3: "MP3", flac: "FLAC", ogg: "OGG/Opus", m4a: "M4A/AAC", aac: "AAC", aiff: "AIFF", webm: "WebM", wav: "WAV" };

export interface AudioDecoderOptions {
  /** FFmpeg executable path, or `false` to disable external decoding. Default: search PATH and common locations. */
  ffmpeg?: string | false;
}

interface Tool { path: string; version: string }

async function executable(path: string): Promise<boolean> {
  try { await access(path, constants.X_OK); return true; } catch { return false; }
}

function run(path: string, args: string[], options: { signal?: AbortSignal; limit: number; timeoutMs: number }):
  Promise<{ code: number | null; stdout: Uint8Array; stderr: string; overflow: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(path, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let stderr = "";
    const stop = () => child.kill("SIGKILL");
    const timer = setTimeout(stop, options.timeoutMs);
    options.signal?.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > options.limit) { overflow = true; stop(); return; }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString("utf8"); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      resolve({ code, stdout: new Uint8Array(Buffer.concat(chunks)), stderr, overflow });
    });
  });
}

/** Create the default decoder. FFmpeg is located lazily, once, on first need. */
export function createAudioDecoder(options: AudioDecoderOptions = {}): AudioDecoderStrategy {
  let located: Promise<Tool | { reason: string }> | undefined;
  const locate = () => located ??= (async () => {
    if (options.ffmpeg === false) return { reason: "External decoding is disabled in this Library context" };
    // Windows executables carry the .exe extension; the fixed locations are Unix ones.
    const candidates = options.ffmpeg ? [options.ffmpeg]
      : process.platform === "win32"
        ? (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((folder) => join(folder, "ffmpeg.exe"))
        : [...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map((folder) => join(folder, "ffmpeg")),
          "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];
    for (const path of candidates) {
      if (!(await executable(path))) continue;
      try {
        const result = await run(path, ["-hide_banner", "-version"], { limit: 1 << 20, timeoutMs: 10_000 });
        if (result.code === 0) {
          const version = /ffmpeg version (\S+)/.exec(new TextDecoder().decode(result.stdout))?.[1] ?? "unknown";
          return { path, version };
        }
      } catch { /* not runnable; try the next one */ }
    }
    return { reason: options.ffmpeg ? `FFmpeg was not found at ${options.ffmpeg}` : "FFmpeg was not found on this computer" };
  })();

  async function status(): Promise<AudioDecoderStatus> {
    const tool = await locate();
    const available = "path" in tool;
    return {
      formats: { wav: "native", ...Object.fromEntries(externalFormats.map((format) => [format, available ? "external" : "unavailable"])) },
      external: { name: "FFmpeg", available, ...("path" in tool ? { version: tool.version } : { reason: tool.reason }) },
    };
  }

  function missing(operation: string, format: string, reason: string) {
    return new FrameworkError("DEPENDENCY", operation,
      `Decoding ${labels[format] ?? format} audio needs FFmpeg. ${reason}. Install FFmpeg (for example “brew install ffmpeg”), ` +
      "or convert the file to WAV first.");
  }

  async function external(operation: string, bytes: Uint8Array, format: string, ctx?: OperationContext):
    Promise<{ audio: PcmAudio; info: AudioInfo }> {
    const tool = await locate();
    if (!("path" in tool)) throw missing(operation, format, tool.reason);
    if (ctx?.signal?.aborted) throw new FrameworkError("CANCELLED", operation, "Decoding cancelled");
    const folder = await mkdtemp(join(tmpdir(), "voxspindle-audio-"));
    try {
      const input = join(folder, `input.${format}`);
      await writeFile(input, bytes, { mode: 0o600 });
      const result = await run(tool.path, ["-nostdin", "-hide_banner", "-loglevel", "info", "-i", input, "-vn", "-map", "0:a:0",
        "-c:a", "pcm_f32le", "-f", "wav", "pipe:1"], { ...(ctx?.signal && { signal: ctx.signal }), limit: maxDecodedBytes,
        timeoutMs: decodeTimeoutMs });
      if (ctx?.signal?.aborted) throw new FrameworkError("CANCELLED", operation, "Decoding cancelled");
      if (result.overflow) throw new FrameworkError("VALIDATION", operation, "The decoded audio is too long to process");
      const layout = wavLayout(result.stdout);
      if (result.code !== 0 || !layout || !layout.supported || layout.frames === 0) {
        const detail = result.stderr.split("\n").map((line) => line.trim()).filter((line) => line && !/^(Input|Output|Stream|Duration|Metadata|  )/.test(line))
          .slice(-2).join(" ").replace(/\/\S+\//g, "");
        throw new FrameworkError("VALIDATION", operation, `FFmpeg could not decode this ${labels[format] ?? format} file${detail ? `: ${detail.slice(0, 300)}` : ""}`);
      }
      const audio = decodeWav(operation, result.stdout, layout);
      const codec = /Audio: ([A-Za-z0-9_]+)/.exec(result.stderr)?.[1];
      const frames = audio.channels[0]!.length;
      return { audio, info: { format, bytes: bytes.length, ...(codec && { codec }), sampleRate: audio.sampleRate,
        channels: audio.channels.length, frames, durationSeconds: Math.round((frames / audio.sampleRate) * 1000) / 1000,
        decoder: "external" } };
    } catch (cause) {
      if (cause instanceof FrameworkError) throw cause;
      throw new FrameworkError("DEPENDENCY", operation, "FFmpeg could not be run", { cause });
    } finally { await rm(folder, { recursive: true, force: true }).catch(() => {}); }
  }

  const strategy: AudioDecoderStrategy = {
    status,
    async inspect({ bytes }, ctx) {
      const format = sniffAudio(bytes);
      if (format === "wav") {
        const layout = wavLayout(bytes);
        if (!layout) return { format, bytes: bytes.length, decoder: "unavailable", problem: "The WAV file is damaged or has no audio data" };
        if (layout.supported) return wavInfo(bytes, layout);
      }
      if (format === "unknown") return { format, bytes: bytes.length, decoder: "unavailable", problem: "Not a recognized audio file" };
      const tool = await locate();
      if (!("path" in tool)) {
        return { format, bytes: bytes.length, decoder: "unavailable", problem: missing("audio.inspect", format, tool.reason).message };
      }
      try { return (await external("audio.inspect", bytes, format, ctx)).info; } catch (cause) {
        if (cause instanceof FrameworkError && (cause.code === "CANCELLED")) throw cause;
        return { format, bytes: bytes.length, decoder: "unavailable", problem: cause instanceof Error ? cause.message : "Cannot decode" };
      }
    },
    async decode({ bytes }, ctx) {
      const operation = "audio.decode";
      const format = sniffAudio(bytes);
      if (format === "unknown") throw new FrameworkError("VALIDATION", operation, "This is not a recognized audio file");
      if (format === "wav") {
        const layout = wavLayout(bytes);
        if (!layout) throw new FrameworkError("VALIDATION", operation, "The WAV file is damaged or has no audio data");
        if (layout.supported) return { audio: decodeWav(operation, bytes, layout), info: wavInfo(bytes, layout) };
      }
      return external(operation, bytes, format, ctx);
    },
  };
  return Object.freeze(strategy);
}

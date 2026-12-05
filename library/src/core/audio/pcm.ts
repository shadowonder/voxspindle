// Deterministic operations on decoded PCM (planar float in [-1, 1]). No external dependencies.
import { FrameworkError } from "../../contracts/index.js";
import type { AudioTrim, PcmAudio, Waveform } from "../../contracts/index.js";

export const frameCount = (audio: PcmAudio) => audio.channels[0]?.length ?? 0;
export const durationOf = (audio: PcmAudio) => frameCount(audio) / audio.sampleRate;

export function checkPcm(operation: string, audio: unknown): PcmAudio {
  const value = audio as PcmAudio;
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.sampleRate) || value.sampleRate < 1000 ||
      value.sampleRate > 384_000 || !Array.isArray(value.channels) || value.channels.length < 1 || value.channels.length > 32 ||
      value.channels.some((channel) => !(channel instanceof Float32Array) || channel.length !== value.channels[0]!.length)) {
    throw new FrameworkError("VALIDATION", operation, "Expected decoded audio { sampleRate, channels: Float32Array[] } of equal lengths");
  }
  return value;
}

/** Keep [start, end) seconds. Bounds are clamped to the audio; an empty selection is rejected. */
export function trim(operation: string, audio: PcmAudio, range: AudioTrim): PcmAudio {
  const total = frameCount(audio);
  const start = range.start ?? 0;
  const end = range.end ?? total / audio.sampleRate;
  if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end) || start < 0) {
    throw new FrameworkError("VALIDATION", operation, "Trim start and end must be seconds (start ≥ 0)");
  }
  const first = Math.min(total, Math.round(start * audio.sampleRate));
  const last = Math.min(total, Math.round(end * audio.sampleRate));
  if (last <= first) throw new FrameworkError("VALIDATION", operation, "The trim selection is empty: the end must be after the start");
  return { sampleRate: audio.sampleRate, channels: audio.channels.map((channel) => channel.slice(first, last)) };
}

/** Convert to mono (average of all channels) or stereo (mono duplicated; more channels mixed down first). */
export function mixdown(audio: PcmAudio, channels: 1 | 2): PcmAudio {
  if (audio.channels.length === channels) return audio;
  const frames = frameCount(audio);
  const mono = new Float32Array(frames);
  const count = audio.channels.length;
  for (const channel of audio.channels) for (let index = 0; index < frames; index++) mono[index]! += channel[index]! / count;
  return { sampleRate: audio.sampleRate, channels: channels === 1 ? [mono] : [mono, mono.slice()] };
}

const gcd = (a: number, b: number): number => b === 0 ? a : gcd(b, a % b);

/**
 * Band-limited resampling with a Blackman-windowed sinc (16 zero crossings each side, cutoff just below the lower
 * Nyquist frequency). Uses exact polyphase kernels for rational rate ratios.
 */
export function resample(audio: PcmAudio, target: number): PcmAudio {
  const source = audio.sampleRate;
  if (source === target) return audio;
  const divisor = gcd(source, target);
  const up = target / divisor;    // output samples per period
  const down = source / divisor;  // input samples per period
  const cutoff = Math.min(1, target / source) * 0.96;
  const zeros = 16;
  const half = Math.ceil(zeros / cutoff);
  const taps = 2 * half;
  const kernel = (distance: number) => {
    if (Math.abs(distance) >= half) return 0;
    const x = distance * cutoff;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const position = (distance + half) / (2 * half);
    const window = 0.42 - 0.5 * Math.cos(2 * Math.PI * position) + 0.08 * Math.cos(4 * Math.PI * position);
    return cutoff * sinc * window;
  };
  // kernels[phase][k] weights input sample (base - half + 1 + k) for output position base + phase / up.
  const cache = new Map<number, Float32Array>();
  const weights = (phase: number) => {
    let found = cache.get(phase);
    if (!found) {
      found = new Float32Array(taps);
      const fraction = phase / up;
      for (let k = 0; k < taps; k++) found[k] = kernel(fraction - (k - half + 1));
      if (up <= 4096) cache.set(phase, found);
    }
    return found;
  };
  const frames = frameCount(audio);
  const outFrames = Math.floor((frames * up) / down);
  const channels = audio.channels.map((input) => {
    const output = new Float32Array(outFrames);
    for (let n = 0; n < outFrames; n++) {
      const position = n * down;
      const base = Math.floor(position / up);
      const w = weights(position - base * up);
      let sum = 0;
      const first = base - half + 1;
      for (let k = 0; k < taps; k++) {
        const index = first + k;
        if (index >= 0 && index < frames) sum += input[index]! * w[k]!;
      }
      output[n] = sum;
    }
    return output;
  });
  return { sampleRate: target, channels };
}

export function peakOf(audio: PcmAudio): number {
  let peak = 0;
  for (const channel of audio.channels) for (const sample of channel) peak = Math.max(peak, Math.abs(sample));
  return peak;
}

/** Scale so the loudest sample reaches `peakDb` dBFS. Silent audio is returned unchanged. Gain is capped at +40 dB. */
export function normalize(audio: PcmAudio, peakDb = -1): PcmAudio {
  const peak = peakOf(audio);
  if (peak < 1e-6) return audio;
  const gain = Math.min(100, 10 ** (peakDb / 20) / peak);
  return { sampleRate: audio.sampleRate, channels: audio.channels.map((channel) => channel.map((sample) => sample * gain)) };
}

/** Min/max envelope of the mixed-down signal in `points` buckets, for drawing. */
export function waveform(audio: PcmAudio, points: number): Waveform {
  const frames = frameCount(audio);
  const count = Math.max(1, Math.min(points, frames || 1));
  const min = new Array<number>(count).fill(0);
  const max = new Array<number>(count).fill(0);
  const channels = audio.channels.length;
  for (let bucket = 0; bucket < count; bucket++) {
    const start = Math.floor((bucket * frames) / count);
    const end = Math.max(start + 1, Math.floor(((bucket + 1) * frames) / count));
    let low = Infinity;
    let high = -Infinity;
    for (let index = start; index < end && index < frames; index++) {
      let sample = 0;
      for (const channel of audio.channels) sample += channel[index]!;
      sample /= channels;
      if (sample < low) low = sample;
      if (sample > high) high = sample;
    }
    min[bucket] = Number.isFinite(low) ? Math.round(low * 10_000) / 10_000 : 0;
    max[bucket] = Number.isFinite(high) ? Math.round(high * 10_000) / 10_000 : 0;
  }
  return { durationSeconds: Math.round((frames / audio.sampleRate) * 1000) / 1000, sampleRate: audio.sampleRate, min, max };
}

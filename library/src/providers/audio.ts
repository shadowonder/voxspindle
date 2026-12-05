import type { AudioFacts } from "../contracts/index.js";

export const mimeTypes: Record<string, string> = {
  wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac", opus: "audio/ogg", aac: "audio/aac",
};

const ascii = (bytes: Uint8Array, start: number, text: string) =>
  [...text].every((char, index) => bytes[start + index] === char.charCodeAt(0));

/** Identify an audio container from its leading bytes. Undefined means not a recognized audio file. */
export function detectFormat(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 12 && ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WAVE")) return "wav";
  if (bytes.length >= 4 && ascii(bytes, 0, "fLaC")) return "flac";
  if (bytes.length >= 4 && ascii(bytes, 0, "OggS")) return "opus";
  if (bytes.length >= 3 && ascii(bytes, 0, "ID3")) return "mp3";
  if (bytes.length >= 2 && bytes[0] === 0xff) {
    const second = bytes[1]!;
    if ((second & 0xf6) === 0xf0) return "aac"; // ADTS sync word, layer 0
    if ((second & 0xe0) === 0xe0) return "mp3"; // MPEG audio frame sync
  }
  return undefined;
}

/** Parse a PCM WAV header. Undefined when the RIFF structure is not a playable PCM WAV. */
export function wavFacts(bytes: Uint8Array): AudioFacts | undefined {
  if (detectFormat(bytes) !== "wav") return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let format: { channels: number; sampleRate: number; byteRate: number; bitsPerSample: number } | undefined;
  while (offset + 8 <= bytes.length) {
    const id = String.fromCharCode(...bytes.subarray(offset, offset + 4));
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt " && size >= 16 && body + 16 <= bytes.length) {
      format = {
        channels: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true),
        byteRate: view.getUint32(body + 8, true), bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      if (!format || !format.channels || !format.sampleRate || !format.byteRate) return undefined;
      // Streaming writers may leave a placeholder size; count what actually arrived.
      const available = Math.min(size, bytes.length - body);
      if (available <= 0) return undefined;
      return {
        sampleRate: format.sampleRate, channels: format.channels, bitsPerSample: format.bitsPerSample,
        durationSeconds: Math.round((available / format.byteRate) * 1000) / 1000,
      };
    }
    offset = body + size + (size % 2);
  }
  return undefined;
}

/** Wrap headerless little-endian 16-bit PCM in a WAV container (no resampling or other change). */
export function pcm16Wav(pcm: Uint8Array, sampleRate: number, channels = 1): Uint8Array {
  const data = pcm.length - (pcm.length % (2 * channels));
  const bytes = new Uint8Array(44 + data);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => { for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i); };
  text(0, "RIFF"); view.setUint32(4, 36 + data, true); text(8, "WAVE");
  text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, data, true);
  bytes.set(pcm.subarray(0, data), 44);
  return bytes;
}

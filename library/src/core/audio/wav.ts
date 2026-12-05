// Native WAV reading and writing. Reads PCM (8-bit unsigned, 16/24/32-bit signed), IEEE float (32/64-bit) and
// WAVE_FORMAT_EXTENSIBLE carrying either. Writes PCM16. Other WAV codecs (ADPCM, µ-law …) need the external decoder.
import { FrameworkError } from "../../contracts/index.js";
import type { AudioInfo, PcmAudio } from "../../contracts/index.js";

const ascii = (bytes: Uint8Array, start: number, text: string) =>
  [...text].every((char, index) => bytes[start + index] === char.charCodeAt(0));

/** Identify an audio container from its leading bytes. */
export function sniffAudio(bytes: Uint8Array): string {
  if (bytes.length >= 12 && ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WAVE")) return "wav";
  if (bytes.length >= 12 && ascii(bytes, 0, "FORM") && (ascii(bytes, 8, "AIFF") || ascii(bytes, 8, "AIFC"))) return "aiff";
  if (bytes.length >= 4 && ascii(bytes, 0, "fLaC")) return "flac";
  if (bytes.length >= 4 && ascii(bytes, 0, "OggS")) return "ogg";
  if (bytes.length >= 12 && ascii(bytes, 4, "ftyp")) return "m4a";
  if (bytes.length >= 3 && ascii(bytes, 0, "ID3")) return "mp3";
  if (bytes.length >= 4 && ascii(bytes, 0, "\x1aE\xdf\xa3")) return "webm";
  if (bytes.length >= 2 && bytes[0] === 0xff) {
    const second = bytes[1]!;
    if ((second & 0xf6) === 0xf0) return "aac"; // ADTS sync word, layer 0
    if ((second & 0xe0) === 0xe0) return "mp3"; // MPEG audio frame sync
  }
  return "unknown";
}

export interface WavLayout {
  formatCode: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  dataBytes: number;
  frames: number;
  /** Natively decodable (PCM or float with a supported width). */
  supported: boolean;
}

/** Parse the RIFF structure. Undefined when it is not a WAV file with a format and data chunk. */
export function wavLayout(bytes: Uint8Array): WavLayout | undefined {
  if (bytes.length < 12 || !ascii(bytes, 0, "RIFF") || !ascii(bytes, 8, "WAVE")) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let format: Omit<WavLayout, "dataOffset" | "dataBytes" | "frames" | "supported"> | undefined;
  while (offset + 8 <= bytes.length) {
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (ascii(bytes, offset, "fmt ") && size >= 16 && body + 16 <= bytes.length) {
      let formatCode = view.getUint16(body, true);
      if (formatCode === 0xfffe && size >= 40 && body + 26 <= bytes.length) formatCode = view.getUint16(body + 24, true);
      format = { formatCode, channels: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true),
        blockAlign: view.getUint16(body + 12, true), bitsPerSample: view.getUint16(body + 14, true) };
    } else if (ascii(bytes, offset, "data")) {
      if (!format || !format.channels || !format.sampleRate || !format.blockAlign) return undefined;
      // Streaming writers leave a placeholder size (0 or 0xFFFFFFFF): count what actually arrived.
      const available = bytes.length - body;
      const declared = size === 0 || size === 0xffffffff ? available : Math.min(size, available);
      const frames = Math.floor(declared / format.blockAlign);
      const { formatCode, bitsPerSample, channels, blockAlign } = format;
      const width = bitsPerSample / 8;
      const supported = blockAlign === channels * width && ((formatCode === 1 && [8, 16, 24, 32].includes(bitsPerSample)) ||
        (formatCode === 3 && (bitsPerSample === 32 || bitsPerSample === 64)));
      return { ...format, dataOffset: body, dataBytes: frames * blockAlign, frames, supported };
    }
    if (size > bytes.length) return undefined;
    offset = body + size + (size % 2);
  }
  return undefined;
}

const codecName = (layout: WavLayout) => layout.formatCode === 3 ? `pcm_f${layout.bitsPerSample}le`
  : layout.formatCode === 1 ? (layout.bitsPerSample === 8 ? "pcm_u8" : `pcm_s${layout.bitsPerSample}le`) : `wav_format_${layout.formatCode}`;

export function wavInfo(bytes: Uint8Array, layout: WavLayout): AudioInfo {
  return {
    format: "wav", bytes: bytes.length, codec: codecName(layout), sampleRate: layout.sampleRate, channels: layout.channels,
    bitsPerSample: layout.bitsPerSample, sampleFormat: layout.formatCode === 3 ? "float" : "int", frames: layout.frames,
    durationSeconds: Math.round((layout.frames / layout.sampleRate) * 1000) / 1000,
    decoder: layout.supported ? "native" : "unavailable",
    ...(!layout.supported && { problem: `${codecName(layout)} WAV audio needs an external decoder` }),
  };
}

/** Decode a natively supported WAV into planar float samples. */
export function decodeWav(operation: string, bytes: Uint8Array, layout: WavLayout): PcmAudio {
  if (!layout.supported) throw new FrameworkError("VALIDATION", operation, `${codecName(layout)} WAV audio cannot be decoded natively`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { channels: count, frames, blockAlign, bitsPerSample, formatCode, dataOffset } = layout;
  const channels = Array.from({ length: count }, () => new Float32Array(frames));
  const width = bitsPerSample / 8;
  for (let frame = 0; frame < frames; frame++) {
    const base = dataOffset + frame * blockAlign;
    for (let channel = 0; channel < count; channel++) {
      const at = base + channel * width;
      let value: number;
      if (formatCode === 3) value = bitsPerSample === 32 ? view.getFloat32(at, true) : view.getFloat64(at, true);
      else if (bitsPerSample === 8) value = (view.getUint8(at) - 128) / 128;
      else if (bitsPerSample === 16) value = view.getInt16(at, true) / 32768;
      else if (bitsPerSample === 24) {
        const raw = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getInt8(at + 2) << 16);
        value = raw / 8388608;
      } else value = view.getInt32(at, true) / 2147483648;
      channels[channel]![frame] = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
    }
  }
  return { sampleRate: layout.sampleRate, channels };
}

/** Encode planar float samples as a canonical PCM16 WAV file. */
export function encodeWav16(audio: PcmAudio): Uint8Array {
  const count = audio.channels.length;
  const frames = audio.channels[0]?.length ?? 0;
  const dataBytes = frames * count * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => { for (let index = 0; index < value.length; index++) bytes[at + index] = value.charCodeAt(index); };
  text(0, "RIFF"); view.setUint32(4, 36 + dataBytes, true); text(8, "WAVE");
  text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, count, true);
  view.setUint32(24, audio.sampleRate, true); view.setUint32(28, audio.sampleRate * count * 2, true);
  view.setUint16(32, count * 2, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, dataBytes, true);
  let offset = 44;
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < count; channel++) {
      const sample = Math.max(-1, Math.min(1, audio.channels[channel]![frame]!));
      view.setInt16(offset, Math.round(sample < 0 ? sample * 32768 : sample * 32767), true);
      offset += 2;
    }
  }
  return bytes;
}

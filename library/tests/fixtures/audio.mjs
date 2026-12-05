/**
 * Synthetic WAV files for tests: a sine tone (plus optional silence) at any rate, channel count and sample format.
 * `bits` 8/16/24/32 give integer PCM; `float: true` gives IEEE float (32 or 64 bits); `extensible` wraps the format.
 */
export function tone({ seconds = 1, sampleRate = 24000, channels = 1, bits = 16, float = false, extensible = false,
  frequency = 440, amplitude = 0.5, silence = false } = {}) {
  const frames = Math.round(seconds * sampleRate);
  const width = bits / 8;
  const fmtSize = extensible ? 40 : 16;
  const dataSize = frames * channels * width;
  const bytes = Buffer.alloc(12 + 8 + fmtSize + 8 + dataSize);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVE", 8);
  bytes.write("fmt ", 12); bytes.writeUInt32LE(fmtSize, 16);
  const code = float ? 3 : 1;
  bytes.writeUInt16LE(extensible ? 0xfffe : code, 20); bytes.writeUInt16LE(channels, 22); bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * channels * width, 28); bytes.writeUInt16LE(channels * width, 32); bytes.writeUInt16LE(bits, 34);
  if (extensible) {
    bytes.writeUInt16LE(22, 36); bytes.writeUInt16LE(bits, 38); bytes.writeUInt32LE(channels === 1 ? 4 : 3, 40);
    bytes.writeUInt16LE(code, 44); Buffer.from("000000001000800000aa00389b71", "hex").copy(bytes, 46);
  }
  const data = 20 + fmtSize;
  bytes.write("data", data); bytes.writeUInt32LE(dataSize, data + 4);
  let offset = data + 8;
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      // Channels differ in phase so mixdown is observable.
      const value = silence ? 0 : amplitude * Math.sin((2 * Math.PI * frequency * frame) / sampleRate + channel * 0.5);
      if (float && bits === 32) bytes.writeFloatLE(value, offset);
      else if (float) bytes.writeDoubleLE(value, offset);
      else if (bits === 8) bytes.writeUInt8(Math.round(value * 127 + 128), offset);
      else if (bits === 16) bytes.writeInt16LE(Math.round(value * 32767), offset);
      else if (bits === 24) bytes.writeIntLE(Math.round(value * 8388607), offset, 3);
      else bytes.writeInt32LE(Math.round(value * 2147483647), offset);
      offset += width;
    }
  }
  return new Uint8Array(bytes);
}

/** The reference audio the local Qwen3-TTS server accepts: 24 kHz mono PCM16. */
export const referenceWav = (seconds = 4) => tone({ seconds, sampleRate: 24000, channels: 1, bits: 16, frequency: 220 });

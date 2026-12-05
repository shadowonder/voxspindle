import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

/** Independent reader of the documented `.vox` container layout (versions 1 and 2), used to check what is on disk. */
export function parseContainer(bytes) {
  const buffer = Buffer.from(bytes);
  const signature = buffer.subarray(0, 8).toString("latin1");
  const headerSize = buffer.readUInt32BE(16);
  const payloadSize = buffer.readUInt32BE(20);
  const sectionSize = buffer.readUInt32BE(24);
  const assetSize = buffer.readUInt32BE(28);
  const body = buffer.subarray(0, buffer.length - 32);
  const sectionStart = 32 + headerSize + payloadSize;
  const assetStart = sectionStart + sectionSize;
  return {
    signature,
    containerVersion: buffer.readUInt16BE(8),
    flags: buffer.readUInt16BE(10),
    schemaVersion: buffer.readUInt32BE(12),
    header: JSON.parse(buffer.subarray(32, 32 + headerSize).toString("utf8")),
    payload: JSON.parse(buffer.subarray(32 + headerSize, sectionStart).toString("utf8")),
    section: buffer.subarray(sectionStart, assetStart),
    sectionStart,
    assets: buffer.subarray(assetStart, assetStart + assetSize),
    assetStart,
    digestValid: createHash("sha256").update(body).digest().equals(buffer.subarray(buffer.length - 32)),
  };
}

/** Recompute the SHA-256 trailer after a deliberate edit (tests of failures beyond simple damage). */
export function resealDigest(bytes) {
  const buffer = Buffer.from(bytes);
  createHash("sha256").update(buffer.subarray(0, buffer.length - 32)).digest().copy(buffer, buffer.length - 32);
  return buffer;
}

export async function readContainer(path) { return parseContainer(await readFile(path)); }

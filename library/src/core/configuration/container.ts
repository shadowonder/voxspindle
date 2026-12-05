// The `.vox` configuration container (version 2; version 1 is read).
//
//   offset    size  field
//   0         8     signature 89 56 4F 58 0D 0A 1A 0A  ("\x89VOX\r\n\x1a\n": detects text-mode damage)
//   8         2     container version (uint16 BE) = 2
//   10        2     flags (bit 0: protected credential section present; bit 1: asset section present)
//   12        4     configuration schema version (uint32 BE)
//   16        4     header length H (JSON, UTF-8)
//   20        4     payload length P (configuration JSON, UTF-8, readable without a password)
//   24        4     credential section length S (0 when absent)
//   28        4     asset section length A (0 when absent; reserved = 0 in version 1)
//   32        H     header: { format, credentials?, assets?: [{ sha256, offset, length }] }
//   32+H      P     payload
//   32+H+P    S     credential section: 12-byte IV, 16-byte GCM tag, ciphertext
//   ..+S      A     asset section: asset contents, each stored once per SHA-256, at the offsets the header lists
//   end-32    32    SHA-256 over every preceding byte (integrity against damage, not authentication)
//
// Credentials are encrypted with AES-256-GCM using a key derived from the user's password with scrypt. The GCM
// additional data is every byte before the credential section, so the secrets are bound to this exact
// configuration, including the asset index and the asset digests in the payload. Binary encoding alone protects
// nothing: the payload and the assets are not encrypted.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { FrameworkError, isRecord } from "../../contracts/index.js";
import { configurationFormat, configurationVersion } from "./document.js";

const signature = Uint8Array.from([0x89, 0x56, 0x4f, 0x58, 0x0d, 0x0a, 0x1a, 0x0a]);
export const containerVersion = 2;
/** Largest container the Library reads or writes. */
export const maxContainerBytes = 192 * 1024 * 1024;
const maxPayloadBytes = 8 * 1024 * 1024;
const fixedSize = 32;
const trailerSize = 32;
const ivSize = 12;
const tagSize = 16;
const defaultKdf = Object.freeze({ N: 2 ** 17, r: 8, p: 1 });

export interface KeyMaterial { readonly key: Buffer; readonly salt: Buffer; readonly N: number; readonly r: number; readonly p: number }
interface KdfParameters { salt: Buffer; N: number; r: number; p: number }

const damaged = (operation: string, detail: string) =>
  new FrameworkError("VALIDATION", operation, `The project file is damaged or incomplete (${detail})`);

export function checkPassword(operation: string, password: unknown): string {
  if (typeof password !== "string" || [...password].length < 8 || password.length > 1024) {
    throw new FrameworkError("VALIDATION", operation, "The password must be between 8 and 1024 characters");
  }
  return password.normalize("NFC");
}

function scrypt(password: string, { salt, N, r, p }: KdfParameters): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCallback(password, salt, 32, { N, r, p, maxmem: 160 * N * r + 1024 * 1024 },
    (error, key) => error ? reject(error) : resolve(key)));
}

/** Derive a fresh key (new random salt) from a password. */
export async function deriveKey(operation: string, password: unknown): Promise<KeyMaterial> {
  const normalized = checkPassword(operation, password);
  const parameters = { salt: randomBytes(16), ...defaultKdf };
  return Object.freeze({ ...parameters, key: await scrypt(normalized, parameters) });
}

export type Encoding = "container" | "json" | "unknown";
export function sniff(bytes: Uint8Array): Encoding {
  if (bytes.length >= signature.length && signature.every((byte, index) => bytes[index] === byte)) return "container";
  let index = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) index = 3;
  while (index < bytes.length && [0x20, 0x09, 0x0a, 0x0d].includes(bytes[index]!)) index++;
  return bytes[index] === 0x7b ? "json" : "unknown";
}

export function encodeContainer(payload: unknown, secrets: ReadonlyMap<string, string>, key: KeyMaterial | undefined,
  assets: ReadonlyMap<string, Uint8Array> = new Map()): Uint8Array {
  const operation = "configuration.save";
  const protectedSection = secrets.size > 0;
  if (protectedSection && !key) {
    throw new FrameworkError("VALIDATION", operation,
      "This project stores credentials. Set a password to protect them before saving.");
  }
  const encoder = new TextEncoder();
  const index: { sha256: string; offset: number; length: number }[] = [];
  let assetSize = 0;
  for (const [sha256, content] of [...assets].sort(([a], [b]) => a.localeCompare(b))) {
    index.push({ sha256, offset: assetSize, length: content.length });
    assetSize += content.length;
  }
  const header = encoder.encode(JSON.stringify({ format: configurationFormat,
    ...(protectedSection && { credentials: { cipher: "aes-256-gcm",
      kdf: { name: "scrypt", N: key!.N, r: key!.r, p: key!.p, salt: key!.salt.toString("base64") } } }),
    ...(index.length > 0 && { assets: index }) }));
  const body = encoder.encode(JSON.stringify(payload));
  if (body.length > maxPayloadBytes) throw new FrameworkError("VALIDATION", operation, "The configuration is too large to save");
  const iv = protectedSection ? randomBytes(ivSize) : undefined;
  const plaintext = protectedSection ? encoder.encode(JSON.stringify({ credentials: Object.fromEntries(secrets) })) : undefined;
  const sectionSize = protectedSection ? ivSize + tagSize + plaintext!.length : 0;
  const total = fixedSize + header.length + body.length + sectionSize + assetSize + trailerSize;
  if (total > maxContainerBytes) {
    throw new FrameworkError("VALIDATION", operation,
      `The project would be ${Math.ceil(total / 1048576)} MiB; project files are limited to ${maxContainerBytes / 1048576} MiB. Remove unused audio.`);
  }
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  bytes.set(signature, 0);
  view.setUint16(8, containerVersion);
  view.setUint16(10, (protectedSection ? 1 : 0) | (assetSize > 0 ? 2 : 0));
  view.setUint32(12, (payload as { version: number }).version);
  view.setUint32(16, header.length);
  view.setUint32(20, body.length);
  view.setUint32(24, sectionSize);
  view.setUint32(28, assetSize);
  bytes.set(header, fixedSize);
  bytes.set(body, fixedSize + header.length);
  const sectionStart = fixedSize + header.length + body.length;
  if (protectedSection) {
    const cipher = createCipheriv("aes-256-gcm", key!.key, iv!);
    cipher.setAAD(bytes.subarray(0, sectionStart));
    const ciphertext = Buffer.concat([cipher.update(plaintext!), cipher.final()]);
    plaintext!.fill(0);
    bytes.set(iv!, sectionStart);
    bytes.set(cipher.getAuthTag(), sectionStart + ivSize);
    bytes.set(ciphertext, sectionStart + ivSize + tagSize);
  }
  const assetStart = sectionStart + sectionSize;
  for (const entry of index) bytes.set(assets.get(entry.sha256)!, assetStart + entry.offset);
  bytes.set(createHash("sha256").update(bytes.subarray(0, total - trailerSize)).digest(), total - trailerSize);
  return bytes;
}

export interface Sealed { readonly kdf: KdfParameters; readonly aad: Uint8Array; readonly section: Uint8Array }
export interface DecodedContainer {
  containerVersion: number;
  schemaVersion: number;
  payload: unknown;
  sealed?: Sealed;
  /** Asset contents by SHA-256, each verified. */
  assets: Map<string, Uint8Array>;
}

/** Check structure and integrity and parse the payload. Does not need or use a password. */
export function decodeContainer(operation: string, bytes: Uint8Array): DecodedContainer {
  if (sniff(bytes) !== "container") throw new FrameworkError("VALIDATION", operation, "This file is not a VoxSpindle project configuration");
  if (bytes.length < fixedSize + trailerSize) throw damaged(operation, "it is too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(8);
  if (version !== 1 && version !== containerVersion) {
    throw new FrameworkError("VERSION", operation,
      `Project container version ${version} is not supported (this Library reads versions 1 and ${containerVersion}). It was probably written by a newer VoxSpindle.`);
  }
  const expected = createHash("sha256").update(bytes.subarray(0, bytes.length - trailerSize)).digest();
  if (!timingSafeEqual(expected, bytes.subarray(bytes.length - trailerSize))) throw damaged(operation, "its integrity check failed");
  const flags = view.getUint16(10);
  const schemaVersion = view.getUint32(12);
  const headerSize = view.getUint32(16);
  const payloadSize = view.getUint32(20);
  const sectionSize = view.getUint32(24);
  const assetSize = view.getUint32(28);
  if (fixedSize + headerSize + payloadSize + sectionSize + assetSize + trailerSize !== bytes.length || payloadSize > maxPayloadBytes ||
      (version === 1 && assetSize !== 0) || (flags & ~(version === 1 ? 1 : 3)) !== 0 || Boolean(flags & 1) !== sectionSize > 0 ||
      Boolean(flags & 2) !== assetSize > 0 || (sectionSize > 0 && sectionSize <= ivSize + tagSize)) {
    throw damaged(operation, "its section sizes are inconsistent");
  }
  if (schemaVersion < 1 || schemaVersion > configurationVersion) {
    throw new FrameworkError("VERSION", operation,
      `Configuration schema version ${schemaVersion} is not supported (this Library reads up to version ${configurationVersion})`);
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(decoder.decode(bytes.subarray(fixedSize, fixedSize + headerSize)));
    payload = JSON.parse(decoder.decode(bytes.subarray(fixedSize + headerSize, fixedSize + headerSize + payloadSize)));
  } catch { throw damaged(operation, "its header or configuration is not valid JSON"); }
  if (!isRecord(header) || header.format !== configurationFormat) throw damaged(operation, "its header is not recognized");
  if (!isRecord(payload) || payload.version !== schemaVersion) throw damaged(operation, "the configuration and container disagree on the schema version");
  const assets = decodeAssets(operation, header.assets, bytes.subarray(fixedSize + headerSize + payloadSize + sectionSize,
    fixedSize + headerSize + payloadSize + sectionSize + assetSize));
  if (!sectionSize) {
    if (header.credentials !== undefined) throw damaged(operation, "it describes credentials it does not contain");
    return { containerVersion: version, schemaVersion, payload, assets };
  }
  const credentials = header.credentials;
  const kdf = isRecord(credentials) && credentials.cipher === "aes-256-gcm" && isRecord(credentials.kdf) ? credentials.kdf : undefined;
  const { N, r, p, salt } = kdf ?? {};
  const power = typeof N === "number" && Number.isSafeInteger(N) && N >= 2 ** 14 && N <= 2 ** 20 && (N & (N - 1)) === 0;
  if (!kdf || kdf.name !== "scrypt" || !power || typeof r !== "number" || !Number.isSafeInteger(r) || r < 1 || r > 32 ||
      typeof p !== "number" || !Number.isSafeInteger(p) || p < 1 || p > 16 || typeof salt !== "string" ||
      (N as number) * r * p > 2 ** 24) {
    throw damaged(operation, "its credential protection settings are not recognized");
  }
  const sectionStart = fixedSize + headerSize + payloadSize;
  return {
    containerVersion: version, schemaVersion, payload, assets,
    sealed: { kdf: { salt: Buffer.from(salt, "base64"), N: N as number, r, p }, aad: bytes.slice(0, sectionStart),
      section: bytes.slice(sectionStart, sectionStart + sectionSize) },
  };
}

/** Read and verify the asset section against the header's index. Every byte must belong to exactly one asset. */
function decodeAssets(operation: string, index: unknown, section: Uint8Array): Map<string, Uint8Array> {
  const assets = new Map<string, Uint8Array>();
  if (index === undefined) {
    if (section.length) throw damaged(operation, "it has audio data without an index");
    return assets;
  }
  if (!Array.isArray(index) || index.length === 0 || index.length > 256) throw damaged(operation, "its asset index is not recognized");
  let expected = 0;
  for (const entry of index) {
    if (!isRecord(entry) || typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256) ||
        entry.offset !== expected || typeof entry.length !== "number" || !Number.isSafeInteger(entry.length) || entry.length < 1 ||
        expected + entry.length > section.length || assets.has(entry.sha256)) {
      throw damaged(operation, "its asset index is inconsistent");
    }
    const content = section.slice(expected, expected + entry.length);
    if (createHash("sha256").update(content).digest("hex") !== entry.sha256) throw damaged(operation, "an embedded asset failed its integrity check");
    assets.set(entry.sha256, content);
    expected += entry.length;
  }
  if (expected !== section.length) throw damaged(operation, "its asset section has unindexed data");
  return assets;
}

/** Decrypt the credential section. A wrong password and altered ciphertext are indistinguishable by design. */
export async function unseal(operation: string, sealed: Sealed, password: unknown):
  Promise<{ secrets: Map<string, string>; key: KeyMaterial }> {
  if (password === undefined) {
    throw new FrameworkError("LOCKED", operation, "This project stores protected credentials. Enter its password to open it.");
  }
  const key = await scrypt(checkPassword(operation, password), sealed.kdf);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.section.subarray(0, ivSize));
    decipher.setAAD(sealed.aad);
    decipher.setAuthTag(sealed.section.subarray(ivSize, ivSize + tagSize));
    plaintext = Buffer.concat([decipher.update(sealed.section.subarray(ivSize + tagSize)), decipher.final()]);
  } catch {
    throw new FrameworkError("LOCKED", operation, "The password is incorrect, or the protected credentials were altered.");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(plaintext.toString("utf8")); } catch { parsed = undefined; } finally { plaintext.fill(0); }
  const credentials = isRecord(parsed) && isRecord(parsed.credentials) ? parsed.credentials : undefined;
  if (!credentials || Object.values(credentials).some((value) => typeof value !== "string")) {
    throw damaged(operation, "its protected credentials are not recognized");
  }
  return { secrets: new Map(Object.entries(credentials as Record<string, string>)),
    key: Object.freeze({ key, salt: sealed.kdf.salt, N: sealed.kdf.N, r: sealed.kdf.r, p: sealed.kdf.p }) };
}

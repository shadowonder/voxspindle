import { constants } from "node:fs";
import { link, open, rename, stat, unlink, lstat, realpath } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve, isAbsolute } from "node:path";
import { FrameworkError } from "../../contracts/index.js";

const isErrno = (cause: unknown, code: string) => cause instanceof Error && "code" in cause && cause.code === code;

export const digestOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Resolve a caller path. Relative paths resolve against the process working directory. */
export function filePath(operation: string, path: unknown): string {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) {
    throw new FrameworkError("VALIDATION", operation, "Expected a file path");
  }
  return resolve(path);
}

export async function resolvedStorageRoot(root: string): Promise<string> {
  try {
    if (typeof root !== "string" || !isAbsolute(root) || root.includes("\0")) throw new FrameworkError("VALIDATION", "storage", "Expected an absolute owner root");
    const target = resolve(root);
    if (await realpath(target) !== target || !(await lstat(target)).isDirectory()) {
      throw new FrameworkError("VALIDATION", "storage", "Expected a canonical owner directory without symbolic links");
    }
    return target;
  } catch (cause) {
    if (cause instanceof FrameworkError) throw cause;
    throw new FrameworkError("IO", "storage", "Storage operation failed", { cause });
  }
}

/** Read a whole regular file, bounded by `limit` bytes. Undefined when it does not exist. */
export async function readBounded(operation: string, path: string, limit: number): Promise<Uint8Array | undefined> {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); } catch (cause) {
    if (isErrno(cause, "ENOENT")) return undefined;
    throw new FrameworkError("IO", operation, `Cannot read ${basename(path)}`, { cause });
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new FrameworkError("VALIDATION", operation, `${basename(path)} is not a regular file`);
    if (info.size > limit) throw new FrameworkError("VALIDATION", operation, `${basename(path)} is larger than ${limit} bytes`);
    const bytes = new Uint8Array(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new FrameworkError("CONFLICT", operation, `${basename(path)} changed while reading`);
    return bytes.subarray(0, offset);
  } catch (cause) {
    if (cause instanceof FrameworkError) throw cause;
    throw new FrameworkError("IO", operation, `Cannot read ${basename(path)}`, { cause });
  } finally { await file.close(); }
}

/**
 * Atomically replace `path` with `bytes`. `expect` guards against stale writes:
 * `"absent"` requires that no file exists, a digest requires the current file to match it
 * (or to be absent), and `undefined` overwrites unconditionally.
 */
export async function writeAtomic(operation: string, path: string, bytes: Uint8Array,
  expect: "absent" | string | undefined, limit: number): Promise<void> {
  const directory = dirname(path);
  try {
    if (!(await stat(directory)).isDirectory()) throw new Error("not a directory");
  } catch (cause) {
    throw new FrameworkError("IO", operation, `The folder for ${basename(path)} does not exist`, { cause });
  }
  if (expect !== undefined && expect !== "absent") {
    const current = await readBounded(operation, path, limit);
    if (current && digestOf(current) !== expect) {
      throw new FrameworkError("CONFLICT", operation,
        `${basename(path)} changed on disk after it was opened or last saved`);
    }
  }
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  let file;
  try {
    file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
    let offset = 0;
    while (offset < bytes.length) offset += (await file.write(bytes, offset)).bytesWritten;
    await file.sync();
    await file.close();
    file = undefined;
    if (expect === "absent") {
      // link() publishes the complete file atomically and fails instead of replacing an existing one.
      await link(temporary, path);
      await unlink(temporary).catch(() => {});
    } else await rename(temporary, path);
  } catch (cause) {
    await file?.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    if (isErrno(cause, "EEXIST")) throw new FrameworkError("CONFLICT", operation, `${basename(path)} already exists`);
    throw new FrameworkError("IO", operation, `Cannot write ${basename(path)}`, { cause });
  }
}

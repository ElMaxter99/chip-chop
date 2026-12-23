import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const ATTEMPTS = 8;

export async function readIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Writes and flushes to disk, creating the parent folder. */
export async function writeDurable(path: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data, { flush: true });
}

/** Replaces a shared file in one step: whoever reads it meanwhile gets the old or the new text, never half. */
export async function replaceFile(path: string, data: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeDurable(temporary, data);
    for (let attempt = 1; ; attempt++) {
      try {
        return await rename(temporary, path);
      } catch (error) {
        // Windows refuses while someone has the file open; it clears up on its own.
        if (attempt === ATTEMPTS || !["EPERM", "EACCES", "EBUSY"].includes(errorCode(error) ?? "")) throw error;
        await wait(25 * attempt);
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

/** A lock older than this belongs to a process that died: the work under it takes seconds. */
const STALE_LOCK_MS = 2 * 60_000;

/** Runs `work` alone among every process that uses the same `lock` folder. */
export async function withLock<T>(lock: string, work: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lock), { recursive: true });
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      // Windows answers EPERM while another process is deleting the folder.
      if (!["EEXIST", "EPERM"].includes(errorCode(error) ?? "")) throw error;
      const info = await stat(lock).catch(() => undefined);
      if (!info && errorCode(error) === "EPERM" && !(await canWrite(dirname(lock)))) throw error;
      if (info && Date.now() - info.mtimeMs > STALE_LOCK_MS) await rm(lock, { recursive: true, force: true });
      else await wait(20);
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

const canWrite = (dir: string): Promise<boolean> => access(dir, constants.W_OK).then(() => true, () => false);

/**
 * Moves the finished folder `from` to `to`, replacing what is there. Readers see the old folder,
 * nothing, or the new one: never a mix. The old folder waits in `aside` and comes back if the
 * move fails. Callers that must not replace something decide it under `withLock`.
 */
export async function swapDir(from: string, to: string, aside: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  let failure: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    // A file held open on Windows clears up on its own.
    if (attempt) await wait(25 * attempt);
    let moved = false;
    try {
      await rename(to, aside);
      moved = true;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        failure = error;
        continue;
      }
    }
    try {
      await rename(from, to);
    } catch (error) {
      failure = error;
      if (moved) await rename(aside, to);
      if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"].includes(errorCode(error) ?? "")) throw error;
      continue;
    }
    await rm(aside, { recursive: true, force: true });
    return;
  }
  throw failure;
}

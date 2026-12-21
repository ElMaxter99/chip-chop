import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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

/**
 * Moves the finished folder `from` to `to`, replacing what is there. Readers see the old folder,
 * nothing, or the new one: never a mix. The old folder waits in `aside` and comes back if the
 * move fails or if `mayReplace` rejects it (another process may have published meanwhile).
 */
export async function swapDir(from: string, to: string, aside: string, mayReplace: (previous: string) => Promise<boolean> = async () => true): Promise<"swapped" | "kept"> {
  await mkdir(dirname(to), { recursive: true });
  let failure: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    // Another publisher, or a file held open on Windows: both clear up on their own.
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
      if (moved && !(await mayReplace(aside))) {
        await restore(aside, to);
        return "kept";
      }
      await rename(from, to);
    } catch (error) {
      failure = error;
      if (moved) await restore(aside, to);
      if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"].includes(errorCode(error) ?? "")) throw error;
      continue;
    }
    await rm(aside, { recursive: true, force: true });
    return "swapped";
  }
  throw failure;
}

async function restore(aside: string, to: string): Promise<void> {
  try {
    await rename(aside, to);
  } catch (error) {
    // Someone published in the gap: theirs is newer, drop ours.
    if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(errorCode(error) ?? "")) throw error;
    await rm(aside, { recursive: true, force: true });
  }
}

import { constants } from "node:fs";
import { cp, lstat, mkdir, readFile, readlink, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { storageLayout, type CommitSha, type ContentHash } from "../contracts/index.js";
import { abandoned, ownedName, removeDir } from "./git.js";

// cache/builds/<fingerprint16>/<platform>-<arch>/{manifest.json,tree/}
// Only successful builds get here, with one rename at the end. The platform is a subfolder because
// native packages differ and the same .chipchop may be shared (WSL, containers). Builds made without
// isolation go to `<platform>-<arch>-unisolated/`, so they never pass for isolated ones.

interface BuildManifest {
  fingerprint: ContentHash;
  commit: CommitSha;
  createdAt: string;
}

const entryDir = (projectDir: string, fingerprint: ContentHash, isolated: boolean): string =>
  join(storageLayout(projectDir).cache.build(fingerprint), `${process.platform}-${process.arch}${isolated ? "" : "-unisolated"}`);

/** Folder of a finished build of exactly this fingerprint. Read-only: other sessions may be serving it. */
export async function findBuild(projectDir: string, fingerprint: ContentHash, isolated: boolean): Promise<string | undefined> {
  const dir = entryDir(projectDir, fingerprint, isolated);
  try {
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as Partial<BuildManifest>;
    const tree = join(dir, "tree");
    return manifest.fingerprint === fingerprint && (await stat(tree)).isDirectory() ? tree : undefined;
  } catch {
    return undefined;
  }
}

/** Copies everything except the worktree's own .git link. Copy-on-write where the disk supports it. */
export async function copyTree(from: string, to: string, signal: AbortSignal): Promise<void> {
  const gitLink = join(from, ".git");
  await cp(from, to, {
    recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE,
    filter: async (source) => {
      signal.throwIfAborted();
      if (source === gitLink) return false;
      if ((await lstat(source)).isSymbolicLink()) {
        const target = await readlink(source);
        if (isAbsolute(target) && target.replace(/^\\\\\?\\/, "").startsWith(from)) throw new Error(`enlace absoluto a la carpeta de trabajo: ${source}`);
      }
      return true;
    },
  });
}

export async function publishBuild(projectDir: string, fingerprint: ContentHash, build: { commit: CommitSha; worktree: string; isolated: boolean }, signal: AbortSignal): Promise<void> {
  const { commit, worktree, isolated } = build;
  if (await findBuild(projectDir, fingerprint, isolated)) return;
  const dir = entryDir(projectDir, fingerprint, isolated);
  const builds = dirname(dirname(dir));
  const staging = join(builds, ownedName("staging"));
  try {
    await mkdir(staging, { recursive: true });
    await copyTree(worktree, join(staging, "tree"), signal);
    const manifest: BuildManifest = { fingerprint, commit, createdAt: new Date().toISOString() };
    await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    await mkdir(dirname(dir), { recursive: true });
    await rename(staging, dir).catch(async (error: unknown) => {
      // Another session finished the same build first.
      if (!await findBuild(projectDir, fingerprint, isolated)) throw error;
    });
  } finally {
    await removeDir(staging);
  }
}

export async function sweepBuilds(projectDir: string): Promise<void> {
  const builds = join(storageLayout(projectDir).cache.root, "builds");
  for (const dir of await abandoned(builds, "staging")) await removeDir(dir);
}

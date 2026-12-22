import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { STORAGE_LAYOUT_VERSION, contentHash, repoIdFromRootCommit, storageLayout, type CommitSha, type ProjectRevision } from "../contracts/index.js";

/** Variables that would point git at another repository, e.g. when ChipChop runs from a git hook. */
const repositoryVariables = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX",
];

export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  for (const name of repositoryVariables) delete env[name];
  return env;
}

export function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((done, reject) => {
    execFile("git", args, { cwd, env: gitEnv(), encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true, ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
      if (!error) done(stdout);
      else if (signal?.aborted) reject(signal.reason);
      else reject(new Error(stderr.trim() || error.message, { cause: error }));
    });
  });
}

export const isFullSha = (value: string): boolean => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value);

/**
 * Turns the ref a person picked into the immutable part of a ProjectRevision. Framework, adapter
 * and recipe hash come from W1. From here on only `commit` is used; the branch may move.
 */
export async function resolveRevision(projectDir: string, ref: string, log?: (line: string) => void): Promise<Pick<ProjectRevision, "repoId" | "ref" | "commit" | "resolvedAt">> {
  const commit = (await git(projectDir, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
  if ((await git(projectDir, ["rev-parse", "--is-shallow-repository"])).trim() === "true") {
    log?.("El clon es parcial (shallow): el identificador del repositorio puede no coincidir con el de un clon completo.");
  }
  const roots = (await git(projectDir, ["rev-list", "--max-parents=0", commit])).trim().split("\n");
  return { repoId: repoIdFromRootCommit(roots.at(-1)!), ref, commit, resolvedAt: new Date().toISOString() };
}

export interface Repository {
  /** Top folder of the user's checkout. Read-only for W2. */
  root: string;
  /** The .git folder shared by all worktrees. */
  commonDir: string;
}

export async function openRepository(projectDir: string, signal?: AbortSignal): Promise<Repository> {
  const [root, commonDir] = (await git(projectDir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], signal)).trim().split(/\r?\n/);
  return { root: await realpath(root!), commonDir: await realpath(commonDir!) };
}

// ---------- Generated folders under .chipchop/cache ----------

const host = contentHash(hostname()).slice(7, 13);

/** `<prefix>-<host>-<pid>-<random>`: tells which leftovers belong to a process that no longer exists. */
export const ownedName = (prefix: string): string => `${prefix}-${host}-${process.pid}-${randomBytes(4).toString("hex")}`;

function isAbandoned(name: string, prefix: string): boolean {
  const [, owner, pid] = new RegExp(`^${prefix}-([0-9a-f]{6})-(\\d+)-[0-9a-f]{8}$`).exec(name) ?? [];
  if (owner !== host || !pid) return false;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export async function abandoned(dir: string, prefix: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => isAbandoned(name, prefix)).map((name) => join(dir, name));
}

export const removeDir = (dir: string): Promise<void> => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

/**
 * Creates .chipchop/cache with its own .gitignore, so git status of the user's checkout does not
 * change and their versioned .chipchop/.gitignore is not edited.
 */
export async function prepareCacheDir(projectDir: string): Promise<void> {
  const layout = storageLayout(projectDir);
  await mkdir(layout.cache.worktrees, { recursive: true });
  const ignore = join(layout.cache.root, ".gitignore");
  if (!existsSync(ignore)) await writeFile(ignore, "*\n");
  if (!existsSync(layout.layoutFile)) {
    const ignored = await git(projectDir, ["check-ignore", "-q", layout.layoutFile]).then(() => true, () => false);
    if (ignored) await writeFile(layout.layoutFile, JSON.stringify({ storageLayoutVersion: STORAGE_LAYOUT_VERSION }) + "\n");
  }
}

// ---------- Worktrees ----------

/**
 * `git worktree add` and `remove` read the folders of every other worktree and fail when one of
 * them is half created. Sessions run in parallel (base and head), so these steps go one by one.
 */
const registrations = new Map<string, Promise<unknown>>();

function oneByOne<T>(repo: Repository, step: () => Promise<T>): Promise<T> {
  const turn = (registrations.get(repo.commonDir) ?? Promise.resolve()).then(step, step);
  registrations.set(repo.commonDir, turn.catch(() => undefined));
  return turn;
}

/** Another process can still be registering its own worktree at that moment. */
const collidedWithAnother = (error: unknown): boolean => error instanceof Error && /worktrees[\\/].*[\\/](commondir|gitdir|HEAD)\b/.test(error.message);

async function registerWorktree(repo: Repository, args: string[], signal?: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return void await git(repo.root, args, signal);
    } catch (error) {
      if (attempt === 5 || !collidedWithAnother(error)) throw error;
      await setTimeout(100 * attempt, undefined, signal ? { signal } : {});
    }
  }
}

export async function addWorktree(repo: Repository, projectDir: string, commit: CommitSha, options: { empty?: boolean; signal?: AbortSignal }): Promise<string> {
  const parent = await realpath(storageLayout(projectDir).cache.worktrees);
  const dir = join(parent, ownedName("wt"));
  const config = [
    // The user's post-checkout hook is not covered by the execution consent.
    "-c", `core.hooksPath=${join(parent, ".no-hooks")}`,
    ...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []),
  ];
  try {
    await oneByOne(repo, () => registerWorktree(repo, [...config, "worktree", "add", "--detach", "--force", "--no-checkout", dir, commit], options.signal));
    // Same step git does by itself; apart, so that a big checkout does not hold up other sessions.
    if (!options.empty) await git(dir, [...config, "reset", "--hard", "--quiet", "--no-recurse-submodules"], options.signal);
  } catch (error) {
    await removeWorktree(repo, dir);
    throw error;
  }
  return dir;
}

/** Removes only this worktree. Never `git worktree prune`: it would also touch the user's own ones. */
export function removeWorktree(repo: Repository, dir: string): Promise<void> {
  return oneByOne(repo, () => unregisterWorktree(repo, dir));
}

async function unregisterWorktree(repo: Repository, dir: string): Promise<void> {
  const link = await readFile(join(dir, ".git"), "utf8").catch(() => "");
  const target = /^gitdir: (.+)$/m.exec(link)?.[1]?.trim();
  const admin = target ? resolve(dir, target) : join(repo.commonDir, "worktrees", basename(dir));
  // Twice --force also removes a worktree that git left locked when it was interrupted.
  await git(repo.root, ["worktree", "remove", "--force", "--force", dir]).catch(() => undefined);
  await removeDir(dir);
  const adminParent = await realpath(dirname(admin)).catch(() => undefined);
  if (adminParent === join(repo.commonDir, "worktrees") && basename(admin).startsWith("wt-")) await removeDir(admin);
}

export async function sweepWorktrees(repo: Repository, projectDir: string): Promise<void> {
  for (const dir of await abandoned(storageLayout(projectDir).cache.worktrees, "wt")) await removeWorktree(repo, dir);
}

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { tmpdir } from "node:os";
import { contentHash, type CommitSha, type ContentHash, type RelPath, type SourceTree } from "../contracts/index.js";
import { git, gitEnv, isFullSha } from "./git.js";

const idleMs = 250;

interface Pending {
  oid: string;
  resolve(data: Buffer): void;
  reject(error: Error): void;
}

/** One `git cat-file --batch` shared by consecutive reads; it stops by itself when idle. */
class BlobReader {
  private child: ChildProcessWithoutNullStreams | undefined;
  private queue: Pending[] = [];
  private chunks: Buffer[] = [];
  private received = 0;
  /** Total bytes (header, body and final newline) of the answer being read, once its header arrived. */
  private expected: { header: number; body: number } | undefined;
  private idle: NodeJS.Timeout | undefined;

  constructor(private readonly gitDir: string) {}

  read(oid: string): Promise<Buffer> {
    clearTimeout(this.idle);
    return new Promise((resolve, reject) => {
      this.queue.push({ oid, resolve, reject });
      this.process().stdin.write(oid + "\n");
    });
  }

  private process(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    // Not started in the project: Windows locks the working folder of a process, and this one stays idle for a while.
    const child = spawn("git", [`--git-dir=${this.gitDir}`, "cat-file", "--batch"], { cwd: tmpdir(), env: gitEnv(), windowsHide: true });
    this.child = child;
    let stderr = "";
    const fail = (error: Error): void => {
      if (this.child !== child) return;
      this.child = undefined;
      this.chunks = [];
      this.received = 0;
      this.expected = undefined;
      for (const pending of this.queue.splice(0)) pending.reject(error);
    };
    child.stderr.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-2000); });
    child.stdin.on("error", fail);
    child.once("error", fail);
    child.once("close", (code) => fail(new Error(`git cat-file terminó (${code}). ${stderr.trim()}`)));
    child.stdout.on("data", (data: Buffer) => {
      if (this.child !== child) return;
      this.chunks.push(data);
      this.received += data.length;
      this.drain();
    });
    return child;
  }

  private drain(): void {
    while (this.queue.length && this.received) {
      if (this.expected && this.received < this.expected.header + this.expected.body + 1) return;
      const buffer = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
      this.chunks = [buffer];
      if (!this.expected) {
        const end = buffer.indexOf(10);
        if (end < 0) return;
        const header = buffer.toString("utf8", 0, end);
        const size = /^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1];
        if (size === undefined) {
          this.consume(buffer, end + 1);
          this.queue.shift()!.reject(new Error(`git no pudo leer el objeto: ${header}`));
        } else this.expected = { header: end + 1, body: Number(size) };
        continue;
      }
      const { header, body } = this.expected;
      this.expected = undefined;
      this.consume(buffer, header + body + 1);
      this.queue.shift()!.resolve(buffer.subarray(header, header + body));
    }
    if (!this.queue.length) {
      this.idle = setTimeout(() => {
        const child = this.child;
        this.child = undefined;
        child?.stdin.end();
      }, idleMs);
    }
  }

  private consume(buffer: Buffer, bytes: number): void {
    const rest = buffer.subarray(bytes);
    this.chunks = rest.length ? [rest] : [];
    this.received = rest.length;
  }
}

/**
 * SourceTree of one commit, read from the git object database: no checkout, no writes, and
 * uncommitted changes of the user are not visible. Paths are relative to the repository root.
 * Symbolic links and submodules are not listed, because their content is not in the commit; `submodules` names the latter.
 */
export async function gitSourceTree(projectDir: string, commit: CommitSha, signal?: AbortSignal): Promise<SourceTree> {
  if (!isFullSha(commit)) throw new Error(`Se esperaba un SHA completo, no «${commit}».`);
  const files = new Map<RelPath, string>();
  const submodules: { path: RelPath; commit: CommitSha }[] = [];
  for (const entry of (await git(projectDir, ["ls-tree", "-r", "-z", "--full-tree", commit], signal)).split("\0")) {
    const match = /^100\d{3} blob ([0-9a-f]+)\t([^]+)$/.exec(entry);
    if (match) files.set(match[2]!, match[1]!);
    const link = /^160000 commit ([0-9a-f]+)\t([^]+)$/.exec(entry);
    if (link) submodules.push({ path: link[2]!, commit: link[1]! });
  }
  const reader = new BlobReader((await git(projectDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal)).trim());
  const hashes = new Map<RelPath, ContentHash>();
  const bytes = (path: RelPath): Promise<Buffer> => {
    const oid = files.get(path);
    return oid ? reader.read(oid) : Promise.reject(new Error(`no such file at ${commit}: ${path}`));
  };
  const sorted = [...files.keys()].sort();
  return {
    commit,
    list: async () => [...sorted],
    submodules: async () => submodules.map((s) => ({ ...s })),
    read: async (path) => (await bytes(path)).toString("utf8"),
    hash: async (path) => {
      let hash = hashes.get(path);
      if (!hash) hashes.set(path, hash = contentHash(await bytes(path)));
      return hash;
    },
  };
}

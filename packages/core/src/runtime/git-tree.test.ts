import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { contentHash, repoIdFromRootCommit } from "../contracts/index.js";
import { memoryTree } from "../contracts/testing/fakes.js";
import { gitSourceTree, resolveRevision } from "./index.js";

function repo(files: Record<string, string | Buffer>) {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-tree-"));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const commit = (changes: Record<string, string | Buffer>): string => {
    for (const [path, content] of Object.entries(changes)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git("add", "-A");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  return { dir, git, commit, first: commit(files) };
}

/** Windows keeps a folder locked while a process runs in it: let the idle `git cat-file` end first. */
async function remove(dir: string): Promise<void> {
  await delay(500);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

test("the git tree behaves like the in-memory double, in any commit", async () => {
  const files = { "app/app.js": "angular.module('agenda', []);\n", "app/vacío.html": "", "app/con espacio.css": "a { color: red }", "ñ/niño.json": "{\"ok\":true}\n" };
  const app = repo(files);
  try {
    const second = app.commit({ "app/app.js": "changed\n" });
    writeFileSync(join(app.dir, "app/app.js"), "not committed");
    const tree = await gitSourceTree(app.dir, app.first);
    const double = memoryTree(app.first, files);
    assert.equal(tree.commit, app.first);
    assert.deepEqual(await tree.list(), await double.list());
    for (const path of await double.list()) {
      assert.equal(await tree.read(path), await double.read(path));
      assert.equal(await tree.hash(path), await double.hash(path));
    }
    assert.equal(await (await gitSourceTree(join(app.dir, "app"), second)).read("app/app.js"), "changed\n", "paths start at the repository root");
    await assert.rejects(tree.read("app/missing.js"), /no such file/);
    await assert.rejects(tree.read("../outside"), /no such file/);
    await assert.rejects(gitSourceTree(app.dir, "main"), /SHA completo/);
    await assert.rejects(gitSourceTree(app.dir, "f".repeat(40)));
  } finally {
    await remove(app.dir);
  }
});

test("concurrent and large reads keep every file apart, also after the reader went idle", async () => {
  const files: Record<string, string | Buffer> = { "big.bin": Buffer.alloc(3_000_000, 10) };
  for (let i = 0; i < 200; i++) files[`src/${i}.js`] = `file ${i}\n`.repeat(i);
  const app = repo(files);
  try {
    const tree = await gitSourceTree(app.dir, app.first);
    const check = async (): Promise<void> => {
      await Promise.all(Object.entries(files).map(async ([path, content]) => {
        assert.equal((await tree.read(path)).length, content.length, path);
        assert.equal(await tree.hash(path), contentHash(typeof content === "string" ? content : new Uint8Array(content)));
      }));
    };
    await check();
    await new Promise((done) => setTimeout(done, 400));
    await check();
  } finally {
    await remove(app.dir);
  }
});

test("a revision keeps its commit when the branch moves, and its repository id across branches", async () => {
  const app = repo({ "index.html": "one" });
  try {
    const before = await resolveRevision(app.dir, "main");
    const second = app.commit({ "index.html": "two" });
    const after = await resolveRevision(app.dir, "main");
    assert.equal(before.commit, app.first);
    assert.equal(after.commit, second);
    assert.equal(before.repoId, repoIdFromRootCommit(app.first));
    assert.equal(after.repoId, before.repoId);
    await assert.rejects(resolveRevision(app.dir, "does-not-exist"));
    await assert.rejects(resolveRevision(app.dir, "--all"));
  } finally {
    await remove(app.dir);
  }
});

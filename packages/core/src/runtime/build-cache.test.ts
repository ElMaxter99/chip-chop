import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contentHash } from "../contracts/index.js";
import { findBuild, publishBuild } from "./build-cache.js";

test("of a static app only the served folder is kept, unless it links to the rest", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-build-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worktree = join(dir, "worktree");
  for (const folder of ["node_modules/lib", "dist/app"]) mkdirSync(join(worktree, folder), { recursive: true });
  writeFileSync(join(worktree, "node_modules/lib/index.js"), "");
  writeFileSync(join(worktree, "dist/app/index.html"), "");
  const stored = async (name: string, served?: string): Promise<boolean[]> => {
    const fingerprint = contentHash(name);
    await publishBuild(dir, fingerprint, { commit: "a".repeat(40), worktree, isolated: true, ...(served === undefined ? {} : { served }) }, new AbortController().signal);
    const tree = (await findBuild(dir, fingerprint, true))!;
    return ["dist/app/index.html", "node_modules/lib/index.js"].map((file) => existsSync(join(tree, file)));
  };
  assert.deepEqual(await stored("static", "./dist/app/"), [true, false]);
  assert.deepEqual(await stored("server"), [true, true]);
  for (const [i, served] of [".", "", "../worktree/dist", "missing"].entries()) assert.deepEqual(await stored(`whole-${i}`, served), [true, true], served);
  // Creating links needs a permission on Windows.
  if (process.platform === "win32") return;
  symlinkSync("../../node_modules/lib", join(worktree, "dist/app/lib"));
  assert.deepEqual(await stored("linked", "dist/app"), [true, true]);
});

// Temporary: finds out why npm fails in a worktree on Windows. Removed in the next commit.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandEnv } from "./environment.js";

test("diagnosis: npm install in a worktree", { skip: process.platform !== "win32" }, () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "diag-"));
  const report: string[] = [];
  const pkg = (dir: string, json: object): string => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "package.json"), JSON.stringify(json)); return dir; };
  const packs = join(root, "packs");
  for (const name of ["aa", "aa-bb"]) pkg(join(packs, name), { name, version: "1.0.0" });
  const home = join(root, "home");
  mkdirSync(home);
  const strict = commandEnv({ phase: "install", tools: { path: process.env.PATH ?? process.env.Path ?? "" }, home, denyByProxy: true, passEnv: [] });
  const run = (label: string, cwd: string, command: string, env: NodeJS.ProcessEnv): void => {
    const result = spawnSync(command, { cwd, env, shell: true, encoding: "utf8" });
    const lines = `${result.stdout}\n${result.stderr}`.split("\n").filter((line) => /fetch manifest|placeDep|npm error (code|path)|added|up to date/.test(line));
    report.push(`== ${label}: ${result.status}`, ...lines.map((line) => `   ${line.trim().slice(0, 260)}`));
    rmSync(join(cwd, "node_modules"), { recursive: true, force: true });
    rmSync(join(cwd, "package-lock.json"), { force: true });
  };
  const deps = { dependencies: { aa: "1.0.0", "aa-bb": "1.0.0" } };
  const args = `"${join(packs, "aa")}" "${join(packs, "aa-bb")}"`;
  const make = (...parts: string[]): string => pkg(join(root, ...parts), { name: "app", version: "0.0.0", private: true, ...deps });
  const install = "npm install --offline --install-links --loglevel=silly";
  run("plain folder, own env", make("plain"), `${install} ${args}`, process.env);
  run("plain folder, strict env", make("plain2"), `${install} ${args}`, strict);
  run("nested folder, strict env", make("n", ".chipchop", "cache", "worktrees", "wt"), `${install} ${args}`, strict);
  run("nested folder, links", make("n", ".chipchop", "cache", "worktrees", "wl"), `npm install --offline --loglevel=silly ${args}`, strict);
  run("nested folder, short name", make("n", ".chipchop", "cache", "worktrees", "ws"), `${install} ${args.replaceAll("runneradmin", "RUNNER~1")}`, strict);

  const repo = make("repo");
  const git = (...a: string[]): void => { execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo, stdio: "pipe" }); };
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "x");
  const worktree = join(repo, ".chipchop", "cache", "worktrees", "wt");
  git("worktree", "add", "-q", "--detach", worktree);
  run("git worktree, strict env", worktree, `${install} ${args}`, strict);
  run("git worktree, own env", pkg(worktree, { name: "app", private: true, ...deps }), `${install} ${args}`, process.env);
  run("git worktree, relative", pkg(worktree, { name: "app", private: true, ...deps }), `${install} ../../../../../packs/aa ../../../../../packs/aa-bb`, strict);
  run("git worktree, tarball", pkg(worktree, { name: "app", private: true, ...deps }), `npm pack --silent ${args} && ${install} ./aa-1.0.0.tgz ./aa-bb-1.0.0.tgz`, strict);
  run("git worktree, from package.json", pkg(worktree, { name: "app", private: true, dependencies: { aa: "file:../../../../../packs/aa" } }), install, strict);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  assert.fail("\n" + report.join("\n"));
});

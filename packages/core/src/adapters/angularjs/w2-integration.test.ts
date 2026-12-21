import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CONTRACTS_VERSION, recipeHash, type BuildRecipe, type CommitSha, type ProjectRevision, type RuntimeProvider, type SourceTree } from "../../contracts/index.js";
import { AngularJsAdapter } from "./angularjs-adapter.js";

/** What this test uses of W2 (`src/runtime/index.ts`). */
interface Runtime {
  GitRuntimeProvider: new (options: { unisolatedConsents: { scope: "run-unisolated"; recipeHash: string; grantedAt: string; grantedBy: "user" }[] }) => RuntimeProvider;
  gitSourceTree(projectDir: string, commit: CommitSha): SourceTree | Promise<SourceTree>;
  resolveRevision(projectDir: string, ref: string): Promise<Pick<ProjectRevision, "repoId" | "ref" | "commit" | "resolvedAt">>;
  recipeCommands(recipe: BuildRecipe): string[];
}

const RUNTIME = join(dirname(fileURLToPath(import.meta.url)), "../../runtime/index.js");

// W1 and W2 are integrated separately: this runs by itself in the first branch that has both.
test("W1→W2: two commits with a server of their own start at the same time with the detected recipe", { skip: existsSync(RUNTIME) ? false : "src/runtime (W2) is not in this branch yet" }, async () => {
  const runtime = (await import(new URL("../../runtime/index.js", import.meta.url).href)) as Runtime;
  const dir = mkdtempSync(join(tmpdir(), "chipchop-w1w2-"));
  const git = (...args: string[]): void => { execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], { cwd: dir, stdio: "pipe" }); };
  const commit = (title: string, start: string): void => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ scripts: { build: "node build.js", start } }),
      "app/index.html": `<!doctype html><html ng-app="app"><title>${title}</title><script src="https://cdn.example/angular@1.8.3/angular.min.js"></script><script src="app.js"></script></html>`,
      "app/app.js": 'angular.module("app", []);',
      "build.js": 'const fs = require("fs"); fs.mkdirSync("dist", { recursive: true }); fs.copyFileSync("app/index.html", "dist/index.html");',
      "server.js": 'require("http").createServer((q, s) => s.end(require("fs").readFileSync("dist/index.html"))).listen(process.env.PORT || 4000, "127.0.0.1");',
      ".gitignore": "dist/\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, dirname(path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git("add", "-A");
    git("commit", "-qm", title);
  };
  const sessions: Awaited<ReturnType<RuntimeProvider["start"]>>[] = [];
  try {
    git("init", "-q", "-b", "main");
    commit("base", "node server.js");
    git("checkout", "-qb", "feature");
    commit("head", "PORT=4000 node server.js");
    const adapter = new AngularJsAdapter();
    for (const ref of ["main", "feature"]) {
      const resolved = await runtime.resolveRevision(dir, ref);
      const recipe = await adapter.detectRecipe(await runtime.gitSourceTree(dir, resolved.commit));
      assert.ok(recipe, ref);
      assert.ok(recipe.build, "each commit is built");
      const revision: ProjectRevision = { schemaVersion: CONTRACTS_VERSION, ...resolved, framework: "angularjs", adapter: { id: adapter.id, version: adapter.version }, buildRecipeHash: recipeHash(recipe) };
      // The app is the synthetic one above: it can also run where the system has no sandbox.
      const unisolated = { scope: "run-unisolated" as const, recipeHash: recipeHash(recipe), grantedAt: resolved.resolvedAt, grantedBy: "user" as const };
      sessions.push(await new runtime.GitRuntimeProvider({ unisolatedConsents: [unisolated] }).start({
        projectDir: dir, revision, recipe, reuseBuild: true,
        consent: { scope: "execute", commands: runtime.recipeCommands(recipe), recipeHash: recipeHash(recipe), grantedAt: resolved.resolvedAt, grantedBy: "user" },
      }));
    }
    const ready = await Promise.all(sessions.map((s) => s.whenReady()));
    assert.notEqual(ready[0]!.baseUrl, ready[1]!.baseUrl);
    const pages = await Promise.all(ready.map(async (r) => (await fetch(`${r.baseUrl}/`)).text()));
    assert.match(pages[0]!, /<title>base</);
    assert.match(pages[1]!, /<title>head</);
  } finally {
    await Promise.all(sessions.map((s) => s.dispose()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

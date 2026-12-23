// How the v2 pipeline prepares Angular and React apps. Nothing is run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { BuildRecipe } from "../contracts/index.js";
import { prepareRevision } from "../pipeline-v2.js";
import { makeSpaRepo } from "./spa.js";

const repos: { react?: ReturnType<typeof makeSpaRepo>; angular?: ReturnType<typeof makeSpaRepo> } = {};
before(() => { repos.react = makeSpaRepo("react-demo"); repos.angular = makeSpaRepo("angular-demo"); });
after(() => { repos.react?.remove(); repos.angular?.remove(); });

test("each demo is prepared by its own adapter, with a scenario that answers everything", async () => {
  for (const [id, repo] of Object.entries(repos)) for (const ref of ["main", "feature"]) {
    const prepared = await prepareRevision({ projectDir: repo.dir, ref });
    assert.equal(prepared.revision.adapter.id, id);
    assert.deepEqual(prepared.commands, ["npm ci", "npm run build"]);
    assert.deepEqual([prepared.missingFixtures, prepared.unknowns], [[], []], `${id} ${ref}`);
  }
});

test("a recipe written by a person also answers every address with the page, unless it says otherwise", async () => {
  const recipe = (historyFallback?: boolean): BuildRecipe => ({ packageManager: "npm", build: "npm run build", serve: { kind: "static", dir: "dist", ...(historyFallback === undefined ? {} : { historyFallback }) }, origin: "manual", evidence: [] });
  const fallback = async (r: BuildRecipe) => { const { serve } = (await prepareRevision({ projectDir: repos.react!.dir, ref: "main", recipe: r })).recipe; return serve.kind === "static" && serve.historyFallback; };
  assert.deepEqual([await fallback(recipe()), await fallback(recipe(false))], [true, false]);
});

test("a file of public/ that the app asks for needs no simulated answer", async () => {
  const { dir } = repos.react!;
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=QA", "-c", "user.email=qa@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  git("checkout", "-q", "-b", "assets");
  mkdirSync(join(dir, "public/i18n"), { recursive: true });
  writeFileSync(join(dir, "public/i18n/es.json"), "{}");
  writeFileSync(join(dir, "src/main.tsx"), 'fetch("/i18n/es.json"); fetch("/i18n/fr.json");\nimport "./start";');
  writeFileSync(join(dir, "src/start.tsx"), 'import { createRoot } from "react-dom/client"; import { App } from "./App"; createRoot(document.getElementById("root")!).render(<App />);');
  git("add", "-A");
  git("commit", "-qm", "assets");
  const prepared = await prepareRevision({ projectDir: dir, ref: "assets" });
  assert.deepEqual(prepared.staticAssetRequests, ["GET /i18n/es.json"]);
  assert.deepEqual(prepared.missingFixtures.map((u) => /\/i18n\/\w+\.json/.exec(u.summary)?.[0]), ["/i18n/fr.json"]);
});

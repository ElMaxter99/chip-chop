// The QA app served by the project's own command (W1 + W2 + W3 + W4). That server cannot be listed, so its templates only load if W1
// finds them in the source and W2 confirms them: with an exact path, never by extension.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createAdapters } from "../adapters/registry.js";
import { routeId } from "../contracts/index.js";
import type { AnalyzeOutput, RuntimeProvider } from "../contracts/index.js";
import { PlaywrightExplorer } from "../explorer/index.js";
import { StatefulMockEngine, demoNetworkPolicy } from "../mocks/index.js";
import { GitRuntimeProvider, gitSourceTree, recipeCommands } from "../runtime/index.js";
import { DiskSnapshotStore } from "../snapshots/index.js";
import { makeQaRepo, qaCommandRecipe, qaFixtureSet, qaFlows, qaInstalled, qaRevision, type QaRepo, type QaRevision } from "./fixture.js";
import { qaDoubles, runRevision, type RevisionResult } from "./harness.js";

const skip = qaInstalled() ? false : `AngularJS and ui-router are not installed (run "npm install --prefix examples/angularjs-demo")`;
if (skip && process.env.CI) throw new Error(skip);

/** What the source of `base` names, written by hand. index.html is there because it is the page that has the main view. */
const TEMPLATES = ["/app/contacts/detail.html", "/app/contacts/form.html", "/app/contacts/list.html", "/app/reports/reports.html", "/app/session/login.html", "/index.html"];
const recipe = qaCommandRecipe();
let repo: QaRepo;
before(() => { if (!skip) repo = makeQaRepo(); });
after(() => { if (!skip) repo.remove(); });

const analyze = async (revision: QaRevision): Promise<AnalyzeOutput> => {
  const rev = qaRevision(repo, revision, recipe);
  return createAdapters().find((a) => a.id === "angularjs")!.analyze({ revision: rev, tree: await gitSourceTree(repo.dir, rev.commit) });
};
/** `templateFile` is a path of the repository; this app serves its folders under the same paths. */
const templates = ({ inventory }: AnalyzeOutput): string[] => [...new Set(inventory.components.flatMap((c) => (c.templateFile ? [`/${c.templateFile}`] : [])))].sort();

test("command server: only the templates of the revision are confirmed, and its backend is never asked", { skip, timeout: 180_000 }, async () => {
  for (const [revision, expected] of [["base", TEMPLATES], ["route-added", [...TEMPLATES, "/app/settings/settings.html"].sort()]] as const) {
    const rev = qaRevision(repo, revision, recipe);
    const candidates = templates(await analyze(revision));
    assert.deepEqual(candidates, expected, `${revision}: the real inventory has every template`);
    const grantedAt = new Date().toISOString();
    const session = await new GitRuntimeProvider().start({
      projectDir: repo.dir, revision: rev, recipe, reuseBuild: false,
      consent: { scope: "execute", commands: recipeCommands(recipe), recipeHash: rev.buildRecipeHash, grantedAt, grantedBy: "user" },
      // The app is ours: it may also run where the system cannot isolate commands.
      unisolatedConsent: { scope: "run-unisolated", recipeHash: rev.buildRecipeHash, grantedAt, grantedBy: "user" },
    });
    try {
      const { baseUrl } = await session.whenReady();
      assert.equal(await session.staticFiles(), undefined, "without candidates nothing is known");
      const others = ["/api/contacts", "/api/report.html", "/app/contacts/missing.html", "/app/settings/settings.html", "/app/*.html"];
      assert.deepEqual(await session.staticFiles([...candidates, ...others]), expected, revision);
      assert.deepEqual(await (await fetch(`${baseUrl}/__backend-requests`)).json(), [], "a path without a file is not even requested");
      assert.equal((await fetch(`${baseUrl}/api/contacts`)).status, 200);
      assert.deepEqual(await (await fetch(`${baseUrl}/__backend-requests`)).json(), ["GET /api/contacts"], "the backend does answer and count");
    } finally { await session.dispose(); }
  }
});

test("command server: the whole app works with the templates of the real inventory, and they stay blocked without them", { skip, timeout: 300_000 }, async () => {
  const output = await analyze("base");
  const revision = qaRevision(repo, "base", recipe);
  const backend: unknown[] = [];
  /** The real runtime, which asks the project's server what reached its backend just before it stops. */
  const runtime: RuntimeProvider = {
    id: "git",
    async start(request) {
      const session = await new GitRuntimeProvider().start(request);
      const dispose = session.dispose.bind(session);
      session.dispose = async () => {
        backend.push(await (await fetch(`${session.info().baseUrl}/__backend-requests`)).json());
        await dispose();
      };
      return session;
    },
  };
  const run = (staticFiles: string[]): Promise<RevisionResult> => runRevision(
    { ...qaDoubles(), runtime, mocks: new StatefulMockEngine(), policy: (files) => demoNetworkPolicy({ staticFiles: files }), explorer: new PlaywrightExplorer(), store: new DiskSnapshotStore(repo.dir) },
    { projectDir: repo.dir, revision, recipe, inventory: output.inventory, fixtures: qaFixtureSet("default"), flows: qaFlows(), staticFiles, chipchop: "qa" },
  );
  const status = (result: RevisionResult, path: string) => result.snapshot!.states.find((s) => s.kind === "page" && s.routeId === routeId(path))?.status;

  const allowed = await run(templates(output));
  assert.equal(allowed.failure, undefined);
  assert.equal(allowed.snapshot!.status, "complete", JSON.stringify(allowed.snapshot!.diagnostics));
  // Nested, with parameters and lazy: the same seven routes as with the built-in static server.
  for (const path of ["/login", "/contacts", "/contacts/new", "/contacts/:id", "/contacts/:id/edit", "/reports", "/stats"]) assert.equal(status(allowed, path), "verified", path);

  const denied = await run([]);
  assert.deepEqual(backend, [[], []], "with or without templates, no request reaches the project's backend");
  assert.equal(denied.snapshot!.status, "partial");
  assert.deepEqual(denied.snapshot!.states.filter((s) => s.status === "verified").map((s) => s.route), ["/stats"], "only the view with an inline template");
});

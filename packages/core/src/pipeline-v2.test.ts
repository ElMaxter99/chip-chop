import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { storageLayout, validateContract } from "./contracts/index.js";
import type { ExplorationInput, ExplorationResult, Explorer, PipelineEvent, RunMetrics, RuntimeFailureCode } from "./contracts/index.js";
import { FakeRuntimeProvider, InMemorySnapshotStore, StaticMockEngine } from "./contracts/testing/fakes.js";
import {
  BASE_COMMIT, sampleFixtureSet, sampleInventory, sampleRecipe, sampleRevision, sampleSnapshot,
} from "./contracts/testing/fixtures.js";
import {
  PipelineV2Error, captureRevision, executionConsentFor, prepareRevision, recipeFromConfig, staticCandidates, type PreparedRevision, type V2Ports,
} from "./pipeline-v2.js";
import { makeQaRepo, type QaRepo } from "./qa/fixture.js";
import { RuntimeFailureError } from "./runtime/index.js";

// ---------- prepare: real git, real W1 adapter, no command run ----------

let repo: QaRepo;
before(() => { repo = makeQaRepo(); });
after(() => repo.remove());

const worktrees = (dir: string): number =>
  execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: dir, encoding: "utf8" }).split("\n").filter((l) => l.startsWith("worktree ")).length;

test("prepareRevision resolves, analyzes and reconciles fixtures without running anything", async () => {
  const events: PipelineEvent[] = [];
  const prepared = await prepareRevision({ projectDir: repo.dir, ref: "main", onEvent: (e) => events.push(e) });
  assert.equal(prepared.revision.commit, repo.commits.base);
  assert.equal(prepared.revision.ref, "main");
  assert.deepEqual(validateContract("revision", prepared.revision), []);
  assert.deepEqual(validateContract("fixtureSet", prepared.fixtures), []);
  assert.equal(prepared.revision.adapter.id, "angularjs");
  // config.yaml of the project wins over detection.
  assert.deepEqual(prepared.commands, ["node build.mjs"]);
  assert.deepEqual(prepared.recipe.serve, { kind: "static", dir: "dist" });
  assert.equal(prepared.fixtures.scenario.id, "default");
  assert.ok(prepared.inventory.routes.some((r) => r.path === "/contacts"));
  assert.ok(prepared.staticCandidates.includes("/app/contacts/list.html"));
  assert.deepEqual(prepared.viewports, [{ name: "desktop", width: 1000, height: 700, deviceScaleFactor: 1 }]);
  assert.equal(events.filter((e) => e.type === "unknown").length, prepared.unknowns.length);
  assert.equal(worktrees(repo.dir), 1, "no worktree: nothing was checked out or run");
  assert.ok(!existsSync(join(repo.dir, "dist")), "the build never ran");
});

test("prepareRevision analyzes the commit of the ref, not the working copy", async () => {
  const prepared = await prepareRevision({ projectDir: repo.dir, ref: "route-added" });
  assert.equal(prepared.revision.commit, repo.commits["route-added"]);
  const base = await prepareRevision({ projectDir: repo.dir, ref: "main" });
  assert.notDeepEqual(prepared.inventory.routes.map((r) => r.path), base.inventory.routes.map((r) => r.path));
});

test("prepareRevision: an explicit recipe wins over config.yaml", async () => {
  const recipe = sampleRecipe();
  const prepared = await prepareRevision({ projectDir: repo.dir, ref: "main", recipe });
  assert.equal(prepared.recipe, recipe);
  assert.deepEqual(prepared.commands, ["npm ci"]);
});

test("prepareRevision fails with no-adapter on a project the adapters do not recognize", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-v2-none-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "README.md"), "# nothing to see\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    await assert.rejects(prepareRevision({ projectDir: dir, ref: "main" }), (e: unknown) => e instanceof PipelineV2Error && e.code === "no-adapter");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recipeFromConfig maps build, serve and the branch override", () => {
  const config = {
    build: { install: "yarn install --frozen-lockfile", command: "yarn build" },
    serve: { staticDir: "dist", url: "http://localhost:{port}" },
    branchOverrides: { legacy: { serve: { command: "node server.js", url: "http://localhost:{port}/app" } } },
  };
  assert.deepEqual(recipeFromConfig(config), {
    packageManager: "yarn", install: "yarn install --frozen-lockfile", build: "yarn build", serve: { kind: "static", dir: "dist" }, origin: "manual", evidence: [],
  });
  assert.deepEqual(recipeFromConfig(config, "legacy")?.serve, { kind: "command", command: "node server.js", url: "http://localhost:{port}/app" });
});

test("staticCandidates are template files as URL paths, relative to the static folder", () => {
  const inventory = sampleInventory(BASE_COMMIT);
  inventory.components = [
    { ...inventory.components[0]!, templateFile: "src/app/list.html" },
    { ...inventory.components[0]!, templateFile: "views/a.html" },
  ];
  assert.deepEqual(staticCandidates(inventory, { ...sampleRecipe(), serve: { kind: "static", dir: "./src/" } }), ["/app/list.html", "/views/a.html"]);
  assert.deepEqual(staticCandidates(inventory, { ...sampleRecipe(), serve: { kind: "command", command: "npm start", url: "http://localhost:{port}" } }), ["/src/app/list.html", "/views/a.html"]);
});

// ---------- capture: every port replaced by a double ----------

const prepared = (): PreparedRevision => {
  const revision = sampleRevision(BASE_COMMIT);
  return {
    revision, recipe: sampleRecipe(), commands: ["npm ci"], inventory: sampleInventory(BASE_COMMIT), fixtures: sampleFixtureSet(),
    unknowns: [], diagnostics: [], staticCandidates: ["/app/list.html", "/app/nope.html"], passthrough: [], viewports: sampleSnapshot(BASE_COMMIT).environment.viewports, callSites: [],
  };
};

/** Returns the sample states and writes every file they cite, as W4 will. */
class WritingExplorer implements Explorer {
  readonly id = "test-explorer";
  readonly version = "0.0.0";
  readonly inputs: ExplorationInput[] = [];
  async explore(input: ExplorationInput): Promise<ExplorationResult> {
    this.inputs.push(input);
    const s = sampleSnapshot(BASE_COMMIT);
    const cited = s.states.flatMap((x) => x.captures.flatMap(({ viewport: _, ...files }) => Object.values(files)));
    for (const path of new Set(cited)) await input.artifacts.put(path, `file ${path}`, "text/plain");
    return { status: "complete", states: s.states, transitions: s.transitions, coverage: s.coverage, unknowns: [], diagnostics: [] };
  }
}

function setup(options: { failWith?: RuntimeFailureCode } = {}) {
  const projectDir = mkdtempSync(join(tmpdir(), "chipchop-v2-capture-"));
  const runtime = new FakeRuntimeProvider({ files: ["/app/list.html"], ...(options.failWith ? { failWith: options.failWith } : {}) });
  const explorer = new WritingExplorer();
  const store = new InMemorySnapshotStore();
  const ports: V2Ports = { runtime, explorer, mocks: new StaticMockEngine(), store: () => store, browserVersion: async () => "131.0.0.0", chipchop: "test" };
  const runs = (): RunMetrics[] => {
    const file = storageLayout(projectDir).metrics.runs;
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as RunMetrics) : [];
  };
  return { projectDir, runtime, explorer, store, ports, runs, remove: () => rmSync(projectDir, { recursive: true, force: true }) };
}

test("captureRevision runs, explores and publishes a complete snapshot, with zero AI calls measured", async () => {
  const t = setup();
  try {
    const p = prepared();
    const events: PipelineEvent[] = [];
    const result = await captureRevision({ projectDir: t.projectDir, prepared: p, consent: executionConsentFor(p, "user"), ports: t.ports, onEvent: (e) => events.push(e) });
    assert.equal(result.reused, false);
    assert.equal(result.published?.published, true);
    assert.equal(result.snapshot.status, "complete");
    assert.deepEqual(validateContract("snapshot", result.snapshot), []);
    assert.equal(result.snapshot.revision.commit, BASE_COMMIT);
    assert.equal(result.snapshot.versions.explorer, "0.0.0");
    assert.ok(await t.store.findReusable(result.snapshot.key));

    const [input] = t.explorer.inputs;
    assert.equal(input!.limits.destructiveActions, "allowlist", "only the inventory's own actions may be destructive");
    assert.deepEqual(input!.limits.allowlist, p.inventory.actions.map((a) => a.id));
    assert.equal(t.runtime.requests[0]!.consent.recipeHash, p.revision.buildRecipeHash);
    assert.deepEqual(t.runtime.disposed, ["fake-1"], "the revision is stopped");

    const [metrics] = t.runs();
    assert.deepEqual(validateContract("runMetrics", metrics), []);
    assert.equal(metrics!.engine, "v2");
    assert.equal(metrics!.outcome, "ok");
    assert.deepEqual(metrics!.ai.invocations, { status: "measured", value: 0, unit: "count", source: "chip-chop" });
    assert.deepEqual(metrics!.phases.map((x) => x.phase), ["mocks", "explore", "snapshot"]);
    assert.ok(events.some((e) => e.type === "snapshot" && e.status === "complete"));
  } finally {
    t.remove();
  }
});

test("captureRevision lets through only the template files the runtime confirms", async () => {
  const t = setup();
  try {
    const p = prepared();
    p.recipe = { ...p.recipe, serve: { kind: "command", command: "npm start", url: "http://localhost:{port}" } };
    let policy: string[] = [];
    const mocks = new StaticMockEngine();
    const open = mocks.openSession.bind(mocks);
    mocks.openSession = async (o) => { policy = o.policy.allow.flatMap((r) => (r.match.kind === "url-pattern" ? [r.match.pattern] : [])); return open(o); };
    await captureRevision({ projectDir: t.projectDir, prepared: p, consent: executionConsentFor(p, "user"), ports: { ...t.ports, mocks } });
    assert.deepEqual(policy, ["/app/list.html"]);
  } finally {
    t.remove();
  }
});

test("captureRevision with reuse returns a complete snapshot without consent and without running", async () => {
  const t = setup();
  try {
    const p = prepared();
    const first = await captureRevision({ projectDir: t.projectDir, prepared: p, consent: executionConsentFor(p, "user"), ports: t.ports });
    const again = await captureRevision({ projectDir: t.projectDir, prepared: p, reuse: true, ports: t.ports });
    assert.equal(again.reused, true);
    assert.deepEqual(again.snapshot.key, first.snapshot.key);
    assert.equal(t.runtime.requests.length, 1, "the second run started nothing");
    assert.deepEqual(t.runs()[1]!.phases.map((x) => [x.phase, x.reused]), [["snapshot", true]]);
  } finally {
    t.remove();
  }
});

test("captureRevision without consent fails with consent-missing and starts nothing", async () => {
  const t = setup();
  try {
    await assert.rejects(
      captureRevision({ projectDir: t.projectDir, prepared: prepared(), reuse: true, ports: t.ports }),
      (e: unknown) => e instanceof RuntimeFailureError && e.code === "consent-missing" && /npm ci/.test(e.hint ?? ""),
    );
    assert.equal(t.runtime.requests.length, 0);
  } finally {
    t.remove();
  }
});

test("captureRevision fails with no-explorer until W4 provides one", async () => {
  const t = setup();
  try {
    const p = prepared();
    const { explorer: _, ...ports } = t.ports;
    await assert.rejects(captureRevision({ projectDir: t.projectDir, prepared: p, consent: executionConsentFor(p, "user"), ports }), (e: unknown) => e instanceof PipelineV2Error && e.code === "no-explorer");
    assert.equal(t.runtime.requests.length, 0);
  } finally {
    t.remove();
  }
});

test("captureRevision passes W2's failure through, stops the revision and records a failed run", async () => {
  const t = setup({ failWith: "isolation-unavailable" });
  try {
    const p = prepared();
    await assert.rejects(
      captureRevision({ projectDir: t.projectDir, prepared: p, consent: executionConsentFor(p, "user"), ports: t.ports }),
      (e: unknown) => e instanceof RuntimeFailureError && e.code === "isolation-unavailable",
    );
    assert.deepEqual(t.runtime.disposed, ["fake-1"]);
    assert.equal(t.runs()[0]!.outcome, "failed");
    assert.equal(await t.store.list().then((k) => k.length), 0);
  } finally {
    t.remove();
  }
});

test("captureRevision uses the fixtures passed in instead of the prepared ones", async () => {
  const t = setup();
  try {
    const p = prepared();
    const fixtures = { ...sampleFixtureSet(), locale: "ca-ES" };
    const result = await captureRevision({ projectDir: t.projectDir, prepared: p, fixtures, consent: executionConsentFor(p, "user"), ports: t.ports });
    assert.equal(t.explorer.inputs[0]!.fixtures.locale, "ca-ES");
    assert.equal(result.snapshot.environment.locale, "ca-ES");
  } finally {
    t.remove();
  }
});

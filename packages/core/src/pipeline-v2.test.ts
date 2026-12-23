import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { recipeHash, storageLayout, validateContract } from "./contracts/index.js";
import { sealFixtureSet } from "./mocks/index.js";
import type { ExplorationInput, ExplorationResult, Explorer, PipelineEvent, RunMetrics, RuntimeFailureCode } from "./contracts/index.js";
import { FakeRuntimeProvider, InMemorySnapshotStore, StaticMockEngine, memoryTree } from "./contracts/testing/fakes.js";
import {
  BASE_COMMIT, sampleFixtureSet, sampleRunMetrics, sampleInventory, sampleRecipe, sampleRevision, sampleSnapshot, sampleUnknown,
} from "./contracts/testing/fixtures.js";
import {
  PipelineV2Error, captureRevision, executionConsentFor, prepareRevision, preparedUnknowns, recipeFromConfig, resolveUnknowns, staticCandidates, type PreparedRevision, type V2Ports,
} from "./pipeline-v2.js";
import { makeQaRepo, type QaRepo } from "./qa/fixture.js";
import { RuntimeFailureError } from "./runtime/index.js";
import { ResolutionStore, type ResolutionSession } from "./resolver/index.js";
import type { BuildRecipe, ResolutionTask, SnapshotStore, Unknown } from "./contracts/index.js";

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
    branchOverrides: {
      legacy: { serve: { command: "node server.js", url: "http://localhost:{port}/app" } },
      old: { build: { command: "yarn build:old" } },
    },
  };
  assert.deepEqual(recipeFromConfig(config), {
    packageManager: "yarn", install: "yarn install --frozen-lockfile", build: "yarn build", serve: { kind: "static", dir: "dist" }, origin: "manual", evidence: [],
  });
  assert.deepEqual(recipeFromConfig(config, "legacy")?.serve, { kind: "command", command: "node server.js", url: "http://localhost:{port}/app" });
  // A partial build override keeps the shared install, as the legacy runner does.
  assert.deepEqual([recipeFromConfig(config, "old")?.install, recipeFromConfig(config, "old")?.build], ["yarn install --frozen-lockfile", "yarn build:old"]);
});

test("preparedUnknowns asks the missing-fixture questions again against the fixtures actually used", async () => {
  const bare = await prepareRevision({ projectDir: repo.dir, ref: "main", scenario: "no-such-scenario" });
  const full = await prepareRevision({ projectDir: repo.dir, ref: "main" });
  assert.ok(bare.missingFixtures.length > full.missingFixtures.length, "an empty set leaves calls without an answer");
  assert.equal(preparedUnknowns(bare), bare.unknowns);
  const ids = (u: { id: string }[]) => u.map((x) => x.id).sort();
  assert.deepEqual(ids(preparedUnknowns(bare, full.fixtures)), ids(full.unknowns));
});

test("staticCandidates are template files as URL paths, relative to the static folder", () => {
  const inventory = sampleInventory(BASE_COMMIT);
  inventory.components = [
    { ...inventory.components[0]!, templateFile: "src/app/list.html" },
    { ...inventory.components[0]!, templateFile: "views/a.html" },
  ];
  assert.deepEqual(staticCandidates(inventory, { ...sampleRecipe(), serve: { kind: "static", dir: "./src/" } }), ["/app/list.html", "/views/a.html"]);
  assert.deepEqual(staticCandidates(inventory, { ...sampleRecipe(), serve: { kind: "command", command: "npm start", url: "http://localhost:{port}" } }), [
    "/a.html", "/app/list.html", "/list.html", "/src/app/list.html", "/views/a.html",
  ]);
});

// ---------- capture: every port replaced by a double ----------

const prepared = (): PreparedRevision => {
  const revision = sampleRevision(BASE_COMMIT);
  return {
    revision, recipe: sampleRecipe(), commands: ["npm ci"], inventory: sampleInventory(BASE_COMMIT), fixtures: sampleFixtureSet(),
    unknowns: [], missingFixtures: [], diagnostics: [], staticCandidates: ["/app/list.html", "/app/nope.html"], passthrough: [], viewports: sampleSnapshot(BASE_COMMIT).environment.viewports, callSites: [],
  };
};

/** Returns the sample states and writes every file they cite, as W4 will. */
class WritingExplorer implements Explorer {
  readonly id = "test-explorer";
  version = "0.0.0";
  readonly inputs: ExplorationInput[] = [];
  /** Unknowns this explorer reports; `onExplore` runs before it answers. */
  unknowns: Unknown[] = [];
  status: ExplorationResult["status"] = "complete";
  onExplore?: (input: ExplorationInput) => void;
  async explore(input: ExplorationInput): Promise<ExplorationResult> {
    this.inputs.push(input);
    const s = sampleSnapshot(BASE_COMMIT);
    const cited = s.states.flatMap((x) => x.captures.flatMap(({ viewport: _, ...files }) => Object.values(files)));
    for (const path of new Set(cited)) await input.artifacts.put(path, `file ${path}`, "text/plain");
    this.onExplore?.(input);
    return { status: this.status, states: s.states, transitions: s.transitions, coverage: s.coverage, unknowns: this.unknowns, diagnostics: [] };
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
    assert.equal(input!.limits.destructiveActions, "deny", "the inventory authorizes no destructive action by itself");
    assert.equal(input!.limits.allowlist, undefined);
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
    p.revision = { ...p.revision, buildRecipeHash: recipeHash(p.recipe) };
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

test("captureRevision reuses by default: a complete snapshot comes back without consent and without running", async () => {
  const t = setup();
  try {
    const p = prepared();
    const first = await captureRevision({ projectDir: t.projectDir, prepared: p, consent: executionConsentFor(p, "user"), ports: t.ports });
    const again = await captureRevision({ projectDir: t.projectDir, prepared: p, ports: t.ports });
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
      captureRevision({ projectDir: t.projectDir, prepared: prepared(), ports: t.ports }),
      (e: unknown) => e instanceof RuntimeFailureError && e.code === "consent-missing" && /npm ci/.test(e.hint ?? ""),
    );
    assert.equal(t.runtime.requests.length, 0);
  } finally {
    t.remove();
  }
});

test("captureRevision without an injected explorer uses W4's: a missing explorer is no longer an error", async () => {
  const t = setup();
  try {
    const p = prepared();
    const { explorer: _, ...ports } = t.ports;
    // Without consent it stops at the permission, before any browser: proof that it got past choosing the explorer.
    await assert.rejects(captureRevision({ projectDir: t.projectDir, prepared: p, ports }), (e: unknown) => e instanceof RuntimeFailureError && e.code === "consent-missing");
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
    const fixtures = sealFixtureSet({ ...sampleFixtureSet(), locale: "ca-ES" });
    const result = await captureRevision({ projectDir: t.projectDir, prepared: p, fixtures, consent: executionConsentFor(p, "user"), ports: t.ports });
    assert.equal(t.explorer.inputs[0]!.fixtures.locale, "ca-ES");
    assert.equal(result.snapshot.environment.locale, "ca-ES");
  } finally {
    t.remove();
  }
});

// ---------- Regression: cache keys, unknowns, cleanup and concurrency (review of #27 and #28) ----------

const consentFor = (p: PreparedRevision) => executionConsentFor(p, "user");

test("captureRevision rejects fixtures edited without resealing, before looking in the cache or running", async () => {
  const t = setup();
  try {
    const p = prepared();
    const fixtures = { ...sampleFixtureSet(), locale: "fr-FR" };
    fixtures.handlers = [];
    await assert.rejects(captureRevision({ projectDir: t.projectDir, prepared: p, fixtures, consent: consentFor(p), ports: t.ports }), (e: unknown) => e instanceof PipelineV2Error && e.code === "inconsistent-input");
    const recipe = { ...p, recipe: { ...p.recipe, build: "npm run other" } };
    await assert.rejects(captureRevision({ projectDir: t.projectDir, prepared: recipe, consent: consentFor(p), ports: t.ports }), (e: unknown) => e instanceof PipelineV2Error && e.code === "inconsistent-input");
    assert.equal(t.runtime.requests.length, 0);
  } finally {
    t.remove();
  }
});

test("captureRevision with reuse: false captures again; a new explorer version is a new key", async () => {
  const t = setup();
  try {
    const p = prepared();
    const first = await captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), ports: t.ports });
    const forced = await captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), reuse: false, ports: t.ports });
    assert.equal(forced.reused, false);
    assert.equal(t.runtime.requests.length, 2);
    (t.ports.explorer as WritingExplorer).version = "0.0.1";
    const newer = await captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), ports: t.ports });
    assert.equal(newer.reused, false, "what an older explorer saw is not reused");
    assert.notDeepEqual(newer.snapshot.key, first.snapshot.key);
  } finally {
    t.remove();
  }
});

test("captureRevision persists unknowns and returns them, with their resolution state, when the snapshot is reused", async () => {
  const t = setup();
  try {
    const p = prepared();
    const unknown = sampleUnknown();
    t.explorer.unknowns = [unknown];
    const events: PipelineEvent[] = [];
    const first = await captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), ports: t.ports, onEvent: (e) => events.push(e) });
    assert.deepEqual(first.snapshot.unknownIds, [unknown.id]);
    assert.ok(events.some((e) => e.type === "unknown" && e.unknown.id === unknown.id));
    // A person dismissed it meanwhile (W6 writes in the same store).
    const store = new ResolutionStore(t.projectDir);
    assert.equal(store.unknown(unknown.id)?.status, "open");
    store.saveUnknown({ ...unknown, status: "dismissed" });
    const again = await captureRevision({ projectDir: t.projectDir, prepared: p, ports: t.ports });
    assert.equal(again.reused, true);
    assert.deepEqual(again.unknowns.map((u) => [u.id, u.status]), [[unknown.id, "dismissed"]]);
    // Captured again with the same evidence, the state is kept, not reset to open.
    const recaptured = await captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), reuse: false, ports: t.ports });
    assert.deepEqual(recaptured.unknowns.map((u) => u.status), ["dismissed"]);
  } finally {
    t.remove();
  }
});

test("captureRevision cancelled before starting runs nothing and records a cancelled run", async () => {
  const t = setup();
  try {
    const p = prepared();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), signal: controller.signal, ports: t.ports }));
    assert.equal(t.runtime.requests.length, 0);
    assert.equal(t.runs()[0]!.outcome, "cancelled");
  } finally {
    t.remove();
  }
});

test("captureRevision cancelled while exploring publishes nothing and closes mocks and runtime", async () => {
  const t = setup();
  try {
    const p = prepared();
    const controller = new AbortController();
    t.explorer.onExplore = () => controller.abort();
    let closed = 0;
    const mocks = new StaticMockEngine();
    const open = mocks.openSession.bind(mocks);
    mocks.openSession = async (o) => { const session = await open(o); const close = session.close.bind(session); session.close = async () => { closed++; return close(); }; return session; };
    await assert.rejects(captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), signal: controller.signal, ports: { ...t.ports, mocks } }));
    assert.deepEqual(await t.store.list(), []);
    assert.equal(closed, 1);
    assert.deepEqual(t.runtime.disposed, ["fake-1"]);
    assert.equal(t.runs()[0]!.outcome, "cancelled");
  } finally {
    t.remove();
  }
});

test("captureRevision closes the mock session and the runtime when the store cannot begin", async () => {
  const t = setup();
  try {
    const p = prepared();
    let closed = 0;
    const mocks = new StaticMockEngine();
    const open = mocks.openSession.bind(mocks);
    mocks.openSession = async (o) => { const session = await open(o); session.close = async () => { closed++; }; return session; };
    const broken: SnapshotStore = {
      read: (k) => t.store.read(k), list: (f) => t.store.list(f), readArtifact: (k, r) => t.store.readArtifact(k, r),
      findReusable: async () => undefined, begin: async () => { throw new Error("disk full"); },
    };
    await assert.rejects(captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), ports: { ...t.ports, mocks, store: () => broken } }), /disk full/);
    assert.equal(closed, 1);
    assert.deepEqual(t.runtime.disposed, ["fake-1"]);
    assert.equal(t.runs()[0]!.outcome, "failed");
  } finally {
    t.remove();
  }
});

test("captureRevision returns the snapshot another run published first", async () => {
  const t = setup();
  try {
    const p = prepared();
    const winner = await captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), ports: t.ports });
    // A second run that started before the first one published: its lookup missed, and its partial capture
    // never replaces the complete one.
    t.explorer.status = "partial";
    const late: SnapshotStore = {
      read: (k) => t.store.read(k), list: (f) => t.store.list(f), readArtifact: (k, r) => t.store.readArtifact(k, r), begin: (k) => t.store.begin(k),
      findReusable: async () => undefined,
    };
    const loser = await captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), ports: { ...t.ports, store: () => late }, fixtures: p.fixtures });
    const outcome = loser.published;
    assert.ok(outcome && !outcome.published);
    assert.equal(loser.reused, true);
    assert.deepEqual(loser.snapshot, winner.snapshot);
  } finally {
    t.remove();
  }
});

test("captureRevision does not reuse a capture with automatic forms when they are denied, nor the reverse", async () => {
  const t = setup();
  try {
    const p = prepared();
    const { mocks: _, ...ports } = t.ports;
    const capture = (limits?: { destructiveActions: "deny" }) => captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), ports, ...(limits ? { limits } : {}) });
    const automatic = await capture();
    const denied = await capture({ destructiveActions: "deny" });
    assert.equal(denied.reused, false);
    assert.notDeepEqual(denied.snapshot.key, automatic.snapshot.key);
    assert.equal(t.explorer.inputs[1]!.limits.destructiveActions, "deny");
    assert.deepEqual([(await capture()).snapshot.key, (await capture({ destructiveActions: "deny" })).snapshot.key], [automatic.snapshot.key, denied.snapshot.key]);
    assert.equal(t.explorer.inputs.length, 2, "each one is still reused for itself");
  } finally {
    t.remove();
  }
});

test("captureRevision passes an explicit destructive allowlist and nothing else", async () => {
  const t = setup();
  try {
    const p = prepared();
    await captureRevision({ projectDir: t.projectDir, prepared: p, consent: consentFor(p), limits: { destructiveActions: "allowlist", allowlist: ["ac_0123456789abcdef"] }, ports: t.ports });
    assert.deepEqual([t.explorer.inputs[0]!.limits.destructiveActions, t.explorer.inputs[0]!.limits.allowlist], ["allowlist", ["ac_0123456789abcdef"]]);
  } finally {
    t.remove();
  }
});

test("resolveUnknowns asks only what the caller passes, skips a stale fragment without blocking the rest, and measures its calls", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "chipchop-v2-resolve-"));
  try {
    const fresh = sampleUnknown();
    const stale = { ...sampleUnknown(), id: "un_00000000000000aa", fragments: [{ file: "app/gone.js", range: { startLine: 1 }, hash: "sha256:" + "0".repeat(64) }] };
    const asked: ResolutionTask[][] = [];
    let calls = 0;
    const session = {
      totals: () => ({ invocations: calls, usage: { ...sampleRunMetrics().ai.usage } }),
      run: async (tasks: readonly ResolutionTask[]) => { asked.push([...tasks]); calls += tasks.length; return tasks.map((task) => ({ unknown: task.unknown, skipped: "consent-missing" as const })); },
    } as unknown as ResolutionSession;
    const tree = memoryTree(BASE_COMMIT, { "app/contacts/contacts.service.js": `${"\n".repeat(30)}return $http.get(base + kind)\n` });
    const result = await resolveUnknowns({ projectDir, revision: sampleRevision(BASE_COMMIT), unknowns: [stale, fresh], session, ports: { sourceTree: async () => tree, chipchop: "test" } });
    assert.deepEqual(asked.map((tasks) => tasks.map((x) => x.unknown.id)), [[fresh.id]]);
    assert.deepEqual(result.tasks.map((x) => x.unknown.id), [fresh.id], "the caller can reject a proposal with session.reject(task)");
    assert.deepEqual(result.skipped.map((x) => [x.unknown.id, x.reason]), [[stale.id, "fragment-unavailable"]]);
    assert.equal(result.metrics.command, "ai-resolve");
    assert.deepEqual(result.metrics.ai.invocations, { status: "measured", value: 1, unit: "count", source: "chip-chop" });
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("with the page in a subfolder, only relative requests are files of that folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-v2-assets-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
    git("init", "-q", "-b", "main");
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app/index.html"), '<html ng-app="app"><body><script src="app.js"></script></body></html>');
    writeFileSync(join(dir, "app/app.js"), `angular.module("app", []).run(function ($http) {
      $http.get("relative.json");
      $http.get("/absolute.json");
      $http.get("/root.json");
      $http.get("both.json");
      $http.get("/both.json");
    });`);
    for (const file of ["app/relative.json", "app/absolute.json", "app/both.json", "root.json"]) writeFileSync(join(dir, file), "{}");
    git("add", "-A");
    git("commit", "-qm", "init");
    const recipe: BuildRecipe = { packageManager: "none", serve: { kind: "static", dir: ".", entry: "app/index.html" }, origin: "manual", evidence: [] };
    const prepared = await prepareRevision({ projectDir: dir, ref: "main", recipe });
    assert.deepEqual([...prepared.staticAssetRequests ?? []].sort(), ["GET /relative.json", "GET /root.json"]);
    for (const path of ["/absolute.json", "/both.json"]) assert.ok(prepared.missingFixtures.some((u) => u.summary.includes(path)), path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

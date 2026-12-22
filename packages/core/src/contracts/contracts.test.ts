import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import {
  CONTRACTS_VERSION, DEFAULT_NETWORK_POLICY, DEFAULT_RESOLUTION_BUDGET, canonicalJson, contentHash, fixtureHashes, hashSegment,
  mayAttempt, normalizeRoutePattern, resolveEngineMode, routeId, stateId, transitionId, storageLayout, unknownId, validateContract, validateRef,
  assertContract, ContractValidationError, isCompatibleSchemaVersion,
  type FrameworkAdapter, type RevisionSnapshot,
} from "./index.js";
import {
  BASE_COMMIT, HEAD_COMMIT, sampleComparison, sampleFixtureSet, sampleInventory, sampleRecipe, sampleRevision, sampleRunMetrics,
  sampleSnapshot, sampleUnknown, STATES, writeCitedFiles,
} from "./testing/fixtures.js";
import {
  FakeResolver, FakeRuntimeProvider, IdOnlyComparator, InMemorySnapshotStore, ScriptedExplorer, StaticMockEngine, memoryTree,
} from "./testing/fakes.js";
import { adapterConformance, comparatorConformance, mockEngineConformance, snapshotStoreConformance } from "./testing/conformance.js";
import { createMetricsRecorder, usageFromLegacy } from "../metrics/recorder.js";

// ---------- Fixtures validate against the schemas (types and schemas agree) ----------

test("contract fixtures are valid against the v1 JSON Schemas", () => {
  assert.deepEqual(validateContract("revision", sampleRevision()), []);
  assert.deepEqual(validateContract("inventory", sampleInventory(BASE_COMMIT)), []);
  assert.deepEqual(validateContract("inventory", sampleInventory(HEAD_COMMIT)), []);
  assert.deepEqual(validateContract("fixtureSet", sampleFixtureSet()), []);
  assert.deepEqual(validateContract("unknown", sampleUnknown()), []);
  assert.deepEqual(validateContract("snapshot", sampleSnapshot(BASE_COMMIT)), []);
  assert.deepEqual(validateContract("snapshot", sampleSnapshot(HEAD_COMMIT, { contactStatus: "blocked" })), []);
  assert.deepEqual(validateContract("comparison", sampleComparison()), []);
  assert.deepEqual(validateContract("runMetrics", sampleRunMetrics()), []);
  assert.deepEqual(validateRef("urn:chip-chop:contract:v1:revision#/$defs/buildRecipe", sampleRecipe()), []);
});

test("schemas reject what the contracts forbid", () => {
  const bad = (kind: Parameters<typeof validateContract>[0], data: unknown, why: string) =>
    assert.notDeepEqual(validateContract(kind, data), [], why);
  bad("fixtureSet", { ...sampleFixtureSet(), synthetic: false }, "fixtures must be synthetic");
  bad("revision", { ...sampleRevision(), commit: "main" }, "a branch name is not a commit");
  bad("revision", { ...sampleRevision(), schemaVersion: "2.0.0" }, "another major version");
  const snapshot = sampleSnapshot();
  bad("snapshot", { ...snapshot, states: [{ ...snapshot.states[0], id: "Contacts page" }] }, "state ids are hashes, not visible text");
  bad("unknown", { ...sampleUnknown(), producer: "someone" }, "producer names a workstream");
  bad("unknown", { ...sampleUnknown(), fragments: [{ file: "../secrets.env", hash: contentHash("x") }] }, "paths stay inside the repo");
  bad("runMetrics", { ...sampleRunMetrics(), ai: { ...sampleRunMetrics().ai, invocations: { status: "measured", value: 3, unit: "count" } } }, "a measurement names its source");
  assert.notDeepEqual(
    validateRef("urn:chip-chop:contract:v1:revision#/$defs/buildRecipe", { ...sampleRecipe(), serve: { kind: "command", command: "npm start", url: "https://prod.example.com" } }),
    [], "serve URLs are local only",
  );
});

test("assertContract parses or throws a typed error", () => {
  assert.equal(assertContract("unknown", sampleUnknown()).id, sampleUnknown().id);
  assert.throws(() => assertContract("unknown", { id: 1 }), ContractValidationError);
});

test("schema versions: same major is readable, another major is not", () => {
  assert.ok(isCompatibleSchemaVersion(CONTRACTS_VERSION));
  assert.ok(isCompatibleSchemaVersion("1.7.0"));
  assert.ok(!isCompatibleSchemaVersion("2.0.0"));
  assert.ok(!isCompatibleSchemaVersion("1.0"));
});

// ---------- Deterministic ids ----------

test("route patterns normalize across router syntaxes", () => {
  for (const p of ["/contacts/:id", "contacts/{id}", "#!/contacts/:id/", "/contacts//:id?tab=1", "/contacts/<id>", "/contacts/{id:int}"]) {
    assert.equal(normalizeRoutePattern(p), "/contacts/:id", p);
  }
  assert.equal(normalizeRoutePattern(""), "/");
  assert.equal(normalizeRoutePattern("/contacts/:id?"), "/contacts/:id?");
  assert.equal(normalizeRoutePattern("/contacts/{id?}"), "/contacts/:id?");
  assert.equal(normalizeRoutePattern("/contacts/:id?/edit"), "/contacts/:id?/edit");
  assert.equal(normalizeRoutePattern("/contacts/:id?/edit?tab=1"), "/contacts/:id?/edit");
  assert.notEqual(routeId("/contacts/:id?"), routeId("/contacts/:id"));
  assert.equal(routeId("/contacts/{id}"), routeId("#!/contacts/:id"));
  assert.notEqual(routeId("/contacts/:id"), routeId("/contacts"));
});

test("state ids depend on route, kind, variant and parent; never on titles", () => {
  const a = stateId({ routeId: routeId("/contacts"), kind: "page", variant: "default" });
  assert.match(a, /^st_[0-9a-f]{16}$/);
  assert.equal(a, stateId({ routeId: routeId("contacts/"), kind: "page", variant: "default" }));
  assert.notEqual(a, stateId({ routeId: routeId("/contacts"), kind: "page", variant: "empty" }));
  const withTitle = sampleSnapshot().states.find((s) => s.id === STATES.contacts)!;
  assert.equal(withTitle.id, a);
});

test("transition ids tell apart actions that differ only by their value", () => {
  const from = stateId({ routeId: routeId("/contacts"), kind: "page", variant: "default" });
  const press = (value: string) => transitionId(from, { kind: "press", locator: { role: "dialog" }, value });
  assert.notEqual(press("Enter"), press("Escape"));
  const pick = (value: string) => transitionId(from, { kind: "select", locator: { testId: "sort" }, value });
  assert.notEqual(pick("name"), pick("date"));
  assert.equal(transitionId(from, { kind: "click", locator: { testId: "row" } }), transitionId(from, { kind: "click", locator: { testId: "row" }, value: "ignored" }));
});

test("canonical JSON and hashes ignore key order and undefined fields", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: undefined, c: [2, 1] } }), '{"a":{"c":[2,1]},"b":1}');
  assert.equal(contentHash({ a: 1, b: 2 }), contentHash({ b: 2, a: 1 }));
  assert.match(contentHash("x"), /^sha256:[0-9a-f]{64}$/);
  assert.throws(() => canonicalJson({ n: Number.NaN }));
});

test("unknown ids deduplicate the same question whatever the fragment order", () => {
  const f1 = { file: "a.js", range: { startLine: 1 }, hash: contentHash("a") };
  const f2 = { file: "b.js", hash: contentHash("b") };
  assert.equal(unknownId("dynamic-endpoint", [f1, f2]), unknownId("dynamic-endpoint", [f2, f1]));
  assert.notEqual(unknownId("dynamic-endpoint", [f1]), unknownId("dynamic-route", [f1]));
});

test("fixture hashes: answers change fixtureHash only; matches change both", () => {
  const set = sampleFixtureSet();
  const { contractHash: _c, fixtureHash: _f, ...body } = set;
  const answer = structuredClone(body);
  answer.handlers[0]!.behavior = { kind: "static", response: { status: 401 } };
  const asked = structuredClone(body);
  asked.handlers[0]!.match.urlPattern = "/api/session";
  assert.equal(fixtureHashes(answer).contractHash, set.contractHash);
  assert.notEqual(fixtureHashes(answer).fixtureHash, set.fixtureHash);
  assert.notEqual(fixtureHashes(asked).contractHash, set.contractHash);
  const reordered = { ...structuredClone(body), handlers: [...body.handlers].reverse() };
  assert.equal(fixtureHashes(reordered).contractHash, set.contractHash, "handler order does not change the contract");
});

test("snapshot keys do not depend on branch names", () => {
  const a = sampleSnapshot(BASE_COMMIT);
  const b: RevisionSnapshot = { ...sampleSnapshot(BASE_COMMIT), revision: sampleRevision(BASE_COMMIT, "renamed-branch") };
  assert.deepEqual(a.key, b.key);
});

// ---------- Storage layout ----------

test("storage layout keeps legacy files and adds v2 folders under .chipchop", () => {
  const l = storageLayout("/work/app");
  assert.equal(l.committed.config, join("/work/app", ".chipchop", "config.yaml"));
  assert.equal(l.legacy.reports, join("/work/app", ".chipchop", "reports"));
  const key = sampleSnapshot().key;
  assert.equal(l.snapshots.dir(key), join("/work/app", ".chipchop", "snapshots", BASE_COMMIT, hashSegment(key.scenarioHash), hashSegment(key.captureHash)));
  assert.equal(l.cache.inventory(BASE_COMMIT, "angularjs", "1.0.0"), join("/work/app", ".chipchop", "cache", "inventory", BASE_COMMIT, "angularjs@1.0.0.json"));
  assert.throws(() => l.snapshots.dir({ ...key, commit: "main" }));
  assert.throws(() => l.comparisons.dir("../escape"));
  assert.throws(() => l.cache.inventory(BASE_COMMIT, "../x", "1"));
});

// ---------- Shared rules ----------

test("engine flag: env beats config, anything unknown means legacy", () => {
  assert.equal(resolveEngineMode(undefined, {}), "legacy");
  assert.equal(resolveEngineMode({ engine: "v2" }, {}), "v2");
  assert.equal(resolveEngineMode({ engine: "v2" }, { CHIPCHOP_ENGINE: "legacy" }), "legacy");
  assert.equal(resolveEngineMode({}, { CHIPCHOP_ENGINE: "V2" }), "v2");
  assert.equal(resolveEngineMode({ engine: "v3" }, { CHIPCHOP_ENGINE: "nope" }), "legacy");
});

test("network policy denies by default and only lets the app's static files through", () => {
  assert.equal(DEFAULT_NETWORK_POLICY.default, "deny");
  assert.deepEqual(DEFAULT_NETWORK_POLICY.allow.map((r) => r.match.kind), ["app-origin"]);
  assert.ok(!DEFAULT_NETWORK_POLICY.allow[0]!.resourceTypes!.some((t) => t === "xhr" || t === "fetch"));
});

test("an unknown is not attempted again without new evidence or authorization", () => {
  const u = sampleUnknown();
  assert.ok(mayAttempt(u));
  const tried = { ...u, attempts: [{ at: "2026-01-15T09:00:00.000Z", resolver: "ai" as const, outcome: "rejected-invalid" as const, contextHash: u.contextHash }] };
  assert.ok(!mayAttempt(tried));
  assert.ok(mayAttempt(tried, { authorized: true }));
  assert.ok(mayAttempt({ ...tried, contextHash: contentHash("new evidence") }));
  assert.ok(!mayAttempt({ ...u, status: "resolved-manual" }, { authorized: true }));
  assert.equal(DEFAULT_RESOLUTION_BUDGET.maxRepairs, 1);
});

// ---------- Doubles compose into the target flow with zero AI ----------

test("target flow over the doubles: runtime → mocks → explore → snapshot → compare, zero AI", async () => {
  const runtime = new FakeRuntimeProvider();
  const mocks = new StaticMockEngine();
  const store = new InMemorySnapshotStore();
  const resolver = new FakeResolver();
  const keys = [];
  for (const commit of [BASE_COMMIT, HEAD_COMMIT]) {
    const revision = sampleRevision(commit);
    const session = await runtime.start({
      projectDir: "/work/app", revision, recipe: sampleRecipe(), reuseBuild: true,
      consent: { scope: "execute", commands: ["npm ci"], recipeHash: revision.buildRecipeHash, grantedAt: revision.resolvedAt, grantedBy: "user" },
    });
    const info = await session.whenReady();
    const mockSession = await mocks.openSession({ fixtures: sampleFixtureSet(), sessionId: info.id, policy: DEFAULT_NETWORK_POLICY, appOrigin: new URL(info.baseUrl!).origin });
    const expected = sampleSnapshot(commit);
    const explorer = new ScriptedExplorer({ status: "complete", states: expected.states, transitions: expected.transitions, coverage: expected.coverage, unknowns: [], diagnostics: [] });
    const writer = await store.begin(expected.key);
    const result = await explorer.explore({
      runtime: info, mocks: mockSession, inventory: sampleInventory(commit), fixtures: sampleFixtureSet(),
      viewports: expected.environment.viewports, limits: { strategy: "bfs", maxDurationMs: 1000, maxDepth: 2, maxActions: 10, maxStates: 10, destructiveActions: "deny" },
      artifacts: writer.artifacts,
    });
    assert.equal((await writer.publish(await writeCitedFiles(writer, { ...expected, states: result.states, transitions: result.transitions }))).published, true);
    keys.push(expected.key);
    await mockSession.close();
    await session.dispose();
  }
  const [base, head] = await Promise.all(keys.map((k) => store.read(k)));
  const report = await new IdOnlyComparator().compare(base!, head!, { readArtifact: async () => new Uint8Array() });
  assert.deepEqual(report.added, sampleComparison().added);
  assert.deepEqual(report.removed, sampleComparison().removed);
  assert.equal(resolver.calls, 0, "the main path never calls AI");
  assert.equal(runtime.disposed.length, 2);
});

test("a failed build ends the runtime session without calling AI", async () => {
  const runtime = new FakeRuntimeProvider({ failWith: "build-failed" });
  const resolver = new FakeResolver();
  const revision = sampleRevision();
  const session = await runtime.start({
    projectDir: "/work/app", revision, recipe: sampleRecipe(), reuseBuild: false,
    consent: { scope: "execute", commands: [], recipeHash: revision.buildRecipeHash, grantedAt: revision.resolvedAt, grantedBy: "user" },
  });
  await assert.rejects(session.whenReady());
  assert.equal(session.info().failure?.code, "build-failed");
  assert.equal(resolver.calls, 0);
});

test("runtime isolation: unisolated runs need their own consent for the same recipe", async () => {
  const revision = sampleRevision();
  const consent = { scope: "execute" as const, commands: ["npm ci"], recipeHash: revision.buildRecipeHash, grantedAt: revision.resolvedAt, grantedBy: "user" as const };
  const base = { projectDir: "/work/app", revision, recipe: sampleRecipe(), consent, reuseBuild: false };
  const runtime = new FakeRuntimeProvider({ canIsolate: false });
  const refused = await runtime.start(base);
  await assert.rejects(refused.whenReady());
  assert.equal(refused.info().failure?.code, "isolation-unavailable", "distinct from consent-missing");
  const otherRecipe = await runtime.start({ ...base, unisolatedConsent: { scope: "run-unisolated", recipeHash: contentHash("another recipe"), grantedAt: revision.resolvedAt, grantedBy: "user" } });
  assert.equal(otherRecipe.info().failure?.code, "isolation-unavailable");
  const allowed = await runtime.start({ ...base, unisolatedConsent: { scope: "run-unisolated", recipeHash: revision.buildRecipeHash, grantedAt: revision.resolvedAt, grantedBy: "user" } });
  assert.equal((await allowed.whenReady()).isolation, "unisolated");
  assert.equal((await (await new FakeRuntimeProvider().start(base)).whenReady()).isolation, "isolated");
  const noCommands = { ...base, recipe: { ...sampleRecipe(), install: undefined } };
  assert.equal((await (await new FakeRuntimeProvider({ canIsolate: false }).start(noCommands)).whenReady()).isolation, "not-needed");
});

test("static files: full list for static serving, only confirmed candidates for a command server", async () => {
  const revision = sampleRevision();
  const consent = { scope: "execute" as const, commands: [], recipeHash: revision.buildRecipeHash, grantedAt: revision.resolvedAt, grantedBy: "user" as const };
  const files = ["/app/views/list.html", "/app/views/detail.html"];
  const start = (serve: ReturnType<typeof sampleRecipe>["serve"]) =>
    new FakeRuntimeProvider({ files }).start({ projectDir: "/work/app", revision, recipe: { ...sampleRecipe(), serve }, consent, reuseBuild: false });
  const asStatic = await start({ kind: "static", dir: "." });
  assert.deepEqual(await asStatic.staticFiles!(), [...files].sort());
  const asCommand = await start({ kind: "command", command: "npm start", url: "http://localhost:8080" });
  assert.equal(await asCommand.staticFiles!(), undefined, "no candidates: nothing is allowed");
  assert.deepEqual(await asCommand.staticFiles!(["/app/views/list.html", "/api/report.html"]), ["/app/views/list.html"]);
  await asCommand.dispose();
  await assert.rejects(asCommand.staticFiles!(["/app/views/list.html"]), "only a ready session answers");
});

// ---------- Metrics never invent numbers ----------

test("metrics recorder measures phases and leaves the rest as not-measured", async () => {
  let t = 0;
  const rec = createMetricsRecorder({ runId: "r1", engine: "legacy", command: "compare", commits: [BASE_COMMIT], chipchop: "0.4.19", clock: () => (t += 25) });
  await rec.phase("build", async () => "ok");
  await assert.rejects(rec.phase("capture", async () => { throw new Error("boom"); }));
  rec.skip("ai-resolve");
  const m = rec.finish("failed");
  assert.deepEqual(validateContract("runMetrics", m), []);
  assert.deepEqual(m.phases.map((p) => [p.phase, p.outcome]), [["build", "ok"], ["capture", "failed"], ["ai-resolve", "skipped"]]);
  assert.deepEqual(m.phases[0]!.durationMs, { status: "measured", value: 25, unit: "ms", source: "performance.now" });
  assert.deepEqual(m.ai.invocations, { status: "not-measured" });
});

test("legacy AI usage maps to measurements without inventing cost", () => {
  const codex = usageFromLegacy({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }, "codex", 1);
  assert.equal(codex.costUsd.status, "not-reported");
  assert.deepEqual(codex.outputTokens, { status: "measured", value: 20, unit: "tokens", source: "codex cli output" });
  const none = usageFromLegacy(null, "copilot", 2);
  assert.equal(none.inputTokens.status, "not-reported");
  assert.deepEqual(none.calls, { status: "measured", value: 2, unit: "count", source: "chip-chop" });
});

// ---------- Conformance suites, proven against the doubles ----------

snapshotStoreConformance(() => new InMemorySnapshotStore());
comparatorConformance(() => new IdOnlyComparator());
mockEngineConformance(() => new StaticMockEngine());

/** A toy adapter that "reads" a route table file. Only here to prove the adapter suite. */
const toyAdapter = (): FrameworkAdapter => ({
  id: "toy", version: "0.0.0", frameworks: ["generic"],
  detect: async () => null,
  detectRecipe: async () => null,
  analyze: async ({ tree }) => {
    const inventory = sampleInventory(tree.commit);
    const files = await tree.list();
    const fileHashes = Object.fromEntries(await Promise.all(files.map(async (f) => [f, await tree.hash(f)] as const)));
    const broken = [];
    for (const f of files) {
      try { JSON.parse(await tree.read(f)); }
      catch { broken.push({ level: "warning" as const, code: "parser-syntax-error", message: `cannot parse ${f}`, file: f }); }
    }
    return { inventory, unknowns: [sampleUnknown()], fileHashes, diagnostics: broken, stats: { filesParsed: files.length, filesReused: 0, aiCalls: 0 } };
  },
});
adapterConformance(toyAdapter, [
  { name: "base commit", tree: memoryTree(BASE_COMMIT, { "routes.json": "[]" }) },
  {
    name: "broken file does not throw",
    tree: memoryTree(HEAD_COMMIT, { "routes.json": "{ not json" }),
    check: (out) => assert.equal(out.diagnostics[0]?.code, "parser-syntax-error"),
  },
]);

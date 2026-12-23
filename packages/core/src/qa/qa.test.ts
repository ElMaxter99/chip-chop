import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PNG } from "pngjs";
import { recordRun } from "../aiUsage.js";
import { DEFAULT_NETWORK_POLICY, V2_GITIGNORE_LINES, fixtureHashes, storageLayout, validateContract } from "../contracts/index.js";
import type { AnalyzeOutput, FrameworkAdapter, InterceptedRequest, MockSession, RunMetrics, SnapshotStore } from "../contracts/index.js";
import { adapterConformance, mockEngineConformance } from "../contracts/testing/conformance.js";
import { InMemorySnapshotStore } from "../contracts/testing/fakes.js";
import { BASE_COMMIT, REPO_ID, sampleRunMetrics, sampleSnapshot, writeCitedFiles } from "../contracts/testing/fixtures.js";
import { appendRunMetrics, createMetricsRecorder } from "../metrics/recorder.js";
import { makeRepo } from "../demoRepo.js";
import { prepareTarget } from "../runner.js";
import { validateCatalogDir } from "../validate.js";
import { artifactDifferences } from "./acceptance.js";
import { compareBenchmarks, legacyAiMetrics, summarize } from "./benchmark.js";
import { StatefulMockEngine } from "./doubles.js";
import { qaPolicy } from "./harness.js";
import { effectiveInstall, trackPreparation } from "./measure.js";
import {
  QA_REVISIONS, QA_SCENARIOS, fixturesRoot, listFiles, makeQaRepo, qaAdapterCases, qaExpected, qaFiles, qaFixtureSet, qaFlows, qaInventory, type QaRevision,
} from "./fixture.js";
import { personalData } from "./synthetic.js";

// ---------- The fixture is what it says it is ----------

test("qa-agenda: every scenario is a valid FixtureSet with up-to-date hashes", () => {
  for (const scenario of QA_SCENARIOS) {
    const set = qaFixtureSet(scenario);
    const { contractHash, fixtureHash, ...body } = set;
    assert.deepEqual({ contractHash, fixtureHash }, fixtureHashes(body), `${scenario}: recompute the hashes`);
    assert.equal(set.scenario.id, scenario);
  }
  assert.equal(new Set(QA_SCENARIOS.map((s) => qaFixtureSet(s).fixtureHash)).size, QA_SCENARIOS.length);
  assert.equal(qaFixtureSet("default").contractHash, qaFixtureSet("empty").contractHash, "same endpoints, other data");
  assert.notEqual(qaFixtureSet("default").contractHash, qaFixtureSet("missing-endpoint").contractHash);
});

test("qa-agenda: each revision changes exactly what it declares", () => {
  const base = qaFiles("base");
  const changed = (revision: QaRevision): string[] => {
    const files = qaFiles(revision);
    return [...new Set([...Object.keys(base), ...Object.keys(files)])].filter((f) => base[f] !== files[f]).sort();
  };
  assert.deepEqual(changed("css"), ["css/contacts.css"]);
  assert.deepEqual(changed("nav-changed"), ["app/contacts/form.controller.js"]);
  assert.deepEqual(changed("broken-build"), ["build.files.json"]);
  assert.deepEqual(changed("hanging-build"), ["build.mjs"]);
  assert.deepEqual(changed("route-added"), ["app/app.routes.js", "app/layout/layout.controller.js", "app/settings/settings.controller.js", "app/settings/settings.html", "build.files.json", "index.html"]);
  assert.deepEqual(changed("route-removed"), ["app/app.routes.js", "app/layout/layout.controller.js", "app/reports/reports.controller.js", "app/reports/reports.html", "build.files.json", "index.html"]);
});

test("qa-agenda: the ground truth names files, states and build inputs that exist in each revision", () => {
  for (const revision of QA_REVISIONS) {
    const files = qaFiles(revision);
    const expected = qaExpected(revision);
    for (const r of expected.routes) assert.match(files[r.file] ?? "", new RegExp(`"${r.name.replaceAll(".", "\\.")}"`), `${revision}: ${r.name}`);
    for (const c of [...expected.serviceCalls, ...expected.dynamicCalls]) assert.match(files[c.file] ?? "", /\$http/, `${revision}: ${c.file}`);
    const missing = (JSON.parse(files["build.files.json"]!) as string[]).filter((f) => !(f in files));
    assert.deepEqual(missing, expected.build === "fails" ? ["app/export/export.controller.js"] : []);
    assert.deepEqual(validateContract("inventory", qaInventory(revision, REPO_ID, BASE_COMMIT)), []);
  }
});

test("qa-agenda: the repository has the same commits on every machine, and a valid config", () => {
  const [a, b] = [makeQaRepo(), makeQaRepo()];
  try {
    assert.deepEqual(a.commits, b.commits);
    assert.equal(new Set(Object.values(a.commits)).size, QA_REVISIONS.length);
    assert.deepEqual(validateCatalogDir(a.dir).filter((i) => i.severity === "error" && /config/.test(i.file)), []);
    assert.deepEqual(readFileSync(join(a.dir, ".chipchop", ".gitignore"), "utf8").trim().split("\n"), [...V2_GITIGNORE_LINES]);
  } finally { a.remove(); b.remove(); }
});

test("fixtures of every workstream hold invented data only", () => {
  for (const file of listFiles(fixturesRoot).filter((f) => !f.includes("node_modules/"))) {
    assert.deepEqual(personalData(readFileSync(join(fixturesRoot, file), "utf8")), [], file);
  }
  const found = ["ana@gmail.com", "612 345 678", "12345678Z", "https://api.acme.io/v1", `ghp_${"a".repeat(36)}`].map((t) => personalData(t).length);
  assert.deepEqual(found, [1, 1, 1, 1, 1], "the check detects what it must");
  assert.deepEqual(personalData("qa@example.com 600 000 001 https://cdn.example.com/a.png http://localhost:4200"), []);
});

// ---------- Conformance: the QA doubles honour the ports, and the adapter cases can be met ----------

mockEngineConformance(() => new StatefulMockEngine());

/** Answers with the ground truth. It proves that the cases W1 will run are satisfiable, not that anything analyzes code. */
const oracle = (): FrameworkAdapter => ({
  id: "qa-oracle", version: "0.0.0", frameworks: ["angularjs"], detect: async () => null, detectRecipe: async () => null,
  analyze: async ({ tree }) => {
    const revision = QA_REVISIONS[Number(tree.commit[0]) - 1]!;
    return { inventory: qaInventory(revision, REPO_ID, tree.commit), unknowns: [], fileHashes: {}, diagnostics: [], stats: { filesParsed: 0, filesReused: 0, aiCalls: 0 } };
  },
});
adapterConformance(oracle, qaAdapterCases());

test("adapter cases reject an inventory that misses a route or invents one", async () => {
  const [base, , added] = qaAdapterCases();
  const output = async (revision: QaRevision): Promise<AnalyzeOutput> => ({ inventory: qaInventory(revision, REPO_ID, BASE_COMMIT), unknowns: [], fileHashes: {}, diagnostics: [], stats: { filesParsed: 0, filesReused: 0, aiCalls: 0 } });
  const [plain, withSettings] = [await output("base"), await output("route-added")];
  assert.throws(() => added!.check!(plain));
  assert.throws(() => base!.check!(withSettings));
});

// ---------- CRUD, isolation and policy of a stateful engine ----------

const APP = "http://127.0.0.1:4999";
const ask = (s: MockSession, method: InterceptedRequest["method"], path: string, body?: unknown, type: InterceptedRequest["resourceType"] = "xhr") =>
  s.handle({ method, url: path.startsWith("http") ? path : APP + path, headers: {}, resourceType: type, ...(body ? { body: JSON.stringify(body) } : {}) });
const open = (sessionId = "s", policy = DEFAULT_NETWORK_POLICY) => new StatefulMockEngine().openSession({ fixtures: qaFixtureSet("default"), sessionId, policy, appOrigin: APP });

test("crud: create, read, update, delete and reset; ids are deterministic and sessions do not mix", async () => {
  const [a, b] = [await open("a"), await open("b")];
  const json = async (s: MockSession, ...args: [InterceptedRequest["method"], string, unknown?]) => {
    const d = await ask(s, ...args);
    assert.equal(d.kind, "fulfill");
    return d.kind === "fulfill" ? { status: d.response.status, body: d.response.json as never } : assert.fail();
  };
  const created = await json(a, "POST", "/api/contacts", { name: "Nora Inventada" });
  assert.equal(created.status, 201);
  assert.deepEqual(created, await json(b, "POST", "/api/contacts", { name: "Nora Inventada" }), "same request, same id in another session");
  const { id } = created.body as { id: string };
  assert.deepEqual((await json(a, "PUT", `/api/contacts/${id}`, { phone: "600 000 009" })).body, { id, name: "Nora Inventada", phone: "600 000 009" });
  assert.deepEqual((await json(b, "GET", `/api/contacts/${id}`)).body, { id, name: "Nora Inventada" });
  assert.equal((await json(a, "DELETE", `/api/contacts/${id}`)).status, 204);
  assert.equal((await json(a, "GET", `/api/contacts/${id}`)).status, 404);
  await b.reset();
  assert.equal(((await json(b, "GET", "/api/contacts")).body as unknown[]).length, 3);
});

test("templates pass only with a policy rule, only from the app and only to read", async () => {
  const policy = qaPolicy(["/app/list.html"]);
  assert.equal((await ask(await open(), "GET", "/app/list.html")).kind, "blocked");
  const s = await open("t", policy);
  assert.equal((await ask(s, "GET", "/app/list.html")).kind, "passthrough");
  assert.equal((await ask(s, "POST", "/app/list.html")).kind, "blocked");
  assert.equal((await ask(s, "GET", "https://cdn.example.com/app/list.html")).kind, "blocked");
  assert.equal((await ask(s, "GET", "/api/report.html")).kind, "blocked");
});

test("the npm install retry of a failed npm ci is measured as install, not as build", async () => {
  const phases = async (...commands: string[]): Promise<string[]> => {
    const rec = createMetricsRecorder({ runId: "retry", engine: "legacy", command: "compare", commits: [], chipchop: "qa" });
    const tracker = trackPreparation(rec, "npm ci --no-audit");
    for (const command of commands) tracker.line(`$ ${command}`);
    await tracker.end();
    return rec.finish("ok").phases.map((p) => p.phase);
  };
  assert.deepEqual(await phases("npm ci --no-audit", "npm install --no-audit"), ["install"]);
  assert.deepEqual(await phases("npm ci --no-audit", "npm install --no-audit", "npm run build"), ["install", "build"]);
  assert.deepEqual(await phases("npm ci --no-audit", "npm run build"), ["install", "build"]);
});

test("the install time of each ref is measured with the command that ref really runs", async () => {
  const dir = makeRepo();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=qa", "-c", "user.email=qa@example.com", ...args], { cwd: dir, stdio: "pipe" });
  const configure = (yaml: string) => appendFileSync(join(dir, ".chipchop", "config.yaml"), `\n${yaml}\n`);
  try {
    for (const [ref, install] of [["own-install", "node --version"], ["no-install", ""], ["overridden", "node --version"]] as const) {
      git("checkout", "-q", "-b", ref, "develop");
      configure(install ? `build: { install: "${install}", command: "node -p 1" }` : 'build: { command: "node -p 1" }');
      git("commit", "-qam", ref);
    }
    git("checkout", "-q", "develop");
    configure('build: { install: "node -p 2", command: "node -p 1" }\nbranchOverrides: { overridden: { build: { install: "node -p 3" } } }');

    for (const [ref, install, expected] of [
      ["own-install", "node --version", ["checkout", "install", "build", "boot"]],
      ["no-install", undefined, ["checkout", "build", "boot"]],
      ["overridden", "node -p 3", ["checkout", "install", "build", "boot"]],
    ] as const) {
      assert.equal(effectiveInstall(dir, ref), install, ref);
      const rec = createMetricsRecorder({ runId: ref, engine: "legacy", command: "compare", commits: [], chipchop: "qa" });
      const tracker = trackPreparation(rec, effectiveInstall(dir, ref));
      const target = await prepareTarget({ hostAppDir: dir, target: { label: ref, ref }, catalog: "auto", install: true, keepWorktree: false, log: tracker.line });
      await target.cleanup();
      await tracker.end();
      assert.deepEqual(rec.finish("ok").phases.map((p) => p.phase), expected, ref);
    }
    assert.equal(git("worktree", "list").toString().trim().split("\n").length, 1, "no checkout is left behind");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the comparison of two runs sees a changed pixel, another encoding, other content and a missing file", () => {
  const png = new PNG({ width: 2, height: 2 });
  png.data.fill(255);
  const [image, recoded] = [PNG.sync.write(png), PNG.sync.write(png, { deflateLevel: 0 })];
  png.data[4] = 0;
  const run = (...files: [string, Buffer][]): Map<string, Buffer> => new Map(files);
  const base = run(["a.png", image], ["b.json", Buffer.from("[]")]);
  assert.deepEqual(artifactDifferences(base, base), []);
  assert.deepEqual(artifactDifferences(base, run(["a.png", PNG.sync.write(png)], ["b.json", Buffer.from("[1]")])), ["a.png: 1 pixels differ: 1,0 ffffffff>00ffffff", "b.json: different content"]);
  assert.deepEqual(artifactDifferences(base, run(["a.png", recoded])), ["a.png: same pixels, encoded in other bytes", "b.json: only in one run"]);
});

test("qa flows only use synthetic values and robust locators", () => {
  for (const flow of qaFlows()) {
    assert.equal(flow.steps[0]?.kind, "goto", flow.id);
    for (const step of flow.steps.slice(1)) assert.ok(step.locator?.testId, `${flow.id}: ${step.kind}`);
  }
});

// ---------- Snapshots across interrupted runs (regression of the publish rules) ----------

test("a cancelled run is readable, never reused, and gives way to a complete one", async () => {
  const store: SnapshotStore = new InMemorySnapshotStore();
  const complete = sampleSnapshot(BASE_COMMIT);
  await (await store.begin(complete.key)).publish({ ...complete, status: "cancelled" });
  assert.equal(await store.findReusable(complete.key), undefined);
  const writer = await store.begin(complete.key);
  const outcome = await writer.publish(await writeCitedFiles(writer, complete));
  assert.deepEqual([outcome.published, outcome.published && outcome.replaced], [true, "cancelled"]);
  assert.ok(await store.findReusable(complete.key));
});

// ---------- Benchmarks do not invent ----------

const run = (project: string, ms: number, extra: Partial<RunMetrics> = {}): RunMetrics => ({
  ...sampleRunMetrics(), notes: [`project: ${project}`],
  phases: [{ phase: "build", startedAt: "2026-01-15T09:00:00.000Z", outcome: "ok", durationMs: { status: "measured", value: ms, unit: "ms", source: "test" } }], ...extra,
});

test("RunMetrics survive runs.jsonl and are summarized by project, engine and command", () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-qa-metrics-"));
  try {
    const file = storageLayout(dir).metrics.runs;
    for (const ms of [30, 10, 20, 40]) appendRunMetrics(file, run("p", ms));
    appendRunMetrics(file, run("p", 5, { engine: "legacy" }));
    const read = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as RunMetrics);
    for (const m of read) assert.deepEqual(validateContract("runMetrics", m), []);
    const [v2, legacy] = summarize(read);
    assert.deepEqual(v2!.phases.build, { n: 4, min: 10, median: 25, max: 40 });
    assert.deepEqual([legacy!.engine, legacy!.runs], ["legacy", 1]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AI totals separate what was reported from what was not", () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-qa-ai-"));
  try {
    assert.deepEqual(legacyAiMetrics(dir, { chipchop: "0", label: "x" }), []);
    mkdirSync(join(dir, ".chipchop"));
    const at = "2026-01-15T09:00:10.000Z";
    recordRun(dir, { at, stage: "discover", provider: "claude", model: "m", ms: 4000, ok: true, usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 1, costUsd: 0.25 } });
    recordRun(dir, { at, stage: "discover", provider: "codex", model: "", ms: 6000, ok: true, usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 } });
    recordRun(dir, { at, stage: "discover", provider: "copilot", model: "", ms: 1000, ok: false, usage: null });
    writeFileSync(join(dir, ".chipchop", "ai-usage.jsonl"), readFileSync(join(dir, ".chipchop", "ai-usage.jsonl"), "utf8") + "{broken\n");
    const runs = legacyAiMetrics(dir, { chipchop: "0", label: "x" });
    assert.equal(runs.length, 3);
    assert.ok(!JSON.stringify(runs).includes(dir), "no path of the project in the output");
    assert.ok(runs[0]!.notes!.some((n) => n.includes("1 unreadable")));
    const [group] = summarize(runs);
    assert.deepEqual(group!.ai.costUsd, { value: 0.25, reported: 1, missing: 2 });
    assert.deepEqual(group!.ai.inputTokens, { value: 156, reported: 2, missing: 1 });
    assert.deepEqual(group!.ai.invocations, { value: 3, reported: 3, missing: 0 });
    assert.deepEqual(group!.ai.aiCredits, { reported: 0, missing: 3 }, "nobody reported it: no value, not zero");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("before/after is refused unless project, environment and sample size allow it", () => {
  const three = (project: string, ms: number, extra: Partial<RunMetrics> = {}) => [ms - 1, ms, ms + 1].map((n) => run(project, n, extra));
  assert.deepEqual(compareBenchmarks(three("p", 100), three("p", 50)).deltas.map((d) => d.medianChange), [-0.5]);
  const refused = (a: RunMetrics[], b: RunMetrics[]): string => {
    const r = compareBenchmarks(a, b);
    assert.deepEqual(r.deltas, []);
    return r.refused.join("; ");
  };
  assert.match(refused(three("p", 100), three("q", 50)), /p · snapshot: needs 3.*q · snapshot: needs 3/);
  assert.match(refused(three("p", 100), three("p", 50).slice(1)), /needs 3/);
  assert.match(refused(three("p", 100), three("p", 50, { environment: { os: "win32", node: "22", chipchop: "0" } })), /different environments/);
  assert.match(refused(three("p", 100), three("p", 50, { outcome: "failed" })), /needs 3/);
  assert.match(refused(three("p", 0).map((m) => run("p", 0, { runId: m.runId })), three("p", 50)), /too small/);
  const mixed = compareBenchmarks([...three("p", 100), ...three("p", 9, { command: "other" })], three("p", 50));
  assert.deepEqual([mixed.deltas.length, mixed.refused.length], [1, 1], "commands are never mixed");
});

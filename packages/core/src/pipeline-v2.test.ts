import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { contentHash, DEFAULT_EXPLORATION_LIMITS, recipeHash, unknownId } from "./contracts/index.js";
import { FakeRuntimeProvider, ScriptedExplorer } from "./contracts/testing/fakes.js";
import { sampleEnvironment, sampleFixtureSet, sampleRecipe, sampleSnapshot, sampleUnknown } from "./contracts/testing/fixtures.js";
import { prepareV2, resolveUnknownsV2, snapshotV2 } from "./pipeline-v2.js";
import { GitRuntimeProvider } from "./runtime/index.js";
import { confirmStaticFiles } from "./runtime/static-resources.js";
import { artifactReader, DiskSnapshotStore } from "./snapshots/index.js";
import { ResolutionSession, ResolutionStore } from "./resolver/index.js";
import { noCalls } from "./resolver/usage.js";
import type { UnknownResolver } from "./contracts/index.js";

test("same commit reuses disk snapshot without analysis, runtime, explorer or AI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chip-v2-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
    writeFileSync(join(dir, "index.html"), '<html ng-app="app"><script src="app.js"></script></html>');
    writeFileSync(join(dir, "app.js"), 'angular.module("app", ["ngRoute"]).config(function($routeProvider) { $routeProvider.when("/", {template: "hello"}); });');
    git("add", "."); git("commit", "-m", "app");
    const recipe = { ...sampleRecipe(), install: undefined, serve: { kind: "static" as const, dir: "." } };
    const { revision } = await prepareV2(dir, "HEAD", recipe);
    const environment = { ...sampleEnvironment(), buildRecipeHash: recipeHash(recipe) };
    const fixture = sampleFixtureSet();
    const expected = sampleSnapshot();
    let explores = 0, starts = 0;
    const scripted = new ScriptedExplorer({ status: "complete", states: [], transitions: [], coverage: expected.coverage, unknowns: [], diagnostics: [] });
    const explorer = { id: scripted.id, version: scripted.version, explore: async (...args: Parameters<typeof scripted.explore>) => { explores++; await args[0].artifacts.put("states/example/capture.txt", "capture", "text/plain"); return scripted.explore(...args); } };
    const real = new GitRuntimeProvider();
    const sessions: Awaited<ReturnType<typeof real.start>>[] = [];
    const runtime = { id: real.id, start: async (...args: Parameters<typeof real.start>) => { starts++; const s = await real.start(...args); sessions.push(s); return s; } };
    const events: string[] = [];
    const input = { projectDir: dir, revision, recipe, fixtures: fixture, environment, explorer, runtime, limits: DEFAULT_EXPLORATION_LIMITS, consent: { scope: "execute" as const, commands: [], recipeHash: recipeHash(recipe), grantedAt: new Date().toISOString(), grantedBy: "user" as const }, onEvent: (e: { type: string }) => events.push(e.type) };
    const first = await snapshotV2(input);
    const second = await snapshotV2(input);
    assert.equal(first.reused, false); assert.equal(second.reused, true);
    const read = artifactReader(new DiskSnapshotStore(dir));
    assert.equal(Buffer.from(await read(first.snapshot, "states/example/capture.txt")).toString(), "capture");
    assert.deepEqual(first.snapshot.artifacts, second.snapshot.artifacts);
    assert.equal(starts, 1); assert.equal(explores, 1);
    const metrics = readFileSync(join(dir, ".chipchop/metrics/runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(metrics.length, 3); assert.equal(metrics[2].ai.invocations.value, 0);
    assert.equal(metrics[2].phases.find((p: { phase: string }) => p.phase === "snapshot").reused, true);
    assert.ok(events.includes("snapshot"));
    const failed = { ...explorer, explore: async () => { throw new Error("explorer failed"); } };
    await assert.rejects(snapshotV2({ ...input, reuse: false, explorer: failed }), /explorer failed/);
    assert.equal(sessions.at(-1)?.info().lifecycle, "disposed");
    const controller = new AbortController();
    const cancelling = { ...explorer, explore: async () => { controller.abort(); return { status: "cancelled" as const, states: [], transitions: [], coverage: expected.coverage, unknowns: [], diagnostics: [] }; } };
    await assert.rejects(snapshotV2({ ...input, reuse: false, explorer: cancelling, signal: controller.signal }), { name: "AbortError" });
    assert.equal(sessions.at(-1)?.info().lifecycle, "disposed");
    const latest = readFileSync(join(dir, ".chipchop/metrics/runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(latest.map(m => m.outcome), ["ok", "ok", "ok", "failed", "cancelled"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("command server confirms the template URL under a nested served root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chip-v2-static-"));
  const server = createServer((req, res) => {
    if (req.url === "/views/list.html") res.end("<div>List</div>");
    else { res.statusCode = 404; res.end(); }
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
    mkdirSync(join(dir, "src/views"), { recursive: true });
    writeFileSync(join(dir, "src/index.html"), '<html ng-app="app"></html>');
    writeFileSync(join(dir, "src/app.js"), 'angular.module("app", ["ngRoute"]).config(function($routeProvider) { $routeProvider.when("/", {templateUrl: "views/list.html"}); });');
    writeFileSync(join(dir, "src/views/list.html"), "<div>List</div>");
    git("add", "."); git("commit", "-m", "app");
    const recipe = { ...sampleRecipe(), install: undefined, serve: { kind: "command" as const, command: "node server.js", url: origin } };
    const { revision } = await prepareV2(dir, "HEAD", recipe);
    const fake = new FakeRuntimeProvider({ baseUrl: origin });
    let candidates: readonly string[] = [];
    const runtime = { id: fake.id, start: async (...args: Parameters<typeof fake.start>) => {
      const session = await fake.start(...args);
      session.staticFiles = async (paths = []) => { candidates = paths; return confirmStaticFiles(dir, origin, paths, new AbortController().signal); };
      return session;
    } };
    const expected = sampleSnapshot();
    const explorer = new ScriptedExplorer({ status: "complete", states: [], transitions: [], coverage: expected.coverage, unknowns: [], diagnostics: [] });
    const probe = { ...explorer, id: explorer.id, version: explorer.version, explore: async (...args: Parameters<typeof explorer.explore>) => {
      assert.equal((await args[0].mocks.handle({ method: "GET", url: origin + "/views/list.html", headers: {}, resourceType: "xhr" })).kind, "passthrough");
      assert.equal((await args[0].mocks.handle({ method: "GET", url: origin + "/api/report.html", headers: {}, resourceType: "xhr" })).kind, "blocked");
      return explorer.explore(...args);
    } };
    await snapshotV2({ projectDir: dir, revision, recipe, fixtures: sampleFixtureSet(), environment: { ...sampleEnvironment(), buildRecipeHash: recipeHash(recipe) }, explorer: probe, runtime, limits: DEFAULT_EXPLORATION_LIMITS, consent: { scope: "execute", commands: ["node server.js"], recipeHash: recipeHash(recipe), grantedAt: new Date().toISOString(), grantedBy: "user" } });
    assert.ok(candidates.includes("/views/list.html"));
    assert.ok(candidates.includes("/src/views/list.html"));
    assert.equal(fake.disposed.length, 1);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); rmSync(dir, { recursive: true, force: true }); }
});

test("resolution metrics count only each invocation, even when a session is reused concurrently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chip-v2-usage-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
    writeFileSync(join(dir, "app.js"), 'angular.module("app", []);');
    git("add", "."); git("commit", "-m", "app");
    const { revision } = await prepareV2(dir, "HEAD", { ...sampleRecipe(), install: undefined, serve: { kind: "static", dir: "." } });
    let calls = 0;
    const resolver: UnknownResolver = { id: "fake", capabilities: { reportsTokens: true, reportsCost: true, enforcesHardBudget: true }, async resolve() {
      calls++; await new Promise(resolve => setTimeout(resolve, 10));
      return { kind: "failed", error: "test", usage: { ...noCalls(), calls: { status: "measured", value: 1, unit: "count", source: "test" }, inputTokens: { status: "measured", value: 12, unit: "tokens", source: "test" }, costUsd: { status: "measured", value: 0.1, unit: "usd", source: "test" } } };
    } };
    const session = new ResolutionSession({ resolver, store: new ResolutionStore(), consent: { scope: "ai", provider: "fake", maxCalls: 5, grantedAt: new Date().toISOString() } });
    const fragments: never[] = [];
    const unknown = { ...sampleUnknown(), fragments, id: unknownId("dynamic-endpoint", fragments), contextHash: contentHash(fragments) };
    const [first, second] = await Promise.all([resolveUnknownsV2(dir, revision, [unknown], session), resolveUnknownsV2(dir, revision, [unknown], session)]);
    assert.equal(calls, 1);
    assert.ok("outcome" in first[0]!);
    assert.ok("skipped" in second[0]!);
    const rows = readFileSync(join(dir, ".chipchop/metrics/runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(m => m.command === "ai-resolve");
    assert.deepEqual(rows.map(m => m.ai.invocations.value).sort(), [0, 1]);
    const paid = rows.find(m => m.ai.invocations.value === 1), skipped = rows.find(m => m.ai.invocations.value === 0);
    assert.equal(paid.ai.usage.inputTokens.value, 12); assert.equal(paid.ai.usage.costUsd.value, 0.1);
    assert.notEqual(skipped.ai.usage.costUsd.status, "measured");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

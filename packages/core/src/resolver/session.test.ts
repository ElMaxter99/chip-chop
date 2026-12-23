import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AngularJsAdapter } from "../adapters/angularjs/angularjs-adapter.js";
import { V2_GITIGNORE_LINES, contentHash, storageLayout, unknownId, validateContract } from "../contracts/index.js";
import type { AiConsent, PipelineEvent, ResolutionBudget, ResolutionOutcome, ResolutionTask, UnknownResolver } from "../contracts/index.js";
import { FakeResolver, memoryTree } from "../contracts/testing/fakes.js";
import { BASE_COMMIT, sampleRevision, sampleUnknown } from "../contracts/testing/fixtures.js";
import { createMetricsRecorder } from "../metrics/recorder.js";
import { ResolutionSession, type ResolutionResult, type ResolutionSessionOptions } from "./session.js";
import { ResolutionStore } from "./store.js";
import { canAskAi, createTask } from "./task.js";
import { noCalls } from "./usage.js";

const HANDLER = "urn:chip-chop:contract:v1:fixture-set#/$defs/handler";
const handler = { id: "contacts-report", match: { method: "GET", urlPattern: "/api/reports/:kind" }, behavior: { kind: "static", response: { status: 200, json: {} } }, version: 1, origin: "ai", evidence: [] };
const CODE = "return $http.get(base + kind)";

function task(name = "a"): ResolutionTask {
  const fragments = [{ file: `app/${name}.js`, hash: contentHash(name) }];
  return {
    unknown: { ...sampleUnknown(), id: unknownId("dynamic-endpoint", fragments), fragments, contextHash: contentHash(fragments) },
    fragments: [{ file: `app/${name}.js`, text: CODE }], expectedSchema: HANDLER, instructions: "Write one mock handler.",
  };
}
const consent = (extra: Partial<AiConsent> = {}): AiConsent => ({ scope: "ai", provider: "fake-resolver", maxCalls: 10, grantedAt: "2026-01-15T09:00:00.000Z", ...extra });
const answers = (...tasks: ResolutionTask[]) => new FakeResolver(Object.fromEntries(tasks.map((t) => [t.unknown.id, handler])));
const session = (resolver: UnknownResolver, extra: Partial<ResolutionSessionOptions> = {}) => new ResolutionSession({ resolver, store: new ResolutionStore(), consent: consent(), ...extra });
const summary = (results: ResolutionResult[]) => results.map((r) => ("skipped" in r ? r.skipped : r.outcome.kind));

/** Resolver with scripted cost and calls, to test the limits of the session. */
class ScriptedResolver implements UnknownResolver {
  readonly id = "fake-resolver";
  capabilities = { reportsTokens: true, reportsCost: true, enforcesHardBudget: true };
  readonly budgets: ResolutionBudget[] = [];
  running = 0;
  peak = 0;
  constructor(private readonly reply: { calls?: number; cost?: number; output?: unknown; kind?: "failed" | "cancelled" | "throw" } = {}) {}
  async resolve(_task: ResolutionTask, budget: ResolutionBudget): Promise<ResolutionOutcome> {
    this.budgets.push(budget);
    this.peak = Math.max(this.peak, ++this.running);
    await new Promise((r) => setTimeout(r, 5));
    this.running--;
    const { calls = 1, cost, output = handler, kind } = this.reply;
    const usage = { ...noCalls(), calls: { status: "measured" as const, value: calls, unit: "count" as const, source: "test" }, ...(cost === undefined ? {} : { costUsd: { status: "measured" as const, value: cost, unit: "usd" as const, source: "test" } }) };
    if (kind === "throw") throw new Error(CODE);
    if (kind === "failed") return { kind, error: "x", usage };
    if (kind === "cancelled") return { kind, usage };
    return { kind: "resolved", output, usage, cached: false };
  }
}

test("happy path: with nothing unknown there are no calls and nothing is written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-session-"));
  const resolver = new FakeResolver();
  const s = session(resolver, { store: new ResolutionStore(dir) });
  assert.deepEqual(await s.run([]), []);
  assert.equal(resolver.calls, 0);
  assert.equal(s.totals().invocations, 0);
  assert.ok(!existsSync(join(dir, ".chipchop")));
  const recorder = createMetricsRecorder({ runId: "r", engine: "v2", command: "demo", commits: [BASE_COMMIT], chipchop: "0" });
  recorder.setAi(s.totals().invocations, s.totals().usage);
  assert.deepEqual(validateContract("runMetrics", recorder.finish("ok")), []);
});

test("without a matching consent nothing is sent", async () => {
  const t = task();
  const resolver = Object.assign(answers(t), { model: "m1" });
  const { consent: _none, ...bare } = { resolver, store: new ResolutionStore(), consent: undefined };
  assert.deepEqual(summary(await new ResolutionSession(bare).run([t])), ["consent-missing"]);
  assert.deepEqual(summary(await session(resolver, { consent: consent({ provider: "codex" }) }).run([t])), ["consent-mismatch"]);
  assert.deepEqual(summary(await session(resolver, { consent: consent({ model: "m2" }) }).run([t])), ["consent-mismatch"]);
  assert.equal(resolver.calls, 0);
  assert.deepEqual(summary(await session(resolver, { consent: consent({ model: "m1" }) }).run([t])), ["resolved"]);
});

test("a provider without a hard limit needs explicit acceptance, and a cost limit needs reported cost", async () => {
  const soft = new ScriptedResolver({ cost: 0.1 });
  soft.capabilities = { reportsTokens: true, reportsCost: false, enforcesHardBudget: false };
  assert.deepEqual(summary(await session(soft).run([task()])), ["soft-budget-not-accepted"]);
  assert.deepEqual(summary(await session(soft, { acceptSoftBudget: true, consent: consent({ maxCostUsd: 1 }) }).run([task()])), ["cost-limit-unverifiable"]);
  assert.equal(soft.budgets.length, 0);
  assert.deepEqual(summary(await session(soft, { acceptSoftBudget: true }).run([task()])), ["resolved"]);
});

test("the same question is paid once: in a run, in the next one and after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-session-"));
  mkdirSync(join(dir, ".chipchop"));
  writeFileSync(join(dir, ".chipchop", ".gitignore"), "runs/");
  const t = task();
  const resolver = answers(t);
  const events: PipelineEvent[] = [];
  const s = session(resolver, { store: new ResolutionStore(dir), onEvent: (e) => events.push(e) });
  const [first, equal] = await s.run([t, task()]);
  assert.ok(first && equal && "outcome" in first && "outcome" in equal);
  assert.equal(first.outcome.kind === "resolved" && first.outcome.cached, false);
  assert.equal(equal.outcome.kind === "resolved" && equal.outcome.cached, true);
  assert.equal(first.unknown.status, "resolved-ai");
  assert.deepEqual(validateContract("unknown", first.unknown), []);
  assert.equal(events.length, 1);
  await s.run([task()]);
  assert.equal(resolver.calls, 1);

  const again = new FakeResolver();
  // No consent: reading a cached answer sends nothing.
  const [cached] = await new ResolutionSession({ resolver: again, store: new ResolutionStore(dir) }).run([task()]);
  assert.ok(cached && "outcome" in cached && cached.outcome.kind === "resolved" && cached.outcome.cached);
  assert.deepEqual(cached.outcome.output, handler);
  assert.equal(again.calls, 0);

  const layout = storageLayout(dir);
  assert.match(readFileSync(join(layout.root, ".gitignore"), "utf8"), /^runs\/\ncache\/\n/);
  assert.deepEqual(JSON.parse(readFileSync(layout.layoutFile, "utf8")), { storageLayoutVersion: 1 });
  assert.ok(!readFileSync(layout.cache.unknowns, "utf8").includes(CODE), "source code is not stored");
});

test("a failed attempt is not repeated without new evidence or authorization, even after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-session-"));
  const resolver = new FakeResolver();
  const open = () => session(resolver, { store: new ResolutionStore(dir) });
  const t = task();
  const [failed] = await open().run([t]);
  assert.equal(failed!.unknown.status, "open");
  assert.equal(failed!.unknown.attempts[0]!.outcome, "failed");
  appendFileSync(storageLayout(dir).cache.unknowns, '{"cut');
  assert.deepEqual(summary(await open().run([t])), ["already-attempted"]);
  assert.equal(resolver.calls, 1);
  assert.deepEqual(summary(await open().run([t], { authorized: [t.unknown.id] })), ["failed"]);
  assert.equal(resolver.calls, 2);
  const fresh = { ...t, unknown: { ...t.unknown, contextHash: contentHash("new evidence") } };
  assert.deepEqual(summary(await open().run([fresh])), ["failed"]);
  assert.equal(resolver.calls, 3);
});

test("changed instructions or a tampered cache never serve a stale answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-session-"));
  const t = task();
  const resolver = answers(t);
  await session(resolver, { store: new ResolutionStore(dir) }).run([t]);
  const open = () => session(resolver, { store: new ResolutionStore(dir) });
  assert.deepEqual(summary(await open().run([{ ...t, instructions: "Something else" }])), ["already-attempted"]);
  const folder = join(storageLayout(dir).cache.root, "resolutions");
  const file = join(folder, readdirSync(folder)[0]!);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), output: { id: 1 } }));
  assert.deepEqual(summary(await open().run([t])), ["already-attempted"]);
  assert.equal(resolver.calls, 1);
});

test("a person can reject an answer or resolve by hand", async () => {
  const t = task();
  const resolver = answers(t);
  const store = new ResolutionStore();
  const s = session(resolver, { store });
  await s.run([t]);
  const rejected = s.reject(t);
  assert.equal(rejected.status, "open");
  assert.deepEqual(rejected.attempts.map((a) => a.outcome), ["rejected-user"]);
  assert.deepEqual(summary(await s.run([t])), ["already-attempted"]);
  assert.throws(() => s.resolveManually(t, { nope: true }), /invalid manual resolution/);
  const manual = s.resolveManually(t, { ...handler, origin: "manual" });
  assert.equal(manual.status, "resolved-manual");
  assert.deepEqual(validateContract("unknown", manual), []);
  assert.deepEqual(summary(await s.run([t], { authorized: [t.unknown.id] })), ["not-open"]);
  assert.equal(resolver.calls, 1);
});

test("a decision by a person during the call wins over its result", async () => {
  for (const kind of [undefined, "failed", "cancelled"] as const) {
    const t = task();
    const resolver = new ScriptedResolver(kind ? { kind } : {});
    const store = new ResolutionStore();
    const s = session(resolver, { store });
    const running = s.run([t]);
    while (!resolver.budgets.length) await new Promise((r) => setTimeout(r, 1));
    s.resolveManually(t, { ...handler, origin: "manual" });
    const [result] = await running;
    assert.equal(result!.unknown.status, "resolved-manual");
    assert.equal(store.unknown(t.unknown.id)?.status, "resolved-manual");
    assert.deepEqual(result!.unknown.attempts.map((a) => a.resolver), ["manual", "ai"]);
  }
});

test("a project without .gitignore gets one before the cache is written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-session-"));
  const t = task();
  await session(answers(t), { store: new ResolutionStore(dir) }).run([t]);
  assert.deepEqual(readFileSync(join(dir, ".chipchop", ".gitignore"), "utf8").trim().split("\n"), [...V2_GITIGNORE_LINES]);
});

test("the consent limits every call of the session, repairs included", async () => {
  const tasks = ["a", "b", "c", "d"].map(task);
  const resolver = new ScriptedResolver({ calls: 2 });
  const s = session(resolver, { consent: consent({ maxCalls: 3 }) });
  const results = await s.run(tasks);
  assert.deepEqual(resolver.budgets.map((b) => b.maxRepairs), [1, 0], "the last call has no room for a repair");
  assert.deepEqual(summary(results), ["resolved", "resolved", "budget-exceeded", "budget-exceeded"]);
  assert.equal(results[2]!.unknown.attempts.length, 0, "no call, no attempt");

  const parallel = new ScriptedResolver({ calls: 1 });
  assert.deepEqual(summary(await session(parallel, { consent: consent({ maxCalls: 3 }), concurrency: 4 }).run(tasks)), ["resolved", "resolved", "resolved", "budget-exceeded"]);
  assert.equal(parallel.budgets.length, 3);
});

test("cost limits are sequential, shrink with the spend and stop when cost is unknown", async () => {
  const tasks = ["a", "b", "c"].map(task);
  const resolver = new ScriptedResolver({ cost: 0.5 });
  const s = session(resolver, { consent: consent({ maxCostUsd: 1 }), concurrency: 4 });
  assert.deepEqual(summary(await s.run(tasks)), ["resolved", "resolved", "budget-exceeded"]);
  assert.deepEqual(resolver.budgets.map((b) => b.maxCostUsd), [1, 0.5]);
  assert.equal(resolver.peak, 1);
  const silent = new ScriptedResolver();
  assert.deepEqual(summary(await session(silent, { consent: consent({ maxCostUsd: 1 }) }).run(tasks)), ["resolved", "budget-exceeded", "budget-exceeded"]);
});

test("concurrency is bounded and defaults to one", async () => {
  const tasks = "abcdefgh".split("").map(task);
  const one = new ScriptedResolver();
  await session(one).run(tasks);
  assert.equal(one.peak, 1);
  const many = new ScriptedResolver();
  await session(many, { concurrency: 99 }).run(tasks);
  assert.ok(many.peak > 1 && many.peak <= 4, String(many.peak));
});

test("cancelling stops the queue and only what was sent counts as an attempt", async () => {
  const stop = new AbortController();
  const resolver = new ScriptedResolver({ kind: "cancelled" });
  const s = session(resolver);
  const running = s.run([task("a"), task("b")], { signal: stop.signal });
  while (!resolver.budgets.length) await new Promise((r) => setTimeout(r, 1));
  stop.abort();
  const results = await running;
  assert.deepEqual(summary(results), ["cancelled", "cancelled"]);
  assert.deepEqual(results.map((r) => r.unknown.attempts.length), [1, 0]);
  assert.equal(resolver.budgets.length, 1);
});

test("a resolver is not trusted: wrong answers are rejected and exceptions are contained", async () => {
  const wrong = await session(new ScriptedResolver({ output: { id: 1 } })).run([task()]);
  assert.deepEqual(summary(wrong), ["invalid"]);
  assert.equal(wrong[0]!.unknown.attempts[0]!.outcome, "rejected-invalid");
  const [thrown] = await session(new ScriptedResolver({ kind: "throw" })).run([task()]);
  assert.ok("outcome" in thrown! && thrown.outcome.kind === "failed" && !thrown.outcome.error.includes(CODE));
  assert.equal(thrown!.unknown.attempts.length, 1);
});

test("createTask loads only the referenced lines and refuses stale evidence", async () => {
  const lines = "const a = 1;\nreturn $http.get(base + kind);\nconst b = 2;";
  const tree = memoryTree(BASE_COMMIT, { "app/s.js": lines });
  const fragments = [{ file: "app/s.js", range: { startLine: 2 }, hash: contentHash("return $http.get(base + kind);") }];
  const unknown = { ...sampleUnknown(), fragments };
  const built = await createTask(unknown, tree);
  assert.deepEqual(built?.fragments.map((f) => f.text), ["return $http.get(base + kind);"]);
  assert.equal(built?.expectedSchema, HANDLER);
  await assert.rejects(createTask({ ...unknown, fragments: [{ ...fragments[0]!, hash: contentHash("old") }] }, tree), /stale fragment/);
  assert.equal(await createTask({ ...unknown, category: "auth-flow" }, tree), null);
  assert.ok(!canAskAi("other"));
});

test("createTask accepts what the AngularJS analyzer raises, and still notices a change", async () => {
  const service = [
    'angular.module("app", []).factory("Reports", function ($http, $window) {',
    "  return { load: function (kind) { return $http.get(",
    "    $window.reportsUrl +",
    "    kind",
    "  ); } };",
    "});",
  ];
  for (const eol of ["\n", "\r\n"]) {
    const files = { "index.html": '<html ng-app="app"><script src="reports.js"></script></html>', "reports.js": service.join(eol) };
    const { unknowns } = await new AngularJsAdapter().analyze({ revision: sampleRevision(), tree: memoryTree(BASE_COMMIT, files) });
    const endpoint = unknowns.find((u) => u.category === "dynamic-endpoint");
    assert.ok(endpoint?.fragments[0]?.range?.startColumn);
    const built = await createTask(endpoint, memoryTree(BASE_COMMIT, files));
    assert.match(built!.fragments[0]!.text, /\$window\.reportsUrl \+\r?\n +kind/);
    const changed = { ...files, "reports.js": files["reports.js"].replace("reportsUrl", "resultsUrl") };
    await assert.rejects(createTask(endpoint, memoryTree(BASE_COMMIT, changed)), /stale fragment/);
  }
});

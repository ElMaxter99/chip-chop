// W3 + W6 together, on the original app: an endpoint without fixture is blocked, a person asks for one answer, reviews it and
// applies it. The provider is `FakeResolver`: this counts calls, it says nothing about the quality or the cost of a real AI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { routeId } from "../contracts/index.js";
import type { AiConsent, FixtureSet, MockEngine, MockHandler, ResolutionTask, Unknown } from "../contracts/index.js";
import { createAdapters } from "../adapters/registry.js";
import { FakeResolver, memoryTree } from "../contracts/testing/fakes.js";
import { sampleRevision } from "../contracts/testing/fixtures.js";
import { StatefulMockEngine, callSites, demoNetworkPolicy, sealFixtureSet, withHandler, type StatefulMockSession } from "../mocks/index.js";
import { ResolutionSession, ResolutionStore, createTask } from "../resolver/index.js";
import { artifactDifferences, readArtifacts } from "./acceptance.js";
import { makeQaRepo, qaFiles, qaFixtureSet, qaFlows, qaInstalled, qaInventory, qaRecipe, qaRevision, qaStaticFiles } from "./fixture.js";
import { qaDoubles, runRevision, type RevisionResult } from "./harness.js";

const installed = qaInstalled();
if (!installed && process.env.CI) throw new Error(`QA fixture dependencies missing: run "npm install --prefix examples/angularjs-demo"`);
const skip = installed ? false : `AngularJS and ui-router are not installed (run "npm install --prefix examples/angularjs-demo")`;

const HANDLER = "urn:chip-chop:contract:v1:fixture-set#/$defs/handler";
const CONTROLLER = "app/reports/reports.controller.js";
const answer: MockHandler = {
  id: "reports-monthly", match: { method: "GET", urlPattern: "/api/reports/:kind" }, behavior: { kind: "static", response: { status: 200, json: { created: 3 } } },
  version: 1, origin: "ai", evidence: [],
};
const consent: AiConsent = { scope: "ai", provider: "fake-resolver", maxCalls: 1, grantedAt: "2026-01-15T09:00:00.000Z" };
const APP = "http://127.0.0.1:4999";

test("w3 + w6: a missing endpoint is blocked with zero AI, resolved on request, reviewed, applied and replayed", { skip, timeout: 180_000 }, async () => {
  const repo = makeQaRepo();
  try {
    const resolver = new FakeResolver();
    const engine = new StatefulMockEngine();
    let session: StatefulMockSession | undefined;
    const mocks: MockEngine = {
      id: engine.id, version: engine.version, capabilities: engine.capabilities, validate: (set) => engine.validate(set),
      openSession: async (options) => (session = await engine.openSession(options)),
    };
    const ports = { ...qaDoubles(), mocks, policy: (staticFiles: string[]) => demoNetworkPolicy({ staticFiles }), aiCalls: () => resolver.calls };
    const revision = qaRevision(repo, "base");
    const run = (fixtures: FixtureSet): Promise<RevisionResult> => runRevision(ports, {
      projectDir: repo.dir, revision, recipe: qaRecipe(), inventory: qaInventory("base", revision.repoId, revision.commit), fixtures,
      flows: qaFlows().filter((f) => f.id === "reports"), staticFiles: qaStaticFiles("base"), chipchop: "qa",
    });
    const reports = (r: RevisionResult) => r.snapshot!.states.find((s) => s.routeId === routeId("/reports"));

    // 1. By default: blocked and recorded, and nobody asks an AI.
    const original = qaFixtureSet("missing-endpoint");
    const blocked = await run(original);
    assert.equal(reports(blocked)?.status, "blocked");
    assert.ok(session!.events().some((e) => e.decision === "blocked" && e.reason === "missing-mock" && new URL(e.url).pathname === "/api/reports/monthly"));
    const unknown = session!.unknowns().find((u) => u.summary.includes("/api/reports/monthly"));
    assert.equal(unknown?.category, "missing-fixture");
    assert.equal(unknown?.status, "open");
    assert.equal(resolver.calls, 0);

    // The question carries the code that reads the answer. It is built by hand because the URL is only known at runtime: see the tests below for the automatic ones.
    const task: ResolutionTask = { unknown: unknown!, fragments: [{ file: CONTROLLER, text: qaFiles("base")[CONTROLLER]! }], expectedSchema: HANDLER, instructions: "Write one mock handler." };
    const answering = (output: unknown): FakeResolver => new FakeResolver({ [unknown!.id]: output });

    // 2. Without consent nothing is sent, and an answer that breaks the contract is not accepted.
    const unasked = answering(answer);
    const [skipped] = await new ResolutionSession({ resolver: unasked, store: new ResolutionStore() }).run([task]);
    assert.equal("skipped" in skipped! && skipped.skipped, "consent-missing");
    assert.equal(unasked.calls, 0);
    const [invalid] = await new ResolutionSession({ resolver: answering({ ...answer, behavior: { kind: "static" } }), store: new ResolutionStore(), consent }).run([task]);
    assert.equal("outcome" in invalid! && invalid.outcome.kind, "invalid");
    assert.equal(invalid!.unknown.status, "open");

    // 3. One explicit request, one call, one valid answer.
    const asked = answering(answer);
    const [resolved] = await new ResolutionSession({ resolver: asked, store: new ResolutionStore(repo.dir), consent }).run([task]);
    assert.ok("outcome" in resolved! && resolved.outcome.kind === "resolved");
    assert.equal(asked.calls, 1);
    const proposal = resolved.outcome.output as MockHandler;
    assert.equal(proposal.origin, "ai");

    // 4. The answer alone changes nothing: the same fixtures still block.
    assert.equal(reports(await run(original))?.status, "blocked");

    // 5. A person reviews and applies it: the view renders with the simulated answer.
    const reviewed = withHandler(original, proposal);
    assert.deepEqual(engine.validate(reviewed).filter((d) => d.level === "error"), []);
    assert.notEqual(reviewed.fixtureHash, original.fixtureHash);
    const applied = await run(reviewed);
    assert.equal(applied.snapshot!.status, "complete", JSON.stringify(applied.snapshot!.diagnostics));
    assert.equal(reports(applied)?.status, "verified");
    assert.ok(!session!.unknowns().some((u) => u.id === unknown!.id), "only the call to a third party is still without fixture");
    const aria = applied.snapshot!.artifacts.find((a) => a.path === reports(applied)!.captures[0]!.aria)!;
    assert.match(Buffer.from(await ports.store.readArtifact(applied.snapshot!.key, aria)).toString(), /Contactos creados: 3/);

    // 6. Reset and replay give the same result.
    const local = await engine.openSession({ fixtures: reviewed, sessionId: "replay", policy: ports.policy([]), appOrigin: APP });
    const ask = () => local.handle({ method: "GET", url: `${APP}/api/reports/monthly`, headers: {}, resourceType: "xhr" });
    const first = await ask();
    assert.equal(first.kind, "fulfill");
    await local.reset();
    assert.deepEqual(await ask(), first);
    await local.close();
    const once = await readArtifacts(ports.store, applied.snapshot!);
    assert.deepEqual(artifactDifferences(once, await readArtifacts(ports.store, (await run(reviewed)).snapshot!)), []);

    // 7. The same question later, from disk and without consent: cached, no more calls.
    const later = answering(answer);
    const [cached] = await new ResolutionSession({ resolver: later, store: new ResolutionStore(repo.dir) }).run([task]);
    assert.ok("outcome" in cached! && cached.outcome.kind === "resolved" && cached.outcome.cached);
    assert.deepEqual(cached.outcome.output, proposal);
    assert.deepEqual([later.calls, asked.calls, resolver.calls], [0, 1, 0]);
  } finally {
    repo.remove();
  }
});

test("w1 + w3 + w6: the unknown points at the code found by the real analyzer, and becomes a question only on request", async () => {
  const files = qaFiles("base");
  const tree = memoryTree("0".repeat(40), files);
  const adapter = createAdapters().find((a) => a.id === "angularjs")!;
  const { inventory } = await adapter.analyze({ revision: sampleRevision(), tree });
  const set = qaFixtureSet("missing-endpoint");
  const bare = sealFixtureSet({ ...set, handlers: set.handlers.filter((h) => !h.match.urlPattern.startsWith("/api/stats")) });
  const engine = new StatefulMockEngine({ callSites: await callSites(inventory, tree), nonEssential: ["https://telemetry.example.com/**"] });
  const session = await engine.openSession({ fixtures: bare, sessionId: "sites", policy: demoNetworkPolicy(), appOrigin: APP });
  const resolver = new FakeResolver();
  const raise = async (method: "GET" | "POST", url: string): Promise<Unknown> => {
    const decision = await session.handle({ method, url, headers: {}, resourceType: "xhr" });
    assert.equal(decision.kind, "blocked", url);
    return (decision as { unknown: Unknown }).unknown;
  };

  const stats = await raise("GET", `${APP}/api/stats`);
  const visit = await raise("POST", "https://telemetry.example.com/v1/visits");
  assert.deepEqual([stats.severity, visit.severity], ["blocker", "degraded"], "declared telemetry does not block the view");
  for (const [unknown, code] of [[stats, /\/api\/stats/], [visit, /telemetry\.example\.com/]] as const) {
    const task = await createTask(unknown, tree);
    assert.equal(task?.expectedSchema, HANDLER);
    assert.match(task!.fragments[0]!.text, code);
  }
  assert.equal(resolver.calls, 0);
});

test("w1 + w6: createTask accepts the unknowns that the analyzer raises", async () => {
  const tree = memoryTree("0".repeat(40), qaFiles("base"));
  const { unknowns } = await createAdapters().find((a) => a.id === "angularjs")!.analyze({ revision: sampleRevision(), tree });
  const endpoint = unknowns.find((u) => u.category === "dynamic-endpoint");
  assert.ok(endpoint, "the report URL is built at runtime");
  const task = await createTask(endpoint, tree);
  assert.match(task!.fragments[0]!.text, /\/api\/reports\//);
});

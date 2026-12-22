import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeResolver } from "../contracts/testing/fakes.js";
import type { RevisionSnapshot, Unknown } from "../contracts/index.js";
import { sampleSnapshot } from "../contracts/testing/fixtures.js";
import { callSites } from "../mocks/index.js";
import { missingFixtureFor } from "../mocks/missing.js";
import { makeQaRepo } from "../qa/fixture.js";
import { RuntimeFailureError, gitSourceTree } from "../runtime/index.js";
import { UsageError, parseV2Command, resolveUnknown, runV2Command, type CliIo } from "./cli.js";
import type { V2Engine } from "./engine.js";
import { V2Error, toFailure } from "./failure.js";
import { V2Service } from "./service.js";
import { testEngine } from "./testing.js";

const cli = join(dirname(fileURLToPath(import.meta.url)), "../cli.js");
const HANDLER = { id: "reports-monthly", match: { method: "GET", urlPattern: "/api/reports/:kind" }, behavior: { kind: "static", response: { status: 200, json: { created: 3 } } }, version: 1, origin: "ai", evidence: [] };

function terminal(answers?: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const io: CliIo = {
    out: (line) => void out.push(line), err: (line) => void err.push(line), signal: new AbortController().signal,
    ...(answers ? { ask: async (question: string) => { asked.push(question); return answers.shift() ?? ""; } } : {}),
  };
  return { io, out, err, asked };
}

/** The analysis is the real one; what would need a build and a browser is replaced. */
function setup(t: TestContext, options: { isolates?: boolean; capture?: V2Engine["captureRevision"]; resolver?: FakeResolver } = {}) {
  const repo = makeQaRepo();
  t.after(() => repo.remove());
  const real = testEngine({ flows: [] });
  const seen: { execute: boolean; unisolated: boolean }[] = [];
  const snapshot = async (): Promise<RevisionSnapshot> => sampleSnapshot();
  const engine: V2Engine = {
    ...real,
    captureRevision: options.capture ?? (async ({ consent, unisolatedConsent }) => {
      seen.push({ execute: !!consent, unisolated: !!unisolatedConsent });
      const fail = (code: "consent-missing" | "isolation-unavailable"): never => { throw new RuntimeFailureError({ phase: "pending", code, message: code, logTail: [] }); };
      if (!consent) fail("consent-missing");
      if (options.isolates === false && !unisolatedConsent) fail("isolation-unavailable");
      return { snapshot: await snapshot(), reused: false, unknowns: [] };
    }),
  };
  const service = new V2Service(repo.dir, { engine, createResolver: async () => options.resolver ?? new FakeResolver() });
  return { repo, service, seen, calls: real.calls };
}

const run = (service: V2Service, name: "analyze" | "snapshot" | "discover" | "compare", o: Record<string, string | boolean>, io: CliIo) =>
  runV2Command(parseV2Command(name, service.projectDir, o), service, o, io);

test("arguments become the command of the contracts, and wrong ones are usage errors", () => {
  assert.deepEqual(parseV2Command("snapshot", "/app", { ref: "main", json: true }), { name: "snapshot", app: "/app", json: true, ref: "main", reuse: true });
  assert.deepEqual(parseV2Command("snapshot", "/app", { ref: "main", "no-reuse": true, scenario: "empty" }), { name: "snapshot", app: "/app", scenario: "empty", ref: "main", reuse: false });
  assert.deepEqual(parseV2Command("discover", "/app", { ref: "main", "max-states": "5" }), { name: "discover", app: "/app", ref: "main", maxStates: 5 });
  for (const [name, o] of [["analyze", {}], ["compare", { base: "a" }], ["discover", { ref: "a", "max-states": "0" }], ["compare", { base: "a", head: "b", format: "pdf" }]] as const) {
    assert.throws(() => parseV2Command(name, "/app", o), UsageError);
  }
});

test("analyze lists the routes of the ref without asking for anything", async (t) => {
  const { service, calls } = setup(t);
  const { io, out, asked } = terminal([]);
  assert.equal(await run(service, "analyze", { ref: "main", json: true }, io), 0);
  const data = JSON.parse(out.join("\n"));
  assert.equal(out.length, 1);
  assert.ok(data.routes.length > 3 && data.routes.every((r: { status: string }) => r.status === "in-code"));
  assert.deepEqual([asked, calls], [[], ["prepare main"]]);
});

test("each permission is asked on its own, after showing the commands", async (t) => {
  const { service, seen } = setup(t, { isolates: false });
  const { io, err, asked } = terminal(["s", "s"]);
  assert.equal(await run(service, "snapshot", { ref: "main" }, io), sampleSnapshot().status === "complete" ? 0 : 1);
  assert.deepEqual(seen, [{ execute: false, unisolated: false }, { execute: true, unisolated: false }, { execute: true, unisolated: true }]);
  assert.equal(asked.length, 2);
  assert.match(asked[1]!, /SIN aislar/);
  assert.ok(err.includes("  $ node build.mjs"));
});

test("a refused permission stops there", async (t) => {
  const { service, seen } = setup(t, { isolates: false });
  await assert.rejects(run(service, "snapshot", { ref: "main" }, terminal(["s", "n"]).io), (e: unknown) => e instanceof V2Error && e.failure.code === "isolation-unavailable");
  assert.equal(seen.length, 2);
});

test("without a terminal it says which option is missing, and one permission never implies the other", async (t) => {
  const { service, seen } = setup(t, { isolates: false });
  const hint = async (o: Record<string, boolean>): Promise<string | undefined> => {
    try { await run(service, "snapshot", { ref: "main", ...o }, terminal().io); } catch (e) { return (e as V2Error).failure.hint; }
    return undefined;
  };
  assert.match((await hint({}))!, /--authorize\./);
  assert.match((await hint({ authorize: true }))!, /--authorize-unisolated/);
  assert.ok(!seen.some((s) => s.unisolated));
  assert.equal(await hint({ authorize: true, "authorize-unisolated": true }), undefined);
});

test("a permission that the engine keeps refusing does not loop", async (t) => {
  let calls = 0;
  const { service } = setup(t, { capture: async () => { calls++; throw new RuntimeFailureError({ phase: "pending", code: "consent-missing", message: "no", logTail: [] }); } });
  await assert.rejects(run(service, "snapshot", { ref: "main", authorize: true }, terminal().io), V2Error);
  assert.equal(calls, 2);
});

test("compare asks for both refs at once, before capturing any", async (t) => {
  const { service, seen } = setup(t);
  await assert.rejects(run(service, "compare", { base: "main", head: "css" }, terminal().io), (e: unknown) => e instanceof V2Error && e.failure.code === "consent-missing");
  assert.ok(seen.every((s) => !s.execute));
  const [base, head] = [await service.analyze({ ref: "main" }), await service.analyze({ ref: "css" })];
  await assert.rejects(service.compare({ base: { plan: base.plan, permissions: {} }, head: { plan: head.plan, permissions: {} } }), (e: unknown) =>
    e instanceof V2Error && e.failure.permissions?.map((p) => p.ref).join() === "main,css");
});

test("a forced capture that does not finish is not replaced by the older complete one", async (t) => {
  // As `pipeline-v2.ts` does: the snapshot returned is the older complete one.
  const { service } = setup(t, { capture: async () => ({ snapshot: { ...sampleSnapshot(), status: "complete" }, published: { published: false, reason: "kept-existing-complete", path: "." }, reused: true, unknowns: [] }) });
  await assert.rejects(run(service, "compare", { base: "main", head: "css", authorize: true, "no-reuse": true }, terminal().io), (e: unknown) =>
    e instanceof V2Error && /main y css no se completó/.test(e.failure.message) && /--no-reuse/.test(e.failure.hint!));
  assert.equal(await run(service, "snapshot", { ref: "main", authorize: true, "no-reuse": true }, terminal().io), 1);
});

test("a proposal that nobody saved still counts as open when a capture reports it again", async (t) => {
  const kept: Unknown[] = [];
  const { repo, service } = setup(t, { capture: async () => ({ snapshot: sampleSnapshot(), reused: true, unknowns: kept }) });
  kept.push({ ...(await raise(repo, service)), status: "resolved-ai" });
  const { plan } = await service.analyze({ ref: "main", scenario: "missing-endpoint" });
  await service.capture(plan, {});
  assert.equal(service.unknowns(plan).find((u) => u.id === kept[0]!.id)?.status, "open");
});

test("a demo that has no display to open its window on says so in one line", () => {
  const { message, hint } = toFailure(new Error("browserType.launch: ... Missing X server or $DISPLAY\n[pid=1] <gracefully close start>"));
  assert.match(message, /no tiene pantalla/);
  assert.match(hint!, /--no-open/);
});

/** The question that the demo raises when the reports view asks for something without an answer. */
async function raise(repo: { dir: string }, service: V2Service): Promise<Unknown> {
  const prepared = await testEngine({ flows: [] }).prepareRevision({ projectDir: repo.dir, ref: "main", scenario: "missing-endpoint" });
  const sites = await callSites(prepared.inventory, await gitSourceTree(repo.dir, prepared.revision.commit));
  const site = sites.find((s) => /stats/.test(JSON.stringify(s)));
  assert.ok(site, "the analysis finds the call of the stats");
  const unknown = missingFixtureFor("missing-endpoint", { method: "GET", url: "http://127.0.0.1:1/api/stats", headers: {}, resourceType: "xhr" }, "http://127.0.0.1:1", { callSites: sites });
  (service as unknown as { answers: { saveUnknown(u: Unknown): void } }).answers.saveUnknown(unknown);
  return unknown;
}

test("ai resolve shows what it sends, asks for its own permission and saves only what is accepted", async (t) => {
  const { repo, service } = setup(t);
  const unknown = await raise(repo, service);
  const resolver = new FakeResolver({ [unknown.id]: HANDLER });
  (service as unknown as { options: { createResolver: unknown } }).options.createResolver = async () => resolver;
  const file = join(repo.dir, ".chipchop/fixtures/missing-endpoint.fixtures.json");
  const before = readFileSync(file, "utf8");
  const o = { ref: "main", scenario: "missing-endpoint", provider: "fake" };

  await assert.rejects(resolveUnknown(unknown.id, service, { ...o, authorize: true }, terminal().io), (e: unknown) => e instanceof V2Error && /--authorize-ai/.test(e.failure.hint!));
  await assert.rejects(resolveUnknown(unknown.id, service, o, terminal(["n"]).io), V2Error);
  assert.equal(resolver.calls, 0);

  const shown = terminal();
  assert.equal(await resolveUnknown(unknown.id, service, { ...o, "authorize-ai": true, "accept-soft-limits": true }, shown.io), 0);
  assert.equal(resolver.calls, 1);
  assert.match(shown.err.join("\n"), /api\/stats/);
  assert.equal(readFileSync(file, "utf8"), before, "a proposal changes nothing");

  assert.equal(await resolveUnknown(unknown.id, service, { ...o, "authorize-ai": true, "accept-soft-limits": true, save: true }, terminal().io), 0);
  assert.equal(resolver.calls, 1, "the same question is not paid twice");
  assert.ok(JSON.parse(readFileSync(file, "utf8")).handlers.some((h: { id: string; origin: string }) => h.id === HANDLER.id && h.origin === "ai"));
});

test("an answer by hand needs no provider, and an invalid one is refused", async (t) => {
  const resolver = new FakeResolver();
  const { repo, service } = setup(t, { resolver });
  const unknown = await raise(repo, service);
  const mine = join(repo.dir, "answer.json");
  const o = { ref: "main", scenario: "missing-endpoint", answer: mine };
  writeFileSync(mine, JSON.stringify({ ...HANDLER, behavior: { kind: "static" } }));
  await assert.rejects(resolveUnknown(unknown.id, service, o, terminal().io), (e: unknown) => e instanceof V2Error && e.failure.code === "invalid-answer");
  writeFileSync(mine, JSON.stringify(HANDLER));
  assert.equal(await resolveUnknown(unknown.id, service, o, terminal().io), 0);
  const saved = JSON.parse(readFileSync(join(repo.dir, ".chipchop/fixtures/missing-endpoint.fixtures.json"), "utf8")).handlers.find((h: { id: string }) => h.id === HANDLER.id);
  assert.equal(saved.origin, "manual");
  assert.equal(resolver.calls, 0);
});

test("with the legacy engine the new commands explain how to enable it and compare is the old one", (t) => {
  const repo = makeQaRepo();
  t.after(() => repo.remove());
  const exec = (args: string[], engine: string): { code: number; text: string } => {
    try {
      return { code: 0, text: execFileSync(process.execPath, [cli, ...args, "--dir", repo.dir], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CHIPCHOP_ENGINE: engine } }) };
    } catch (e) {
      const { status, stdout, stderr } = e as { status: number; stdout: string; stderr: string };
      return { code: status, text: stdout + stderr };
    }
  };
  const analyze = exec(["analyze", "--ref", "main"], "legacy");
  assert.equal(analyze.code, 2);
  assert.match(analyze.text, /engine: v2/);
  assert.match(exec(["compare", "--base", "main", "--head", "css"], "legacy").text, /requires authorization/);
  assert.equal(exec(["analyze"], "v2").code, 2);
  assert.ok(!existsSync(join(repo.dir, ".chipchop/snapshots")));
});

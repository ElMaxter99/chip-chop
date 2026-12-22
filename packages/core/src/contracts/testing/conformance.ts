// Conformance suites: each workstream runs the suite of the port it implements against its
// own implementation (`adapterConformance(() => new AngularJsAdapter(), cases)` in its test file).
// The W0 tests run them against the doubles in fakes.ts so the suites themselves are proven.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_NETWORK_POLICY } from "../session.js";
import { canonicalJson } from "../ids.js";
import { validateContract } from "../validate.js";
import type { FrameworkAdapter, SourceTree } from "../adapter.js";
import type { SnapshotComparator } from "../comparison.js";
import type { MockEngine, InterceptedRequest } from "../mocks.js";
import type { SnapshotStore } from "../snapshot.js";
import { BASE_COMMIT, HEAD_COMMIT, sampleFixtureSet, sampleRevision, sampleSnapshot, STATES, writeCitedFiles } from "./fixtures.js";

const APP = "http://127.0.0.1:4999";
const req = (method: InterceptedRequest["method"], url: string, resourceType: InterceptedRequest["resourceType"] = "xhr"): InterceptedRequest => ({ method, url, headers: {}, resourceType });

export interface AdapterCase {
  name: string;
  tree: SourceTree;
  /** Optional extra assertions on the output. */
  check?: (output: Awaited<ReturnType<FrameworkAdapter["analyze"]>>) => void;
}

/** W1, W9. Determinism, schema validity, zero AI, no throw on broken files, per-commit inventory. */
export function adapterConformance(make: () => FrameworkAdapter, cases: AdapterCase[]): void {
  for (const c of cases) {
    test(`adapter conformance [${c.name}]: valid, deterministic, zero AI`, async () => {
      const adapter = make();
      const revision = { ...sampleRevision(c.tree.commit), adapter: { id: adapter.id, version: adapter.version } };
      const first = await adapter.analyze({ revision, tree: c.tree });
      const second = await make().analyze({ revision, tree: c.tree });
      assert.deepEqual(validateContract("inventory", first.inventory), []);
      for (const u of first.unknowns) assert.deepEqual(validateContract("unknown", u), [], `unknown ${u.id}`);
      assert.equal(first.inventory.commit, c.tree.commit, "inventory belongs to the analyzed commit");
      assert.equal(first.stats.aiCalls, 0);
      assert.equal(canonicalJson(first), canonicalJson(second), "same tree must give the same output");
      const evidence = new Set(first.inventory.evidence.map((e) => e.id));
      for (const r of first.inventory.routes) for (const e of r.evidence) assert.ok(evidence.has(e), `route ${r.path}: evidence ${e} not in inventory.evidence`);
      c.check?.(first);
    });
  }
}

/** W3. Default deny, missing mock is blocked (never forwarded), sessions isolated, reset. */
export function mockEngineConformance(make: () => MockEngine): void {
  const open = (engine: MockEngine, sessionId: string) =>
    engine.openSession({ fixtures: sampleFixtureSet(), sessionId, policy: DEFAULT_NETWORK_POLICY, appOrigin: APP });

  test("mock engine conformance: a request with no handler is blocked as missing-mock", async () => {
    const s = await open(make(), "s1");
    const d = await s.handle(req("GET", `${APP}/api/not-declared`));
    assert.equal(d.kind, "blocked");
    assert.equal(d.kind === "blocked" && d.reason, "missing-mock");
    await s.close();
  });

  test("mock engine conformance: third-party origins are denied by default", async () => {
    const s = await open(make(), "s1");
    const d = await s.handle(req("GET", "https://tracker.example.net/pixel.gif", "image"));
    assert.equal(d.kind === "blocked" && d.reason, "egress-denied");
    await s.close();
  });

  test("mock engine conformance: static files of the app pass through, API calls never do", async () => {
    const s = await open(make(), "s1");
    assert.equal((await s.handle(req("GET", `${APP}/app/app.js`, "script"))).kind, "passthrough");
    assert.notEqual((await s.handle(req("GET", `${APP}/api/unknown`, "fetch"))).kind, "passthrough");
    await s.close();
  });

  test("mock engine conformance: declared handlers answer and are logged", async () => {
    const s = await open(make(), "s1");
    const d = await s.handle(req("POST", `${APP}/api/login`));
    assert.equal(d.kind, "fulfill");
    assert.ok(s.events().some((e) => e.decision === "fulfill"));
    await s.close();
  });

  test("mock engine conformance: websockets are unsupported, not forwarded", async () => {
    const s = await open(make(), "s1");
    const d = await s.handle(req("GET", "ws://127.0.0.1:4999/socket", "websocket"));
    assert.equal(d.kind === "blocked" && d.reason, "unsupported-protocol");
    await s.close();
  });

  test("mock engine conformance (stateful): delete is isolated per session and undone by reset", async (t) => {
    const engine = make();
    if (!engine.capabilities.stateful) return t.skip("engine declares stateful: false");
    const a = await open(engine, "a");
    const b = await open(engine, "b");
    const count = async (s: Awaited<ReturnType<typeof open>>) => {
      const d = await s.handle(req("GET", `${APP}/api/contacts`));
      assert.equal(d.kind, "fulfill");
      return d.kind === "fulfill" ? (d.response.json as unknown[]).length : -1;
    };
    assert.equal(await count(a), 3);
    assert.equal((await a.handle(req("DELETE", `${APP}/api/contacts/c-001`))).kind, "fulfill");
    assert.equal(await count(a), 2);
    assert.equal(await count(b), 3, "another session must not see the delete");
    await a.reset();
    assert.equal(await count(a), 3, "reset restores the seed");
    await a.close();
    await b.close();
  });
}

/** W5. Atomic publish, reuse only complete snapshots, never replace complete with partial/failed. */
export function snapshotStoreConformance(make: () => SnapshotStore): void {
  test("snapshot store conformance: publish, read, list and reuse a complete snapshot", async () => {
    const store = make();
    const w = await store.begin(sampleSnapshot(BASE_COMMIT).key);
    const ref = await w.artifacts.put(`states/${STATES.login}/desktop.png`, new Uint8Array([1, 2, 3]), "image/png");
    const manifest = await writeCitedFiles(w, sampleSnapshot(BASE_COMMIT), [ref]);
    assert.equal((await w.publish(manifest)).published, true);
    assert.deepEqual(validateContract("snapshot", await store.read(manifest.key)), []);
    assert.deepEqual(await store.list({ commit: BASE_COMMIT }), [manifest.key]);
    assert.ok(await store.findReusable(manifest.key));
    assert.deepEqual([...(await store.readArtifact(manifest.key, ref))], [1, 2, 3]);
  });

  test("snapshot store conformance: nothing is visible before publish, abort leaves nothing", async () => {
    const store = make();
    const manifest = sampleSnapshot(BASE_COMMIT);
    const w = await store.begin(manifest.key);
    await w.artifacts.put("inventory.json", "{}", "application/json");
    assert.equal(await store.read(manifest.key), undefined);
    await w.abort();
    assert.equal(await store.read(manifest.key), undefined);
    assert.deepEqual(await store.list(), []);
  });

  test("snapshot store conformance: a failed or partial run never replaces a complete snapshot", async () => {
    const store = make();
    const first = await store.begin(sampleSnapshot(BASE_COMMIT).key);
    const good = await writeCitedFiles(first, sampleSnapshot(BASE_COMMIT));
    assert.equal((await first.publish(good)).published, true);
    for (const status of ["failed", "partial", "cancelled"] as const) {
      const w = await store.begin(good.key);
      const outcome = await w.publish(await writeCitedFiles(w, { ...sampleSnapshot(BASE_COMMIT), status }));
      assert.equal(outcome.published, false, status);
      assert.equal((await store.read(good.key))?.status, "complete");
    }
  });

  test("snapshot store conformance: partial snapshots are readable but not reusable", async () => {
    const store = make();
    const partial = { ...sampleSnapshot(BASE_COMMIT), status: "partial" as const };
    await (await store.begin(partial.key)).publish(partial);
    assert.equal((await store.read(partial.key))?.status, "partial");
    assert.equal(await store.findReusable(partial.key), undefined);
  });

  test("snapshot store conformance: a complete snapshot that cites a file nobody wrote is rejected", async () => {
    const store = make();
    const manifest = sampleSnapshot(BASE_COMMIT);
    const w = await store.begin(manifest.key);
    await assert.rejects(w.publish(manifest), /not written/);
    await w.abort();
    assert.equal(await store.read(manifest.key), undefined);
  });
}

/** W5. Comparison invariants over the fixture snapshots (no pixels needed). */
export function comparatorConformance(make: () => SnapshotComparator): void {
  const readArtifact = async () => new Uint8Array();

  test("comparator conformance: report is valid; added state is reported as added", async () => {
    const report = await make().compare(sampleSnapshot(BASE_COMMIT), sampleSnapshot(HEAD_COMMIT), { readArtifact });
    assert.deepEqual(validateContract("comparison", report), []);
    assert.deepEqual(report.added, [STATES.settings]);
    assert.deepEqual(report.removed, []);
  });

  test("comparator conformance: a state blocked in head is never reported as removed", async () => {
    const head = sampleSnapshot(HEAD_COMMIT, { contactStatus: "blocked" });
    head.states = head.states.filter((s) => s.id !== STATES.deleteModal);
    const report = await make().compare(sampleSnapshot(BASE_COMMIT), head, { readArtifact });
    assert.ok(!report.removed.includes(STATES.contact));
    assert.ok(!report.removed.includes(STATES.deleteModal), "child of a blocked state is not observed, not removed");
    assert.ok(report.blocked.some((b) => b.stateId === STATES.contact && b.side === "head"));
  });

  test("comparator conformance: a state missing from a verified route in head is removed", async () => {
    const head = sampleSnapshot(HEAD_COMMIT);
    head.states = head.states.filter((s) => s.id !== STATES.deleteModal);
    const report = await make().compare(sampleSnapshot(BASE_COMMIT), head, { readArtifact });
    assert.deepEqual(report.removed, [STATES.deleteModal]);
  });

  test("comparator conformance: different capture environments are not comparable", async () => {
    const head = sampleSnapshot(HEAD_COMMIT);
    head.environment = { ...head.environment, locale: "en-US" };
    const report = await make().compare(sampleSnapshot(BASE_COMMIT), head, { readArtifact });
    assert.equal(report.comparable, false);
    assert.ok(report.nonComparable.some((r) => r.code === "environment-mismatch"));
    assert.ok(report.pairs.every((p) => p.classification === "incomparable"));
  });

  test("comparator conformance: explicit aliases pair renamed states", async () => {
    const head = sampleSnapshot(HEAD_COMMIT);
    const renamed = "st_0123456789abcdef";
    head.states = head.states.map((s) => (s.id === STATES.settings ? s : s.id === STATES.login ? { ...s, id: renamed } : s));
    const report = await make().compare(sampleSnapshot(BASE_COMMIT), head, { readArtifact, aliases: { [STATES.login]: renamed } });
    assert.ok(report.renamed.some((r) => r.baseId === STATES.login && r.headId === renamed));
    assert.ok(!report.removed.includes(STATES.login));
    assert.ok(!report.added.includes(renamed));
  });
}

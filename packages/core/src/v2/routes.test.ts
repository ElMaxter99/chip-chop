import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { storageLayout } from "../contracts/index.js";
import { FakeResolver } from "../contracts/testing/fakes.js";
import { makeQaRepo } from "../qa/fixture.js";
import { startUi } from "../server.js";
import { V2Service } from "./service.js";
import { testEngine } from "./testing.js";

async function serve(t: TestContext, engine = "v2") {
  const repo = makeQaRepo();
  const previous = process.env.CHIPCHOP_ENGINE;
  process.env.CHIPCHOP_ENGINE = engine;
  const resolver = new FakeResolver();
  const v2 = testEngine({ flows: [] });
  const ui = await startUi(repo.dir, 0, { v2: new V2Service(repo.dir, { engine: v2, createResolver: async () => resolver }) });
  t.after(async () => {
    await ui.close();
    if (previous === undefined) delete process.env.CHIPCHOP_ENGINE;
    else process.env.CHIPCHOP_ENGINE = previous;
    repo.remove();
  });
  const origin = new URL(ui.url).origin;
  const call = async (path: string, body?: unknown, token = ui.token) => {
    const res = await fetch(origin + path, { method: body ? "POST" : "GET", headers: { "x-chipchop-token": token, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text) };
  };
  const job = async (path: string, body: unknown) => {
    const { job: id } = (await call(path, body)).json();
    for (;;) {
      const state = (await call(`/api/jobs/${id}`)).json();
      if (state.status !== "running") return state;
      await new Promise((done) => setTimeout(done, 30));
    }
  };
  return { repo, call, job, resolver, v2 };
}

test("none of it exists with the legacy engine", async (t) => {
  const { call, v2 } = await serve(t, "legacy");
  assert.equal((await call("/api/project")).json().engine, "legacy");
  assert.equal((await call("/api/v2/analyze", { ref: "main" })).status, 404);
  assert.equal((await call("/v2/comparisons/x/report.html")).status, 404);
  assert.deepEqual(v2.calls, []);
});

test("the session of the local app is required", async (t) => {
  const { call } = await serve(t);
  assert.ok([401, 403].includes((await call("/api/v2/analyze", { ref: "main" }, "wrong")).status));
});

test("analyzing runs nothing; the demo says which commands need permission", async (t) => {
  const { call, job, v2 } = await serve(t);
  const { result } = await job("/api/v2/analyze", { ref: "main" });
  assert.equal(result.ok, true);
  const catalogue = (await call(`/api/v2/catalogue?plan=${result.plan.plan}`)).json();
  assert.ok(catalogue.states.length && catalogue.states.every((s: { status: string }) => s.status === "in-code"));
  assert.deepEqual(v2.calls, ["prepare main"]);
  const denied = await job("/api/v2/demo", { plan: result.plan.plan, permissions: { execute: "another" } });
  assert.equal(denied.status, "failed");
  assert.equal(denied.result.failure.code, "consent-missing");
  assert.deepEqual(denied.result.failure.permissions[0].commands, ["node build.mjs"]);
  assert.deepEqual(v2.calls, ["prepare main"]);
});

test("nothing is sent to an AI without its own permission", async (t) => {
  const { call, job, resolver } = await serve(t);
  const { plan } = (await job("/api/v2/analyze", { ref: "main" })).result;
  const unknown = plan.unknowns.find((u: { canAskAi: boolean; summary: string }) => u.canAskAi && /reports/.test(u.summary));
  const ask = { plan: plan.plan, unknown: unknown.id, provider: "fake", maxCalls: 1, acceptSoftBudget: true };
  assert.match((await call("/api/v2/unknowns/preview", ask)).json().prompt, /reports/);
  assert.equal((await call("/api/v2/unknowns/ask", ask)).status, 403);
  assert.equal((await call("/api/v2/unknowns/ask", { ...ask, authorizeAi: true, maxCalls: 500 })).status, 400);
  assert.equal(resolver.calls, 0);
});

test("an analysis of another run and unknown addresses are told apart", async (t) => {
  const { call } = await serve(t);
  assert.equal((await call("/api/v2/catalogue?plan=none")).status, 409);
  assert.equal((await call("/api/v2/constructor")).status, 404);
  assert.equal((await call("/api/v2/analyze", { ref: "" })).status, 400);
});

test("only images of a capture and the files of a report are served", async (t) => {
  const { repo, call } = await serve(t);
  const { snapshots, comparisons } = storageLayout(repo.dir);
  const put = (dir: string, file: string): void => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, file), "<script>1</script>"); };
  put(join(snapshots.root, "s"), "view.png");
  put(join(snapshots.root, "s"), "dom.html");
  put(join(comparisons.root, "c"), "report.html");
  put(join(comparisons.root, ".tmp"), "report.html");
  assert.equal((await call("/v2/snapshots/s/view.png")).headers.get("content-type"), "image/png");
  const report = await call("/v2/comparisons/c/report.html");
  assert.equal(report.status, 200);
  assert.match(report.headers.get("content-security-policy")!, /default-src 'none'/);
  for (const path of ["/v2/snapshots/s/dom.html", "/v2/comparisons/.tmp/report.html", "/v2/snapshots/..%2f..%2fconfig.yaml", "/v2/comparisons/c%2f..%2f..%2f..%2f..%2findex.html", "/v2/snapshots/s", "/v2/comparisons/%ff/report.html"]) {
    assert.ok([400, 404, 500].includes((await call(path)).status), path);
  }
});

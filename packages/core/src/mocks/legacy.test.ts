import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "../catalog.js";
import { readStructured } from "../fsutil.js";
import { DEFAULT_NETWORK_POLICY, type FixtureSet, type HttpMethod } from "../contracts/index.js";
import { sampleFixtureSet } from "../contracts/testing/fixtures.js";
import { findMock } from "../mocks.js";
import type { Config, Flow, Mock } from "../types.js";
import { StatefulMockEngine, fixturesFromLegacy, fixturesFromLegacyFlows, loadFixtureSets, sealFixtureSet, writeFixtureSet } from "./index.js";

const demo = fileURLToPath(new URL("../../../../examples/angularjs-demo/chipchop-base/", import.meta.url));
const mockFile = (id: string) => join(demo, "mocks", `${id}.mock.json`);
const IDS = ["auth/login-ok", "home/summary", "passwords/delete", "passwords/list-empty", "passwords/list-with-data"];
const config = (extra: Partial<Config> = {}) => resolveConfig({ ...readStructured<Config>(join(demo, "config.yaml")), ...extra });

const ask = async (fixtures: FixtureSet, method: HttpMethod, path: string, body?: string) => {
  const s = await new StatefulMockEngine().openSession({ fixtures, sessionId: "s", policy: DEFAULT_NETWORK_POLICY, appOrigin: "http://localhost:1" });
  const d = await s.handle({ method, url: `http://localhost:1${path}`, headers: {}, resourceType: "xhr", ...(body ? { body } : {}) });
  return d.kind === "fulfill" ? d.response : undefined;
};

test("the converted demo catalog answers exactly like the legacy engine, flow by flow", async () => {
  const mocks = IDS.map((id) => readStructured<Mock>(mockFile(id)));
  const before = IDS.map((id) => readFileSync(mockFile(id), "utf8"));
  const flows = ["login", "passwords-delete", "passwords-delete-confirm"].map((f) => readStructured<Flow>(join(demo, "flows", `${f}.flow.yaml`)));
  const requests: [HttpMethod, string, string?][] = [
    ["POST", "/api/login", '{"user":"ana","pass":"x"}'], ["POST", "/api/login", '{"user":"eva"}'], ["GET", "/api/summary"],
    ["GET", "/api/passwords"], ["DELETE", "/api/passwords/1"], ["GET", "/api/none"],
  ];
  const converted = fixturesFromLegacyFlows({ config: config(), mocks, flows }, demo);
  assert.deepEqual(converted.map((c) => c.fixtures.scenario.id), ["flow-login", "flow-passwords-delete", "flow-passwords-delete-confirm"]);
  for (const [i, { fixtures, diagnostics }] of converted.entries()) {
    assert.deepEqual(diagnostics, []);
    assert.ok(fixtures.handlers.every((h) => h.origin === "manual"));
    const active = (flows[i]!.mocks ?? []).map((id) => mocks.find((m) => m.id === id)!);
    for (const [method, url, postData] of requests) {
      assert.deepEqual(await ask(fixtures, method, url, postData), findMock(active, { method, url, postData })?.entry.response, `${flows[i]!.id}: ${method} ${url}`);
    }
  }
  assert.deepEqual(IDS.map((id) => readFileSync(mockFile(id), "utf8")), before, "legacy files are not modified");
});

test("inside a mock the entry with more constraints wins, as in the legacy engine", async () => {
  const mock: Mock = {
    id: "list",
    requests: [
      { match: { method: "GET", url: "/api/x" }, response: { status: 200, json: "all" } },
      { match: { method: "GET", url: "/api/x", query: { page: "2" } }, response: { status: 200, json: "page2" } },
    ],
  };
  const { fixtures } = fixturesFromLegacy({ config: config(), mocks: [mock] }, { assetsDir: demo });
  assert.equal((await ask(fixtures, "GET", "/api/x?page=2"))?.json, "page2");
  assert.equal((await ask(fixtures, "GET", "/api/x"))?.json, "all");
});

test("login, stored session, files and the generated skeleton", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-legacy-"));
  try {
    writeFileSync(join(dir, "terms.txt"), "texto inventado");
    writeFileSync(join(dir, "a.pdf"), "x");
    const get = (url: string, response: Mock["requests"][number]["response"]): Mock["requests"][number] => ({ match: { method: "GET", url }, response });
    const mocks: Mock[] = [
      { id: "scan/endpoints", requests: [get("/api/me", { status: 200, json: { from: "skeleton" } }), get("/api/todo", { status: 200, json: {} })] },
      { id: "auth/ok", requests: [get("/api/me", { status: 200, json: { from: "login" } })] },
      { id: "files", requests: [get("/api/terms", { status: 200, file: "terms.txt", delayMs: 99_000 }), get("/api/pdf", { status: 200, file: "a.pdf" }), get("/api/out", { status: 200, file: "../out.txt" })] },
    ];
    const auth: Config["auth"] = { mode: "mocked", mock: "auth/ok", storage: { localStorage: { token: "fake" } } };
    const { fixtures, diagnostics } = fixturesFromLegacy({ config: config({ auth }), mocks }, { assetsDir: dir, mocks: ["files", "gone"] });
    assert.deepEqual(fixtures.session, { kind: "fictitious-user", user: {}, storage: { localStorage: { token: "fake" } } });
    assert.deepEqual((await ask(fixtures, "GET", "/api/me"))?.json, { from: "login" });
    assert.equal(await ask(fixtures, "GET", "/api/todo"), undefined, "an empty skeleton is a missing fixture, not an empty answer");
    const terms = fixtures.handlers.find((h) => h.match.urlPattern === "/api/terms")!.behavior;
    assert.deepEqual(terms, { kind: "static", response: { status: 200, delayMs: 30_000, text: "texto inventado", headers: { "content-type": "text/plain; charset=utf-8" } } });
    assert.deepEqual(diagnostics.map((d) => d.code).sort(), ["legacy-binary-body-unsupported", "legacy-delay-clamped", "legacy-file-unreadable", "legacy-mock-missing", "legacy-skeleton-skipped"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fixture files: write once, load with fresh hashes, refuse invalid content", () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-fixtures-"));
  try {
    assert.deepEqual(loadFixtureSets(dir), []);
    const file = writeFixtureSet(dir, sampleFixtureSet());
    assert.deepEqual(loadFixtureSets(dir), [sampleFixtureSet()]);
    assert.throws(() => writeFixtureSet(dir, sampleFixtureSet()), /EEXIST/);

    const edited = { ...sampleFixtureSet(), seed: 7 };
    writeFileSync(file, JSON.stringify(edited));
    assert.deepEqual(loadFixtureSets(dir), [sealFixtureSet(edited)]);

    writeFileSync(file, JSON.stringify({ ...edited, synthetic: false }));
    assert.throws(() => loadFixtureSets(dir), /invalid fixtureSet/);
    writeFileSync(file, "null");
    assert.throws(() => loadFixtureSets(dir), /invalid fixtureSet/);
    rmSync(file);
    mkdirSync(join(dir, ".chipchop", "fixtures"), { recursive: true });
    writeFileSync(join(dir, ".chipchop", "fixtures", "other.fixtures.json"), JSON.stringify(edited));
    assert.throws(() => loadFixtureSets(dir), /file name must be/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

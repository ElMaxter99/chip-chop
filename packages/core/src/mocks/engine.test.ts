import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { DEFAULT_NETWORK_POLICY, validateContract, type FixtureSet, type InterceptedRequest, type MockHandler, type MockSession, type NetworkPolicy } from "../contracts/index.js";
import { mockEngineConformance } from "../contracts/testing/conformance.js";
import { sampleFixtureSet } from "../contracts/testing/fixtures.js";
import { StatefulMockEngine, demoNetworkPolicy, emptyScenario, errorScenario, loadingScenario, sealFixtureSet, staticFilesIn, withHandler } from "./index.js";

mockEngineConformance(() => new StatefulMockEngine());

const APP = "http://127.0.0.1:4999";
const engine = new StatefulMockEngine();
const open = (fixtures: FixtureSet, policy: NetworkPolicy = DEFAULT_NETWORK_POLICY) => engine.openSession({ fixtures, sessionId: "s", policy, appOrigin: APP });
const handler = (id: string, method: MockHandler["match"]["method"], urlPattern: string, behavior: MockHandler["behavior"], extra: Partial<MockHandler> = {}): MockHandler =>
  ({ id, match: { method, urlPattern }, behavior, version: 1, origin: "manual", evidence: [], ...extra });
const crud = (operation: "list" | "get" | "create" | "update" | "delete"): MockHandler["behavior"] => ({ kind: "crud", collection: "contacts", operation });

function agenda(): FixtureSet {
  const base = sampleFixtureSet();
  return sealFixtureSet({
    ...base,
    handlers: [
      ...base.handlers,
      handler("contacts-create", "POST", "/api/contacts", crud("create")),
      handler("contacts-update", "ANY", "/api/contacts/:id", crud("update")),
    ],
  });
}
async function send(s: MockSession, method: InterceptedRequest["method"], path: string, body?: unknown, extra: Partial<InterceptedRequest> = {}) {
  const d = await s.handle({ method, url: new URL(path, APP).href, headers: {}, resourceType: "xhr", ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...extra });
  return d.kind === "fulfill" ? d.response : d;
}

test("create, read, replace, patch and delete work on the session data", async () => {
  const s = await open(agenda());
  assert.deepEqual(await send(s, "POST", "/api/contacts", { name: "Nora Inventada" }), { status: 201, json: { id: "c-004", name: "Nora Inventada" } });
  assert.deepEqual(await send(s, "PATCH", "/api/contacts/c-004", { phone: "600 000 004" }), { status: 200, json: { id: "c-004", name: "Nora Inventada", phone: "600 000 004" } });
  assert.deepEqual(await send(s, "PUT", "/api/contacts/c-004", { name: "Nora B", id: "other" }), { status: 200, json: { id: "c-004", name: "Nora B" } });
  assert.deepEqual(await send(s, "GET", "/api/contacts/c-004"), { status: 200, json: { id: "c-004", name: "Nora B" } });
  assert.deepEqual(await send(s, "DELETE", "/api/contacts/c-004"), { status: 204 });
  assert.equal((await send(s, "GET", "/api/contacts/c-004") as { status: number }).status, 404);
  assert.equal((await send(s, "POST", "/api/contacts", { id: "c-001" }) as { status: number }).status, 409);
  assert.equal((await send(s, "POST", "/api/contacts") as { status: number }).status, 400);
});

test("generated ids are deterministic, follow the seed and are not reused after a delete", async () => {
  const run = async (fixtures: FixtureSet) => {
    const s = await open(fixtures);
    const ids: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const created = await send(s, "POST", "/api/contacts", {}) as { json: { id: unknown } };
      ids.push(created.json.id);
      await send(s, "DELETE", `/api/contacts/${created.json.id}`);
    }
    await s.reset();
    ids.push((await send(s, "POST", "/api/contacts", {}) as { json: { id: unknown } }).json.id);
    return ids;
  };
  const withIds = (...ids: unknown[]) => sealFixtureSet({ ...agenda(), collections: { contacts: ids.map((id) => ({ id })) } });
  assert.deepEqual(await run(agenda()), ["c-004", "c-005", "c-004"]);
  assert.deepEqual(await run(withIds(7, 3)), [8, 9, 8]);
  const free = await run(withIds("ana", "luis"));
  assert.match(String(free[0]), /^contacts-[0-9a-f]{12}$/);
  assert.notEqual(free[0], free[1]);
  assert.equal(free[0], free[2]);
  assert.deepEqual(await run(withIds("ana", "luis")), free);
});

test("an answer cannot be used to change the stored data", async () => {
  const s = await open(agenda());
  const list = await send(s, "GET", "/api/contacts") as { json: { name: string }[] };
  list.json[0]!.name = "changed";
  assert.equal((await send(s, "GET", "/api/contacts") as { json: { name: string }[] }).json[0]!.name, "Lucía Ejemplo");
});

test("sequences advance, repeat the last answer and restart with reset", async () => {
  const s = await open(withHandler(agenda(), handler("job", "GET", "/api/job", { kind: "sequence", responses: [{ status: 202 }, { status: 200 }] })));
  const statuses = async () => [await send(s, "GET", "/api/job"), await send(s, "GET", "/api/job"), await send(s, "GET", "/api/job")].map((r) => (r as { status: number }).status);
  assert.deepEqual(await statuses(), [202, 200, 200]);
  await s.reset();
  assert.deepEqual(await statuses(), [202, 200, 200]);
});

test("match by query and body; the first matching handler wins", async () => {
  const say = (json: string): MockHandler["behavior"] => ({ kind: "static", response: { status: 200, json } });
  const s = await open(sealFixtureSet({
    ...agenda(),
    handlers: [
      handler("q", "GET", "/api/x", say("page 2"), { match: { method: "GET", urlPattern: "/api/x", query: { page: "2" } } }),
      handler("all", "GET", "/api/x", say("all")),
      handler("me", "POST", "/graphql", say("me"), { match: { method: "POST", urlPattern: "/graphql", bodyContains: { operationName: "Me" } } }),
    ],
  }));
  assert.equal((await send(s, "GET", "/api/x?page=2") as { json: unknown }).json, "page 2");
  assert.equal((await send(s, "GET", "/api/x?page=3") as { json: unknown }).json, "all");
  assert.equal((await send(s, "POST", "/graphql", { operationName: "Me" }) as { json: unknown }).json, "me");
  const missing = await send(s, "POST", "/graphql", { operationName: "Other" });
  assert.ok("kind" in missing && missing.kind === "blocked" && missing.unknown?.summary.includes("Other"));
});

test("a missing fixture gives one valid Unknown per endpoint, without ids or query values", async () => {
  const s = await open(agenda());
  for (const path of ["/api/invoices/12?token=abc", "/api/invoices/13", "/api/invoices/c-9"]) {
    const d = await send(s, "GET", path);
    assert.ok("kind" in d && d.kind === "blocked" && d.reason === "missing-mock" && d.unknown);
    assert.deepEqual(validateContract("unknown", d.unknown), []);
  }
  await send(s, "DELETE", "/api/invoices/12");
  const external = await send(s, "GET", "https://api.example.com/rates");
  assert.ok("kind" in external && external.kind === "blocked" && external.reason === "egress-denied" && external.unknown);
  assert.deepEqual(s.unknowns().map((u) => [u.category, u.producer, u.severity]), ["blocker", "blocker", "degraded"].map((severity) => ["missing-fixture", "w3:mocks", severity]));
  assert.match(s.unknowns()[0]!.summary, /GET \/api\/invoices\/:id /);
  assert.doesNotMatch(JSON.stringify(s.unknowns()), /abc/);
});

test("CORS: preflight and cross-origin answers; a preflight without handler is blocked", async () => {
  const s = await open(agenda());
  const headers = { Origin: APP, "Access-Control-Request-Method": "DELETE", "Access-Control-Request-Headers": "x-token" };
  const ok = await send(s, "OPTIONS", "https://api.example.com/api/contacts/c-001", undefined, { headers }) as { status: number; headers: Record<string, string> };
  assert.equal(ok.status, 204);
  assert.equal(ok.headers["access-control-allow-methods"], "DELETE");
  assert.equal(ok.headers["access-control-allow-headers"], "x-token");
  const list = await send(s, "GET", "https://api.example.com/api/contacts") as { headers: Record<string, string>; json: unknown[] };
  assert.equal(list.headers["access-control-allow-origin"], APP);
  assert.equal(list.json.length, 3, "the preflight does not run the handler");
  assert.equal((await send(s, "OPTIONS", "/api/none", undefined, { headers }) as { kind: string }).kind, "blocked");
});

test("policy: only reads pass, and a pattern without origin is limited to the app", async () => {
  const s = await open(agenda(), demoNetworkPolicy({ staticFiles: ["/views/home.html", "/i18n/es.json"], passthrough: ["/legacy/**", "https://fonts.example.com/**"] }));
  const kind = async (method: InterceptedRequest["method"], url: string, resourceType: InterceptedRequest["resourceType"] = "xhr") => {
    const d = await send(s, method, url, undefined, { resourceType });
    return "kind" in d ? d.kind : "fulfill";
  };
  assert.equal(await kind("GET", "/views/home.html"), "passthrough");
  assert.equal(await kind("GET", "/i18n/es.json"), "passthrough");
  for (const api of ["/api/report.html", "/api/chart.svg", "/api/i18n/es.json", "/data/users.json", "/views/other.html"]) assert.equal(await kind("GET", api), "blocked", api);
  assert.equal(await kind("GET", "/legacy/data"), "passthrough");
  assert.equal(await kind("GET", "https://fonts.example.com/a.css"), "passthrough");
  assert.equal(await kind("GET", "https://evil.example.net/views/home.html"), "blocked");
  assert.equal(await kind("GET", "https://evil.example.net/legacy/data"), "blocked");
  assert.equal(await kind("POST", "/views/home.html"), "blocked");
  assert.equal(await kind("POST", "/login", "document"), "blocked");
});

test("without known files nothing passes by XHR, whatever its extension", async () => {
  const s = await open(agenda(), demoNetworkPolicy());
  for (const path of ["/views/home.html", "/logo.svg", "/i18n/es.json"]) assert.equal((await send(s, "GET", path) as { reason: string }).reason, "missing-mock");
});

test("staticFilesIn lists what is really served, without hidden files, dependencies or links", () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-static-"));
  try {
    for (const file of ["index.html", "views/mi vista.html", "views/a@b+c (1).html", "i18n/es.json", ".env.json", ".git/x.html", "node_modules/a/b.html", "app.js"]) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), "");
    }
    assert.deepEqual(staticFilesIn(dir), ["/i18n/es.json", "/index.html", "/views/a@b+c%20(1).html", "/views/mi%20vista.html"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a broad mock does not replace the app's own page or scripts", async () => {
  const s = await open(withHandler(agenda(), handler("all", "ANY", "/**", { kind: "static", response: { status: 200, json: {} } })));
  assert.equal((await send(s, "GET", "/contacts", undefined, { resourceType: "document" }) as { kind: string }).kind, "passthrough");
  assert.equal((await send(s, "GET", "/app.js", undefined, { resourceType: "script" }) as { kind: string }).kind, "passthrough");
  assert.equal((await send(s, "GET", "/anything") as { status: number }).status, 200);
});

test("a request that breaks the handler contract gets a 400 and the event says why", async () => {
  const s = await open(withHandler(agenda(), handler("strict", "POST", "/api/contacts", crud("create"), { contract: { request: { type: "object", required: ["name"] } } })));
  assert.equal((await send(s, "POST", "/api/contacts", { phone: "1" }) as { status: number }).status, 400);
  assert.equal(s.events().at(-1)!.reason, "request-contract-mismatch");
  assert.equal((await send(s, "GET", "/api/contacts") as { json: unknown[] }).json.length, 3);
  assert.equal((await send(s, "POST", "/api/contacts", { name: "Eva" }) as { status: number }).status, 201);
});

test("validate finds broken sets, and a session does not open with errors", async () => {
  const codes = (set: FixtureSet) => engine.validate(set).map((d) => `${d.level}:${d.code}`);
  assert.deepEqual(codes(agenda()), []);
  assert.deepEqual(codes({ ...agenda(), seed: 1 }), ["error:fixture-hash-stale"]);
  assert.ok(codes({ ...agenda(), synthetic: false } as unknown as FixtureSet).every((c) => c === "error:fixture-schema-invalid"));
  assert.deepEqual(codes(sealFixtureSet({ ...agenda(), collections: {} })).filter((c) => c === "error:collection-missing").length, 5);
  assert.deepEqual(codes(sealFixtureSet({ ...agenda(), collections: { contacts: [{ id: 1 }, { id: "1" }] } })), ["error:record-duplicate-id"]);
  assert.deepEqual(codes(withHandler(agenda(), handler("bad", "GET", "/b", { kind: "static", response: { status: 200, json: 1 } }, { contract: { response: { type: "string" } } }))), ["error:response-contract-mismatch"]);
  const first = handler("a", "GET", "/z", { kind: "static", response: { status: 200 } });
  assert.deepEqual(codes(sealFixtureSet({ ...agenda(), handlers: [first, { ...first, id: "b" }] })), ["warning:handler-unreachable"]);

  const leaky = sealFixtureSet({ ...agenda(), collections: { contacts: [{ id: 1, mail: "someone@corp-mail.io", key: `ghp_${"a".repeat(36)}` }] } });
  assert.deepEqual(codes(leaky).sort(), ["error:possible-real-credential", "warning:possible-personal-data"]);
  assert.doesNotMatch(JSON.stringify(engine.validate(leaky)), /corp-mail|ghp_/);
  await assert.rejects(open(leaky), /invalid fixtures/);
});

test("scenario variants keep the base set intact and have their own identity", async () => {
  const base = agenda();
  const before = structuredClone(base);
  assert.deepEqual((await send(await open(emptyScenario(base)), "GET", "/api/contacts") as { json: unknown }).json, []);
  assert.equal((await send(await open(errorScenario(base, "contacts-list", 503)), "GET", "/api/contacts") as { status: number }).status, 503);
  const slow = await send(await open(loadingScenario(base, "contacts-list", 200)), "GET", "/api/contacts") as { delayMs: number; json: unknown[] };
  assert.deepEqual([slow.delayMs, slow.json.length], [200, 3]);
  assert.deepEqual(base, before);
  assert.notEqual(emptyScenario(base).fixtureHash, base.fixtureHash);
  assert.equal(emptyScenario(base).contractHash, base.contractHash);
});

test("a closed session answers nothing", async () => {
  const s = await open(agenda());
  await s.close();
  await assert.rejects(send(s, "GET", "/api/contacts"), /closed/);
});

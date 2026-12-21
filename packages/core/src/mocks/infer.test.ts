import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_NETWORK_POLICY, validateContract, type InterceptedRequest } from "../contracts/index.js";
import { sampleFixtureSet, sampleInventory } from "../contracts/testing/fixtures.js";
import { StatefulMockEngine, inventoryCalls, openApiCalls, reconcileFixtures, sealFixtureSet, type KnownCall } from "./index.js";

const call = (method: KnownCall["method"], urlPattern: string, extra: Partial<KnownCall> = {}): KnownCall => ({ method, urlPattern, resolved: true, evidence: [], ...extra });
const noHandlers = () => sealFixtureSet({ ...sampleFixtureSet(), handlers: [], collections: {} });

test("a set that covers the inventory does not change; unresolved calls are left to the analyzer", () => {
  const set = sampleFixtureSet();
  const r = reconcileFixtures(set, inventoryCalls(sampleInventory()));
  assert.equal(r.fixtures, set);
  assert.deepEqual([r.added, r.missing, r.stale], [[], [], []]);
});

test("reconcile adds what a known collection can answer, asks for the rest and reports what is no longer used", () => {
  const set = sampleFixtureSet();
  const r = reconcileFixtures(set, [
    call("GET", "/api/contacts"), call("GET", "/api/contacts/:contactId"), call("POST", "/api/contacts"), call("PUT", "/api/contacts/:contactId"), call("GET", "/api/stats/:year"),
  ]);
  assert.deepEqual(r.added, ["post-api-contacts", "put-api-contacts-contactid"]);
  assert.deepEqual(r.fixtures.handlers.slice(0, set.handlers.length), set.handlers, "existing handlers keep their place");
  assert.deepEqual(r.fixtures.handlers.at(-1)!.behavior, { kind: "crud", collection: "contacts", operation: "update", idParam: "contactId" });
  assert.deepEqual(r.stale, ["contacts-delete"]);
  assert.equal(r.missing.length, 1);
  assert.match(r.missing[0]!.summary, /GET \/api\/stats\/:id/);
  assert.deepEqual(validateContract("unknown", r.missing[0]), []);
});

test("a handler for one record does not cover the whole endpoint", () => {
  const set = sampleFixtureSet();
  const one = { ...set.handlers.find((h) => h.id === "contacts-get")!, id: "one", match: { method: "GET" as const, urlPattern: "/api/contacts/1" } };
  const only = sealFixtureSet({ ...set, handlers: [one, ...set.handlers.filter((h) => h.id !== "contacts-get")] });
  assert.deepEqual(reconcileFixtures(only, [call("GET", "/api/contacts/:id")]).added, ["get-api-contacts-id"]);
});

test("the question raised by reconcile is the same one the running app raises", async () => {
  const r = reconcileFixtures(sampleFixtureSet(), [call("GET", "/api/stats/:year")]);
  const s = await new StatefulMockEngine().openSession({ fixtures: r.fixtures, sessionId: "s", policy: DEFAULT_NETWORK_POLICY, appOrigin: "http://localhost:1" });
  const d = await s.handle({ method: "GET", url: "http://localhost:1/api/stats/2026", headers: {}, resourceType: "xhr" });
  assert.equal(d.kind === "blocked" && d.unknown?.id, r.missing[0]!.id);
});

const openapi = {
  openapi: "3.0.3",
  servers: [{ url: "https://api.example.com/v1" }],
  paths: {
    "/books": {
      get: { responses: { 200: { content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Book" } } } } } } },
      post: { requestBody: { content: { "application/json": { schema: { type: "object", required: ["title"] } } } }, responses: { 201: { content: { "application/json": { schema: { $ref: "#/components/schemas/Book" } } } } } },
    },
    "/books/{bookId}": {
      get: { responses: { 200: { content: { "application/json": { schema: { $ref: "#/components/schemas/Book" } } } } } },
      delete: { responses: { 204: {} } },
    },
    "/ping": { get: { responses: { 200: { content: { "application/json": { schema: { type: "object", required: ["code"], properties: { code: { type: "string", pattern: "^Z{9}$" } } } } } } } } },
  },
  components: {
    schemas: {
      Book: {
        type: "object", required: ["id", "title", "author"],
        properties: {
          id: { type: "integer" }, title: { type: "string" }, published: { type: "string", format: "date-time" }, kind: { enum: ["paper", "ebook"] },
          author: { type: "object", required: ["email"], properties: { email: { type: "string", format: "email" } } },
          related: { type: "array", items: { $ref: "#/components/schemas/Book" } },
        },
      },
    },
  },
};

test("OpenAPI document → working, deterministic and valid backend", async () => {
  const r = reconcileFixtures(noHandlers(), openApiCalls(openapi));
  assert.deepEqual(r, reconcileFixtures(noHandlers(), openApiCalls(structuredClone(openapi))));
  const engine = new StatefulMockEngine();
  assert.deepEqual(engine.validate(r.fixtures), []);
  assert.deepEqual(r.missing.map((u) => /«|GET \/v1\/ping/.test(u.summary)), [true], "a shape that cannot be satisfied is asked, not invented");

  const s = await engine.openSession({ fixtures: r.fixtures, sessionId: "s", policy: DEFAULT_NETWORK_POLICY, appOrigin: "http://localhost:1" });
  const send = async (method: InterceptedRequest["method"], path: string, body?: object) => {
    const d = await s.handle({ method, url: `https://api.example.com/v1${path}`, headers: {}, resourceType: "fetch", ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(d.kind, "fulfill");
    return d.kind === "fulfill" ? d.response : undefined;
  };
  const books = (await send("GET", "/books"))!.json as { id: number; published: string; author: { email: string } }[];
  assert.deepEqual(books.map((b) => b.id), [1, 2, 3]);
  assert.equal(books[0]!.published, sampleFixtureSet().clock.fixedTime);
  assert.equal(books[1]!.author.email, "persona2@example.test");
  assert.equal((await send("POST", "/books", {}))!.status, 400);
  assert.equal((await send("POST", "/books", { title: "Libro inventado" }))!.status, 201);
  assert.equal((await send("DELETE", "/books/1"))!.status, 204);
  assert.equal(((await send("GET", "/books"))!.json as unknown[]).length, 3);
});

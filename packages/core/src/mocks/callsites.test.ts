import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_NETWORK_POLICY, contentHash, validateContract, type AppInventory, type HttpMethod } from "../contracts/index.js";
import { FakeResolver, memoryTree } from "../contracts/testing/fakes.js";
import { BASE_COMMIT, sampleFixtureSet, sampleInventory } from "../contracts/testing/fixtures.js";
import { ResolutionSession, ResolutionStore, createTask } from "../resolver/index.js";
import { StatefulMockEngine, callSites, inventoryCalls, reconcileFixtures, sealFixtureSet, type CallSite } from "./index.js";

const SERVICE = "app/contacts/contacts.service.js";
const LIST = "app/contacts/list.controller.js";
const lines = Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`);
lines[11] = '  list: () => $http.get("/api/contacts"),';
lines[15] = '  get: (id) => $http.get("/api/contacts/" + id),';
const tree = memoryTree(BASE_COMMIT, { [SERVICE]: lines.join("\n"), [LIST]: "vm.name = contact.name;" });
const APP = "http://localhost:1";

/** The sample inventory with one line per call, as W1 gives them. */
function inventory(): AppInventory {
  const inv = structuredClone(sampleInventory());
  const base = inv.evidence.find((e) => e.file === SERVICE)!;
  inv.services[0]!.calls.forEach((call, i) => {
    const id = `ev_${String(i).padStart(16, "0")}`;
    inv.evidence.push({ ...base, id, range: { startLine: 12 + i * 4 } });
    call.evidence = [id];
  });
  return inv;
}

async function missing(sites: CallSite[], method: HttpMethod, url: string, body?: string) {
  const fixtures = sealFixtureSet({ ...sampleFixtureSet(), handlers: [] });
  const s = await new StatefulMockEngine({ callSites: sites }).openSession({ fixtures, sessionId: "s", policy: DEFAULT_NETWORK_POLICY, appOrigin: APP });
  await s.handle({ method, url: new URL(url, APP).href, headers: {}, resourceType: "xhr", ...(body ? { body } : {}) });
  const unknown = s.unknowns()[0]!;
  assert.deepEqual(validateContract("unknown", unknown), []);
  return unknown;
}

test("a missing fixture points at the call and at who reads the answer, and W6 accepts it", async () => {
  const sites = await callSites(inventory(), tree);
  const unknown = await missing(sites, "GET", "/api/contacts/c-001");
  const task = await createTask(unknown, tree);
  assert.deepEqual(task!.fragments.map((f) => [f.file, f.text]), [[SERVICE, lines[15]], [LIST, "vm.name = contact.name;"]]);
  assert.notEqual(unknown.id, (await missing(sites, "GET", "/api/contacts")).id, "each endpoint is its own question");
  assert.equal(unknown.id, (await missing(sites, "GET", "/api/contacts/c-002")).id);

  const { missing: predicted } = reconcileFixtures(sealFixtureSet({ ...sampleFixtureSet(), handlers: [] }), inventoryCalls(inventory()), sites);
  assert.ok(predicted.some((u) => u.id === unknown.id), "reconcile raises the same question");
});

test("without a reference of its own the question stays distinct and is left to a person", async () => {
  const shared = await callSites(sampleInventory(), tree); // every call cites the same line
  assert.ok(shared.length > 1 && shared.every((s) => !s.fragments.length));
  const sites = await callSites(inventory(), tree);
  for (const unknown of [await missing(shared, "GET", "/api/contacts"), await missing(sites, "GET", "/api/other")]) {
    assert.deepEqual(unknown.fragments.map((f) => f.file), [".chipchop/fixtures/default.fixtures.json"]);
  }
});

test("another origin blocks the view unless its calls are declared non-essential, and the network stays closed", async () => {
  const engine = new StatefulMockEngine({ nonEssential: ["https://telemetry.example.test/v1/**"] });
  const s = await engine.openSession({ fixtures: sealFixtureSet({ ...sampleFixtureSet(), handlers: [] }), sessionId: "s", policy: DEFAULT_NETWORK_POLICY, appOrigin: APP });
  const severity = async (method: HttpMethod, url: string) => {
    const known = new Set(s.unknowns().map((u) => u.id));
    const outcome = await s.handle({ method, url, headers: {}, resourceType: "xhr" });
    assert.equal(outcome.kind, "blocked", url);
    return s.unknowns().find((u) => !known.has(u.id))!.severity;
  };
  // The whole API of the app lives in another origin and has no handler yet.
  assert.equal(await severity("POST", "https://api.example.test/login"), "blocker");
  assert.equal(await severity("GET", "https://api.example.test/contacts"), "blocker");
  assert.equal(await severity("POST", "https://telemetry.example.test/v1/visits"), "degraded");
  assert.equal(await severity("POST", "https://telemetry.example.test/v2/visits"), "blocker");
  assert.equal(await severity("POST", "https://api.example.test/v1/visits"), "blocker", "the declared origin counts");
});

test("requests that need different fixtures never share a question", async () => {
  const inv = inventory();
  Object.assign(inv.services[0]!.calls[0]!, { method: "ANY", urlPattern: "/api/any" });
  Object.assign(inv.services[0]!.calls[1]!, { urlPattern: "/api/files/*" });
  const sites = await callSites(inv, tree);
  assert.notEqual((await missing(sites, "GET", "/api/any")).id, (await missing(sites, "DELETE", "/api/any")).id);
  assert.notEqual((await missing(sites, "GET", "/api/files/a")).id, (await missing(sites, "GET", "/api/files/b")).id);
  const own: CallSite[] = [{ method: "GET", urlPattern: "/v1/me", fragments: [{ file: SERVICE, hash: await tree.hash(SERVICE) }] }];
  assert.notEqual((await missing(own, "GET", "/v1/me")).id, (await missing(own, "GET", "https://api.example.com/v1/me")).id);
});

test("reconcile and the engine agree when a literal and a parameterized call overlap", async () => {
  const patterns = ["/api/contacts/1", "/api/contacts/:id", "/api/tags/all", "/api/tags/:slug"];
  const sites = patterns.map((urlPattern, i): CallSite => ({ method: "GET", urlPattern, fragments: [{ file: `f${i}.js`, hash: contentHash(urlPattern) }] }));
  const calls = patterns.map((urlPattern) => ({ method: "GET" as const, urlPattern, resolved: true, evidence: [] }));
  const { missing: predicted } = reconcileFixtures(sealFixtureSet({ ...sampleFixtureSet(), handlers: [] }), calls, sites);
  const seen = new Set<string>();
  for (const url of ["/api/contacts/1", "/api/contacts/c-002", "/api/tags/all", "/api/tags/blue", "/api/tags/red"]) seen.add((await missing(sites, "GET", url)).id);
  assert.deepEqual([...seen].sort(), predicted.map((u) => u.id).sort());
  assert.equal(seen.size, 3);
});

test("two scenarios without the same fixture ask once and both get the answer", async () => {
  const sites = await callSites(inventory(), tree);
  const ask = async (id: string) => {
    const base = sampleFixtureSet();
    const fixtures = sealFixtureSet({ ...base, scenario: { ...base.scenario, id }, handlers: [] });
    const s = await new StatefulMockEngine({ callSites: sites }).openSession({ fixtures, sessionId: id, policy: DEFAULT_NETWORK_POLICY, appOrigin: APP });
    await s.handle({ method: "GET", url: `${APP}/api/contacts`, headers: {}, resourceType: "xhr" });
    return (await createTask(s.unknowns()[0]!, tree))!;
  };
  const [first, second] = [await ask("default"), await ask("errors")];
  const answer = { ...sampleFixtureSet().handlers[0]!, origin: "ai" as const };
  const resolver = new FakeResolver({ [first.unknown.id]: answer });
  const session = new ResolutionSession({ resolver, store: new ResolutionStore(), consent: { scope: "ai", provider: resolver.id, maxCalls: 1, grantedAt: "2026-01-15T09:00:00.000Z" } });
  await session.run([first]);
  const [result] = await session.run([second]);
  assert.ok(result && "outcome" in result && result.outcome.kind === "resolved", JSON.stringify(result));
  assert.equal(resolver.calls, 1);
});

test("a call written with the app's own origin explains the request", async () => {
  const site: CallSite = { method: "GET", urlPattern: `${APP}/api/contacts/:id`, fragments: [{ file: SERVICE, hash: await tree.hash(SERVICE) }] };
  const unknown = await missing([site], "GET", "/api/contacts/c-001");
  assert.deepEqual(unknown.fragments, site.fragments);
  assert.match(unknown.summary, /GET \/api\/contacts\/:id$/);
  const calls = [{ method: "GET" as const, urlPattern: site.urlPattern, resolved: true, evidence: [] }];
  assert.equal(reconcileFixtures(sealFixtureSet({ ...sampleFixtureSet(), handlers: [] }), calls, [site]).missing[0]!.id, unknown.id);
});

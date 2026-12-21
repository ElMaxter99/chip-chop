import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_NETWORK_POLICY, validateContract, type AppInventory, type HttpMethod } from "../contracts/index.js";
import { memoryTree } from "../contracts/testing/fakes.js";
import { BASE_COMMIT, sampleFixtureSet, sampleInventory } from "../contracts/testing/fixtures.js";
import { createTask } from "../resolver/index.js";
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
  assert.deepEqual(shared, []);
  const sites = await callSites(inventory(), tree);
  for (const unknown of [await missing(shared, "GET", "/api/contacts"), await missing(sites, "GET", "/api/other")]) {
    assert.deepEqual(unknown.fragments.map((f) => f.file), [".chipchop/fixtures/default.fixtures.json"]);
  }
});

test("a call to a third party does not block the view unless the scenario simulates that origin", async () => {
  assert.equal((await missing([], "POST", "https://telemetry.example.com/v1/visits")).severity, "degraded");
  assert.equal((await missing([], "GET", "/api/contacts")).severity, "blocker");
  const base = sampleFixtureSet();
  const fixtures = sealFixtureSet({ ...base, handlers: [{ ...base.handlers[0]!, match: { method: "GET", urlPattern: "https://api.example.com/me" } }] });
  const s = await new StatefulMockEngine().openSession({ fixtures, sessionId: "s", policy: DEFAULT_NETWORK_POLICY, appOrigin: APP });
  await s.handle({ method: "GET", url: "https://api.example.com/rates", headers: {}, resourceType: "fetch" });
  assert.equal(s.unknowns()[0]!.severity, "blocker");
});

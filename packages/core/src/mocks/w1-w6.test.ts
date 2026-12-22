import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AngularJsAdapter } from "../adapters/angularjs/angularjs-adapter.js";
import { DEFAULT_NETWORK_POLICY } from "../contracts/index.js";
import { memoryTree } from "../contracts/testing/fakes.js";
import { BASE_COMMIT, sampleFixtureSet, sampleRevision } from "../contracts/testing/fixtures.js";
import { createTask } from "../resolver/index.js";
import { StatefulMockEngine, callSites, inventoryCalls, reconcileFixtures, sealFixtureSet } from "./index.js";

const DIR = fileURLToPath(new URL("../../../../examples/fixtures/angularjs-agenda/base/", import.meta.url));
const APP = "http://localhost:1";

test("W1→W3→W6: the calls found in a real app become questions that W6 can build", async () => {
  const names = readdirSync(DIR, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(DIR.length).replaceAll("\\", "/"));
  const tree = memoryTree(BASE_COMMIT, Object.fromEntries(names.map((f) => [f, readFileSync(join(DIR, f), "utf8")])));
  const inventory = (await new AngularJsAdapter().analyze({ revision: sampleRevision(BASE_COMMIT), tree })).inventory;
  const sites = await callSites(inventory, tree);
  assert.ok(sites.length > 0);
  const fixtures = sealFixtureSet({ ...sampleFixtureSet(), handlers: [] });
  const session = await new StatefulMockEngine({ callSites: sites }).openSession({ fixtures, sessionId: "s", policy: DEFAULT_NETWORK_POLICY, appOrigin: APP });
  for (const site of sites) {
    await session.handle({ method: site.method as "GET", url: new URL(site.urlPattern.replace(/:\w+/g, "c-001"), APP).href, headers: {}, resourceType: "xhr" });
  }
  const unknowns = session.unknowns();
  assert.equal(unknowns.length, sites.length);
  for (const unknown of unknowns) assert.ok((await createTask(unknown, tree))!.fragments[0]!.text.length > 0, unknown.summary);
  const predicted = new Set(reconcileFixtures(fixtures, inventoryCalls(inventory), sites).missing.map((u) => u.id));
  assert.ok([...predicted].some((id) => unknowns.some((u) => u.id === id)));
});

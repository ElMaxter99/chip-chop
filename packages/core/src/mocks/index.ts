// W3 · simulated backend. Public surface for the demo, the explorer (W4), W7 and the v2 composition.
export { callSites, type CallSite } from "./callsites.js";
export { InvalidFixturesError, StatefulMockEngine, StatefulMockSession } from "./engine.js";
export { emptyScenario, errorScenario, loadFixtureSets, loadingScenario, sealFixtureSet, withHandler, writeFixtureSet } from "./fixtures.js";
export { inventoryCalls, openApiCalls, reconcileFixtures, type KnownCall, type Reconciliation } from "./infer.js";
export { fixturesFromLegacy, fixturesFromLegacyFlows, type LegacyConversion } from "./legacy.js";
export { type MissingContext } from "./missing.js";
export { ISOLATED_BROWSER_ARGS, demoNetworkPolicy, staticFilesIn, type StaticAccess } from "./policy.js";

// Engine for the tests of W7: the merged modules (W1, W2, W3, W5) behind the shape agreed for `pipeline-v2.ts`, and the
// flow-replay double instead of the explorer (W4). Test support only: nothing in production imports it.
import { createAdapters } from "../adapters/registry.js";
import { recipeHash } from "../contracts/index.js";
import type { ExecutionConsent, FixtureSet, RecordedFlow, UnisolatedConsent } from "../contracts/index.js";
import { DemoSession } from "../demo/index.js";
import { StatefulMockEngine, callSites, demoNetworkPolicy, loadFixtureSets } from "../mocks/index.js";
import { qaRecipe } from "../qa/fixture.js";
import { qaDoubles, runRevision } from "../qa/harness.js";
import { createTask } from "../resolver/index.js";
import { GitRuntimeProvider, RuntimeFailureError, gitSourceTree, recipeCommands, resolveRevision } from "../runtime/index.js";
import { DiskSnapshotStore } from "../snapshots/index.js";
import type { PreparedRevision, V2Engine } from "./engine.js";

export interface TestEngineOptions {
  flows: RecordedFlow[];
  /** false = as on a system that cannot isolate the commands. */
  isolates?: boolean;
}

const refuse = (code: "consent-missing" | "isolation-unavailable"): never => {
  throw new RuntimeFailureError({ phase: "pending", code, message: code === "consent-missing" ? "falta el permiso" : "este sistema no puede aislar los comandos", logTail: [] });
};

export function testEngine({ flows, isolates = true }: TestEngineOptions): V2Engine & { calls: string[] } {
  const calls: string[] = [];
  const allowed = ({ revision, commands }: PreparedRevision, consent?: ExecutionConsent, unisolated?: UnisolatedConsent): void => {
    if (!commands.length) return;
    if (consent?.recipeHash !== revision.buildRecipeHash) refuse("consent-missing");
    if (!isolates && unisolated?.recipeHash !== revision.buildRecipeHash) refuse("isolation-unavailable");
  };
  return {
    calls,

    async prepareRevision({ projectDir, ref, scenario }) {
      calls.push(`prepare ${ref}`);
      const revision = await resolveRevision(projectDir, ref);
      const tree = await gitSourceTree(projectDir, revision.commit);
      const [adapter] = createAdapters();
      const recipe = qaRecipe();
      const full = { ...revision, schemaVersion: "1.1.0" as const, framework: "angularjs" as const, adapter: { id: adapter!.id, version: adapter!.version }, buildRecipeHash: recipeHash(recipe) };
      const { inventory, unknowns, diagnostics } = await adapter!.analyze({ revision: full, tree });
      const sets = loadFixtureSets(projectDir);
      const fixtures: FixtureSet = sets.find((set) => set.scenario.id === (scenario ?? "default"))!;
      return { revision: full, recipe, commands: recipeCommands(recipe), inventory, fixtures, unknowns, diagnostics };
    },

    async openRevisionDemo({ projectDir, prepared, consent, unisolatedConsent, fixtures = prepared.fixtures, signal, log }) {
      calls.push("demo");
      allowed(prepared, consent, unisolatedConsent);
      const grantedAt = new Date().toISOString();
      const session = await new GitRuntimeProvider().start({
        projectDir, revision: prepared.revision, recipe: prepared.recipe, consent, reuseBuild: true, ...(signal ? { signal } : {}), ...(log ? { log } : {}),
        unisolatedConsent: { scope: "run-unisolated", recipeHash: prepared.revision.buildRecipeHash, grantedAt, grantedBy: "user" },
      });
      try {
        const runtime = await session.whenReady();
        const demo = await DemoSession.open({ runtime, fixtures, policy: demoNetworkPolicy({ staticFiles: (await session.staticFiles()) ?? [] }), missing: { callSites: await callSites(prepared.inventory, await gitSourceTree(projectDir, prepared.revision.commit)) }, startPath: "/#!/reports" });
        return { info: () => ({ ...session.info(), isolation: isolates ? "isolated" : "unisolated" }), demo, close: async () => { await demo.close(); await session.dispose(); } };
      } catch (error) {
        await session.dispose();
        throw error;
      }
    },

    async captureRevision({ projectDir, prepared, consent, unisolatedConsent, fixtures = prepared.fixtures, reuse, signal, log }) {
      calls.push("capture");
      const store = new DiskSnapshotStore(projectDir);
      if (reuse) {
        const keys = await store.list({ commit: prepared.revision.commit });
        for (const key of keys) {
          const snapshot = await store.read(key);
          if (snapshot?.status === "complete" && snapshot.scenario.fixtureHash === fixtures.fixtureHash) return { snapshot, reused: true, unknowns: [] };
        }
      }
      allowed(prepared, consent, unisolatedConsent);
      const result = await runRevision(
        { ...qaDoubles(), runtime: new GitRuntimeProvider(), mocks: new StatefulMockEngine(), policy: (staticFiles) => demoNetworkPolicy({ staticFiles }), store },
        { projectDir, revision: prepared.revision, recipe: prepared.recipe, inventory: prepared.inventory, fixtures, flows, staticFiles: [], chipchop: "test", ...(signal ? { signal } : {}), ...(log ? { log } : {}) },
      );
      signal?.throwIfAborted();
      if (!result.snapshot) throw new RuntimeFailureError(result.failure!);
      return { snapshot: result.snapshot, ...(result.published ? { published: result.published } : {}), reused: false, unknowns: result.exploration!.unknowns };
    },

    async resolveUnknowns({ projectDir, revision, unknowns, session, authorized, signal }) {
      const tree = await gitSourceTree(projectDir, revision.commit);
      const tasks = (await Promise.all(unknowns.map((u) => createTask(u, tree)))).filter((task) => !!task);
      return { tasks, results: await session.run(tasks, { ...(authorized ? { authorized } : {}), ...(signal ? { signal } : {}) }) };
    },
  };
}

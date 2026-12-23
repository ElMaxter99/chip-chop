// Composes the v2 ports for one revision and measures it. Test support: the product composition is
// `pipeline-v2.ts` (integrator). Every port comes from `QaPorts`, so real implementations plug in unchanged.
import { chromium } from "playwright";
import { arch, platform, release } from "node:os";
import {
  CONTRACTS_VERSION, DEFAULT_EXPLORATION_LIMITS, DEFAULT_NETWORK_POLICY, assertContract, contentHash, snapshotKey, storageLayout,
} from "../contracts/index.js";
import type {
  AppInventory, ArtifactRef, BuildRecipe, CaptureEnvironment, ExplorationResult, Explorer, FixtureSet, MockEngine, NetworkPolicy, PhaseTiming, ProjectRevision, PublishOutcome,
  RecordedFlow, RevisionSnapshot, RunMetrics, RuntimeFailure, RuntimeProvider, SnapshotComparator, SnapshotStore, ViewportSpec,
} from "../contracts/index.js";
import { FakeResolver, IdOnlyComparator, InMemorySnapshotStore } from "../contracts/testing/fakes.js";
import { appendRunMetrics, createMetricsRecorder, unmeasuredUsage } from "../metrics/recorder.js";
import { PlaywrightExplorer } from "../explorer/index.js";
import { executionConsentFor, type CaptureOptions, type PreparedRevision } from "../pipeline-v2.js";
import { recipeCommands } from "../runtime/index.js";
import type { QaRepo } from "./fixture.js";
import { FlowReplayExplorer, LegacyRuntimeProvider, StatefulMockEngine } from "./doubles.js";

/** One implementation of each port. The integrator swaps a double for the real module when it is merged. */
export interface QaPorts {
  runtime: RuntimeProvider;
  mocks: MockEngine;
  /**
   * Policy of a session, given the files the app serves (URL paths). AngularJS loads each `templateUrl` with an XHR,
   * which DEFAULT_NETWORK_POLICY blocks (ADR 0001, D7), so no view renders unless those exact files are allowed.
   * Never by extension: `/api/report.html` is backend. With W3: `(staticFiles) => demoNetworkPolicy({ staticFiles })`.
   */
  policy(staticFiles: string[]): NetworkPolicy;
  explorer: Explorer;
  store: SnapshotStore;
  comparator: SnapshotComparator;
  /** false for `IdOnlyComparator`: it never reads pixels, so the suite checks CSS changes on the PNGs only. */
  comparesPixels: boolean;
  /** AI calls made so far, from the resolver wired to these ports. */
  aiCalls(): number;
}

export const qaPolicy = (staticFiles: string[]): NetworkPolicy => ({
  ...DEFAULT_NETWORK_POLICY,
  allow: [...DEFAULT_NETWORK_POLICY.allow, ...staticFiles.map((pattern) => ({ match: { kind: "url-pattern" as const, pattern }, resourceTypes: ["xhr" as const, "fetch" as const], reason: "static file of the app" }))],
});

export function qaDoubles(): QaPorts {
  const resolver = new FakeResolver();
  return {
    runtime: new LegacyRuntimeProvider(), mocks: new StatefulMockEngine(), policy: qaPolicy, explorer: new FlowReplayExplorer(), store: new InMemorySnapshotStore(),
    comparator: new IdOnlyComparator(), comparesPixels: false, aiCalls: () => resolver.calls,
  };
}

export interface RevisionRun {
  projectDir: string;
  revision: ProjectRevision;
  recipe: BuildRecipe;
  inventory: AppInventory;
  fixtures: FixtureSet;
  flows: RecordedFlow[];
  /** URL paths that the built app should serve. A runtime with `staticFiles` has the last word: it only confirms the real ones. */
  staticFiles: string[];
  viewports?: ViewportSpec[];
  /** Use a complete snapshot with the same key instead of building and capturing again. */
  reuse?: boolean;
  signal?: AbortSignal;
  chipchop: string;
  notes?: string[];
  /** Output of the project's own commands. */
  log?: (line: string) => void;
}

export interface RevisionResult {
  metrics: RunMetrics;
  snapshot?: RevisionSnapshot;
  exploration?: ExplorationResult;
  published?: PublishOutcome;
  failure?: RuntimeFailure;
}

const DESKTOP: ViewportSpec[] = [{ name: "desktop", width: 1000, height: 700, deviceScaleFactor: 1 }];

let browserVersion: Promise<string> | undefined;
/** Asked once per process. */
const chromiumVersion = (): Promise<string> => (browserVersion ??= (async () => {
  const browser = await chromium.launch();
  try { return browser.version(); } finally { await browser.close(); }
})());

export async function runRevision(ports: QaPorts, run: RevisionRun): Promise<RevisionResult> {
  const { fixtures, revision, signal } = run;
  const environment: CaptureEnvironment = {
    browser: { name: "chromium", version: await chromiumVersion() }, os: { platform: platform(), release: `${release()} ${arch()}` }, viewports: run.viewports ?? DESKTOP,
    locale: fixtures.locale, timezone: fixtures.clock.timezone, fixedTime: fixtures.clock.fixedTime, seed: fixtures.seed,
    configHash: contentHash({ flows: run.flows }), buildRecipeHash: revision.buildRecipeHash,
  };
  const key = snapshotKey(revision.commit, fixtures, environment);
  const rec = createMetricsRecorder({ runId: `${revision.ref ?? revision.commit}-${fixtures.scenario.id}-${Date.now()}`, engine: "v2", command: "snapshot", repoId: revision.repoId, commits: [revision.commit], chipchop: run.chipchop });
  for (const note of run.notes ?? []) rec.note(note);
  const aiBefore = ports.aiCalls();
  let preparation: PhaseTiming[] = [];
  const finish = (outcome: RunMetrics["outcome"], result: Omit<RevisionResult, "metrics"> = {}): RevisionResult => {
    const calls = ports.aiCalls() - aiBefore;
    rec.setAi(calls, { ...unmeasuredUsage(), calls: { status: "measured", value: calls, unit: "count", source: "chip-chop" } });
    const measured = rec.finish(outcome, result.exploration ? { coverage: result.exploration.coverage } : {});
    const metrics = assertContract("runMetrics", { ...measured, phases: [...preparation, ...measured.phases] });
    appendRunMetrics(storageLayout(run.projectDir).metrics.runs, metrics);
    return { metrics, ...result };
  };

  if (run.reuse) {
    const snapshot = await ports.store.findReusable(key);
    if (snapshot) {
      await rec.phase("snapshot", async () => snapshot, { reused: true });
      return finish("ok", { snapshot });
    }
  }

  const startedAt = new Date().toISOString();
  const session = await ports.runtime.start({
    projectDir: run.projectDir, revision, recipe: run.recipe, reuseBuild: false, ...(signal ? { signal } : {}), ...(run.log ? { log: run.log } : {}),
    consent: { scope: "execute", commands: recipeCommands(run.recipe), recipeHash: revision.buildRecipeHash, grantedAt: startedAt, grantedBy: "config" },
    // The fixture apps are ours: where the system cannot isolate their commands (Windows, macOS, some CI runners) they may run anyway.
    unisolatedConsent: { scope: "run-unisolated", recipeHash: revision.buildRecipeHash, grantedAt: startedAt, grantedBy: "user" },
  });
  try {
    const ready = await session.whenReady().catch(() => undefined);
    preparation = session.info().phases;
    const failure = session.info().failure;
    if (!ready) return finish(failure?.code === "cancelled" ? "cancelled" : "failed", failure ? { failure } : {});

    // `undefined` = the runtime cannot confirm any: nothing extra is allowed.
    const staticFiles = session.staticFiles ? (await session.staticFiles(run.staticFiles)) ?? [] : run.staticFiles;
    const mocks = await rec.phase("mocks", () => ports.mocks.openSession({ fixtures, sessionId: ready.id, policy: ports.policy(staticFiles), appOrigin: new URL(ready.baseUrl!).origin }));
    const writer = await ports.store.begin(key);
    try {
      const artifacts: ArtifactRef[] = [];
      const inventory = await writer.artifacts.put("inventory.json", JSON.stringify(run.inventory), "application/json");
      const exploration = await rec.phase("explore", () => ports.explorer.explore({
        runtime: ready, mocks, inventory: run.inventory, fixtures, viewports: environment.viewports, limits: { ...DEFAULT_EXPLORATION_LIMITS, destructiveActions: "allowlist", allowlist: run.inventory.actions.map((a) => a.id) },
        artifacts: { put: async (...args) => { const ref = await writer.artifacts.put(...args); artifacts.push(ref); return ref; } },
        seedFlows: run.flows, ...(signal ? { signal } : {}),
      }));
      const snapshot = assertContract("snapshot", {
        schemaVersion: CONTRACTS_VERSION, key, revision, inventory, environment, status: exploration.status, startedAt, finishedAt: new Date().toISOString(),
        scenario: { id: fixtures.scenario.id, fixtureSetId: fixtures.id, contractHash: fixtures.contractHash, fixtureHash: fixtures.fixtureHash },
        states: exploration.states, transitions: exploration.transitions, coverage: exploration.coverage, unknownIds: exploration.unknowns.map((u) => u.id), artifacts,
        versions: { contracts: CONTRACTS_VERSION, chipchop: run.chipchop, adapter: run.inventory.adapter.version, mockEngine: ports.mocks.version, explorer: ports.explorer.version },
        diagnostics: exploration.diagnostics,
      });
      const published = await rec.phase("snapshot", () => writer.publish(snapshot));
      return finish(exploration.status === "complete" ? "ok" : exploration.status, { snapshot, exploration, published });
    } catch (error) {
      await writer.abort();
      throw error;
    } finally {
      await mocks.close();
    }
  } finally {
    await session.dispose();
  }
}

/** Input to capture a revision with the product's own composition and every real module. No flows: the explorer finds its way. */
export function qaCapture(repo: QaRepo, prepared: PreparedRevision, options: { chipchop?: string; reuse?: boolean; limits?: CaptureOptions["limits"] } = {}) {
  return {
    projectDir: repo.dir, prepared, consent: executionConsentFor(prepared, "user"),
    // The fixture app is ours: where the system cannot isolate its build, it may run anyway.
    unisolatedConsent: { scope: "run-unisolated", recipeHash: prepared.revision.buildRecipeHash, grantedAt: new Date().toISOString(), grantedBy: "user" },
    ports: { explorer: new PlaywrightExplorer(), chipchop: options.chipchop ?? "qa" },
    ...(options.reuse === undefined ? {} : { reuse: options.reuse }), ...(options.limits ? { limits: options.limits } : {}),
  } satisfies CaptureOptions;
}

// The v2 engine (FR #12): resolve → analyze (W1) → run (W2) → mocks (W3) → explore (W4) → snapshot and compare (W5).
// Only behind `engine: v2` (contracts `resolveEngineMode`); the legacy pipeline stays as it is. The main path never
// calls AI: unknowns are returned, and W6 resolves them only when a person asks (then `fixtures` comes back here).
// No permission callbacks: every step that runs project code takes the consent as an argument, so the CLI and the
// server ask the same way (W7). Every port can be replaced, which is how the tests run without a browser.
import { chromium } from "playwright";
import { arch, platform, release } from "node:os";
import { createAdapters, selectAdapter } from "./adapters/registry.js";
import { compareSnapshots, type CompareSnapshotsResult } from "./compare-v2/index.js";
import {
  CONTRACTS_VERSION, DEFAULT_EXPLORATION_LIMITS, assertContract, contentHash, recipeHash, snapshotKey, storageLayout,
} from "./contracts/index.js";
import type {
  AppInventory, ArtifactRef, BuildRecipe, CaptureEnvironment, Diagnostic, ExecutionConsent, ExplorationLimits, ExplorationResult, Explorer, FixtureSet,
  FrameworkAdapter, MockEngine, NetworkPolicy, PipelineEvent, ProjectRevision, PublishOutcome, RecordedFlow, ReportFormat, RevisionSnapshot, RunMetrics,
  RuntimeFailure, RuntimeProvider, RuntimeSession, RuntimeSessionInfo, SnapshotStore, SourceTree, UnisolatedConsent, Unknown, ViewportSpec,
} from "./contracts/index.js";
import { openDemo, type DemoSession } from "./demo/index.js";
import { appendRunMetrics, createMetricsRecorder, unmeasuredUsage, type MetricsRecorder } from "./metrics/recorder.js";
import {
  StatefulMockEngine, callSites, demoNetworkPolicy, inventoryCalls, loadFixtureSets, reconcileFixtures, sealFixtureSet, type CallSite,
} from "./mocks/index.js";
import { GitRuntimeProvider, RuntimeFailureError, gitSourceTree, recipeCommands, resolveRevision } from "./runtime/index.js";
import { DiskSnapshotStore } from "./snapshots/index.js";
import { currentVersion } from "./updater.js";
import type { ResolvedConfig } from "./catalog.js";
import { readConfigOnly } from "./runner.js";

// ---------- Ports ----------

/** One implementation of each port. Defaults are the merged modules; `explorer` has none until W4 lands. */
export interface V2Ports {
  adapters?: FrameworkAdapter[];
  runtime?: RuntimeProvider;
  mocks?: MockEngine;
  explorer?: Explorer;
  store?: (projectDir: string) => SnapshotStore;
  /** Browser of the capture, for the snapshot key. Default: the Chromium that Playwright launches. */
  browserVersion?: () => Promise<string>;
  /** Source tree of a commit. Default: read from git, without a checkout. */
  sourceTree?: (projectDir: string, commit: string, signal?: AbortSignal) => Promise<SourceTree>;
  /** Version of ChipChop recorded in snapshots and metrics. */
  chipchop?: string;
}

export type PipelineV2ErrorCode = "no-adapter" | "no-recipe" | "no-explorer";

/** A v2 step that cannot start. Runtime failures are not these: they come out as W2's `RuntimeFailureError`. */
export class PipelineV2Error extends Error {
  constructor(readonly code: PipelineV2ErrorCode, message: string, readonly hint?: string) {
    super(message);
    this.name = "PipelineV2Error";
  }
}

interface Common {
  projectDir: string;
  signal?: AbortSignal;
  onEvent?: (event: PipelineEvent) => void;
  /** Output of the project's own commands (install, build, serve). */
  log?: (line: string) => void;
  ports?: V2Ports;
}

const now = (): string => new Date().toISOString();
const emit = (o: Common, event: Omit<Extract<PipelineEvent, { type: "phase" }>, "at" | "type">): void => o.onEvent?.({ type: "phase", at: now(), ...event });

/** Records a phase in the metrics and tells the listener it started and how it ended. */
async function phase<T>(o: Common, rec: MetricsRecorder, name: Extract<PipelineEvent, { type: "phase" }>["phase"], fn: () => Promise<T>): Promise<T> {
  emit(o, { phase: name, status: "started" });
  try {
    const value = await rec.phase(name, fn);
    emit(o, { phase: name, status: "finished" });
    return value;
  } catch (error) {
    emit(o, { phase: name, status: "failed" });
    throw error;
  }
}

// ---------- Step 1: prepare (reads only) ----------

export interface PrepareOptions extends Common {
  /** Branch, tag or SHA. Resolved once; from then on only the commit is used. */
  ref: string;
  /** Fixture set to use, by scenario id (`.chipchop/fixtures/<id>.fixtures.json`). Default: `default`. */
  scenario?: string;
  /** Recipe a person chose. It wins over config.yaml, which wins over the detected one. */
  recipe?: BuildRecipe;
  /** URL patterns a person authorized to reach the app's server. Default: config.yaml `passthrough`. */
  passthrough?: string[];
  /** Default: `.chipchop/config.yaml` of the project, if any. `null` = ignore it. */
  config?: ResolvedConfig | null;
}

export interface PreparedRevision {
  revision: ProjectRevision;
  recipe: BuildRecipe;
  /** What `ExecutionConsent` must list, in the order they run. Show them before asking. */
  commands: string[];
  inventory: AppInventory;
  /** The scenario brought up to date with the calls of this revision. Edit it and pass it back as `fixtures`. */
  fixtures: FixtureSet;
  /** From the analysis and from calls whose answer cannot be deduced. Nothing is invented for them. */
  unknowns: Unknown[];
  diagnostics: Diagnostic[];
  /** URL paths the app may load with XHR (templates), for W2 to confirm. */
  staticCandidates: string[];
  passthrough: string[];
  /** From config.yaml, or DEFAULT_VIEWPORTS. */
  viewports: ViewportSpec[];
  /** Where each call is made in the code, so a missing fixture points at it. */
  callSites: CallSite[];
}

/** A set with no handlers: every request to the backend is blocked and reported as missing. Clock and locale from config.yaml. */
export function emptyFixtureSet(scenario = "default", determinism?: ResolvedConfig["determinism"]): FixtureSet {
  return sealFixtureSet({
    schemaVersion: CONTRACTS_VERSION, id: scenario, scenario: { id: scenario, title: scenario },
    seed: determinism?.randomSeed ?? 1,
    clock: { fixedTime: new Date(determinism?.fixedTime ?? "2026-01-15T10:00:00Z").toISOString(), timezone: determinism?.timezone ?? "UTC" },
    locale: determinism?.locale ?? "en-US",
    session: { kind: "anonymous" }, handlers: [], resetPolicy: "per-session", synthetic: true, origin: "static", evidence: [],
  });
}

const PACKAGE_MANAGERS = ["npm", "yarn", "pnpm", "bower"] as const;

/**
 * The recipe a person wrote in config.yaml (`build`, `serve`, and `branchOverrides` for `ref`), in contract form.
 * undefined without `serve`. The package manager is the first word of `install`; without install, `none`.
 */
export function recipeFromConfig(config: Pick<ResolvedConfig, "build" | "serve" | "branchOverrides">, ref?: string): BuildRecipe | undefined {
  const override = ref ? config.branchOverrides?.[ref] : undefined;
  const build = override?.build ?? config.build;
  const serve = override?.serve ?? config.serve;
  if (!serve) return undefined;
  const tool = build?.install?.trim().split(/\s+/)[0];
  const manager = PACKAGE_MANAGERS.find((m) => m === tool) ?? (build?.install ? "npm" : "none");
  return {
    packageManager: manager,
    ...(build?.nodeVersion ? { nodeVersion: build.nodeVersion } : {}), ...(build?.cwd ? { cwd: build.cwd } : {}),
    ...(build?.install ? { install: build.install } : {}), ...(build?.command ? { build: build.command } : {}),
    serve: serve.staticDir !== undefined
      ? { kind: "static", dir: serve.staticDir }
      : { kind: "command", command: serve.command!, url: serve.url, ...(serve.readyPath ? { readyPath: serve.readyPath } : {}) },
    origin: "manual", evidence: [],
  };
}

/** Used when config.yaml lists none. */
export const DEFAULT_VIEWPORTS: ViewportSpec[] = [{ name: "desktop", width: 1280, height: 800, deviceScaleFactor: 1 }];

const viewportsOf = (config: ResolvedConfig | undefined): ViewportSpec[] =>
  config?.viewports?.length ? config.viewports.map((v) => ({ name: v.name, width: v.width, height: v.height, deviceScaleFactor: 1 })) : DEFAULT_VIEWPORTS;

/** Template files as URL paths. With a static serve, relative to the folder it serves. */
export function staticCandidates(inventory: AppInventory, recipe: BuildRecipe): string[] {
  const root = recipe.serve.kind === "static" ? recipe.serve.dir.replace(/^\.?\/+|\/+$/g, "") : "";
  const paths = inventory.components.flatMap((c) => (c.templateFile ? [c.templateFile] : []))
    .map((file) => (root && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file));
  return [...new Set(paths.map((p) => `/${p}`))].sort();
}

/** Resolves the ref and analyzes the commit. Runs no command of the project. */
export async function prepareRevision(options: PrepareOptions): Promise<PreparedRevision> {
  const ports = options.ports ?? {};
  const resolved = await resolveRevision(options.projectDir, options.ref, options.log);
  const tree = await (ports.sourceTree ?? gitSourceTree)(options.projectDir, resolved.commit, options.signal);
  const adapters = ports.adapters ?? createAdapters();
  const match = await selectAdapter(tree, adapters);
  if (!match) throw new PipelineV2Error("no-adapter", `No adapter recognizes the app at ${resolved.commit.slice(0, 12)}.`, "The v2 engine supports AngularJS for now; use the legacy engine for this project.");
  const config = options.config === null ? undefined : options.config ?? readConfigOnly(options.projectDir);
  const recipe = options.recipe ?? (config ? recipeFromConfig(config, options.ref) : undefined) ?? (await match.adapter.detectRecipe(tree));
  if (!recipe) throw new PipelineV2Error("no-recipe", "Could not tell how to build and serve this revision.", "Describe build and serve in .chipchop/config.yaml.");
  const revision = assertContract("revision", {
    schemaVersion: CONTRACTS_VERSION, ...resolved, framework: match.detection.framework,
    adapter: { id: match.adapter.id, version: match.adapter.version }, buildRecipeHash: recipeHash(recipe),
  } satisfies ProjectRevision);

  const analysis = await match.adapter.analyze({ revision, tree, ...(options.signal ? { signal: options.signal } : {}), ...(options.log ? { log: options.log } : {}) });
  const scenario = options.scenario ?? "default";
  const base = loadFixtureSets(options.projectDir).find((s) => s.scenario.id === scenario) ?? emptyFixtureSet(scenario, config?.determinism);
  const sites = await callSites(analysis.inventory, tree);
  const reconciled = reconcileFixtures(base, inventoryCalls(analysis.inventory), sites);
  const unknowns = [...analysis.unknowns, ...reconciled.missing];
  for (const unknown of unknowns) options.onEvent?.({ type: "unknown", at: now(), unknown });
  return {
    revision, recipe, commands: recipeCommands(recipe), inventory: analysis.inventory, fixtures: reconciled.fixtures, unknowns,
    diagnostics: analysis.diagnostics, staticCandidates: staticCandidates(analysis.inventory, recipe), passthrough: options.passthrough ?? config?.passthrough ?? [], viewports: viewportsOf(config), callSites: sites,
  };
}

/** The consent to show the person: exactly these commands, for exactly this recipe. */
export function executionConsentFor(prepared: Pick<PreparedRevision, "commands" | "revision">, grantedBy: ExecutionConsent["grantedBy"]): ExecutionConsent {
  return { scope: "execute", commands: [...prepared.commands], recipeHash: prepared.revision.buildRecipeHash, grantedAt: now(), grantedBy };
}

// ---------- Running a revision (shared by demo and capture) ----------

interface RunOptions extends Common {
  prepared: PreparedRevision;
  consent?: ExecutionConsent;
  unisolatedConsent?: UnisolatedConsent;
  /** Replaces `prepared.fixtures`, e.g. after a person accepted a resolution (W6 `withHandler`). */
  fixtures?: FixtureSet;
}

function consentMissing(prepared: PreparedRevision): RuntimeFailureError {
  return new RuntimeFailureError({
    phase: "pending", code: "consent-missing", logTail: [],
    message: "Running this revision needs the person's consent for its commands.",
    hint: `Commands: ${prepared.commands.join(" · ") || "(none)"}`,
  });
}

/** Starts the revision and waits for it. On failure the session is already disposed and W2's error comes out as it is. */
async function startRuntime(o: RunOptions, ports: V2Ports): Promise<{ session: RuntimeSession; ready: RuntimeSessionInfo; policy: NetworkPolicy }> {
  if (!o.consent) throw consentMissing(o.prepared);
  const runtime = ports.runtime ?? new GitRuntimeProvider();
  const session = await runtime.start({
    projectDir: o.projectDir, revision: o.prepared.revision, recipe: o.prepared.recipe, consent: o.consent, reuseBuild: true,
    ...(o.unisolatedConsent ? { unisolatedConsent: o.unisolatedConsent } : {}), ...(o.signal ? { signal: o.signal } : {}), ...(o.log ? { log: o.log } : {}),
  });
  try {
    const ready = await session.whenReady();
    // `undefined` = the runtime cannot confirm any file: nothing extra is allowed.
    const staticFiles = session.staticFiles ? await session.staticFiles(o.prepared.staticCandidates) : undefined;
    return { session, ready, policy: demoNetworkPolicy({ staticFiles, passthrough: o.prepared.passthrough }) };
  } catch (error) {
    await session.dispose();
    const failure = session.info().failure;
    throw failure && !(error instanceof RuntimeFailureError) ? new RuntimeFailureError(failure) : error;
  }
}

// ---------- Step 2: demo ----------

export interface DemoRevisionOptions extends RunOptions {
  headed?: boolean;
  /** Path opened first and after each reset. */
  startPath?: string;
}

export interface RevisionDemo {
  info(): RuntimeSessionInfo;
  demo: DemoSession;
  /** Closes the browser and stops the revision. Idempotent. */
  close(): Promise<void>;
}

/** The original app in a browser with the simulated backend. */
export async function openRevisionDemo(options: DemoRevisionOptions): Promise<RevisionDemo> {
  const ports = options.ports ?? {};
  const { session, ready, policy } = await startRuntime(options, ports);
  try {
    const demo = await openDemo({
      runtime: ready, fixtures: options.fixtures ?? options.prepared.fixtures, policy, missing: { callSites: options.prepared.callSites },
      ...(options.startPath ? { startPath: options.startPath } : {}), ...(options.headed ? { headed: true } : {}),
    });
    let closing: Promise<void> | undefined;
    return {
      info: () => session.info(), demo,
      close: () => (closing ??= demo.close().finally(() => session.dispose())),
    };
  } catch (error) {
    await session.dispose();
    throw error;
  }
}

// ---------- Step 3: capture ----------

export interface CaptureOptions extends RunOptions {
  /** Default: the safe defaults, with only the inventory's actions allowed to be destructive. */
  limits?: Partial<ExplorationLimits>;
  viewports?: ViewportSpec[];
  /** Flows a person recorded, replayed first. */
  seedFlows?: RecordedFlow[];
  /** Use a complete snapshot with the same key instead of running the revision. Needs no consent. */
  reuse?: boolean;
  /** `discover` or `snapshot`, for the metrics. */
  command?: "discover" | "snapshot" | "compare";
}

export interface CaptureResult {
  snapshot: RevisionSnapshot;
  published?: PublishOutcome;
  reused: boolean;
  /** From the analysis, the mocks and the exploration. */
  unknowns: Unknown[];
  runtime?: RuntimeSessionInfo;
  metrics: RunMetrics;
}


let launchedVersion: Promise<string> | undefined;
const chromiumVersion = (): Promise<string> => (launchedVersion ??= (async () => {
  const browser = await chromium.launch();
  try { return browser.version(); } finally { await browser.close(); }
})());

/** Limits of a capture: never destructive outside the inventory's own actions. */
export function captureLimits(inventory: AppInventory, limits: Partial<ExplorationLimits> = {}): ExplorationLimits {
  return { ...DEFAULT_EXPLORATION_LIMITS, destructiveActions: "allowlist", allowlist: inventory.actions.map((a) => a.id), ...limits };
}

/** Requests blocked for lack of a fixture, when the engine reports them (W3's does). */
const mockUnknowns = (session: object): Unknown[] =>
  "unknowns" in session && typeof session.unknowns === "function" ? (session.unknowns as () => Unknown[])() : [];
const unique = (unknowns: Unknown[]): Unknown[] => [...new Map(unknowns.map((u) => [u.id, u])).values()];

/** Captures one revision into a snapshot. With `reuse`, a complete snapshot of the same key is returned as it is. */
export async function captureRevision(options: CaptureOptions): Promise<CaptureResult> {
  const ports = options.ports ?? {};
  const { prepared } = options;
  const fixtures = options.fixtures ?? prepared.fixtures;
  const viewports = options.viewports ?? prepared.viewports;
  const limits = captureLimits(prepared.inventory, options.limits);
  const { revision } = prepared;
  const environment: CaptureEnvironment = {
    browser: { name: "chromium", version: await (ports.browserVersion ?? chromiumVersion)() },
    os: { platform: platform(), release: `${release()} ${arch()}` }, viewports,
    locale: fixtures.locale, timezone: fixtures.clock.timezone, fixedTime: fixtures.clock.fixedTime, seed: fixtures.seed,
    configHash: contentHash({ limits, seedFlows: options.seedFlows ?? [], passthrough: prepared.passthrough }), buildRecipeHash: revision.buildRecipeHash,
  };
  const key = snapshotKey(revision.commit, fixtures, environment);
  const store = (ports.store ?? ((dir: string) => new DiskSnapshotStore(dir)))(options.projectDir);
  const chipchop = ports.chipchop ?? currentVersion();
  const rec = createMetricsRecorder({ runId: `${revision.commit.slice(0, 12)}-${fixtures.scenario.id}-${Date.now()}`, engine: "v2", command: options.command ?? "snapshot", repoId: revision.repoId, commits: [revision.commit], chipchop });
  let preparation: RunMetrics["phases"] = [];
  const finish = (outcome: RunMetrics["outcome"], coverage?: RevisionSnapshot["coverage"]): RunMetrics => {
    // The main path never calls AI: measured, and zero.
    rec.setAi(0, { ...unmeasuredUsage(), calls: { status: "measured", value: 0, unit: "count", source: "chip-chop" } });
    const measured = rec.finish(outcome, coverage ? { coverage } : {});
    const metrics = assertContract("runMetrics", { ...measured, phases: [...preparation, ...measured.phases] });
    appendRunMetrics(storageLayout(options.projectDir).metrics.runs, metrics);
    return metrics;
  };

  if (options.reuse) {
    const found = await store.findReusable(key);
    if (found) {
      await rec.phase("snapshot", async () => found, { reused: true });
      emit(options, { phase: "snapshot", status: "finished", reused: true });
      options.onEvent?.({ type: "snapshot", at: now(), key, status: found.status });
      return { snapshot: found, reused: true, unknowns: prepared.unknowns, metrics: finish("ok", found.coverage) };
    }
  }
  if (!ports.explorer) throw new PipelineV2Error("no-explorer", "The v2 explorer is not available yet.", "Capturing needs W4; the demo already works.");
  const explorer = ports.explorer;
  if (!options.consent) throw consentMissing(prepared);

  const startedAt = now();
  let started: Awaited<ReturnType<typeof startRuntime>>;
  try {
    started = await startRuntime(options, ports);
  } catch (error) {
    const failure = (error as Partial<RuntimeFailure>).code ? (error as RuntimeFailure) : undefined;
    finish(failure?.code === "cancelled" ? "cancelled" : "failed");
    throw error;
  }
  const { session, ready, policy } = started;
  preparation = session.info().phases;
  const mockEngine = ports.mocks ?? new StatefulMockEngine({ callSites: prepared.callSites });
  try {
    const mocks = await phase(options, rec, "mocks", () => mockEngine.openSession({
      fixtures, sessionId: ready.id, policy, appOrigin: new URL(ready.baseUrl!).origin,
    }));
    const writer = await store.begin(key);
    try {
      const artifacts: ArtifactRef[] = [];
      const inventory = await writer.artifacts.put("inventory.json", JSON.stringify(prepared.inventory), "application/json");
      const exploration: ExplorationResult = await phase(options, rec, "explore", () => explorer.explore({
        runtime: ready, mocks, inventory: prepared.inventory, fixtures, viewports, limits,
        artifacts: { put: async (...args) => { const ref = await writer.artifacts.put(...args); artifacts.push(ref); return ref; } },
        ...(options.seedFlows ? { seedFlows: options.seedFlows } : {}), ...(options.signal ? { signal: options.signal } : {}), ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      }));
      const unknowns = unique([...prepared.unknowns, ...mockUnknowns(mocks), ...exploration.unknowns]);
      const snapshot = assertContract("snapshot", {
        schemaVersion: CONTRACTS_VERSION, key, revision, inventory, environment, status: exploration.status, startedAt, finishedAt: now(),
        scenario: { id: fixtures.scenario.id, fixtureSetId: fixtures.id, contractHash: fixtures.contractHash, fixtureHash: fixtures.fixtureHash },
        states: exploration.states, transitions: exploration.transitions, coverage: exploration.coverage, unknownIds: unknowns.map((u) => u.id), artifacts,
        versions: { contracts: CONTRACTS_VERSION, chipchop, adapter: prepared.inventory.adapter.version, mockEngine: mockEngine.version, explorer: explorer.version },
        diagnostics: [...prepared.diagnostics, ...exploration.diagnostics],
      } satisfies RevisionSnapshot);
      const published = await phase(options, rec, "snapshot", () => writer.publish(snapshot));
      options.onEvent?.({ type: "snapshot", at: now(), key, status: snapshot.status });
      const metrics = finish(exploration.status === "complete" ? "ok" : exploration.status, exploration.coverage);
      return { snapshot, published, reused: false, unknowns, runtime: session.info(), metrics };
    } catch (error) {
      await writer.abort();
      throw error;
    } finally {
      await mocks.close();
    }
  } catch (error) {
    finish(options.signal?.aborted ? "cancelled" : "failed");
    throw error;
  } finally {
    await session.dispose();
  }
}

// ---------- Step 4: compare ----------

export interface CompareRevisionsOptions extends Omit<CaptureOptions, "prepared" | "consent" | "unisolatedConsent" | "fixtures" | "command"> {
  base: { prepared: PreparedRevision; consent?: ExecutionConsent; unisolatedConsent?: UnisolatedConsent; fixtures?: FixtureSet };
  head: { prepared: PreparedRevision; consent?: ExecutionConsent; unisolatedConsent?: UnisolatedConsent; fixtures?: FixtureSet };
  formats?: ReportFormat[];
}

export interface CompareRevisionsResult extends CompareSnapshotsResult {
  base: CaptureResult;
  head: CaptureResult;
}

/** Captures each side (reusing what it can) and publishes the comparison report (W5). */
export async function compareRevisions(options: CompareRevisionsOptions): Promise<CompareRevisionsResult> {
  const { base: b, head: h, formats, ...common } = options;
  const base = await captureRevision({ ...common, ...b, command: "compare" });
  const head = await captureRevision({ ...common, ...h, command: "compare" });
  const store = options.ports?.store?.(options.projectDir);
  const result = await compareSnapshots({
    projectDir: options.projectDir, base: base.snapshot.key, head: head.snapshot.key, ...(store ? { store } : {}), ...(formats ? { formats } : {}),
    fixtures: { base: b.fixtures ?? b.prepared.fixtures, head: h.fixtures ?? h.prepared.fixtures },
  });
  return { ...result, base, head };
}

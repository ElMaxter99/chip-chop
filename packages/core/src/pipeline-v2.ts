// The v2 engine (FR #12): resolve → analyze (W1) → run (W2) → mocks (W3) → explore (W4) → snapshot and compare (W5).
// Only behind `engine: v2` (contracts `resolveEngineMode`); the legacy pipeline stays as it is. The main path never
// calls AI: unknowns are returned, and W6 resolves them only when a person asks (then `fixtures` comes back here).
// No permission callbacks: every step that runs project code takes the consent as an argument, so the CLI and the
// server ask the same way (W7). Every port can be replaced, which is how the tests run without a browser.
import { chromium } from "playwright";
import { ensureChromium } from "./browser.js";
import { randomUUID } from "node:crypto";
import { arch, platform, release } from "node:os";
import { posix } from "node:path";
import { createAdapters, selectAdapter } from "./adapters/registry.js";
import { compareSnapshots, thresholdsOf, type CompareSnapshotsResult } from "./compare-v2/index.js";
import {
  CONTRACTS_VERSION, DEFAULT_EXPLORATION_LIMITS, assertContract, contentHash, fixtureHashes, recipeHash, snapshotKey, storageLayout,
} from "./contracts/index.js";
import type {
  AppInventory, ArtifactRef, BuildRecipe, CaptureEnvironment, Diagnostic, ExecutionConsent, ExplorationLimits, ExplorationResult, Explorer, FixtureSet,
  FrameworkAdapter, MockEngine, NetworkPolicy, PipelineEvent, ProjectRevision, PublishOutcome, RecordedFlow, ReportFormat, RevisionSnapshot, RunMetrics,
  RuntimeFailure, RuntimeProvider, RuntimeSession, RuntimeSessionInfo, SnapshotStore, SnapshotWriter, MockSession, SourceTree, UnisolatedConsent, Unknown, ViewportSpec,
} from "./contracts/index.js";
import { openDemo, type DemoSession } from "./demo/index.js";
import { appendRunMetrics, createMetricsRecorder, unmeasuredUsage, type MetricsRecorder } from "./metrics/recorder.js";
import {
  StatefulMockEngine, callSites, demoNetworkPolicy, inventoryCalls, loadFixtureSets, openApiCalls, reconcileFixtures, sealFixtureSet, type CallSite,
} from "./mocks/index.js";
import { GitRuntimeProvider, RuntimeFailureError, gitSourceTree, recipeCommands, resolveRevision } from "./runtime/index.js";
import { DiskSnapshotStore } from "./snapshots/index.js";
import { PlaywrightExplorer } from "./explorer/index.js";
import { ResolutionStore, createTask, type ResolutionResult, type ResolutionSession } from "./resolver/index.js";
import type { FrameworkId, ResolutionTask, UnknownId } from "./contracts/index.js";
import { currentVersion } from "./updater.js";
import type { ResolvedConfig } from "./catalog.js";
import { readConfigOnly } from "./runner.js";
import { matchUrl } from "./urlMatch.js";

// ---------- Ports ----------

/** One implementation of each port. Defaults are the real modules (W1–W5); tests inject doubles. */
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
  /** Where unknowns and their resolutions persist. Default: `.chipchop/cache` of the project (W6). */
  resolutionStore?: ResolutionStore;
  /** Version of ChipChop recorded in snapshots and metrics. */
  chipchop?: string;
}

export type PipelineV2ErrorCode = "no-adapter" | "no-recipe" | "inconsistent-input";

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
  /** Inventory paths with a matching asset in the revision served without a build. */
  staticAssetRequests?: string[];
  passthrough: string[];
  /** From config.yaml, or DEFAULT_VIEWPORTS. */
  viewports: ViewportSpec[];
  /** The part of `unknowns` that comes from calls without a fixture in `fixtures`. Recomputed when other fixtures are passed. */
  missingFixtures: Unknown[];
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
  // Same merge as the legacy runner: a partial `build` keeps the shared install, cwd and node version.
  const build = override?.build ? { ...config.build, ...override.build } : config.build;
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

/**
 * Template files as URL paths. With a static serve, relative to the folder it serves. A command server may serve
 * any subfolder, so every trailing part of the path is a candidate (`src/app/a.html` → `/src/app/a.html`, `/app/a.html`,
 * `/a.html`): W2 confirms only those the server answers with exactly that file's content.
 */
export function staticCandidates(inventory: AppInventory, recipe: BuildRecipe): string[] {
  const files = inventory.components.flatMap((c) => (c.templateFile ? [c.templateFile] : []));
  if (recipe.serve.kind === "static") {
    const root = recipe.serve.dir.replace(/^\.?\/+|\/+$/g, "");
    return [...new Set(files.map((f) => `/${root && f.startsWith(`${root}/`) ? f.slice(root.length + 1) : f}`))].sort();
  }
  return [...new Set(files.flatMap((f) => f.split("/").map((_, i, parts) => `/${parts.slice(i).join("/")}`)))].sort();
}

/** The addresses of Angular and React are paths, not `#!/`: the folder alone would answer 404 to all but the first. */
const withPageForEveryAddress = (recipe: BuildRecipe, framework: FrameworkId): BuildRecipe =>
  framework !== "angularjs" && recipe.serve.kind === "static" && recipe.serve.historyFallback === undefined ? { ...recipe, serve: { ...recipe.serve, historyFallback: true } } : recipe;

/** Folders that Angular and Vite copy as they are, and where they end up. */
const COPIED: [string, string][] = [["public/", ""], ["src/assets/", "assets/"]];

/** Resolves the ref and analyzes the commit. Runs no command of the project. */
export async function prepareRevision(options: PrepareOptions): Promise<PreparedRevision> {
  const ports = options.ports ?? {};
  const resolved = await resolveRevision(options.projectDir, options.ref, options.log);
  const tree = await (ports.sourceTree ?? gitSourceTree)(options.projectDir, resolved.commit, options.signal);
  const adapters = ports.adapters ?? createAdapters();
  const match = await selectAdapter(tree, adapters);
  if (!match) throw new PipelineV2Error("no-adapter", `No adapter recognizes the app at ${resolved.commit.slice(0, 12)}.`, "The v2 engine supports AngularJS, Angular and React for now; use the legacy engine for this project.");
  const config = options.config === null ? undefined : options.config ?? readConfigOnly(options.projectDir);
  const written = options.recipe ?? (config ? recipeFromConfig(config, options.ref) : undefined);
  const recipe = (written && withPageForEveryAddress(written, match.detection.framework)) ?? (await match.adapter.detectRecipe(tree));
  if (!recipe) throw new PipelineV2Error("no-recipe", "Could not tell how to build and serve this revision.", "Describe build and serve in .chipchop/config.yaml.");
  const revision = assertContract("revision", {
    schemaVersion: CONTRACTS_VERSION, ...resolved, framework: match.detection.framework,
    adapter: { id: match.adapter.id, version: match.adapter.version }, buildRecipeHash: recipeHash(recipe),
  } satisfies ProjectRevision);

  const analysis = await match.adapter.analyze({ revision, tree, ...(options.signal ? { signal: options.signal } : {}), ...(options.log ? { log: options.log } : {}) });
  const scenario = options.scenario ?? "default";
  const base = loadFixtureSets(options.projectDir).find((s) => s.scenario.id === scenario) ?? emptyFixtureSet(scenario, config?.determinism);
  const sites = await callSites(analysis.inventory, tree);
  const calls = await callsWithContracts(analysis.inventory, tree);
  const staticAssetRequests = await sourceAssetRequests(calls, analysis.inventory, tree, recipe);
  const assets = new Set(staticAssetRequests);
  const reconciled = reconcileFixtures(base, calls.filter(call => !assets.has(requestKey(call))), sites);
  const unknowns = [...analysis.unknowns, ...reconciled.missing];
  for (const unknown of unknowns) options.onEvent?.({ type: "unknown", at: now(), unknown });
  return {
    revision, recipe, commands: recipeCommands(recipe), inventory: analysis.inventory, fixtures: reconciled.fixtures, unknowns, missingFixtures: reconciled.missing,
    diagnostics: [...analysis.diagnostics, ...staticAssetRequests.map(message => ({
      level: "info" as const, code: "static-asset-request", message: `${message} coincide con archivos de la revisión. Solo se permiten las rutas exactas confirmadas al ejecutar la app.`,
    }))], staticAssetRequests, staticCandidates: staticCandidates(analysis.inventory, recipe), passthrough: options.passthrough ?? config?.passthrough ?? [], viewports: viewportsOf(config), callSites: sites,
  };
}

type InventoryCall = ReturnType<typeof inventoryCalls>[number];
const requestKey = (call: InventoryCall): string => `${call.method} ${call.urlPattern}`;

/** Identify requests backed by versioned assets. W2 and W3 still enforce exact paths at runtime. */
async function sourceAssetRequests(calls: InventoryCall[], inventory: AppInventory, tree: SourceTree, recipe: BuildRecipe): Promise<string[]> {
  if (recipe.serve.kind !== "static") return [];
  if (recipeCommands(recipe).length) {
    const base = recipe.cwd ? `${recipe.cwd}/` : "";
    const files = (await tree.list()).flatMap(file => COPIED.flatMap(([from, to]) => file.startsWith(base + from) ? [`/${to}${file.slice(base.length + from.length)}`] : []));
    return [...new Set(calls.filter(call => call.resolved && call.method === "GET" && /^\/(?!\/).*\.\w+$/.test(call.urlPattern) && !call.responseShape && files.some(file => matchUrl(call.urlPattern, file))).map(requestKey))];
  }
  const root = posix.normalize(recipe.serve.dir).replace(/\/$/, "");
  if (posix.isAbsolute(root) || root.split("/").includes("..")) return [];
  const prefix = root === "." ? "" : `${root}/`;
  const extension = /\.(?:json|xml|txt|svg)$/i;
  const candidates = calls.filter(call => call.resolved && call.method === "GET" && /^\/(?!\/)/.test(call.urlPattern)
    && !call.urlPattern.includes("*") && extension.test(call.urlPattern) && !call.responseShape);
  if (!candidates.length) return [];
  const paths = (await tree.list()).filter(file => file.startsWith(prefix) && extension.test(file)
    && !file.includes("\\") && !file.split("/").some(part => part.startsWith(".")));
  const under = (folder: string) => (call: InventoryCall): boolean =>
    paths.some(path => path.startsWith(folder) && matchUrl(call.urlPattern, `/${path.slice(folder.length)}`));
  const found = candidates.filter(under(prefix));
  // A relative request starts at the folder of the page. The inventory writes `list.json` as `/list.json`, so the code decides.
  const page = posix.dirname(posix.normalize(recipe.serve.entry ?? "index.html"));
  if (page !== ".") {
    for (const call of candidates.filter(under(`${prefix}${page}/`))) if (await isRelativeCall(call, inventory, tree)) found.push(call);
  }
  return [...new Set(found.map(requestKey))];
}

/** Every place that makes the call writes its URL without the initial slash. In doubt, false: the question is asked. */
async function isRelativeCall(call: InventoryCall, inventory: AppInventory, tree: SourceTree): Promise<boolean> {
  const ids = new Set(inventory.services.flatMap(s => s.calls).filter(c => requestKey(c) === requestKey(call)).flatMap(c => c.evidence));
  const url = call.urlPattern.slice(1);
  const places = await Promise.all(inventory.evidence.filter(e => ids.has(e.id)).map(async ({ file, range }) => {
    const text = file && range ? await tree.read(file).catch(() => "") : "";
    const code = text.split(/\r?\n/).slice((range?.startLine ?? 1) - 1, range?.endLine ?? range?.startLine).join("\n");
    const has = (start: string) => ["'", '"', "`"].some(quote => code.includes(quote + start + url));
    return (has("") || has("./")) && !has("/");
  }));
  return places.length > 0 && places.every(Boolean);
}

const parameterPattern = (pattern: string): string => pattern.replace(/\/:[A-Za-z_]\w*(?=\/|$)/g, "/:param");

/** Use only versioned, same-origin API evidence for calls independently found by W1. */
async function callsWithContracts(inventory: AppInventory, tree: SourceTree): Promise<ReturnType<typeof inventoryCalls>> {
  const calls = inventoryCalls(inventory);
  if (!(await tree.list()).includes("openapi.json")) return calls;
  try {
    const doc = JSON.parse(await tree.read("openapi.json"));
    if (typeof doc?.openapi !== "string" || !doc.openapi.startsWith("3.") || !doc.paths || typeof doc.paths !== "object") return calls;
    if (doc.servers?.some((server: { url?: string }) => !server.url?.match(/^\/(?!\/)/))) return calls;
    const documented = new Map(openApiCalls(doc).map(call => [`${call.method} ${parameterPattern(call.urlPattern)}`, call]));
    return calls.map(call => {
      if (!call.resolved || !call.urlPattern.startsWith("/")) return call;
      const contract = documented.get(`${call.method} ${parameterPattern(call.urlPattern)}`);
      return contract ? { ...contract, ...call } : call;
    });
  } catch {
    // Invalid optional evidence does not justify fabricating an answer.
    return calls;
  }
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
  o.signal?.throwIfAborted();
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
  /** Default: DEFAULT_EXPLORATION_LIMITS, which deny every destructive action. Allow them by id with an explicit `allowlist`. */
  limits?: Partial<ExplorationLimits>;
  viewports?: ViewportSpec[];
  /** Flows a person recorded, replayed first. */
  seedFlows?: RecordedFlow[];
  /**
   * Default true: a complete snapshot with the same key is returned as it is, without running anything or asking
   * consent. `false` = capture again (the person asked to recapture).
   */
  reuse?: boolean;
  /** `discover` or `snapshot`, for the metrics. */
  command?: "discover" | "snapshot" | "compare";
}

export interface CaptureResult {
  /** The snapshot published for the key: this run's, or the one another run published first. */
  snapshot: RevisionSnapshot;
  published?: PublishOutcome;
  /** true when the snapshot returned is not this run's capture (reused, or another run won the publish). */
  reused: boolean;
  /** The snapshot's unknowns, as stored (status and attempts of earlier resolutions kept). */
  unknowns: Unknown[];
  runtime?: RuntimeSessionInfo;
  metrics: RunMetrics;
}

let launchedVersion: Promise<string> | undefined;
const chromiumVersion = (log?: (line: string) => void, signal?: AbortSignal): Promise<string> => (launchedVersion ??= (async () => {
  await ensureChromium(log, signal);
  const browser = await chromium.launch();
  try { return browser.version(); } finally { await browser.close(); }
})().catch((error: unknown) => {
  launchedVersion = undefined; // a failed download can be tried again without restarting the app
  throw error;
}));

/** Limits of a capture. Destructive actions stay denied unless the caller names them: the inventory is no authorization. */
export function captureLimits(limits: Partial<ExplorationLimits> = {}): ExplorationLimits {
  return { ...DEFAULT_EXPLORATION_LIMITS, ...limits };
}

/** Requests blocked for lack of a fixture, when the engine reports them (W3's does). */
const mockUnknowns = (session: object): Unknown[] =>
  "unknowns" in session && typeof session.unknowns === "function" ? (session.unknowns as () => Unknown[])() : [];
const unique = (unknowns: Unknown[]): Unknown[] => [...new Map(unknowns.map((u) => [u.id, u])).values()];

/** Automatically replay only known create/update forms whose writes have an exact CRUD mock. */
function mockedFormActions(inventory: AppInventory, fixtures: FixtureSet): string[] {
  const calls = new Map(inventory.services.flatMap(service => service.calls.map(call => [call.id, call] as const)));
  return inventory.actions.filter(action => {
    if (action.event !== "submit" || !action.destructive || action.candidateTargets.some(target => target.kind === "unknown")) return false;
    const requests = action.candidateTargets.flatMap(target => target.kind === "request" ? [target.serviceCallId] : []);
    let mutation = false;
    const covered = requests.every(id => {
      const call = calls.get(id);
      if (!call?.resolved || !call.urlPattern.startsWith("/") || call.urlPattern.includes("*")) return false;
      if (call.method === "GET" || call.method === "HEAD") return true;
      const operation = call.method === "POST" ? "create" : call.method === "PUT" || call.method === "PATCH" ? "update" : undefined;
      mutation = true;
      return operation !== undefined && fixtures.handlers.some(handler =>
        handler.match.method === call.method
        && parameterPattern(handler.match.urlPattern) === parameterPattern(call.urlPattern)
        && handler.behavior.kind === "crud" && handler.behavior.operation === operation,
      );
    });
    return covered && mutation;
  }).map(action => action.id);
}

/**
 * Unknowns of a revision for the fixtures actually used. With other fixtures (e.g. after `withHandler`), the
 * missing-fixture questions of the prepared set are asked again against them: a resolved call is no longer open.
 */
export function preparedUnknowns(prepared: PreparedRevision, fixtures?: FixtureSet): Unknown[] {
  if (!fixtures || fixtures === prepared.fixtures) return prepared.unknowns;
  const stale = new Set(prepared.missingFixtures.map((u) => u.id));
  const assets = new Set(prepared.staticAssetRequests);
  const missing = reconcileFixtures(fixtures, inventoryCalls(prepared.inventory).filter(call => !assets.has(requestKey(call))), prepared.callSites).missing;
  return unique([...prepared.unknowns.filter((u) => !stale.has(u.id)), ...missing]);
}

/** Inputs that name a cache key must describe what will run: never reuse or publish under a key that lies. */
function assertConsistent(prepared: PreparedRevision, fixtures: FixtureSet): void {
  assertContract("revision", prepared.revision);
  assertContract("fixtureSet", fixtures);
  const { contractHash, fixtureHash, ...body } = fixtures;
  const hashes = fixtureHashes(body);
  if (hashes.contractHash !== contractHash || hashes.fixtureHash !== fixtureHash) {
    throw new PipelineV2Error("inconsistent-input", "The fixture set was changed without recomputing its hashes.", "Pass it through sealFixtureSet or withHandler.");
  }
  if (recipeHash(prepared.recipe) !== prepared.revision.buildRecipeHash) {
    throw new PipelineV2Error("inconsistent-input", "The recipe is not the one this revision was prepared with.", "Prepare the revision again.");
  }
}

/**
 * Keeps what earlier resolutions learned about an unknown (status, attempts) while its context is the same,
 * stores the rest and returns them as stored. A store that cannot write only adds a note.
 */
function persistUnknowns(store: ResolutionStore, unknowns: Unknown[]): Unknown[] {
  return unknowns.map((unknown) => {
    const previous = store.unknown(unknown.id);
    const kept = previous?.contextHash === unknown.contextHash ? { ...unknown, status: previous.status, attempts: previous.attempts } : unknown;
    if (!previous || JSON.stringify(previous) !== JSON.stringify(kept)) store.saveUnknown(kept);
    return kept;
  });
}

/** Unknowns of a published snapshot: from the store, or from this preparation for ids the store does not have. */
function snapshotUnknowns(store: ResolutionStore, snapshot: RevisionSnapshot, known: Unknown[]): Unknown[] {
  const byId = new Map(known.map((u) => [u.id, u]));
  return snapshot.unknownIds.flatMap((id) => {
    const found = store.unknown(id) ?? byId.get(id);
    return found ? [found] : [];
  });
}

/** Captures one revision into a snapshot, or returns the complete one already published for the same key. */
/** Filled in when the run's metrics are final, just before the result is handed back. */
const PENDING = undefined as unknown as RunMetrics;

export async function captureRevision(options: CaptureOptions): Promise<CaptureResult> {
  const ports = options.ports ?? {};
  const { prepared, signal } = options;
  const fixtures = options.fixtures ?? prepared.fixtures;
  assertConsistent(prepared, fixtures);
  const explorer = ports.explorer ?? new PlaywrightExplorer();
  const mockEngine = ports.mocks ?? new StatefulMockEngine({ callSites: prepared.callSites });
  const viewports = options.viewports ?? prepared.viewports;
  const requestedLimits = captureLimits(options.limits);
  const limits = { ...requestedLimits };
  const mockedForms = options.limits?.destructiveActions === undefined && options.limits?.allowlist === undefined
    && !ports.mocks && !prepared.passthrough.length;
  if (mockedForms) {
    const allowlist = mockedFormActions(prepared.inventory, fixtures);
    if (allowlist.length) {
      limits.destructiveActions = "allowlist";
      limits.allowlist = allowlist;
    }
  }
  const { revision } = prepared;
  const chipchop = ports.chipchop ?? currentVersion();
  // Everything that changes what a capture means is in the key: a new explorer, engine or adapter captures again.
  // Of the automatic forms only the policy goes in, not their ids: those belong to each commit and would make two refs non-comparable.
  const engines = { contracts: CONTRACTS_VERSION, adapter: prepared.inventory.adapter, mocks: { id: mockEngine.id, version: mockEngine.version }, explorer: { id: explorer.id, version: explorer.version } };
  const environment: CaptureEnvironment = {
    browser: { name: "chromium", version: await (ports.browserVersion?.() ?? chromiumVersion(options.log, options.signal)) },
    os: { platform: platform(), release: `${release()} ${arch()}` }, viewports,
    locale: fixtures.locale, timezone: fixtures.clock.timezone, fixedTime: fixtures.clock.fixedTime, seed: fixtures.seed,
    configHash: contentHash({ limits: requestedLimits, mockedForms, seedFlows: options.seedFlows ?? [], passthrough: prepared.passthrough, engines }), buildRecipeHash: revision.buildRecipeHash,
  };
  const key = snapshotKey(revision.commit, fixtures, environment);
  const store = (ports.store ?? ((dir: string) => new DiskSnapshotStore(dir)))(options.projectDir);
  const unknownStore = ports.resolutionStore ?? new ResolutionStore(options.projectDir);
  const known = preparedUnknowns(prepared, fixtures);
  const rec = createMetricsRecorder({ runId: `${revision.commit.slice(0, 12)}-${fixtures.scenario.id}-${randomUUID()}`, engine: "v2", command: options.command ?? "snapshot", repoId: revision.repoId, commits: [revision.commit], chipchop });
  let runtimePhases: RunMetrics["phases"] = [];
  let outcome: RunMetrics["outcome"] = "failed";
  let coverage: RevisionSnapshot["coverage"] | undefined;
  const effective = (snapshot: RevisionSnapshot): RevisionSnapshot => {
    coverage = snapshot.coverage;
    outcome = snapshot.status === "complete" ? "ok" : snapshot.status;
    options.onEvent?.({ type: "snapshot", at: now(), key, status: snapshot.status });
    return snapshot;
  };

  let result: CaptureResult | undefined;
  let session: RuntimeSession | undefined;
  let mocks: MockSession | undefined;
  let writer: SnapshotWriter | undefined;
  try {
    signal?.throwIfAborted();
    if (options.reuse !== false) {
      const found = await store.findReusable(key);
      if (found) {
        assertContract("snapshot", found);
        await rec.phase("snapshot", async () => found, { reused: true });
        emit(options, { phase: "snapshot", status: "finished", reused: true });
        const snapshot = effective(found);
        return (result = { snapshot, reused: true, unknowns: snapshotUnknowns(unknownStore, snapshot, known), metrics: PENDING });
      }
    }
    if (!options.consent) throw consentMissing(prepared);

    const startedAt = now();
    const started = await startRuntime(options, ports);
    session = started.session;
    runtimePhases = session.info().phases;
    const { ready, policy } = started;
    signal?.throwIfAborted();
    mocks = await phase(options, rec, "mocks", () => mockEngine.openSession({ fixtures, sessionId: ready.id, policy, appOrigin: new URL(ready.baseUrl!).origin }));
    writer = await store.begin(key);
    const sink = writer.artifacts;
    const artifacts: ArtifactRef[] = [];
    const inventory = await sink.put("inventory.json", JSON.stringify(prepared.inventory), "application/json");
    const exploration: ExplorationResult = await phase(options, rec, "explore", () => explorer.explore({
      runtime: ready, mocks: mocks!, inventory: prepared.inventory, fixtures, viewports, limits,
      artifacts: { put: async (...args) => { const ref = await sink.put(...args); artifacts.push(ref); return ref; } },
      ...(options.seedFlows ? { seedFlows: options.seedFlows } : {}), ...(signal ? { signal } : {}), ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    }));
    const unknowns = persistUnknowns(unknownStore, unique([...known, ...mockUnknowns(mocks), ...exploration.unknowns]));
    for (const unknown of unknowns) options.onEvent?.({ type: "unknown", at: now(), unknown });
    for (const warning of unknownStore.warnings) rec.note(warning);
    const snapshot = assertContract("snapshot", {
      schemaVersion: CONTRACTS_VERSION, key, revision, inventory, environment, status: exploration.status, startedAt, finishedAt: now(),
      scenario: { id: fixtures.scenario.id, fixtureSetId: fixtures.id, contractHash: fixtures.contractHash, fixtureHash: fixtures.fixtureHash },
      states: exploration.states, transitions: exploration.transitions, coverage: exploration.coverage, unknownIds: unknowns.map((u) => u.id), artifacts,
      versions: { contracts: CONTRACTS_VERSION, chipchop, adapter: prepared.inventory.adapter.version, mockEngine: mockEngine.version, explorer: explorer.version },
      diagnostics: [...prepared.diagnostics, ...exploration.diagnostics],
    } satisfies RevisionSnapshot);
    // A cancelled run publishes nothing: the person stopped it.
    signal?.throwIfAborted();
    const published = await phase(options, rec, "snapshot", () => writer!.publish(snapshot));
    writer = undefined;
    if (published.published) {
      return (result = { snapshot: effective(snapshot), published, reused: false, unknowns, runtime: session.info(), metrics: PENDING });
    }
    // Another run published a complete snapshot for this key first: that one is the result.
    const winner = await store.read(key);
    if (!winner) throw new Error(`snapshot ${key.commit} was kept by another run but cannot be read`);
    rec.note("another run published this key first; its snapshot is returned");
    return (result = { snapshot: effective(winner), published, reused: true, unknowns: snapshotUnknowns(unknownStore, winner, unknowns), runtime: session.info(), metrics: PENDING });
  } catch (error) {
    outcome = signal?.aborted || (error as Partial<RuntimeFailure>).code === "cancelled" || (error as Error)?.name === "AbortError" ? "cancelled" : "failed";
    throw error;
  } finally {
    // Each step is undone even if the one before fails; the first cleanup error is kept and the rest still run.
    let cleanup: unknown;
    for (const step of [() => writer?.abort(), () => mocks?.close(), () => session?.dispose()]) {
      try { await step(); } catch (error) { cleanup ??= error; }
    }
    if (session) runtimePhases = session.info().phases;
    if (cleanup) { outcome = "failed"; rec.note(`cleanup error: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`); }
    // The main path never calls AI: measured, and zero.
    rec.setAi(0, { ...unmeasuredUsage(), calls: { status: "measured", value: 0, unit: "count", source: "chip-chop" } });
    const measured = rec.finish(outcome, coverage ? { coverage } : {});
    const metrics = assertContract("runMetrics", { ...measured, phases: [...runtimePhases, ...measured.phases] });
    appendRunMetrics(storageLayout(options.projectDir).metrics.runs, metrics);
    if (result) result.metrics = metrics;
    if (cleanup) throw cleanup;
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
    ...thresholdsOf(readConfigOnly(options.projectDir)),
    fixtures: { base: b.fixtures ?? b.prepared.fixtures, head: h.fixtures ?? h.prepared.fixtures },
  });
  return { ...result, base, head };
}

// ---------- Step 5: resolve unknowns (only when a person asks) ----------

export interface ResolveUnknownsOptions {
  projectDir: string;
  /** The revision whose code the questions quote. */
  revision: ProjectRevision;
  unknowns: readonly Unknown[];
  /** W6, configured by the caller with the person's AiConsent, budget and the same ResolutionStore as the captures. */
  session: ResolutionSession;
  /** Unknowns the person asked to try again with the same evidence. Nothing is retried otherwise. */
  authorized?: readonly UnknownId[];
  signal?: AbortSignal;
  ports?: Pick<V2Ports, "sourceTree" | "chipchop">;
}

export interface ResolveUnknownsResult {
  results: ResolutionResult[];
  /** The questions asked, in the order of `results`. To discard a proposal: `session.reject(task)`. */
  tasks: ResolutionTask[];
  /** Not asked: no question exists for its category, or its code cannot be read at this commit. The others go on. */
  skipped: { unknown: Unknown; reason: "no-question" | "fragment-unavailable"; message?: string }[];
  metrics: RunMetrics;
}

/**
 * The only v2 path that may call AI, and only because a caller asked. Answers are proposals: nothing is applied
 * to fixtures here. A fragment that no longer exists skips its own question, never the rest.
 */
export async function resolveUnknowns(options: ResolveUnknownsOptions): Promise<ResolveUnknownsResult> {
  const { revision, session, signal } = options;
  const rec = createMetricsRecorder({ runId: `${revision.commit.slice(0, 12)}-resolve-${randomUUID()}`, engine: "v2", command: "ai-resolve", repoId: revision.repoId, commits: [revision.commit], chipchop: options.ports?.chipchop ?? currentVersion() });
  const before = session.totals().invocations;
  let outcome: RunMetrics["outcome"] = "failed";
  let result: ResolveUnknownsResult | undefined;
  try {
    const value = await rec.phase("ai-resolve", async () => {
      signal?.throwIfAborted();
      const tree = await (options.ports?.sourceTree ?? gitSourceTree)(options.projectDir, revision.commit, signal);
      const skipped: ResolveUnknownsResult["skipped"] = [];
      const tasks: ResolutionTask[] = [];
      for (const unknown of options.unknowns) {
        try {
          const task = await createTask(unknown, tree);
          if (task) tasks.push(task);
          else skipped.push({ unknown, reason: "no-question" });
        } catch (error) {
          skipped.push({ unknown, reason: "fragment-unavailable", message: error instanceof Error ? error.message : String(error) });
        }
      }
      const results = await session.run(tasks, { ...(signal ? { signal } : {}), ...(options.authorized ? { authorized: options.authorized } : {}) });
      return { results, tasks, skipped };
    });
    outcome = signal?.aborted ? "cancelled" : "ok";
    result = { ...value, metrics: PENDING };
    return result;
  } catch (error) {
    outcome = signal?.aborted || (error as Error)?.name === "AbortError" ? "cancelled" : "failed";
    throw error;
  } finally {
    const totals = session.totals();
    // Calls of this run only; the usage figures are the session's totals (W6 reports no per-run usage).
    rec.setAi(totals.invocations - before, totals.usage);
    const metrics = assertContract("runMetrics", rec.finish(outcome));
    appendRunMetrics(storageLayout(options.projectDir).metrics.runs, metrics);
    if (result) result.metrics = metrics;
  }
}

/** W0 composition. W4 supplies an Explorer; W7 calls these functions only when v2 is selected. */
import { randomUUID } from "node:crypto";
import { selectAdapter, adapterById } from "./adapters/registry.js";
import { CONTRACTS_VERSION, assertContract, fixtureHashes, recipeHash, snapshotKey, storageLayout } from "./contracts/index.js";
import type { AnalyzeOutput, BuildRecipe, CaptureEnvironment, ExecutionConsent, Explorer, ExplorationLimits, FixtureSet, PipelineEvent, ProjectRevision, RuntimeProvider, SnapshotStore, UnisolatedConsent, Unknown } from "./contracts/index.js";
import { callSites, demoNetworkPolicy, StatefulMockEngine } from "./mocks/index.js";
import { appendRunMetrics, createMetricsRecorder, unmeasuredUsage } from "./metrics/recorder.js";
import { GitRuntimeProvider, gitSourceTree, resolveRevision } from "./runtime/index.js";
import { DiskSnapshotStore, ensureV2Layout } from "./snapshots/index.js";
import { compareSnapshots } from "./compare-v2/index.js";
import { createTask, ResolutionSession, ResolutionStore } from "./resolver/index.js";
import { addUsage, measured, noCalls } from "./resolver/usage.js";

const VERSION = "0.4.19";
const now = () => new Date().toISOString();
const cancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw Object.assign(new Error("Cancelled"), { name: "AbortError" }); };

/** A command server can serve any directory of the revision. W2 confirms each exact URL against
 * both a revision file and the server response before W3 allows it. */
function templateCandidates(file: string): string[] {
  const parts = file.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) return [];
  return parts.map((_, i) => `/${parts.slice(i).map(encodeURIComponent).join("/")}`);
}

/** Resolve and detect without running the application or invoking AI. An explicit recipe overrides detection. */
async function prepare(projectDir: string, ref: string, recipe?: BuildRecipe, signal?: AbortSignal) {
  cancelled(signal);
  const resolved = await resolveRevision(projectDir, ref);
  const tree = await gitSourceTree(projectDir, resolved.commit, signal);
  const match = await selectAdapter(tree);
  if (!match) throw new Error("No framework adapter detected");
  const selectedRecipe = recipe ?? await match.adapter.detectRecipe(tree);
  if (!selectedRecipe) throw new Error("Build recipe requires manual configuration");
  const revision: ProjectRevision = { schemaVersion: CONTRACTS_VERSION, ...resolved, framework: match.detection.framework, adapter: { id: match.adapter.id, version: match.adapter.version }, buildRecipeHash: recipeHash(selectedRecipe) };
  assertContract("revision", revision);
  return { revision, recipe: selectedRecipe };
}

/** Static analysis is independently callable and accepts W1's incremental input. */
async function analyze(projectDir: string, revision: ProjectRevision, options: { previous?: { inventory: AnalyzeOutput["inventory"]; fileHashes: AnalyzeOutput["fileHashes"] }; signal?: AbortSignal } = {}) {
  assertContract("revision", revision);
  cancelled(options.signal);
  const adapter = adapterById(revision.adapter.id);
  if (!adapter || adapter.version !== revision.adapter.version) throw new Error("Adapter version unavailable");
  const tree = await gitSourceTree(projectDir, revision.commit, options.signal);
  const analysis = await adapter.analyze({ revision, tree, ...options });
  assertContract("inventory", analysis.inventory);
  for (const unknown of analysis.unknowns) assertContract("unknown", unknown);
  return { analysis, tree };
}

export interface SnapshotV2Input {
  projectDir: string; revision: ProjectRevision; recipe: BuildRecipe; fixtures: FixtureSet; environment: CaptureEnvironment;
  consent: ExecutionConsent; unisolatedConsent?: UnisolatedConsent; explorer: Explorer; limits: ExplorationLimits;
  staticCandidates?: string[]; reuse?: boolean; signal?: AbortSignal; onEvent?: (event: PipelineEvent) => void;
  /** Optional ports for integration tests and future W4 implementations. */
  runtime?: RuntimeProvider; store?: SnapshotStore;
}

/** Capture a revision, or reuse a complete snapshot before analysis or runtime startup. */
export async function snapshotV2(input: SnapshotV2Input) {
  const { projectDir, revision, recipe, fixtures, environment, signal, onEvent } = input;
  assertContract("revision", revision); assertContract("fixtureSet", fixtures);
  const { contractHash: _contractHash, fixtureHash: _fixtureHash, ...fixtureContents } = fixtures;
  const hashes = fixtureHashes(fixtureContents);
  if (hashes.contractHash !== fixtures.contractHash || hashes.fixtureHash !== fixtures.fixtureHash) throw new Error("Fixture hashes do not match contents");
  if (recipeHash(recipe) !== revision.buildRecipeHash || environment.buildRecipeHash !== revision.buildRecipeHash) throw new Error("Recipe hash mismatch");
  const store = input.store ?? new DiskSnapshotStore(projectDir);
  const key = snapshotKey(revision.commit, fixtures, environment);
  const recorder = createMetricsRecorder({ runId: randomUUID(), engine: "v2", command: "snapshot", repoId: revision.repoId, commits: [revision.commit], chipchop: VERSION });
  recorder.setAi(0, { ...unmeasuredUsage(), calls: { status: "measured", value: 0, unit: "count", source: "chip-chop" } });
  let outcome: "ok" | "partial" | "failed" | "cancelled" = "failed";
  let coverage: Awaited<ReturnType<Explorer["explore"]>>["coverage"] | undefined;
  const unknownStore = new ResolutionStore(projectDir);
  let session: Awaited<ReturnType<RuntimeProvider["start"]>> | undefined;
  let mocks: Awaited<ReturnType<StatefulMockEngine["openSession"]>> | undefined;
  let writer: Awaited<ReturnType<SnapshotStore["begin"]>> | undefined;
  const phase = async <T>(name: "analyze" | "boot" | "mocks" | "explore" | "snapshot", fn: () => Promise<T>, reused = false): Promise<T> => {
    onEvent?.({ type: "phase", at: now(), phase: name, status: "started" });
    try { const result = await recorder.phase(name, fn, { reused }); onEvent?.({ type: "phase", at: now(), phase: name, status: "finished", ...(reused ? { reused: true } : {}) }); return result; }
    catch (e) { onEvent?.({ type: "phase", at: now(), phase: name, status: "failed" }); throw e; }
  };
  try {
    cancelled(signal);
    const cached = input.reuse === false ? undefined : await store.findReusable(key);
    if (cached) {
      assertContract("snapshot", cached); cancelled(signal);
      await phase("snapshot", async () => cached, true); coverage = cached.coverage; outcome = "ok";
      onEvent?.({ type: "snapshot", at: now(), key, status: cached.status });
      return { snapshot: cached, reused: true, unknowns: cached.unknownIds.flatMap(id => { const u = unknownStore.unknown(id); return u ? [u] : []; }) };
    }
    const startedAt = now();
    const { analysis, tree } = await phase("analyze", () => analyze(projectDir, revision, { signal }));
    cancelled(signal);
    session = await phase("boot", async () => {
      const s = await (input.runtime ?? new GitRuntimeProvider()).start({ projectDir, revision, recipe, consent: input.consent, unisolatedConsent: input.unisolatedConsent, reuseBuild: true, signal });
      session = s;
      await s.whenReady(); return s;
    });
    cancelled(signal);
    const info = session.info();
    if (!info.baseUrl) throw new Error("Ready runtime has no base URL");
    const sites = await callSites(analysis.inventory, tree);
    const candidates = [...analysis.inventory.components.flatMap(c => c.templateFile ? templateCandidates(c.templateFile) : []), ...(input.staticCandidates ?? [])];
    const staticFiles = await session.staticFiles?.(candidates);
    const engine = new StatefulMockEngine({ callSites: sites });
    mocks = await phase("mocks", () => engine.openSession({ fixtures, sessionId: info.id, policy: demoNetworkPolicy({ staticFiles }), appOrigin: new URL(info.baseUrl!).origin }));
    writer = await store.begin(key);
    const inventory = await writer.artifacts.put("inventory.json", JSON.stringify(analysis.inventory), "application/json");
    const result = await phase("explore", () => input.explorer.explore({ runtime: info, mocks: mocks!, inventory: analysis.inventory, fixtures, viewports: environment.viewports, limits: input.limits, artifacts: writer!.artifacts, signal, onEvent }));
    cancelled(signal);
    const unknowns = [...new Map([...analysis.unknowns, ...result.unknowns, ...mocks.unknowns()].map(u => [u.id, u])).values()];
    for (const unknown of unknowns) {
      assertContract("unknown", unknown);
      const previous = unknownStore.unknown(unknown.id);
      unknownStore.saveUnknown(previous?.contextHash === unknown.contextHash ? { ...unknown, attempts: previous.attempts, status: previous.status } : unknown);
      onEvent?.({ type: "unknown", at: now(), unknown });
    }
    for (const warning of unknownStore.warnings) recorder.note(warning);
    coverage = result.coverage;
    const snapshot = { schemaVersion: CONTRACTS_VERSION, key, revision, inventory, scenario: { id: fixtures.scenario.id, fixtureSetId: fixtures.id, contractHash: fixtures.contractHash, fixtureHash: fixtures.fixtureHash }, environment, status: result.status, startedAt, finishedAt: now(), states: result.states, transitions: result.transitions, coverage: result.coverage, unknownIds: unknowns.map(u => u.id), artifacts: [inventory], versions: { contracts: CONTRACTS_VERSION, chipchop: VERSION, adapter: revision.adapter.version, mockEngine: engine.version, explorer: input.explorer.version }, diagnostics: [...analysis.diagnostics, ...result.diagnostics] };
    assertContract("snapshot", snapshot);
    const published = await phase("snapshot", () => writer!.publish(snapshot));
    writer = undefined;
    const actual = await store.read(key);
    if (!actual) throw new Error("Published snapshot missing");
    assertContract("snapshot", actual);
    outcome = actual.status === "complete" ? "ok" : actual.status === "cancelled" ? "cancelled" : "partial";
    onEvent?.({ type: "snapshot", at: now(), key, status: actual.status });
    return { snapshot: actual, reused: !published.published, unknowns };
  } catch (error) {
    outcome = signal?.aborted || (error as Error)?.name === "AbortError" ? "cancelled" : "failed";
    recorder.note(`error: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  } finally {
    const runtimePhases = session?.info().phases ?? [];
    try {
      try { await writer?.abort(); } finally { try { await mocks?.close(); } finally { await session?.dispose(); } }
    } catch (error) {
      outcome = "failed"; recorder.note(`cleanup error: ${error instanceof Error ? error.message : String(error)}`); throw error;
    } finally {
      await ensureV2Layout(projectDir);
      const metrics = recorder.finish(outcome, { coverage });
      metrics.phases.push(...runtimePhases);
      appendRunMetrics(storageLayout(projectDir).metrics.runs, metrics);
    }
  }
}

/** W6 is invoked only by an explicit caller; unresolved questions are never retried automatically. */
export async function resolveUnknownsV2(projectDir: string, revision: ProjectRevision, unknowns: readonly Unknown[], session: ResolutionSession, signal?: AbortSignal) {
  const recorder = createMetricsRecorder({ runId: randomUUID(), engine: "v2", command: "ai-resolve", repoId: revision.repoId, commits: [revision.commit], chipchop: VERSION });
  let outcome: "ok" | "failed" | "cancelled" = "failed";
  let usage = noCalls();
  let dispatched = false;
  let received = false;
  try {
    const result = await recorder.phase("ai-resolve", async () => {
      cancelled(signal);
      const tree = await gitSourceTree(projectDir, revision.commit, signal);
      const tasks = (await Promise.all(unknowns.map(u => createTask(u, tree)))).filter((t): t is NonNullable<typeof t> => t !== null);
      dispatched = true;
      return session.run(tasks, { signal });
    });
    received = true;
    for (const item of result) if ("outcome" in item) usage = addUsage(usage, item.outcome.usage);
    outcome = signal?.aborted || result.some(r => "outcome" in r && r.outcome.kind === "cancelled") ? "cancelled" : "ok";
    recorder.note(`resolution cache hits: ${result.filter(r => "outcome" in r && r.outcome.kind === "resolved" && r.outcome.cached).length}`);
    return result;
  } catch (error) {
    outcome = signal?.aborted || (error as Error)?.name === "AbortError" ? "cancelled" : "failed";
    recorder.note(`error: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  } finally {
    // If a session aborts unexpectedly after dispatch, its partial usage is unknown.
    if (dispatched && !received) usage = unmeasuredUsage();
    recorder.setAi(measured(usage.calls) ?? 0, usage);
    await ensureV2Layout(projectDir);
    const metrics = recorder.finish(outcome);
    if (usage.calls.status !== "measured") metrics.ai.invocations = usage.calls;
    appendRunMetrics(storageLayout(projectDir).metrics.runs, metrics);
  }
}

async function standalone<T>(projectDir: string, command: string, phase: "resolve-ref" | "analyze" | "compare", commits: string[], fn: () => Promise<T>): Promise<T> {
  const recorder = createMetricsRecorder({ runId: randomUUID(), engine: "v2", command, commits, chipchop: VERSION });
  recorder.setAi(0, { ...unmeasuredUsage(), calls: { status: "measured", value: 0, unit: "count", source: "chip-chop" } });
  let outcome: "ok" | "failed" | "cancelled" = "failed";
  try { const result = await recorder.phase(phase, fn); outcome = "ok"; return result; }
  catch (error) { outcome = (error as Error)?.name === "AbortError" ? "cancelled" : "failed"; recorder.note(`error: ${error instanceof Error ? error.message : String(error)}`); throw error; }
  finally { await ensureV2Layout(projectDir); appendRunMetrics(storageLayout(projectDir).metrics.runs, recorder.finish(outcome)); }
}

export function prepareV2(projectDir: string, ref: string, recipe?: BuildRecipe, signal?: AbortSignal) {
  return standalone(projectDir, "prepare", "resolve-ref", [], () => prepare(projectDir, ref, recipe, signal));
}
export function analyzeV2(projectDir: string, revision: ProjectRevision, options: { previous?: { inventory: AnalyzeOutput["inventory"]; fileHashes: AnalyzeOutput["fileHashes"] }; signal?: AbortSignal } = {}) {
  return standalone(projectDir, "analyze", "analyze", [revision.commit], () => analyze(projectDir, revision, options));
}
/** W5 compares already published snapshots and renders its reports independently. */
export function compareV2(input: Parameters<typeof compareSnapshots>[0]) {
  return standalone(input.projectDir, "compare", "compare", [input.base.commit, input.head.commit], () => compareSnapshots(input));
}

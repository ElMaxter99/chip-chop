// Reproducible measurements for docs/reorientation/BASELINE.md. Every number is read from a clock or a file; what was not
// measured stays `not-measured`. No AI is called from here. CLI: scripts/reorientation-benchmark.mjs.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { usageFile, type StageRun } from "../aiUsage.js";
import { capture } from "../capture.js";
import { compareRuns, reportDir, runDir, type Mode } from "../compare.js";
import { assertContract } from "../contracts/index.js";
import type { Measurement, RunMetrics } from "../contracts/index.js";
import { angularJsDemoModules, makeAngularJsRepo } from "../demoRepo.js";
import { createMetricsRecorder, usageFromLegacy } from "../metrics/recorder.js";
import { loadCatalog } from "../catalog.js";
import { chipDir } from "../paths.js";
import { captureRevision, compareRevisions, prepareRevision, type CaptureResult, type PreparedRevision } from "../pipeline-v2.js";
import { prepareTarget } from "../runner.js";
import { makeQaRepo, qaFixtureSet, qaFlows, qaInventory, qaRecipe, qaRevision, qaStaticFiles } from "./fixture.js";
import { qaCapture, qaDoubles, runRevision } from "./harness.js";
import { effectiveInstall, trackPreparation } from "./measure.js";

const projectNote = (label: string): string => `project: ${label}`;
export const projectOf = (m: RunMetrics): string => m.notes?.find((n) => n.startsWith("project: "))?.slice(9) ?? "unknown";

/** The build of the AngularJS demo looks for its libraries in NODE_PATH. */
const withDemoModules = async <T>(fn: () => Promise<T>): Promise<T> => {
  const before = process.env.NODE_PATH;
  process.env.NODE_PATH = [angularJsDemoModules, before].filter(Boolean).join(delimiter);
  try { return await fn(); } finally { if (before === undefined) delete process.env.NODE_PATH; else process.env.NODE_PATH = before; }
};

/** The v2 flow over the QA doubles: one full run and one reusing its snapshot, per repetition. Not the speed of the product. */
export async function benchmarkFixture(options: { repeat: number; chipchop: string }): Promise<RunMetrics[]> {
  const repo = makeQaRepo();
  try {
    const runs: RunMetrics[] = [];
    const revision = qaRevision(repo, "base");
    for (let i = 0; i < options.repeat; i++) {
      const ports = qaDoubles();
      for (const reuse of [false, true]) {
        const { metrics } = await runRevision(ports, {
          projectDir: repo.dir, revision, recipe: qaRecipe(), inventory: qaInventory("base", revision.repoId, revision.commit), fixtures: qaFixtureSet("default"),
          flows: qaFlows(), staticFiles: qaStaticFiles("base"), reuse, chipchop: options.chipchop, notes: [projectNote("examples/fixtures/qa-agenda"), "runtime, mocks, explorer and snapshot store are the W8 test doubles, not the product"],
        });
        runs.push(reuse ? { ...metrics, command: "snapshot (reused)" } : metrics);
      }
    }
    return runs;
  } finally { repo.remove(); }
}

/**
 * The v2 engine as the product composes it (pipeline-v2.ts), with every real module and no recorded flows. Each repetition uses a new
 * repository, so the first capture also builds. Per repetition: analyze, capture, capture again with the build ready, reuse, and compare.
 */
export async function benchmarkPipeline(options: { repeat: number; chipchop: string }): Promise<RunMetrics[]> {
  const runs: RunMetrics[] = [];
  const add = (metrics: RunMetrics, command: string, ...notes: string[]): void => {
    runs.push(assertContract("runMetrics", { ...metrics, command, notes: [...(metrics.notes ?? []), projectNote("examples/fixtures/qa-agenda"), "real modules through pipeline-v2, no recorded flows", ...notes] }));
  };
  for (let i = 0; i < options.repeat; i++) {
    const repo = makeQaRepo();
    try {
      const step = createMetricsRecorder({ runId: `prepare-${Date.now()}`, engine: "v2", command: "prepare", commits: [repo.commits.base], chipchop: options.chipchop });
      const base = await step.phase("analyze", () => prepareRevision({ projectDir: repo.dir, ref: "main" }));
      add(step.finish("ok"), "prepare");
      const head = await prepareRevision({ projectDir: repo.dir, ref: "css" });
      const capture = (prepared: PreparedRevision, reuse: boolean): Promise<CaptureResult> => captureRevision(qaCapture(repo, prepared, { reuse, chipchop: options.chipchop }));
      const first = await capture(base, true);
      const isolation = `isolation: ${first.runtime?.isolation ?? "unknown"}`;
      add(first.metrics, "snapshot (new build)", isolation);
      add((await capture(base, false)).metrics, "snapshot (build reused)", isolation);
      add((await capture(base, true)).metrics, "snapshot (reused)");
      await capture(head, true);
      const compared = createMetricsRecorder({ runId: `compare-${Date.now()}`, engine: "v2", command: "compare", commits: [repo.commits.base, repo.commits.css], chipchop: options.chipchop });
      const { projectDir, ports } = qaCapture(repo, base, { chipchop: options.chipchop });
      const { report } = await compared.phase("compare", () => compareRevisions({ projectDir, base: { prepared: base }, head: { prepared: head }, ports }));
      add(compared.finish("ok"), "compare (both captured)", `comparison: ${JSON.stringify(report.summary)}`);
    } finally { repo.remove(); }
  }
  return runs;
}

export interface LegacyRun {
  appDir: string;
  base: string;
  head: string;
  mode: Mode;
  /** Run the project's install command in each checkout (needs network). */
  install: boolean;
  chipchop: string;
  label: string;
  /** Leave out commits, for projects that must not be identified. */
  anonymous?: boolean;
  log?: (line: string) => void;
}

/** Legacy `compare` measured phase by phase with its own functions, in the order of pipeline.ts. The captures are thrown away. */
export async function measureLegacyCompare(run: LegacyRun): Promise<RunMetrics> {
  const commits: string[] = [];
  const rec = createMetricsRecorder({ runId: `legacy-compare-${Date.now()}`, engine: "legacy", command: "compare", commits, chipchop: run.chipchop });
  rec.note(projectNote(run.label));
  if (!run.install) rec.note("the install command was not run: dependencies were already on disk");
  const labels = [`bench-${process.pid}-base`, `bench-${process.pid}-head`] as const;
  const log = run.log ?? (() => {});
  try {
    const config = loadCatalog(run.appDir).config;
    for (const [i, ref] of [run.base, run.head].entries()) {
      const tracker = trackPreparation(rec, run.install ? effectiveInstall(run.appDir, ref) : undefined);
      let target;
      try {
        target = await prepareTarget({ hostAppDir: run.appDir, target: { label: labels[i]!, ref }, catalog: "auto", install: run.install, keepWorktree: false, log: (l) => { tracker.line(l); log(l); } });
      } catch (error) {
        await tracker.end(error);
        rec.note(`${i ? "head" : "base"} did not start`);
        return assertContract("runMetrics", rec.finish("failed"));
      }
      await tracker.end();
      try {
        if (target.commit && !run.anonymous) commits.push(target.commit);
        const info = await rec.phase("capture", () => capture({ target, outDir: runDir(run.appDir, labels[i]!), assetsDir: join(chipDir(run.appDir), "assets"), log }));
        rec.note(`${i ? "head" : "base"}: ${info.results.filter((r) => r.ok).length} of ${info.results.length} captures ok, ${info.unmocked.length} requests without mock`);
      } finally { await target.cleanup(); }
    }
    const report = await rec.phase("compare", async () => compareRuns({ appDir: run.appDir, baseLabel: labels[0], headLabel: labels[1], mode: run.mode, appName: config.app, compare: config.compare, allowIncompatible: run.mode === "flow-audit" }));
    rec.note(`comparison: ${JSON.stringify(report.summary)}`);
    return assertContract("runMetrics", rec.finish(report.summary.failed ? "partial" : "ok"));
  } finally {
    for (const label of labels) rmSync(runDir(run.appDir, label), { recursive: true, force: true });
    rmSync(reportDir(run.appDir, labels[0], labels[1]), { recursive: true, force: true });
  }
}

/** Legacy flow on examples/angularjs-demo: a CSS change and a new dialog. */
export async function benchmarkLegacyDemo(options: { repeat: number; chipchop: string }): Promise<RunMetrics[]> {
  const dir = makeAngularJsRepo();
  try {
    return await withDemoModules(async () => {
      const runs: RunMetrics[] = [];
      for (let i = 0; i < options.repeat; i++) {
        for (const [head, mode] of [["restyle", "restyle"], ["feature", "flow-audit"]] as const) {
          runs.push(await measureLegacyCompare({ appDir: dir, base: "develop", head, mode, install: false, chipchop: options.chipchop, label: `examples/angularjs-demo (${head})` }));
        }
      }
      return runs;
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** What the legacy AI stages of a project already spent, read from its own .chipchop/ai-usage.jsonl. One RunMetrics per stage run. */
export function legacyAiMetrics(appDir: string, options: { chipchop: string; label: string }): RunMetrics[] {
  const file = usageFile(appDir);
  if (!existsSync(file)) return [];
  const runs: RunMetrics[] = [];
  let broken = 0;
  for (const line of readFileSync(file, "utf8").split("\n").filter((l) => l.trim())) {
    let stage: StageRun;
    try { stage = JSON.parse(line) as StageRun; } catch { broken++; continue; }
    const end = Date.parse(stage.at);
    if (!Number.isFinite(end) || typeof stage.ms !== "number") { broken++; continue; }
    const durationMs: Measurement = { status: "measured", value: stage.ms, unit: "ms", source: "ai-usage.jsonl" };
    const outcome = stage.ok ? "ok" : "failed";
    const startedAt = new Date(end - stage.ms).toISOString();
    runs.push(assertContract("runMetrics", {
      ...createMetricsRecorder({ runId: `legacy-ai-${runs.length + 1}`, engine: "legacy", command: `ai ${stage.stage}`, commits: [], chipchop: options.chipchop }).finish(outcome),
      startedAt, finishedAt: new Date(end).toISOString(), phases: [{ phase: "legacy-ai", startedAt, durationMs, outcome }],
      ai: { invocations: { status: "measured", value: 1, unit: "count", source: "ai-usage.jsonl" }, usage: { ...usageFromLegacy(stage.usage, stage.provider, 1), durationMs } },
      notes: [projectNote(options.label), `provider: ${stage.provider}`, `model: ${stage.model || "not recorded"}`],
    }));
  }
  if (broken && runs[0]) runs[0].notes!.push(`${broken} unreadable lines were skipped`);
  return runs;
}

// ---------- Summary and before/after ----------

export interface Stat { n: number; min: number; median: number; max: number }
const stat = (values: number[]): Stat => {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return { n: s.length, min: s[0]!, median: s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2, max: s.at(-1)! };
};

/** Sum of the runs that reported it. `missing` runs did not, so the total is a floor, never an estimate. */
export interface Total { value?: number; reported: number; missing: number }

export interface GroupSummary {
  project: string;
  engine: RunMetrics["engine"];
  command: string;
  runs: number;
  outcomes: Record<string, number>;
  /** Milliseconds of each measured phase, one sample per occurrence. */
  phases: Record<string, Stat>;
  /** Milliseconds of all the measured phases of a run. */
  total: Stat | undefined;
  ai: Record<"invocations" | "inputTokens" | "outputTokens" | "costUsd" | "aiCredits", Total>;
}

const groupKey = (m: RunMetrics): string => JSON.stringify([projectOf(m), m.engine, m.command]);

export function summarize(runs: RunMetrics[]): GroupSummary[] {
  const groups = new Map<string, RunMetrics[]>();
  for (const m of runs) groups.set(groupKey(m), [...(groups.get(groupKey(m)) ?? []), m]);
  return [...groups.values()].map((list) => {
    const samples = new Map<string, number[]>();
    const totals: number[] = [];
    for (const m of list) {
      const measured = m.phases.flatMap((p) => (p.durationMs.status === "measured" ? [[p.phase, p.durationMs.value] as const] : []));
      for (const [phase, ms] of measured) samples.set(phase, [...(samples.get(phase) ?? []), ms]);
      if (measured.length) totals.push(measured.reduce((n, [, ms]) => n + ms, 0));
    }
    const sum = (values: Measurement[]): Total => {
      const known = values.flatMap((v) => (v.status === "measured" ? [v.value] : []));
      return { ...(known.length ? { value: known.reduce((a, b) => a + b, 0) } : {}), reported: known.length, missing: values.length - known.length };
    };
    const outcomes: Record<string, number> = {};
    for (const m of list) outcomes[m.outcome] = (outcomes[m.outcome] ?? 0) + 1;
    const usage = (key: "inputTokens" | "outputTokens" | "costUsd" | "aiCredits"): Total => sum(list.map((m) => m.ai.usage[key]));
    return {
      project: projectOf(list[0]!), engine: list[0]!.engine, command: list[0]!.command, runs: list.length, outcomes,
      phases: Object.fromEntries([...samples].map(([phase, values]) => [phase, stat(values)])), total: totals.length ? stat(totals) : undefined,
      ai: { invocations: sum(list.map((m) => m.ai.invocations)), inputTokens: usage("inputTokens"), outputTokens: usage("outputTokens"), costUsd: usage("costUsd"), aiCredits: usage("aiCredits") },
    };
  });
}

export interface Delta { project: string; command: string; before: Stat; after: Stat; medianChange: number }

/** Total time before and after, only where it is fair: same project and command, same machine kind, at least three good runs on each side. */
export function compareBenchmarks(before: RunMetrics[], after: RunMetrics[]): { deltas: Delta[]; refused: string[] } {
  const deltas: Delta[] = [];
  const refused: string[] = [];
  const machine = (list: RunMetrics[]): string => [...new Set(list.map((m) => `${m.environment.os} node ${m.environment.node.split(".")[0]}`))].sort().join(", ");
  const id = (m: RunMetrics): string => `${projectOf(m)} · ${m.command}`;
  const totals = (list: RunMetrics[]): number[] => list.flatMap((m) => {
    const ms = m.phases.flatMap((p) => (p.durationMs.status === "measured" ? [p.durationMs.value] : []));
    return ms.length ? [ms.reduce((n, v) => n + v, 0)] : [];
  });
  for (const name of new Set([...before, ...after].map(id))) {
    const pick = (runs: RunMetrics[]): RunMetrics[] => runs.filter((m) => id(m) === name && m.outcome === "ok");
    const [a, b] = [pick(before), pick(after)];
    const [x, y] = [totals(a), totals(b)];
    if (x.length < 3 || y.length < 3) refused.push(`${name}: needs 3 successful, measured runs on each side (has ${x.length} and ${y.length})`);
    else if (machine(a) !== machine(b)) refused.push(`${name}: different environments (${machine(a)} / ${machine(b)})`);
    else if (stat(x).median === 0) refused.push(`${name}: the first median is 0 ms, too small to compare`);
    else deltas.push({ project: projectOf(a[0]!), command: a[0]!.command, before: stat(x), after: stat(y), medianChange: (stat(y).median - stat(x).median) / stat(x).median });
  }
  return { deltas, refused };
}

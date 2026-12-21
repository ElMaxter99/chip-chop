// Minimal recorder for RunMetrics (contracts/metrics.ts). Shared by legacy and v2 runs so W8 can
// compare them. It only records what it measures: anything else stays `not-measured`.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { CONTRACTS_VERSION } from "../contracts/version.js";
import type { AiUsage } from "../aiUsage.js";
import type { Measurement } from "../contracts/common.js";
import type { PhaseName, PhaseTiming, RunMetrics } from "../contracts/metrics.js";
import type { UsageReport } from "../contracts/unknowns.js";

const notMeasured: Measurement = { status: "not-measured" };

export const unmeasuredUsage = (): UsageReport => ({
  calls: notMeasured, inputTokens: notMeasured, outputTokens: notMeasured, costUsd: notMeasured, aiCredits: notMeasured, durationMs: notMeasured,
});

/** Legacy AiUsage (parsed from the CLI output) → UsageReport. Missing fields are not-reported, never 0. */
export function usageFromLegacy(usage: AiUsage | null | undefined, provider: string, calls: number): UsageReport {
  const source = `${provider} cli output`;
  const tokens = (n: number | undefined): Measurement => (usage && n !== undefined ? { status: "measured", value: n, unit: "tokens", source } : { status: "not-reported", reason: `${provider} did not report usage` });
  return {
    calls: { status: "measured", value: calls, unit: "count", source: "chip-chop" },
    inputTokens: tokens(usage ? usage.input + usage.cacheRead + usage.cacheWrite : undefined),
    outputTokens: tokens(usage?.output),
    costUsd: usage?.costUsd !== undefined ? { status: "measured", value: usage.costUsd, unit: "usd", source } : { status: "not-reported", reason: `${provider} did not report cost` },
    aiCredits: usage?.aiCredits !== undefined ? { status: "measured", value: usage.aiCredits, unit: "ai-credits", source } : { status: "not-reported", reason: `${provider} did not report AI credits` },
    durationMs: notMeasured,
  };
}

export interface MetricsRecorder {
  phase<T>(name: PhaseName, fn: () => Promise<T>, options?: { reused?: boolean }): Promise<T>;
  skip(name: PhaseName): void;
  setAi(invocations: number, usage: UsageReport): void;
  note(text: string): void;
  finish(outcome: RunMetrics["outcome"], extra?: Pick<RunMetrics, "coverage">): RunMetrics;
}

export function createMetricsRecorder(init: { runId: string; engine: RunMetrics["engine"]; command: string; repoId?: string; commits: string[]; chipchop: string; clock?: () => number }): MetricsRecorder {
  const clock = init.clock ?? (() => performance.now());
  const iso = () => new Date().toISOString();
  const startedAt = iso();
  const phases: PhaseTiming[] = [];
  const notes: string[] = [];
  let ai: RunMetrics["ai"] = { invocations: notMeasured, usage: unmeasuredUsage() };
  return {
    async phase(name, fn, options = {}) {
      const at = iso();
      const t0 = clock();
      const done = (outcome: PhaseTiming["outcome"]) =>
        phases.push({ phase: name, startedAt: at, durationMs: { status: "measured", value: Math.max(0, Math.round(clock() - t0)), unit: "ms", source: "performance.now" }, outcome, ...(options.reused ? { reused: true } : {}) });
      try {
        const value = await fn();
        done("ok");
        return value;
      } catch (error) {
        done((error as Error)?.name === "AbortError" ? "cancelled" : "failed");
        throw error;
      }
    },
    skip(name) { phases.push({ phase: name, startedAt: iso(), durationMs: notMeasured, outcome: "skipped" }); },
    setAi(invocations, usage) { ai = { invocations: { status: "measured", value: invocations, unit: "count", source: "chip-chop" }, usage }; },
    note(text) { notes.push(text); },
    finish(outcome, extra = {}) {
      return {
        schemaVersion: CONTRACTS_VERSION, runId: init.runId, engine: init.engine, command: init.command,
        ...(init.repoId ? { repoId: init.repoId } : {}), commits: init.commits, startedAt, finishedAt: iso(), outcome, phases, ai,
        ...(extra.coverage ? { coverage: extra.coverage } : {}),
        environment: { os: process.platform, node: process.versions.node, chipchop: init.chipchop },
        ...(notes.length ? { notes } : {}),
      };
    },
  };
}

/** Appends one line to .chipchop/metrics/runs.jsonl (storage.ts `metrics.runs`). */
export function appendRunMetrics(file: string, metrics: RunMetrics): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(metrics) + "\n");
}

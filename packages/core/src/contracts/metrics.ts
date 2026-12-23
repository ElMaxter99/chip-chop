import type { CommitSha, IsoDateTime, Measurement } from "./common.js";
import type { Coverage } from "./exploration.js";
import type { UsageReport } from "./unknowns.js";

export type PhaseName =
  | "resolve-ref"
  | "checkout"
  | "install"
  | "build"
  | "boot"
  | "analyze"
  | "mocks"
  | "explore"
  | "capture"
  | "snapshot"
  | "compare"
  | "report"
  | "ai-resolve"
  | "legacy-ai"; // the legacy discover/flows/mocks/repair stages, measured as a block

export interface PhaseTiming {
  phase: PhaseName;
  startedAt: IsoDateTime;
  durationMs: Measurement;
  outcome: "ok" | "failed" | "cancelled" | "skipped";
  /** The phase reused a cached result (build, inventory, snapshot, resolution). */
  reused?: boolean;
}

/**
 * One run of ChipChop (legacy or v2). Appended to .chipchop/metrics/runs.jsonl.
 * Every number is a Measurement: what was not measured says so.
 */
export interface RunMetrics {
  schemaVersion: string;
  runId: string;
  engine: "legacy" | "v2";
  command: string;
  repoId?: string;
  commits: CommitSha[];
  startedAt: IsoDateTime;
  finishedAt: IsoDateTime;
  outcome: "ok" | "failed" | "cancelled" | "partial";
  phases: PhaseTiming[];
  ai: { invocations: Measurement; usage: UsageReport };
  coverage?: Coverage;
  environment: { os: string; node: string; chipchop: string };
  notes?: string[];
}

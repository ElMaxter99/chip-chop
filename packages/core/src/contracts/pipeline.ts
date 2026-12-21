import type { IsoDateTime, StateId } from "./common.js";
import type { ObservationStatus } from "./exploration.js";
import type { PhaseName } from "./metrics.js";
import type { SnapshotKey } from "./snapshot.js";
import type { Unknown } from "./unknowns.js";

// ---------- Activation flag ----------

/** `legacy` = the 0.4.x pipeline (AI discover → capture → compare). `v2` = the reorientation flow. */
export type EngineMode = "legacy" | "v2";
export const ENGINE_ENV = "CHIPCHOP_ENGINE";

/**
 * Precedence: environment variable > config.yaml `engine` > `legacy`.
 * Unknown values fall back to `legacy` (rollback = unset the variable / remove the field).
 */
export function resolveEngineMode(config: { engine?: string } | undefined, env: Record<string, string | undefined> = process.env): EngineMode {
  const fromEnv = env[ENGINE_ENV]?.trim().toLowerCase();
  if (fromEnv === "legacy" || fromEnv === "v2") return fromEnv;
  return config?.engine === "v2" ? "v2" : "legacy";
}

// ---------- Progress events (server → UI, CLI output) ----------

export type PipelineEvent =
  | { type: "phase"; at: IsoDateTime; phase: PhaseName; status: "started" | "finished" | "failed" | "skipped"; reused?: boolean }
  | { type: "log"; at: IsoDateTime; level: "info" | "warning" | "error"; message: string }
  | { type: "state"; at: IsoDateTime; stateId: StateId; status: ObservationStatus }
  | { type: "unknown"; at: IsoDateTime; unknown: Unknown }
  | { type: "progress"; at: IsoDateTime; done: number; total?: number; label: string }
  | { type: "snapshot"; at: IsoDateTime; key: SnapshotKey; status: "complete" | "partial" | "cancelled" | "failed" };

// ---------- CLI commands of the v2 flow (W7) ----------
// The legacy commands (`run`, `compare`, `capture`, `ui`, ...) keep working unchanged.

export interface CommonCommandOptions {
  /** Project folder. Default: current directory. */
  app: string;
  json?: boolean;
}

export interface AnalyzeCommand extends CommonCommandOptions { ref: string }
export interface DemoCommand extends CommonCommandOptions { ref: string; scenario?: string; open?: boolean }
export interface DiscoverCommand extends CommonCommandOptions { ref: string; scenario?: string; maxDurationMs?: number; maxStates?: number }
export interface SnapshotCommand extends CommonCommandOptions { ref: string; scenario?: string; reuse?: boolean }
export interface CompareCommand extends CommonCommandOptions { base: string; head: string; scenario?: string; format?: ("json" | "html" | "markdown")[] }

export type V2Command =
  | ({ name: "analyze" } & AnalyzeCommand)
  | ({ name: "demo" } & DemoCommand)
  | ({ name: "discover" } & DiscoverCommand)
  | ({ name: "snapshot" } & SnapshotCommand)
  | ({ name: "compare" } & CompareCommand);

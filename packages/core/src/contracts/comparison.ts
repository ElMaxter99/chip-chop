import type { ArtifactPath, Diagnostic, IsoDateTime, StateId, TransitionId, UnknownId } from "./common.js";
import type { RevisionSnapshot, SnapshotKey } from "./snapshot.js";

export type NonComparableCode =
  | "environment-mismatch" // browser/os/locale/time differ
  | "viewport-mismatch"
  | "scenario-not-equivalent" // fixtures differ beyond a declared adaptation
  | "contract-changed" // the app asks different endpoints/shapes
  | "snapshot-incomplete";

export interface NonComparableReason {
  code: NonComparableCode;
  detail: string;
  /** Empty = the whole comparison. */
  states?: StateId[];
}

export type PairClassification = "identical" | "visual-only" | "structural" | "behavioral" | "incomparable";

export interface StatePair {
  baseId: StateId;
  headId: StateId;
  viewport: string;
  matchedBy: "id" | "alias" | "candidate";
  classification: PairClassification;
}

export interface RenameCandidate {
  baseId: StateId;
  headId: StateId;
  status: "confirmed" | "candidate";
  source: "alias" | "heuristic" | "manual";
  /** 0..1 for heuristics; absent otherwise. */
  score?: number;
}

export interface StateDiff {
  baseId: StateId;
  headId: StateId;
  viewport: string;
  visual?: { diffPixels: number; diffRatio: number; diffImage?: ArtifactPath };
  structure?: { ariaChanged: boolean; domChanged?: boolean };
  behavior?: { consoleErrorsAdded: string[] };
  services?: { requestsAdded: string[]; requestsRemoved: string[] };
}

/**
 * Result of comparing two snapshots. Invariants (checked by the W5 conformance suite):
 *  - A base state is `removed` only if it was verified in base AND head verified its route
 *    (or its parent) without blocks. Otherwise it goes to `notObserved` or `blocked`.
 *  - Pixels are only compared for pairs whose environment is comparable.
 */
export interface ComparisonReport {
  schemaVersion: string;
  id: string;
  base: SnapshotKey;
  head: SnapshotKey;
  generatedAt: IsoDateTime;
  status: "complete" | "partial";
  comparable: boolean;
  nonComparable: NonComparableReason[];
  pairs: StatePair[];
  added: StateId[];
  removed: StateId[];
  renamed: RenameCandidate[];
  notObserved: { stateId: StateId; side: "base" | "head"; reason: string }[];
  blocked: { stateId: StateId; side: "base" | "head"; unknownIds: UnknownId[] }[];
  diffs: StateDiff[];
  transitions: { added: TransitionId[]; removed: TransitionId[]; changed: TransitionId[] };
  summary: {
    identical: number;
    visualOnly: number;
    structural: number;
    behavioral: number;
    added: number;
    removed: number;
    renamed: number;
    notObserved: number;
    blocked: number;
    incomparable: number;
  };
  diagnostics: Diagnostic[];
}

export interface ComparisonOptions {
  /** Explicit aliases from .chipchop/aliases.yaml: base state id → head state id. */
  aliases?: Record<StateId, StateId>;
  pixelThreshold?: number;
  maxDiffPixelRatio?: number;
  ignoreAntialiasing?: boolean;
  readArtifact(snapshot: RevisionSnapshot, path: ArtifactPath): Promise<Uint8Array>;
  writeArtifact?(path: ArtifactPath, data: Uint8Array): Promise<void>;
}

/** Port implemented by W5. Pure over its inputs: no AI, no network, no capture. */
export interface SnapshotComparator {
  readonly id: string;
  readonly version: string;
  compare(base: RevisionSnapshot, head: RevisionSnapshot, options: ComparisonOptions): Promise<ComparisonReport>;
}

export type ReportFormat = "json" | "html" | "markdown";

/** Port implemented by W5 (rendering) and consumed by W7. */
export interface ReportRenderer {
  readonly formats: ReportFormat[];
  render(report: ComparisonReport, format: ReportFormat, outDir: string): Promise<string>;
}

import type {
  ActionId, ArtifactPath, ArtifactRef, Diagnostic, EvidenceId, LocatorHint, RouteId, StateId, TransitionId, UnknownId, ViewportSpec,
} from "./common.js";
import type { AppInventory } from "./inventory.js";
import type { FixtureSet, MockSession } from "./mocks.js";
import type { RuntimeSessionInfo } from "./session.js";
import type { Unknown } from "./unknowns.js";
import type { PipelineEvent } from "./pipeline.js";

export type ObservedStateKind = "page" | "modal" | "tab" | "drawer" | "error" | "empty";

/**
 *  - discovered: known (static or runtime) but not rendered and checked yet
 *  - verified: rendered in this snapshot and passed the readiness checks
 *  - blocked: could not be reached because of an unknown (missing mock, login...)
 *  - unreachable: tried within the limits and never reached
 *  - unsupported: the pattern is outside what the adapters/engine support
 */
export type ObservationStatus = "discovered" | "verified" | "blocked" | "unreachable" | "unsupported";

/** Files captured for one state at one viewport, relative to the snapshot folder. */
export interface CaptureRef {
  viewport: string;
  png?: ArtifactPath;
  aria?: ArtifactPath;
  dom?: ArtifactPath;
  requests?: ArtifactPath;
  console?: ArtifactPath;
}

/**
 * A UI state. The id is ids.ts `stateId({ routeId, kind, variant, parentId })`.
 * Visible text and CSS never take part in the id (they change between commits).
 */
export interface ObservedState {
  id: StateId;
  kind: ObservedStateKind;
  /** Semantic variant: `default`, `empty`, `error:500`, `tab:notes`, `modal:delete-contact`. */
  variant: string;
  routeId?: RouteId;
  /** Concrete URL path visited, with synthetic params. */
  route?: string;
  routeParams?: Record<string, string>;
  parentId?: StateId;
  scenarioId: string;
  status: ObservationStatus;
  /** Display only; never used to match states. */
  title?: string;
  captures: CaptureRef[];
  blockedBy?: UnknownId[];
  evidence: EvidenceId[];
}

export type ActionKind = "goto" | "click" | "fill" | "select" | "press" | "submit";

/** An action as replayed by the explorer. Locator order: testId, role+name, selector. */
export interface CanonicalAction {
  kind: ActionKind;
  locator?: LocatorHint;
  /** URL for `goto`, synthetic value for `fill`/`select`, key for `press`. */
  value?: string;
  inventoryActionId?: ActionId;
}

export type TransitionOutcome =
  | { kind: "navigated" | "opened" | "closed" | "changed" | "no-change" }
  | { kind: "failed"; error: string }
  | { kind: "blocked"; blockedBy: UnknownId[] };

export interface ObservedTransition {
  id: TransitionId;
  from: StateId;
  /** Missing when the outcome is failed/blocked/no-change. */
  to?: StateId;
  action: CanonicalAction;
  /** States/flags that must hold before the action (e.g. logged-in state id). */
  preconditions: string[];
  outcome: TransitionOutcome;
  /** `static` = only predicted by the inventory, never replayed. */
  origin: "static" | "runtime" | "manual";
  reproducible: "yes" | "no" | "untested";
  attempts: number;
  evidence: EvidenceId[];
}

export interface CoverageCount {
  total: number;
  discovered: number;
  verified: number;
  blocked: number;
  unreachable: number;
  unsupported: number;
}

/** Counts only. No percentage is reported where the total is unknown. */
export interface Coverage {
  routes: CoverageCount;
  states: CoverageCount;
  transitions: { total: number; replayed: number; failed: number; blocked: number; staticOnly: number };
  requests: { mocked: number; blocked: number; passthrough: number };
}

export interface ExplorationLimits {
  strategy: "bfs" | "dfs";
  maxDurationMs: number;
  maxDepth: number;
  maxActions: number;
  maxStates: number;
  /** Destructive actions (InventoryAction.destructive) run only if allowlisted, and only on mocks. */
  destructiveActions: "deny" | "allowlist";
  allowlist?: ActionId[];
  /** Route patterns or selectors never touched. */
  exclude?: string[];
}

export const DEFAULT_EXPLORATION_LIMITS: ExplorationLimits = {
  strategy: "bfs",
  maxDurationMs: 10 * 60_000,
  maxDepth: 4,
  maxActions: 200,
  maxStates: 100,
  destructiveActions: "deny",
};

/** Where an explorer/capturer writes files. Implemented by the SnapshotWriter (W5). */
export interface ArtifactSink {
  put(path: ArtifactPath, data: Uint8Array | string, mediaType: string): Promise<ArtifactRef>;
}

/** A flow recorded by a person (W4 imports it to fill gaps). */
export interface RecordedFlow {
  id: string;
  title: string;
  steps: CanonicalAction[];
  origin: "manual";
}

export interface ExplorationInput {
  runtime: RuntimeSessionInfo;
  mocks: MockSession;
  inventory: AppInventory;
  fixtures: FixtureSet;
  viewports: ViewportSpec[];
  limits: ExplorationLimits;
  artifacts: ArtifactSink;
  seedFlows?: RecordedFlow[];
  signal?: AbortSignal;
  onEvent?: (event: PipelineEvent) => void;
}

export interface ExplorationResult {
  status: "complete" | "partial" | "cancelled";
  stoppedBy?: "time" | "depth" | "actions" | "states" | "cancel" | "error";
  states: ObservedState[];
  transitions: ObservedTransition[];
  coverage: Coverage;
  unknowns: Unknown[];
  diagnostics: Diagnostic[];
}

/** Port implemented by W4. */
export interface Explorer {
  readonly id: string;
  readonly version: string;
  explore(input: ExplorationInput): Promise<ExplorationResult>;
}

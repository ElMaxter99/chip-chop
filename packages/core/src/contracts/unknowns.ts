import type {
  ContentHash, EvidenceId, HandlerId, IsoDateTime, Measurement, RelPath, RouteId, SourceRange, StateId, UnknownId,
} from "./common.js";

export type UnknownCategory =
  | "dynamic-route" // route built at runtime
  | "dynamic-endpoint" // URL concatenated from variables
  | "missing-fixture" // a request with no handler
  | "response-shape" // handler exists but the shape is unknown
  | "unresolved-template" // templateUrl not found / built dynamically
  | "auth-flow" // login/guard not understood
  | "build-recipe" // could not tell how to build/serve
  | "locator" // action without a robust locator
  | "unsupported-pattern"
  | "other";

export type UnknownSeverity = "blocker" | "degraded" | "info";

export type UnknownStatus = "open" | "resolved-manual" | "resolved-ai" | "dismissed" | "unsupported";

/** Pointer to a code fragment. The text itself is only loaded into a ResolutionTask. */
export interface FragmentRef {
  file: RelPath;
  range?: SourceRange;
  hash: ContentHash;
}

/** Token/cost accounting of one or more AI calls. Unknown values stay unknown. */
export interface UsageReport {
  calls: Measurement;
  inputTokens: Measurement;
  outputTokens: Measurement;
  costUsd: Measurement;
  aiCredits: Measurement;
  durationMs: Measurement;
}

export type AttemptOutcome = "accepted" | "rejected-invalid" | "rejected-user" | "failed" | "budget-exceeded" | "cancelled";

export interface ResolutionAttempt {
  at: IsoDateTime;
  resolver: "manual" | "ai";
  provider?: string;
  model?: string;
  outcome: AttemptOutcome;
  /** Evidence hash the attempt saw: a new attempt needs a different hash or explicit consent. */
  contextHash: ContentHash;
  usage?: UsageReport;
}

/**
 * Something the deterministic pipeline could not resolve. Deduplicated by `id`
 * (ids.ts `unknownId(category, fragments)`): the same question is asked once.
 */
export interface Unknown {
  schemaVersion: string;
  id: UnknownId;
  category: UnknownCategory;
  summary: string;
  /** Module that raised it, e.g. `w1:angularjs`, `w3:mock-engine`, `w4:explorer`. */
  producer: string;
  fragments: FragmentRef[];
  evidence: EvidenceId[];
  blocks: { states?: StateId[]; routes?: RouteId[]; handlers?: HandlerId[] };
  severity: UnknownSeverity;
  status: UnknownStatus;
  /** Hash of fragments + evidence the unknown was raised with (ids.ts `contentHash`). */
  contextHash: ContentHash;
  attempts: ResolutionAttempt[];
}

/** Closed context handed to a resolver: fragments only, no repo, no terminal, no write access. */
export interface ResolutionTask {
  unknown: Unknown;
  fragments: { file: RelPath; range?: SourceRange; text: string }[];
  /** JSON Schema id the answer must validate against, e.g. urn:chip-chop:contract:v1:fixture-set#/$defs/handler */
  expectedSchema: string;
  instructions: string;
}

export interface ResolutionBudget {
  maxCalls: number;
  /** Repair attempts after an invalid answer. Default 1, never unbounded. */
  maxRepairs: number;
  timeoutMs: number;
  maxCostUsd?: number;
}

export const DEFAULT_RESOLUTION_BUDGET: ResolutionBudget = { maxCalls: 1, maxRepairs: 1, timeoutMs: 120_000 };

export interface ResolverCapabilities {
  reportsTokens: boolean;
  reportsCost: boolean;
  /** The provider can stop itself at a cost limit. If false the UI must say so before use. */
  enforcesHardBudget: boolean;
}

export type ResolutionOutcome =
  | { kind: "resolved"; output: unknown; usage: UsageReport; cached: boolean }
  | { kind: "invalid"; errors: string[]; usage: UsageReport }
  | { kind: "failed"; error: string; usage: UsageReport }
  | { kind: "budget-exceeded"; usage: UsageReport }
  | { kind: "cancelled"; usage: UsageReport };

/** Port implemented by W6 (AI providers) and by the manual-resolution UI (W7). */
export interface UnknownResolver {
  readonly id: string;
  readonly capabilities: ResolverCapabilities;
  resolve(task: ResolutionTask, budget: ResolutionBudget, signal?: AbortSignal): Promise<ResolutionOutcome>;
}

/**
 * Shared rule: an unknown is attempted again only with new evidence or explicit authorization.
 * Every producer and resolver must respect it (tested in contracts.test.ts).
 */
export function mayAttempt(unknown: Pick<Unknown, "status" | "attempts" | "contextHash">, options: { authorized?: boolean } = {}): boolean {
  if (unknown.status !== "open") return false;
  if (options.authorized) return true;
  return !unknown.attempts.some((a) => a.contextHash === unknown.contextHash);
}

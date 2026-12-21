// Primitive types shared by every contract. Pure types: no runtime code here.

/** Full git object id (40 hex for SHA-1 repos, 64 for SHA-256 repos). Never a branch name. */
export type CommitSha = string;
/** `sha256:<64 hex>` over the canonical JSON (or raw bytes) of what it identifies. See ids.ts. */
export type ContentHash = string;
/** ISO-8601 date-time in UTC, e.g. 2026-12-21T10:00:00.000Z. */
export type IsoDateTime = string;
/** POSIX path relative to the repository root (forward slashes, no leading `./`). */
export type RelPath = string;
/** POSIX path relative to the folder of the artifact that references it (snapshot, report). */
export type ArtifactPath = string;

export type RouteId = string; // rt_<16 hex>
export type ComponentId = string; // cp_<16 hex>
export type ActionId = string; // ac_<16 hex>
export type ServiceId = string; // sv_<16 hex>
export type ServiceCallId = string; // sc_<16 hex>
export type StateId = string; // st_<16 hex>
export type TransitionId = string; // tr_<16 hex>
export type EvidenceId = string; // ev_<16 hex>
export type UnknownId = string; // uk_<16 hex>
export type HandlerId = string; // free text, unique inside a FixtureSet

/** Where a fact comes from. `ai` is never a source of truth on its own: it must be verified. */
export type Origin = "static" | "runtime" | "manual" | "ai";
export type Confidence = "high" | "medium" | "low";
export type VerificationStatus = "unverified" | "verified" | "contradicted";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

/** Frameworks known to the contracts. `generic` replaces the legacy `other`. */
export type FrameworkId = "angularjs" | "angular" | "react" | "generic";

export interface SourceRange {
  startLine: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
}

/** Hint to find an element at runtime. Ordered by robustness: testId, role+name, selector, text. */
export interface LocatorHint {
  testId?: string;
  role?: string;
  name?: string;
  selector?: string;
  text?: string;
}

export type Unit = "ms" | "count" | "tokens" | "usd" | "ai-credits" | "bytes" | "ratio";

/**
 * A number that may not exist. ChipChop never invents metrics:
 *  - `measured`: read from a real clock, counter or CLI output (`source` says which).
 *  - `not-reported`: the source exists but does not report it (e.g. Codex reports no cost).
 *  - `not-measured`: nobody measured it yet.
 */
export type Measurement =
  | { status: "measured"; value: number; unit: Unit; source: string }
  | { status: "not-reported"; reason: string }
  | { status: "not-measured" };

export interface Diagnostic {
  level: "info" | "warning" | "error";
  /** Stable machine code, kebab-case, e.g. `parser-syntax-error`. */
  code: string;
  message: string;
  file?: RelPath;
  range?: SourceRange;
  evidence?: EvidenceId[];
}

/** A file written by a module (PNG, ARIA, DOM, requests...). Content-addressed. */
export interface ArtifactRef {
  path: ArtifactPath;
  hash: ContentHash;
  bytes: number;
  mediaType: string;
}

export interface ViewportSpec {
  name: string;
  width: number;
  height: number;
  deviceScaleFactor: number;
}

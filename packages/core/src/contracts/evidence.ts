import type { ArtifactPath, CommitSha, Confidence, EvidenceId, Origin, RelPath, SourceRange, VerificationStatus, ActionId } from "./common.js";

export type EvidenceKind =
  | "source" // a fragment of source code (static analysis)
  | "config" // build/serve configuration, package manifests
  | "route-visit" // the app was navigated to a URL and rendered
  | "action" // a user action was replayed and its outcome observed
  | "request" // a network request was intercepted
  | "console" // a console message or page error
  | "screenshot"
  | "dom"
  | "aria"
  | "manual-note" // written by a person
  | "ai-answer"; // returned by an AI resolver; needs verification

/**
 * Traceable support for a fact. Rules:
 *  - Never contains secrets, tokens, real personal data or full file contents.
 *  - `note` is a short human explanation (≤ 500 chars), not a dump.
 *  - The id is deterministic (ids.ts `evidenceId`), so the same fact yields the same id.
 */
export interface Evidence {
  id: EvidenceId;
  origin: Origin;
  kind: EvidenceKind;
  commit: CommitSha;
  file?: RelPath;
  range?: SourceRange;
  symbol?: string;
  /** Runtime only: id of the trace/session that observed it. */
  traceId?: string;
  /** Runtime only: canonical action replayed (ObservedTransition.action key) */
  actionId?: ActionId;
  /** Relative path of the artifact (PNG, ARIA...) inside the snapshot, when there is one. */
  artifact?: ArtifactPath;
  confidence: Confidence;
  verification: VerificationStatus;
  note?: string;
}

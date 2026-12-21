import type { CommitSha, ContentHash, IsoDateTime } from "./common.js";
import type { PhaseTiming } from "./metrics.js";
import type { BuildRecipe, ProjectRevision } from "./revision.js";
import type { ResourceType } from "./mocks.js";

// ---------- Network policy: default deny ----------

export type NetworkRuleMatch =
  | { kind: "app-origin" } // the origin of the served app (W2 session baseUrl)
  | { kind: "origin"; origin: string } // e.g. https://fonts.gstatic.com, only if the user allows it
  | { kind: "url-pattern"; pattern: string };

export interface NetworkRule {
  match: NetworkRuleMatch;
  /** Limit the rule to these resource types (default: static assets only). */
  resourceTypes?: ResourceType[];
  reason: string;
}

/** `default` is always `deny`: anything not allowed and not mocked is blocked and reported. */
export interface NetworkPolicy {
  default: "deny";
  allow: NetworkRule[];
}

export const DEFAULT_NETWORK_POLICY: NetworkPolicy = {
  default: "deny",
  allow: [
    {
      match: { kind: "app-origin" },
      resourceTypes: ["document", "script", "stylesheet", "image", "font", "media"],
      reason: "static files of the app under test",
    },
  ],
};

// ---------- Consent: three separate grants ----------

/** Running install/build/serve commands of the project. Not AI, not recording. */
export interface ExecutionConsent {
  scope: "execute";
  commands: string[];
  recipeHash: ContentHash;
  grantedAt: IsoDateTime;
  grantedBy: "user" | "config";
}

/** Sending closed fragments to an AI provider to resolve unknowns. Off by default. */
export interface AiConsent {
  scope: "ai";
  provider: string;
  model?: string;
  maxCalls: number;
  maxCostUsd?: number;
  grantedAt: IsoDateTime;
}

/** Importing a recorded flow from a person (W4 manual steps). */
export interface RecordingConsent {
  scope: "recording";
  grantedAt: IsoDateTime;
}

export type Consent = ExecutionConsent | AiConsent | RecordingConsent;

// ---------- Runtime sessions (W2) ----------

export type RuntimeLifecycle =
  | "pending"
  | "checking-out"
  | "installing"
  | "building"
  | "booting"
  | "ready"
  | "failed"
  | "cancelled"
  | "disposed";

export type RuntimeFailureCode =
  | "consent-missing"
  | "ref-unresolved"
  | "checkout-failed"
  | "install-failed"
  | "build-failed"
  | "boot-failed"
  | "boot-timeout"
  | "cancelled";

export interface RuntimeFailure {
  phase: RuntimeLifecycle;
  code: RuntimeFailureCode;
  message: string;
  /** Last log lines, already redacted (no tokens, no env values). */
  logTail: string[];
  /** What the person can do next. A failure never triggers AI by itself. */
  hint?: string;
}

/** Serializable view of a running revision. */
export interface RuntimeSessionInfo {
  id: string;
  repoId: string;
  commit: CommitSha;
  recipeHash: ContentHash;
  /** Hash of commit + recipe + lockfile + tool versions: the build cache key. */
  buildFingerprint: ContentHash;
  reusedBuild: boolean;
  lifecycle: RuntimeLifecycle;
  /** Set once `ready`. Local only (127.0.0.1 / localhost). */
  baseUrl?: string;
  phases: PhaseTiming[];
  failure?: RuntimeFailure;
  tools: { node?: string; packageManager?: string };
}

export interface RuntimeRequest {
  /** The user's project. W2 never writes in it: it works in its own worktree. */
  projectDir: string;
  revision: ProjectRevision;
  recipe: BuildRecipe;
  consent: ExecutionConsent;
  reuseBuild: boolean;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface RuntimeSession {
  info(): RuntimeSessionInfo;
  /** Resolves when `ready`; rejects with the RuntimeFailure otherwise. */
  whenReady(): Promise<RuntimeSessionInfo>;
  cancel(reason?: string): Promise<void>;
  /** Stops processes and removes the worktree. Idempotent. */
  dispose(): Promise<void>;
}

/** Port implemented by W2. */
export interface RuntimeProvider {
  readonly id: string;
  start(request: RuntimeRequest): Promise<RuntimeSession>;
}

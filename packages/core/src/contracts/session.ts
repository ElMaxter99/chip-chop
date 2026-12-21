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

/**
 * Running one recipe although this system cannot apply the provider's protections (checkout read-only,
 * no network during build and serve): its commands may use the real network and write to the checkout.
 * Separate from ExecutionConsent, asked after a warning. (1.1.0)
 */
export interface UnisolatedConsent {
  scope: "run-unisolated";
  recipeHash: ContentHash;
  grantedAt: IsoDateTime;
  grantedBy: "user";
}

export type Consent = ExecutionConsent | AiConsent | RecordingConsent | UnisolatedConsent;

// ---------- Runtime sessions (W2) ----------

/**
 * How the install/build/serve commands of a session ran. (1.1.0)
 * Describes only what the runtime provider demonstrably enforced; never a general security claim.
 *  - pending: not decided yet (before install/build)
 *  - isolated: the provider's sandbox protected the user's checkout (and its .git) from writes and
 *    cut the network during build and serve. Install may still have used the network with consent.
 *    It is NOT a sandbox for untrusted code: it does not guarantee that nothing is written outside
 *    the worktree. The UI shows exactly this, separating install from build/serve.
 *  - unisolated: ran with an UnisolatedConsent, without those protections; never shown as isolated
 *  - not-needed: the revision has no commands (only files for the built-in static server)
 */
export type RuntimeIsolation = "pending" | "isolated" | "unisolated" | "not-needed";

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
  /** The commands cannot be isolated here and there is no UnisolatedConsent for this recipe. (1.1.0) */
  | "isolation-unavailable"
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
  /** Absent (providers before 1.1.0) = treat as not isolated. */
  isolation?: RuntimeIsolation;
  failure?: RuntimeFailure;
  tools: { node?: string; packageManager?: string };
}

export interface RuntimeRequest {
  /** The user's project. W2 never writes in it: it works in its own worktree. */
  projectDir: string;
  revision: ProjectRevision;
  recipe: BuildRecipe;
  consent: ExecutionConsent;
  /** Only needed where the commands cannot be isolated; must name the same recipeHash. (1.1.0) */
  unisolatedConsent?: UnisolatedConsent;
  reuseBuild: boolean;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface RuntimeSession {
  info(): RuntimeSessionInfo;
  /** Resolves when `ready`; rejects with the RuntimeFailure otherwise. */
  whenReady(): Promise<RuntimeSessionInfo>;
  /**
   * Exact URL paths (as `URL.pathname`, starting with `/`) of static files this ready session serves,
   * for the browser network policy (W3 `demoNetworkPolicy({ staticFiles })`). Never patterns or
   * extensions. (1.1.0, optional so providers before 1.1.0 still type-check)
   *  - serve `static`: the whole list; `candidates` is ignored.
   *  - serve `command`: the project's server cannot be listed. Returns only the `candidates` confirmed
   *    as files of this revision answered by that server; `undefined` without candidates, and then
   *    nothing extra is allowed. Candidates come from W1's inventory templates (as URL paths) and from
   *    paths a person configured.
   * Rejects if the session is not `ready`.
   */
  staticFiles?(candidates?: readonly string[]): Promise<string[] | undefined>;
  cancel(reason?: string): Promise<void>;
  /** Stops processes and removes the worktree. Idempotent. */
  dispose(): Promise<void>;
}

/** Port implemented by W2. */
export interface RuntimeProvider {
  readonly id: string;
  start(request: RuntimeRequest): Promise<RuntimeSession>;
}

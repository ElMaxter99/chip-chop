import type { CommitSha, ContentHash, EvidenceId, FrameworkId, IsoDateTime, Origin, RelPath } from "./common.js";

export interface AdapterRef {
  id: string;
  version: string;
}

/** An immutable revision of a project. The `ref` is informative; identity is `repoId` + `commit`. */
export interface ProjectRevision {
  schemaVersion: string;
  /** Stable across clones: ids.ts `repoIdFromRootCommit` (hash of the root commit). */
  repoId: string;
  /** Branch/tag the user picked. Informative only: caches never key on it. */
  ref?: string;
  commit: CommitSha;
  framework: FrameworkId;
  adapter: AdapterRef;
  /** ids.ts `contentHash(recipe)`: identifies how this revision is built and served. */
  buildRecipeHash: ContentHash;
  resolvedAt: IsoDateTime;
}

export type PackageManager = "npm" | "yarn" | "pnpm" | "bower" | "none";

export type ServeRecipe =
  | { kind: "static"; dir: RelPath; entry?: RelPath; historyFallback?: boolean }
  | { kind: "command"; command: string; url: string; readyPath?: string };

/**
 * How to install, build and serve one revision. Produced by W1 (detection) or by the user
 * (config.yaml + branchOverrides), consumed by W2. Commands only run with ExecutionConsent.
 */
export interface BuildRecipe {
  packageManager: PackageManager;
  nodeVersion?: string;
  cwd?: RelPath;
  install?: string;
  build?: string;
  serve: ServeRecipe;
  /** Hash of the lockfile(s) used, so a build is only reused for the same dependencies. */
  lockfileHash?: ContentHash;
  origin: Origin;
  evidence: EvidenceId[];
}

import { join } from "node:path";
import type { CommitSha, ContentHash } from "./common.js";
import type { SnapshotKey } from "./snapshot.js";

// Layout of .chipchop/ for the v2 flow. Pure path computation, no I/O.
// Legacy files keep their place; v2 only adds folders. See ADR 0001 §Almacenamiento.

export const STORAGE_LAYOUT_VERSION = 1;

/** `sha256:abc…` → `abc…` (first 16 hex) for folder names. Full hashes stay in manifests. */
export function hashSegment(hash: ContentHash): string {
  const hex = hash.startsWith("sha256:") ? hash.slice(7) : hash;
  if (!/^[0-9a-f]{16,64}$/.test(hex)) throw new Error(`not a content hash: ${hash}`);
  return hex.slice(0, 16);
}

function commitSegment(commit: CommitSha): string {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw new Error(`not a full commit sha: ${commit}`);
  return commit;
}

function safeSegment(value: string, what: string): string {
  if (!/^[A-Za-z0-9._@-]{1,120}$/.test(value) || value === "." || value === "..") throw new Error(`unsafe ${what}: ${value}`);
  return value;
}

export function storageLayout(projectDir: string) {
  const root = join(projectDir, ".chipchop");
  const cache = join(root, "cache");
  const snapshots = join(root, "snapshots");
  const comparisons = join(root, "comparisons");
  return {
    root,
    /** Committed by the user. Existing files keep their meaning. */
    committed: {
      config: join(root, "config.yaml"),
      ai: join(root, "ai.yaml"),
      states: join(root, "states.yaml"),
      flows: join(root, "flows"),
      mocks: join(root, "mocks"),
      /** v2: manual FixtureSets (`<scenario>.fixtures.json`). */
      fixtures: join(root, "fixtures"),
      /** v2: explicit aliases for renamed routes/states. */
      aliases: join(root, "aliases.yaml"),
    },
    /** Generated, never committed (legacy). */
    legacy: { runs: join(root, "runs"), reports: join(root, "reports"), aiUsage: join(root, "ai-usage.jsonl") },
    /** Generated, never committed (v2). */
    layoutFile: join(root, "layout.json"),
    cache: {
      root: cache,
      inventory: (commit: CommitSha, adapterId: string, adapterVersion: string) =>
        join(cache, "inventory", commitSegment(commit), `${safeSegment(adapterId, "adapter id")}@${safeSegment(adapterVersion, "adapter version")}.json`),
      build: (fingerprint: ContentHash) => join(cache, "builds", hashSegment(fingerprint)),
      unknowns: join(cache, "unknowns.jsonl"),
      resolution: (key: ContentHash) => join(cache, "resolutions", `${hashSegment(key)}.json`),
      worktrees: join(cache, "worktrees"),
    },
    snapshots: {
      root: snapshots,
      dir: (key: SnapshotKey) => join(snapshots, commitSegment(key.commit), hashSegment(key.scenarioHash), hashSegment(key.captureHash)),
      staging: (id: string) => join(snapshots, ".staging", safeSegment(id, "staging id")),
    },
    comparisons: {
      root: comparisons,
      dir: (id: string) => join(comparisons, safeSegment(id, "comparison id")),
    },
    metrics: { runs: join(root, "metrics", "runs.jsonl") },
  };
}

export type StorageLayout = ReturnType<typeof storageLayout>;

/** Lines for .chipchop/.gitignore (merged with the legacy ones by `init`). */
export const V2_GITIGNORE_LINES = ["cache/", "snapshots/", "comparisons/", "metrics/", "layout.json"] as const;

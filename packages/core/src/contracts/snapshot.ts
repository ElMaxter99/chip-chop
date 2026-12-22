import type { ArtifactRef, CommitSha, ContentHash, Diagnostic, IsoDateTime, UnknownId, ViewportSpec } from "./common.js";
import type { Coverage, ObservedState, ObservedTransition, ArtifactSink } from "./exploration.js";
import type { ProjectRevision } from "./revision.js";

/** Everything that can change pixels without the app changing. Part of the capture hash. */
export interface CaptureEnvironment {
  browser: { name: string; version: string };
  os: { platform: string; release?: string };
  viewports: ViewportSpec[];
  locale: string;
  timezone: string;
  fixedTime: IsoDateTime;
  seed: number;
  /** Hash of the effective capture config (determinism, ready, masks...). */
  configHash: ContentHash;
  buildRecipeHash: ContentHash;
}

/** Folder: .chipchop/snapshots/<commit>/<scenarioHash>/<captureHash>/ (storage.ts). */
export interface SnapshotKey {
  commit: CommitSha;
  scenarioHash: ContentHash;
  captureHash: ContentHash;
}

export type SnapshotStatus = "complete" | "partial" | "cancelled" | "failed";

/** manifest.json of a snapshot. Written last: a folder without it is not a snapshot. */
export interface RevisionSnapshot {
  schemaVersion: string;
  key: SnapshotKey;
  revision: ProjectRevision;
  /** inventory.json inside the snapshot folder. */
  inventory: ArtifactRef;
  scenario: { id: string; fixtureSetId: string; contractHash: ContentHash; fixtureHash: ContentHash };
  environment: CaptureEnvironment;
  status: SnapshotStatus;
  startedAt: IsoDateTime;
  finishedAt: IsoDateTime;
  states: ObservedState[];
  transitions: ObservedTransition[];
  coverage: Coverage;
  unknownIds: UnknownId[];
  artifacts: ArtifactRef[];
  /** Versions of every module that produced this snapshot. */
  versions: { contracts: string; chipchop: string; adapter: string; mockEngine?: string; explorer?: string };
  diagnostics: Diagnostic[];
}

export type PublishOutcome =
  | { published: true; path: string; replaced?: SnapshotStatus }
  /** A complete snapshot already exists for this key and the new one is not complete. */
  | { published: false; reason: "kept-existing-complete"; path: string };

export interface SnapshotWriter {
  readonly key: SnapshotKey;
  /** Files go to a staging folder until `publish`. */
  readonly artifacts: ArtifactSink;
  /**
   * Atomic: rename staging → final. Never replaces a complete snapshot with a non-complete one.
   * Rejects a manifest whose refs disagree with the files written, and a complete one that cites a file
   * (inventory or capture) not written through `artifacts`: a complete snapshot is reused for ever.
   */
  publish(manifest: RevisionSnapshot): Promise<PublishOutcome>;
  /** Drops the staging folder. Idempotent. */
  abort(): Promise<void>;
}

/** Port implemented by W5. */
export interface SnapshotStore {
  read(key: SnapshotKey): Promise<RevisionSnapshot | undefined>;
  list(filter?: { commit?: CommitSha }): Promise<SnapshotKey[]>;
  /** A complete snapshot for exactly this key, if any (reuse instead of recapturing). */
  findReusable(key: SnapshotKey): Promise<RevisionSnapshot | undefined>;
  begin(key: SnapshotKey): Promise<SnapshotWriter>;
  readArtifact(key: SnapshotKey, ref: ArtifactRef): Promise<Uint8Array>;
}

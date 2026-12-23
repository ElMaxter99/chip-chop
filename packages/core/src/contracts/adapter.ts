import type { CommitSha, Confidence, ContentHash, Diagnostic, FrameworkId, RelPath } from "./common.js";
import type { Evidence } from "./evidence.js";
import type { AppInventory } from "./inventory.js";
import type { BuildRecipe, ProjectRevision } from "./revision.js";
import type { Unknown } from "./unknowns.js";

/**
 * Read-only view of the files of one revision. W2 provides a git-backed tree (worktree or
 * `git show`); tests use contracts/testing `memoryTree`. Adapters never touch the filesystem
 * directly, so they work on any commit without a checkout.
 */
export interface SourceTree {
  readonly commit: CommitSha;
  list(): Promise<RelPath[]>;
  read(path: RelPath): Promise<string>;
  hash(path: RelPath): Promise<ContentHash>;
  /** Submodules of the commit. Their files are not listed: they are not in this repository. */
  submodules?(): Promise<{ path: RelPath; commit: CommitSha }[]>;
}

export interface AdapterDetection {
  framework: FrameworkId;
  /** Human name, e.g. "AngularJS 1.8 + ui-router". */
  name: string;
  confidence: Confidence;
  evidence: Evidence[];
}

export interface AnalyzeInput {
  revision: ProjectRevision;
  tree: SourceTree;
  /** Previous analysis of another commit, for incremental work. Ignored if the adapter version differs. */
  previous?: { inventory: AppInventory; fileHashes: Record<RelPath, ContentHash> };
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface AnalyzeOutput {
  inventory: AppInventory;
  unknowns: Unknown[];
  /** Hash of every file the analysis read: the invalidation key for the next commit. */
  fileHashes: Record<RelPath, ContentHash>;
  diagnostics: Diagnostic[];
  stats: {
    filesParsed: number;
    filesReused: number;
    /** Static analysis never calls AI. The type makes it a contract. */
    aiCalls: 0;
  };
}

/**
 * Port implemented by W1 (AngularJS) and W9 (Angular, React, generic).
 * Rules: deterministic (same tree → same output, byte for byte after canonical JSON),
 * never throws on unparsable files (emit a Diagnostic + Unknown), never invents facts.
 */
export interface FrameworkAdapter {
  readonly id: string;
  readonly version: string;
  readonly frameworks: FrameworkId[];
  /** null = this adapter does not apply. */
  detect(tree: SourceTree): Promise<AdapterDetection | null>;
  /** null = could not tell; W2 then asks the person (config.yaml), never AI by default. */
  detectRecipe(tree: SourceTree): Promise<BuildRecipe | null>;
  analyze(input: AnalyzeInput): Promise<AnalyzeOutput>;
}

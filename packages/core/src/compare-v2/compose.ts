import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ResolvedConfig } from "../catalog.js";
import { contentHash, storageLayout } from "../contracts/index.js";
import type { ComparisonOptions, ComparisonReport, ReportFormat, SnapshotKey, SnapshotStore } from "../contracts/index.js";
import { swapDir, withLock, writeDurable } from "../snapshots/fs.js";
import { DiskSnapshotStore, artifactReader, ensureV2Layout } from "../snapshots/index.js";
import { expandAliases, loadAliases } from "./aliases.js";
import { RevisionComparator, comparisonId, type ComparatorDeps } from "./comparator.js";
import { ComparisonRenderer } from "./renderer.js";

export interface CompareSnapshotsInput extends ComparatorDeps {
  projectDir: string;
  base: SnapshotKey;
  head: SnapshotKey;
  /** Default: the snapshots on disk of `projectDir`. */
  store?: SnapshotStore;
  /** `report.json` is always written. */
  formats?: ReportFormat[];
  thresholds?: Pick<ComparisonOptions, "pixelThreshold" | "maxDiffPixelRatio" | "ignoreAntialiasing">;
}

export interface CompareSnapshotsResult {
  report: ComparisonReport;
  dir: string;
  files: Partial<Record<ReportFormat, string>>;
}

/** The `compare` section of config.yaml, which the legacy comparator also follows. */
export function thresholdsOf(config: Pick<ResolvedConfig, "compare"> | undefined): Pick<CompareSnapshotsInput, "thresholds"> {
  if (!config) return {};
  const { pixelThreshold, maxDiffPixelRatio, ignoreAntialiasing } = config.compare;
  return { thresholds: { pixelThreshold, maxDiffPixelRatio, ignoreAntialiasing } };
}

/**
 * Compares two published snapshots and publishes the report in `.chipchop/comparisons/<id>/`,
 * all at once: an interrupted comparison leaves the previous report untouched.
 */
export async function compareSnapshots(input: CompareSnapshotsInput): Promise<CompareSnapshotsResult> {
  const store = input.store ?? new DiskSnapshotStore(input.projectDir);
  const load = async (key: SnapshotKey, side: string) => {
    const snapshot = await store.read(key);
    if (!snapshot) throw new Error(`no snapshot for ${side} ${key.commit}: capture it first`);
    return snapshot;
  };
  const [base, head] = [await load(input.base, "base"), await load(input.head, "head")];
  const aliases = expandAliases(await loadAliases(input.projectDir), base, head);
  const { comparisons } = storageLayout(input.projectDir);
  const dir = comparisons.dir(comparisonId(base, head));
  const token = randomUUID();
  const staging = comparisons.dir(`.staging-${token}`);
  const readArtifact = artifactReader(store);
  const formats = [...new Set<ReportFormat>(["json", ...(input.formats ?? ["html", "markdown"])])];

  await ensureV2Layout(input.projectDir);
  await mkdir(staging, { recursive: true });
  try {
    const report = await new RevisionComparator(input).compare(base, head, {
      ...input.thresholds, aliases, readArtifact,
      writeArtifact: (path, data) => writeDurable(join(staging, ...path.split("/")), data),
    });
    const renderer = new ComparisonRenderer({ base, head, readArtifact });
    const files: CompareSnapshotsResult["files"] = {};
    for (const format of formats) {
      const path = await renderer.render(report, format, staging);
      files[format] = join(dir, path.slice(staging.length));
    }
    await withLock(comparisons.dir(`.lock-${contentHash(report.id).slice(7, 23)}`), () => swapDir(staging, dir, comparisons.dir(`.old-${token}`)));
    return { report, dir, files };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

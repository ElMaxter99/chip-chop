import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  assertContract, canonicalJson, captureHash, contentHash, scenarioHash, storageLayout, validateContract, validateRef,
} from "../contracts/index.js";
import type {
  ArtifactPath, ArtifactRef, CommitSha, PublishOutcome, RevisionSnapshot, SnapshotKey, SnapshotStore, SnapshotWriter, StorageLayout,
} from "../contracts/index.js";
import { readIfExists, swapDir, withLock, writeDurable } from "./fs.js";
import { ensureV2Layout } from "./layout.js";

const MANIFEST = "manifest.json";
/** Staging folders older than this belong to runs that died without `abort`. */
const STALE_STAGING_MS = 24 * 60 * 60_000;

const sameKey = (a: SnapshotKey, b: SnapshotKey): boolean => canonicalJson(a) === canonicalJson(b);

function checkedPath(path: ArtifactPath): string[] {
  if (validateRef("urn:chip-chop:contract:v1:common#/$defs/relPath", path).length) throw new Error(`unsafe artifact path: ${path}`);
  if (path.toLowerCase() === MANIFEST) throw new Error(`${MANIFEST} is written by publish()`);
  return path.split("/");
}

async function folders(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** The manifest of a folder, or undefined if it is missing, damaged or from another contract version. */
async function readableManifest(dir: string): Promise<RevisionSnapshot | undefined> {
  const data = await readIfExists(join(dir, MANIFEST));
  if (!data) return undefined;
  try {
    const parsed = JSON.parse(data.toString("utf8")) as RevisionSnapshot;
    return validateContract("snapshot", parsed).length ? undefined : parsed;
  } catch {
    return undefined;
  }
}

/** A manifest filed under the wrong key would be reused for a capture it does not describe. */
function assertKeyMatchesContent(manifest: RevisionSnapshot): void {
  const { key, revision, scenario, environment } = manifest;
  if (revision.commit !== key.commit) throw new Error("manifest revision.commit does not match its key");
  if (captureHash(environment) !== key.captureHash) throw new Error("manifest environment does not match its captureHash");
  const expected = scenarioHash({ scenario: { id: scenario.id, title: "" }, contractHash: scenario.contractHash, fixtureHash: scenario.fixtureHash });
  if (expected !== key.scenarioHash) throw new Error("manifest scenario does not match its scenarioHash");
}

/** Adds everything written through the sink; rejects refs to files nobody wrote. */
function completeArtifacts(listed: ArtifactRef[], written: Map<string, ArtifactRef>): ArtifactRef[] {
  for (const ref of listed) {
    const actual = written.get(ref.path);
    if (!actual) throw new Error(`manifest lists an artifact that was not written: ${ref.path}`);
    if (actual.hash !== ref.hash || actual.bytes !== ref.bytes) throw new Error(`manifest and file disagree: ${ref.path}`);
  }
  return [...written.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Files the manifest cites (inventory and captures) that are not among its artifacts. */
function missingReferences({ inventory, states, artifacts }: RevisionSnapshot): string[] {
  const listed = new Set(artifacts.map((a) => a.path));
  const captures = states.flatMap((s) => s.captures.flatMap(({ viewport: _, ...files }) => Object.values(files)));
  return [...new Set([inventory.path, ...captures])].filter((path) => !listed.has(path));
}

/**
 * A complete snapshot is reused for ever, so everything it cites must exist. The others may stop
 * before writing a file; the comparison reports it as missing evidence.
 */
function assertReferences(manifest: RevisionSnapshot): void {
  const { inventory, artifacts } = manifest;
  const written = artifacts.find((a) => a.path === inventory.path);
  if (written && (written.hash !== inventory.hash || written.bytes !== inventory.bytes)) throw new Error(`manifest and file disagree: ${inventory.path}`);
  const missing = manifest.status === "complete" ? missingReferences(manifest) : [];
  if (missing.length) throw new Error(`a complete snapshot cites files that were not written: ${missing.slice(0, 5).join(", ")}`);
}

/** Snapshots on disk under `.chipchop/snapshots/<commit>/<scenario>/<capture>/`. */
export class DiskSnapshotStore implements SnapshotStore {
  private readonly layout: StorageLayout;

  constructor(private readonly projectDir: string) {
    this.layout = storageLayout(projectDir);
  }

  /** Throws if there is a manifest but it cannot be trusted; undefined if there is no snapshot. */
  async read(key: SnapshotKey): Promise<RevisionSnapshot | undefined> {
    const data = await readIfExists(join(this.layout.snapshots.dir(key), MANIFEST));
    if (!data) return undefined;
    const manifest = assertContract("snapshot", JSON.parse(data.toString("utf8")));
    return sameKey(manifest.key, key) ? manifest : undefined;
  }

  async list(filter: { commit?: CommitSha } = {}): Promise<SnapshotKey[]> {
    const { root, dir } = this.layout.snapshots;
    const keys: SnapshotKey[] = [];
    for (const commit of await folders(root)) {
      if (filter.commit && filter.commit !== commit) continue;
      for (const scenario of await folders(join(root, commit))) {
        for (const capture of await folders(join(root, commit, scenario))) {
          const path = join(root, commit, scenario, capture);
          const manifest = await readableManifest(path);
          if (manifest && dir(manifest.key) === path) keys.push(manifest.key);
        }
      }
    }
    return keys;
  }

  /** Damaged snapshots are not reusable: the caller recaptures and `publish` replaces them. */
  async findReusable(key: SnapshotKey): Promise<RevisionSnapshot | undefined> {
    const manifest = await readableManifest(this.layout.snapshots.dir(key));
    if (!manifest || manifest.status !== "complete" || !sameKey(manifest.key, key)) return undefined;
    return (await this.isIntact(manifest)) ? manifest : undefined;
  }

  async readArtifact(key: SnapshotKey, ref: ArtifactRef): Promise<Uint8Array> {
    const data = await readIfExists(join(this.layout.snapshots.dir(key), ...checkedPath(ref.path)));
    if (!data) throw new Error(`artifact not found: ${ref.path}`);
    if (contentHash(data) !== ref.hash) throw new Error(`artifact is damaged: ${ref.path}`);
    return data;
  }

  async begin(key: SnapshotKey): Promise<SnapshotWriter> {
    const final = this.layout.snapshots.dir(key);
    await ensureV2Layout(this.projectDir);
    await this.dropStaleStaging();
    const id = randomUUID();
    const staging = this.layout.snapshots.staging(id);
    await mkdir(staging, { recursive: true });
    const written = new Map<string, ArtifactRef>();
    let open = true;
    const assertOpen = (): void => { if (!open) throw new Error("writer already closed"); };

    return {
      key,
      artifacts: {
        put: async (path, data, mediaType) => {
          assertOpen();
          const target = join(staging, ...checkedPath(path));
          const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
          await writeDurable(target, bytes);
          const ref: ArtifactRef = { path, hash: contentHash(bytes), bytes: bytes.byteLength, mediaType };
          written.set(path, ref);
          return ref;
        },
      },
      publish: async (input): Promise<PublishOutcome> => {
        assertOpen();
        if (!sameKey(input.key, key)) throw new Error("manifest key does not match the writer key");
        const manifest = assertContract("snapshot", { ...input, artifacts: completeArtifacts(input.artifacts, written) });
        assertKeyMatchesContent(manifest);
        assertReferences(manifest);
        open = false;
        try {
          await writeDurable(join(staging, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
          // Deciding and moving go together: two runs of the same key must not undo each other.
          const lock = this.layout.snapshots.staging(`lock-${contentHash(key).slice(7, 23)}`);
          return await withLock(lock, async (): Promise<PublishOutcome> => {
            const previous = await readableManifest(final);
            if (previous && !sameKey(previous.key, key)) throw new Error(`another snapshot already uses ${final}`);
            // A damaged "complete" snapshot is worth nothing, so it does not block a new one.
            if (manifest.status !== "complete" && previous?.status === "complete" && (await this.isIntact(previous))) {
              return { published: false, reason: "kept-existing-complete", path: final };
            }
            await swapDir(staging, final, this.layout.snapshots.staging(`${id}-old`));
            return { published: true, path: final, ...(previous ? { replaced: previous.status } : {}) };
          });
        } finally {
          await rm(staging, { recursive: true, force: true });
        }
      },
      abort: async () => {
        open = false;
        await rm(staging, { recursive: true, force: true });
      },
    };
  }

  /** Every file it lists or cites is there and unchanged. */
  private async isIntact(manifest: RevisionSnapshot): Promise<boolean> {
    if (missingReferences(manifest).length) return false;
    const dir = this.layout.snapshots.dir(manifest.key);
    for (const ref of manifest.artifacts) {
      const data = await readIfExists(join(dir, ...checkedPath(ref.path)));
      if (!data || contentHash(data) !== ref.hash) return false;
    }
    return true;
  }

  private async dropStaleStaging(): Promise<void> {
    const root = join(this.layout.snapshots.root, ".staging");
    for (const name of await folders(root)) {
      const dir = join(root, name);
      const info = await stat(dir).catch(() => undefined);
      // ctime too: a folder just set aside by swapDir keeps the old mtime of its snapshot.
      if (info && Date.now() - Math.max(info.mtimeMs, info.ctimeMs) > STALE_STAGING_MS) await rm(dir, { recursive: true, force: true });
    }
  }
}

/** `ComparisonOptions.readArtifact` over a store: only files listed in the manifest, hash checked. */
export function artifactReader(store: SnapshotStore): (snapshot: RevisionSnapshot, path: ArtifactPath) => Promise<Uint8Array> {
  return async (snapshot, path) => {
    const ref = snapshot.artifacts.find((a) => a.path === path) ?? (snapshot.inventory.path === path ? snapshot.inventory : undefined);
    if (!ref) throw new Error(`artifact not listed in the manifest: ${path}`);
    return store.readArtifact(snapshot.key, ref);
  };
}

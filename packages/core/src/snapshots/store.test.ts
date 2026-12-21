import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { contentHash, storageLayout } from "../contracts/index.js";
import type { RevisionSnapshot, SnapshotStatus, SnapshotWriter } from "../contracts/index.js";
import { snapshotStoreConformance } from "../contracts/testing/conformance.js";
import { BASE_COMMIT, HEAD_COMMIT, STATES, sampleInventory, sampleSnapshot } from "../contracts/testing/fixtures.js";
import { DiskSnapshotStore, artifactReader, ensureV2Layout } from "./index.js";

const root = mkdtempSync(join(tmpdir(), "chip-chop-store-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const project = (): string => { const dir = join(root, `p${++n}`); mkdirSync(dir); return dir; };

/** The shared fixture cites files it does not carry: write them, as the explorer does. */
async function writeCited(w: SnapshotWriter, manifest: RevisionSnapshot): Promise<RevisionSnapshot> {
  const inventory = await w.artifacts.put("inventory.json", JSON.stringify(sampleInventory(manifest.key.commit)), "application/json");
  for (const { viewport: _, ...files } of manifest.states.flatMap((s) => s.captures)) {
    for (const path of Object.values(files)) if (path !== CONFORMANCE_PNG) await w.artifacts.put(path, path, "text/plain");
  }
  return { ...manifest, inventory };
}

/** Written by the suite itself in its first test; the others need it too. */
const CONFORMANCE_PNG = `states/${STATES.login}/desktop.png`;

snapshotStoreConformance(() => {
  const store = new DiskSnapshotStore(project());
  const begin = store.begin.bind(store);
  store.begin = async (key) => {
    const w = await begin(key);
    let hasPng = false;
    const put: SnapshotWriter["artifacts"]["put"] = (path, data, type) => { hasPng ||= path === CONFORMANCE_PNG; return w.artifacts.put(path, data, type); };
    return {
      ...w, artifacts: { put },
      publish: async (manifest) => {
        const next = await writeCited(w, manifest);
        if (!hasPng) await put(CONFORMANCE_PNG, "png", "image/png");
        return w.publish(next);
      },
    };
  };
  return store;
});

const PNG_PATH = "states/st_0123456789abcdef/desktop.png";
async function publish(store: DiskSnapshotStore, data: string, status: SnapshotStatus = "complete") {
  const manifest = { ...sampleSnapshot(BASE_COMMIT), states: [], status };
  const w = await store.begin(manifest.key);
  await w.artifacts.put(PNG_PATH, data, "image/png");
  return w.publish(await writeCited(w, manifest));
}
const stagingOf = (dir: string): string[] => readdirSync(join(storageLayout(dir).snapshots.root, ".staging"));

test("publish writes the manifest in the layout folder, lists the files and leaves no staging", async () => {
  const dir = project();
  const store = new DiskSnapshotStore(dir);
  const { key } = sampleSnapshot(BASE_COMMIT);
  const outcome = await publish(store, "one");
  assert.deepEqual(outcome, { published: true, path: storageLayout(dir).snapshots.dir(key) });
  assert.ok(existsSync(join(outcome.path, "manifest.json")));
  const manifest = (await store.read(key))!;
  assert.deepEqual(manifest.artifacts.map((a) => a.path), ["inventory.json", PNG_PATH], "files written through the sink are listed");
  assert.equal(Buffer.from(await artifactReader(store)(manifest, PNG_PATH)).toString(), "one");
  assert.deepEqual(stagingOf(dir), []);
});

test("generated folders are ignored by git without touching the user's lines", async () => {
  const dir = project();
  mkdirSync(join(dir, ".chipchop"));
  writeFileSync(join(dir, ".chipchop", ".gitignore"), "runs/\nmine");
  await publish(new DiskSnapshotStore(dir), "one");
  await publish(new DiskSnapshotStore(dir), "two");
  assert.equal(readFileSync(join(dir, ".chipchop", ".gitignore"), "utf8"), "runs/\nmine\ncache/\nsnapshots/\ncomparisons/\nmetrics/\nlayout.json\n");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, ".chipchop", "layout.json"), "utf8")), { storageLayoutVersion: 1 });
});

test("a store from a newer layout is refused, not overwritten", async () => {
  const dir = project();
  mkdirSync(join(dir, ".chipchop"));
  writeFileSync(join(dir, ".chipchop", "layout.json"), '{"storageLayoutVersion":2}');
  await assert.rejects(new DiskSnapshotStore(dir).begin(sampleSnapshot(BASE_COMMIT).key), /storage layout 2/);
});

test("a kept complete snapshot keeps its own files; a partial one is replaced", async () => {
  const dir = project();
  const store = new DiskSnapshotStore(dir);
  const { key } = sampleSnapshot(BASE_COMMIT);
  await publish(store, "draft", "partial");
  assert.deepEqual(await publish(store, "good"), { published: true, path: storageLayout(dir).snapshots.dir(key), replaced: "partial" });
  assert.equal((await publish(store, "broken", "failed")).published, false);
  const manifest = (await store.read(key))!;
  assert.equal(Buffer.from(await artifactReader(store)(manifest, PNG_PATH)).toString(), "good");
  assert.deepEqual(stagingOf(dir), []);
});

test("a damaged snapshot is not reused and can be replaced even by a partial one", async () => {
  const dir = project();
  const store = new DiskSnapshotStore(dir);
  const { key } = sampleSnapshot(BASE_COMMIT);
  const { path } = await publish(store, "good");
  writeFileSync(join(path, PNG_PATH), "tampered");
  assert.equal(await store.findReusable(key), undefined);
  const manifest = (await store.read(key))!;
  await assert.rejects(artifactReader(store)(manifest, PNG_PATH), /damaged/);
  assert.equal((await publish(store, "again", "partial")).published, true);

  writeFileSync(join(path, "manifest.json"), "{ cut");
  assert.equal(await store.findReusable(key), undefined);
  await assert.rejects(store.read(key));
  assert.deepEqual(await store.list(), []);
  assert.equal((await publish(store, "third")).published, true);
});

test("a folder without a manifest is not a snapshot", async () => {
  const dir = project();
  const store = new DiskSnapshotStore(dir);
  const { key } = sampleSnapshot(BASE_COMMIT);
  mkdirSync(join(storageLayout(dir).snapshots.dir(key), "states"), { recursive: true });
  assert.equal(await store.read(key), undefined);
  assert.deepEqual(await store.list(), []);
  assert.equal((await publish(store, "good")).published, true);
});

test("a manifest that does not describe its key or its files is rejected and nothing is published", async () => {
  const store = new DiskSnapshotStore(project());
  const manifest = sampleSnapshot(BASE_COMMIT);
  const w = await store.begin(manifest.key);
  await assert.rejects(w.publish(sampleSnapshot(HEAD_COMMIT)), /writer key/);
  await assert.rejects(w.publish({ ...manifest, environment: { ...manifest.environment, locale: "en-US" } }), /captureHash/);
  await assert.rejects(w.publish({ ...manifest, scenario: { ...manifest.scenario, id: "other" } }), /scenarioHash/);
  await assert.rejects(w.publish({ ...manifest, artifacts: [{ ...manifest.inventory, path: "missing.png" }] }), /not written/);
  await w.abort();
  await w.abort();
  await assert.rejects(w.publish(manifest), /closed/);
  await assert.rejects(w.artifacts.put("late.png", "x", "image/png"), /closed/);
  assert.deepEqual(await store.list(), []);
});

test("a complete snapshot that cites files nobody wrote is not published", async () => {
  const dir = project();
  const store = new DiskSnapshotStore(dir);
  const sample = sampleSnapshot(BASE_COMMIT);
  const w = await store.begin(sample.key);
  await assert.rejects(w.publish({ ...sample, states: [] }), /not written: inventory\.json/);
  const inventory = await w.artifacts.put("inventory.json", "{}", "application/json");
  await assert.rejects(w.publish({ ...sample, states: [] }), /disagree: inventory\.json/);
  await assert.rejects(w.publish({ ...sample, inventory }), new RegExp(`not written: states/${STATES.login}/desktop\\.png`));
  assert.deepEqual(await store.list(), []);
  // The work is not lost: the same writer can publish it as partial, which is never reused.
  assert.equal((await w.publish({ ...sample, inventory, status: "partial" })).published, true);
  assert.equal(await store.findReusable(sample.key), undefined);
});

test("a stored complete snapshot that cites missing files is not reused nor kept", async () => {
  const dir = project();
  const store = new DiskSnapshotStore(dir);
  const { key, states } = sampleSnapshot(BASE_COMMIT);
  const { path } = await publish(store, "good");
  const file = join(path, "manifest.json");
  writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as RevisionSnapshot), states }));
  assert.equal((await store.read(key))?.status, "complete");
  assert.equal(await store.findReusable(key), undefined);
  assert.equal((await publish(store, "new", "partial")).published, true);
});

test("artifacts cannot leave the snapshot folder or replace the manifest", async () => {
  const store = new DiskSnapshotStore(project());
  const { key, inventory } = sampleSnapshot(BASE_COMMIT);
  const w = await store.begin(key);
  for (const path of ["../out.png", "/etc/out", "a/../../out", "a\\..\\out", "manifest.json", "Manifest.JSON"]) {
    await assert.rejects(w.artifacts.put(path, "x", "image/png"), path);
  }
  await w.abort();
  await assert.rejects(store.readArtifact(key, { ...inventory, path: "../../secret" }), /unsafe/);
});

test("concurrent runs of the same key end in one whole snapshot", async () => {
  const dir = project();
  const values = Array.from({ length: 6 }, (_, i) => `run-${i}`);
  const outcomes = await Promise.all(values.map((v, i) => publish(new DiskSnapshotStore(dir), v, i % 2 ? "partial" : "complete")));
  assert.ok(outcomes.some((o) => o.published));
  const store = new DiskSnapshotStore(dir);
  const manifest = (await store.findReusable(sampleSnapshot(BASE_COMMIT).key))!;
  assert.equal(manifest.status, "complete");
  assert.ok(values.includes(Buffer.from(await artifactReader(store)(manifest, PNG_PATH)).toString()));
  assert.deepEqual(stagingOf(dir), []);
});

test("partial runs racing with a complete one never leave it out", async () => {
  for (let round = 0; round < 15; round++) {
    const dir = project();
    const statuses: SnapshotStatus[] = ["partial", "partial", "complete", "partial", "cancelled", "failed"];
    const outcomes = await Promise.all(statuses.map((status, i) => publish(new DiskSnapshotStore(dir), `run-${i}`, status)));
    const manifest = await new DiskSnapshotStore(dir).findReusable(sampleSnapshot(BASE_COMMIT).key);
    assert.equal(outcomes[2]!.published, true);
    assert.equal(manifest?.status, "complete", `round ${round}`);
  }
});

test("a lock left by a dead process does not block publishing", async () => {
  const dir = project();
  const store = new DiskSnapshotStore(dir);
  const manifest = sampleSnapshot(BASE_COMMIT);
  const w = await store.begin(manifest.key);
  const lock = join(storageLayout(dir).snapshots.root, ".staging", `lock-${contentHash(manifest.key).slice(7, 23)}`);
  mkdirSync(lock);
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  assert.equal((await w.publish(await writeCited(w, { ...manifest, states: [] }))).published, true);
  assert.deepEqual(stagingOf(dir), []);
});

test("staging of a run in progress survives another begin", async () => {
  const dir = project();
  const store = new DiskSnapshotStore(dir);
  const running = await store.begin(sampleSnapshot(BASE_COMMIT).key);
  const [name] = stagingOf(dir);
  const old = new Date(Date.now() - 48 * 60 * 60_000);
  utimesSync(join(storageLayout(dir).snapshots.root, ".staging", name!), old, old);
  const other = await store.begin(sampleSnapshot(HEAD_COMMIT).key);
  assert.ok(stagingOf(dir).includes(name!), "a recent ctime protects it");
  await Promise.all([running.abort(), other.abort()]);
  assert.deepEqual(stagingOf(dir), []);
});

test("runs that prepare a new project at the same time do not trip over each other", async () => {
  for (let round = 0; round < 40; round++) {
    const dir = project();
    // Staggered, so that some read while others write.
    await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      for (let turn = 0; turn < i; turn++) await new Promise(setImmediate);
      await ensureV2Layout(dir);
    }));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".chipchop", "layout.json"), "utf8")), { storageLayoutVersion: 1 });
    assert.equal(readFileSync(join(dir, ".chipchop", ".gitignore"), "utf8"), "cache/\nsnapshots/\ncomparisons/\nmetrics/\nlayout.json\n");
    assert.deepEqual(readdirSync(join(dir, ".chipchop")).sort(), [".gitignore", "layout.json"], "no temporary files are left");
  }
});

test("a layout file cut by an interrupted run is written again", async () => {
  const dir = project();
  const file = join(dir, ".chipchop", "layout.json");
  mkdirSync(join(dir, ".chipchop"));
  for (const cut of ["", '{"storageLay']) {
    writeFileSync(file, cut);
    await ensureV2Layout(dir);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { storageLayoutVersion: 1 });
  }
});

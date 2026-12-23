import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { PNG } from "pngjs";
import { assertContract, storageLayout } from "../contracts/index.js";
import type { RevisionSnapshot } from "../contracts/index.js";
import { BASE_COMMIT, HEAD_COMMIT, STATES, sampleInventory, sampleSnapshot } from "../contracts/testing/fixtures.js";
import { DiskSnapshotStore } from "../snapshots/index.js";
import { resolveConfig } from "../catalog.js";
import type { Config } from "../types.js";
import { ComparisonRenderer, compareSnapshots, thresholdsOf } from "./index.js";

const root = mkdtempSync(join(tmpdir(), "chip-chop-compare-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const project = (): string => { const dir = join(root, `p${++n}`); mkdirSync(dir); return dir; };
const CONFIG: Config = { app: "test", framework: "angularjs", serve: { staticDir: ".", url: "http://localhost:{port}" } };
const HOSTILE = `<img src=x onerror=alert(1)> | @someone`;

function png(color: number): Buffer {
  const image = new PNG({ width: 40, height: 30 });
  for (let i = 0; i < image.data.length; i += 4) image.data.writeUInt32BE(i < 800 ? 0x222222ff : color, i);
  return PNG.sync.write(image);
}

/** What the pipeline does with one revision: reuse the snapshot or capture it. */
async function capture(dir: string, commit: string, edit: (s: RevisionSnapshot) => void = () => {}): Promise<{ reused: boolean; key: RevisionSnapshot["key"] }> {
  const store = new DiskSnapshotStore(dir);
  const manifest = sampleSnapshot(commit);
  if (await store.findReusable(manifest.key)) return { reused: true, key: manifest.key };
  edit(manifest);
  const w = await store.begin(manifest.key);
  manifest.inventory = await w.artifacts.put("inventory.json", JSON.stringify(sampleInventory(commit)), "application/json");
  for (const s of manifest.states) {
    for (const c of s.captures) {
      const restyled = commit === HEAD_COMMIT && s.id === STATES.contacts;
      await w.artifacts.put(c.png!, png(restyled ? 0x3366ffff : 0xffffffff), "image/png");
      await w.artifacts.put(c.aria!, s.id === STATES.contact && commit === HEAD_COMMIT ? `- main\n- text: ${HOSTILE}\n` : "- main\n", "text/yaml");
    }
  }
  await w.publish(manifest);
  return { reused: false, key: manifest.key };
}

test("two revisions on disk give a self-contained report; repeating it recaptures nothing", async () => {
  const dir = project();
  const [base, head] = [await capture(dir, BASE_COMMIT), await capture(dir, HEAD_COMMIT)];
  const { report, dir: out, files } = await compareSnapshots({ projectDir: dir, base: base.key, head: head.key });

  assert.equal(out, storageLayout(dir).comparisons.dir(report.id));
  assert.deepEqual(assertContract("comparison", JSON.parse(readFileSync(files.json!, "utf8"))), report);
  assert.deepEqual([report.summary.visualOnly, report.summary.structural, report.summary.identical, report.summary.added], [1, 1, 2, 1]);
  const html = readFileSync(files.html!, "utf8");
  const images = [...html.matchAll(/<img[^>]* src="([^"]+)"/g)].map((m) => m[1]!);
  assert.equal(images.length, 10, "4 pairs, the new screen and one diff");
  for (const image of images) assert.ok(existsSync(join(out, image)), image);
  assert.ok(html.includes("/contacts/c-001") && html.includes("Evidencias"));
  assert.ok(readFileSync(files.markdown!, "utf8").includes("Solo cambio visual"));
  assert.ok(!existsSync(storageLayout(dir).legacy.reports), "legacy reports are not touched");

  assert.equal((await capture(dir, BASE_COMMIT)).reused, true);
  const again = await compareSnapshots({ projectDir: dir, base: base.key, head: head.key, formats: [] });
  assert.equal(again.report.id, report.id);
  assert.deepEqual(readdirSync(storageLayout(dir).comparisons.root), [report.id]);
  assert.ok(!existsSync(join(out, "report.html")), "the folder holds only the last comparison");
});

test("the thresholds of config.yaml decide which pixel differences count", async () => {
  const dir = project();
  const [base, head] = [await capture(dir, BASE_COMMIT), await capture(dir, HEAD_COMMIT)];
  const compare = async (compareConfig: Config["compare"]) => {
    const { report } = await compareSnapshots({ projectDir: dir, base: base.key, head: head.key, formats: [], ...thresholdsOf(resolveConfig({ ...CONFIG, ...(compareConfig ? { compare: compareConfig } : {}) })) });
    return report.summary.visualOnly;
  };
  assert.equal(await compare(undefined), 1);
  assert.equal(await compare({ maxDiffPixelRatio: 1 }), 0);
  assert.equal(await compare({ pixelThreshold: 1 }), 0);
  assert.deepEqual(thresholdsOf(undefined), {}, "without config.yaml the comparator keeps its defaults");
});

test("text from the app is inert in HTML and Markdown", async () => {
  const dir = project();
  const base = await capture(dir, BASE_COMMIT);
  const head = await capture(dir, HEAD_COMMIT, (s) => {
    s.states.find((x) => x.id === STATES.settings)!.route = `/${HOSTILE}`;
    s.revision.ref = HOSTILE;
  });
  const { files } = await compareSnapshots({ projectDir: dir, base: base.key, head: head.key });
  const html = readFileSync(files.html!, "utf8");
  assert.ok(!html.includes("<img src=x"));
  assert.ok(html.includes("&lt;img src=x"));
  const markdown = readFileSync(files.markdown!, "utf8").split("```mermaid")[0]!;
  assert.doesNotMatch(markdown, /(?<!\\)<img/);
  assert.ok(!markdown.includes("@someone"));
});

test("a partial capture gives a report with a warning", async () => {
  const dir = project();
  const base = await capture(dir, BASE_COMMIT);
  const head = await capture(dir, HEAD_COMMIT, (s) => { s.status = "partial"; });
  const { report, files } = await compareSnapshots({ projectDir: dir, base: base.key, head: head.key });
  assert.equal(report.status, "partial");
  for (const file of [files.html!, files.markdown!]) assert.match(readFileSync(file, "utf8"), /Informe parcial/);
});

test("a comparison that fails leaves the previous report and no leftovers", async () => {
  const dir = project();
  const [base, head] = [await capture(dir, BASE_COMMIT), await capture(dir, HEAD_COMMIT)];
  const input = { projectDir: dir, base: base.key, head: head.key };
  const { report, files } = await compareSnapshots(input);
  await assert.rejects(compareSnapshots({ ...input, now: () => { throw new Error("interrupted"); } }), /interrupted/);
  assert.ok(existsSync(files.html!));
  assert.deepEqual(readdirSync(storageLayout(dir).comparisons.root), [report.id]);
  writeFileSync(storageLayout(dir).committed.aliases, "version: 9");
  await assert.rejects(compareSnapshots(input), /aliases\.yaml/);
  await assert.rejects(compareSnapshots({ ...input, base: { ...base.key, commit: "c".repeat(40) } }), /capture it first/);
});

test("the renderer works from the report alone", async () => {
  const dir = project();
  const [base, head] = [await capture(dir, BASE_COMMIT), await capture(dir, HEAD_COMMIT)];
  const { report } = await compareSnapshots({ projectDir: dir, base: base.key, head: head.key });
  const renderer = new ComparisonRenderer();
  for (const format of renderer.formats) {
    const path = await renderer.render(report, format, join(dir, "out"));
    assert.ok(readFileSync(path, "utf8").replaceAll("\\_", "_").includes(STATES.contacts));
  }
});

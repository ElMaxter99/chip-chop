// Reproducible benchmark of the reorientation (W8). Writes RunMetrics (contracts v1), one run per line of a JSON array.
// It never calls an AI. See docs/reorientation/BASELINE.md.
//
//   npm run build && npm install --prefix examples/angularjs-demo
//   node scripts/reorientation-benchmark.mjs fixture      [--repeat 5] [--out file.json]
//   node scripts/reorientation-benchmark.mjs pipeline     [--repeat 5] [--out file.json]
//   node scripts/reorientation-benchmark.mjs legacy-demo  [--repeat 5] [--out file.json]
//   node scripts/reorientation-benchmark.mjs project --app <dir> --base <ref> --head <ref> [--install] [--repeat 3] [--label name] [--out file.json]
//   node scripts/reorientation-benchmark.mjs ai-usage --app <dir> [--label name] [--out file.json]
//   node scripts/reorientation-benchmark.mjs summary <file.json>
//   node scripts/reorientation-benchmark.mjs diff <before.json> <after.json>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

const core = (p) => new URL(`../packages/core/dist/${p}`, import.meta.url).href;
const bench = await import(core("qa/benchmark.js"));
const { assertContract } = await import(core("contracts/index.js"));
const { version: chipchop } = JSON.parse(readFileSync(new URL("../packages/core/package.json", import.meta.url), "utf8"));

const { values: opt, positionals: [mode, ...files] } = parseArgs({
  allowPositionals: true,
  options: { repeat: { type: "string" }, out: { type: "string" }, app: { type: "string" }, base: { type: "string" }, head: { type: "string" }, label: { type: "string" }, install: { type: "boolean" } },
});
const fail = (message) => { console.error(message); process.exit(2); };
const repeat = Number(opt.repeat ?? (mode === "project" ? 3 : 5));
if (!Number.isInteger(repeat) || repeat < 1) fail("--repeat must be a positive integer");
const load = (file) => JSON.parse(readFileSync(resolve(file ?? fail("missing file")), "utf8")).map((m) => assertContract("runMetrics", m));
// A private project is only identified by the label its owner chooses.
const label = opt.label ?? "private project";

const ms = (s) => (s ? `${s.median} (${s.min}–${s.max}, n=${s.n})` : "not measured");
const total = (t) => (t.value === undefined ? "not reported or not measured" : `${t.value}${t.missing ? ` (missing in ${t.missing} runs)` : ""}`);
function print(runs) {
  for (const g of bench.summarize(runs)) {
    console.log(`\n${g.project} · ${g.engine} · ${g.command} · ${g.runs} runs · ${JSON.stringify(g.outcomes)}`);
    for (const [phase, s] of Object.entries(g.phases)) console.log(`  ${phase.padEnd(10)} ms ${ms(s)}`);
    console.log(`  ${"total".padEnd(10)} ms ${ms(g.total)}`);
    for (const [key, t] of Object.entries(g.ai)) console.log(`  AI ${key}: ${total(t)}`);
  }
}

let runs;
if (mode === "fixture") runs = await bench.benchmarkFixture({ repeat, chipchop });
else if (mode === "pipeline") runs = await bench.benchmarkPipeline({ repeat, chipchop });
else if (mode === "legacy-demo") runs = await bench.benchmarkLegacyDemo({ repeat, chipchop });
else if (mode === "project") {
  if (!opt.app || !opt.base || !opt.head) fail("project needs --app, --base and --head");
  runs = [];
  for (let i = 0; i < repeat; i++) {
    runs.push(await bench.measureLegacyCompare({ appDir: resolve(opt.app), base: opt.base, head: opt.head, mode: "flow-audit", install: !!opt.install, chipchop, label, anonymous: true, log: (l) => console.error(l) }));
  }
} else if (mode === "ai-usage") {
  if (!opt.app) fail("ai-usage needs --app");
  runs = bench.legacyAiMetrics(resolve(opt.app), { chipchop, label });
  if (!runs.length) console.log("No AI usage recorded in this project: nothing to report.");
} else if (mode === "summary") print(load(files[0]));
else if (mode === "diff") {
  const { deltas, refused } = bench.compareBenchmarks(load(files[0]), load(files[1]));
  for (const d of deltas) console.log(`${d.project} · ${d.command}: median ${d.before.median} → ${d.after.median} ms (${(d.medianChange * 100).toFixed(1)} %)`);
  for (const r of refused) console.log(`not compared · ${r}`);
} else fail("usage: reorientation-benchmark.mjs fixture|pipeline|legacy-demo|project|ai-usage|summary|diff (see the header of this file)");

if (runs) {
  print(runs);
  if (opt.out) {
    mkdirSync(dirname(resolve(opt.out)), { recursive: true });
    writeFileSync(resolve(opt.out), `[\n${runs.map((m) => JSON.stringify(m)).join(",\n")}\n]\n`);
    console.log(`\nwritten ${opt.out}`);
  }
}

// Baseline of the legacy pipeline for the reorientation (W0 → W8).
// Measures only the zero-AI static part (scanApp) on one or more projects and writes RunMetrics
// (contracts v1). AI time, calls, tokens and cost are recorded as `not-measured`: they need a real
// run with an AI CLI and the owner's app, which W8 does locally (never committing private code).
//
// Usage: npm run build && node scripts/reorientation-baseline.mjs [--repeat 5] [--out file.json] <appDir>...
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const core = (p) => new URL(`../packages/core/dist/${p}`, import.meta.url).href;
const { scanApp } = await import(core("scan.js"));
const { createMetricsRecorder } = await import(core("metrics/recorder.js"));
const { validateContract } = await import(core("contracts/validate.js"));
const { version } = (await import(core("../package.json"), { with: { type: "json" } })).default;

const args = process.argv.slice(2);
let repeat = 5;
let out;
const apps = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--repeat") repeat = Number(args[++i]);
  else if (args[i] === "--out") out = args[++i];
  else apps.push(args[i]);
}
if (!apps.length || !(repeat >= 1)) {
  console.error("usage: node scripts/reorientation-baseline.mjs [--repeat N] [--out file.json] <appDir>...");
  process.exit(2);
}

const results = [];
for (const app of apps) {
  const dir = resolve(app);
  const name = relative(root, dir).split("\\").join("/") || dir;
  const rec = createMetricsRecorder({ runId: `baseline-${name}`, engine: "legacy", command: "scan (static only)", commits: [], chipchop: version });
  let scan;
  for (let i = 0; i < repeat; i++) scan = await rec.phase("analyze", async () => scanApp(dir));
  rec.note(`project: ${name}`);
  rec.note(`analyze repeated ${repeat} times (first run includes cold file cache)`);
  rec.note(`static scan found ${scan.routes.length} routes, ${scan.modals.length} modals, ${scan.endpoints.length} endpoints (${scan.endpoints.filter((e) => !e.resolved).length} unresolved), ${scan.unresolved.length} unresolved items`);
  rec.note("AI stages (discover/flows/mocks/repair), build, boot and capture were not measured by this script");
  const metrics = rec.finish("ok", {
    coverage: {
      routes: { total: scan.routes.length, discovered: scan.routes.length, verified: 0, blocked: 0, unreachable: 0, unsupported: 0 },
      states: { total: 0, discovered: 0, verified: 0, blocked: 0, unreachable: 0, unsupported: 0 },
      transitions: { total: 0, replayed: 0, failed: 0, blocked: 0, staticOnly: 0 },
      requests: { mocked: 0, blocked: 0, passthrough: 0 },
    },
  });
  const errors = validateContract("runMetrics", metrics);
  if (errors.length) throw new Error(`invalid metrics: ${errors.join("; ")}`);
  results.push(metrics);
  const ms = metrics.phases.map((p) => p.durationMs.value);
  console.log(`${name}: analyze ms ${ms.join(", ")} · routes ${scan.routes.length} · endpoints ${scan.endpoints.length}`);
}

if (out) {
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(resolve(out), JSON.stringify(results, null, 2) + "\n");
  console.log(`written ${out}`);
}

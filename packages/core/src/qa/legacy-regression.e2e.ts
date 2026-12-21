// Legacy regression (W8): the 0.4.x pipeline must keep working while v2 is built. angularjs.e2e.ts covers equal,
// restyled and added states; this adds the opposite direction (a retired state) and the shape of the benchmark.
import assert from "node:assert/strict";
import { delimiter } from "node:path";
import { rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { angularJsDemoModules, angularJsInstalled, makeAngularJsRepo } from "../demoRepo.js";
import { validateContract } from "../contracts/index.js";
import { runCompare } from "../pipeline.js";
import { measureLegacyCompare } from "./benchmark.js";

const skip = angularJsInstalled() ? false : `AngularJS not installed (run "npm install --prefix examples/angularjs-demo")`;
if (skip && process.env.CI) throw new Error(skip);

test("legacy: states and flow of a retired dialog are reported as removed; the benchmark measures the same pipeline", { skip, timeout: 300_000 }, async () => {
  const dir = makeAngularJsRepo();
  const before = process.env.NODE_PATH;
  process.env.NODE_PATH = [angularJsDemoModules, before].filter(Boolean).join(delimiter);
  try {
    const { report } = await runCompare({ appDir: dir, base: { label: "feature", ref: "feature" }, head: { label: "develop", ref: "develop" }, mode: "flow-audit", allowIncompatible: true, install: false });
    const removed = report.states.filter((s) => s.status === "removed").map((s) => s.id);
    assert.deepEqual([...new Set(removed)].sort(), ["passwords-share-modal", "passwords-share-sent"]);
    assert.equal(report.summary.failed, 0);
    assert.deepEqual([...(report.flowGraph?.removedStates ?? [])].sort(), ["passwords-share-modal", "passwords-share-sent"]);

    const status = (): string => execFileSync("git", ["status", "--porcelain", "--ignored"], { cwd: dir, encoding: "utf8" });
    const files = status();
    const metrics = await measureLegacyCompare({ appDir: dir, base: "develop", head: "restyle", mode: "restyle", install: false, chipchop: "test", label: "private", anonymous: true });
    assert.deepEqual(validateContract("runMetrics", metrics), []);
    assert.deepEqual(metrics.phases.map((p) => p.phase), ["checkout", "build", "boot", "capture", "checkout", "build", "boot", "capture", "compare"]);
    assert.deepEqual(metrics.ai.invocations, { status: "not-measured" }, "the AI stages were not run, so they are not zero");
    assert.deepEqual(metrics.commits, []);
    assert.ok(!JSON.stringify(metrics).includes(dir));
    assert.equal(status(), files, "the benchmark leaves no captures behind");
  } finally {
    if (before === undefined) delete process.env.NODE_PATH; else process.env.NODE_PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

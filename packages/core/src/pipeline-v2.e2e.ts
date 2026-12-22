// The v2 composition end to end on the QA app: real git, real W1 analysis, real build (W2), simulated backend (W3),
// snapshots and comparison on disk (W5). One test uses W4's explorer, the default; the others W8's flow replay
// double, whose states are known in advance.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, test } from "node:test";
import { validateContract } from "./contracts/index.js";
import { compareRevisions, captureRevision, executionConsentFor, openRevisionDemo, prepareRevision, type V2Ports } from "./pipeline-v2.js";
import { FlowReplayExplorer } from "./qa/doubles.js";
import { makeQaRepo, qaFlows, qaInstalled, type QaRepo } from "./qa/fixture.js";
import type { UnisolatedConsent } from "./contracts/index.js";

const installed = qaInstalled();
const skip = installed ? false : `AngularJS and ui-router are not installed (run "npm install --prefix examples/angularjs-demo")`;
const t = (title: string, fn: () => Promise<void>): void => { test(`pipeline v2: ${title}`, { skip, timeout: 240_000 }, fn); };

let repo: QaRepo;
before(() => { if (!skip) repo = makeQaRepo(); });
after(() => { if (!skip) repo.remove(); });

const ports = (): V2Ports => ({ explorer: new FlowReplayExplorer(), chipchop: "e2e" });
/** Our own fixture app: where the system cannot isolate its build, it may run anyway. */
const unisolated = (recipeHash: string): UnisolatedConsent => ({ scope: "run-unisolated", recipeHash, grantedAt: new Date().toISOString(), grantedBy: "user" });

t("prepare → demo: the original app renders its views with the simulated backend", async () => {
  const prepared = await prepareRevision({ projectDir: repo.dir, ref: "main" });
  const running = await openRevisionDemo({
    projectDir: repo.dir, prepared, consent: executionConsentFor(prepared, "user"), unisolatedConsent: unisolated(prepared.revision.buildRecipeHash), startPath: `/${prepared.inventory.routePrefix}/login`,
  });
  try {
    assert.equal(running.info().lifecycle, "ready");
    const { page } = running.demo;
    await page.getByTestId("user").fill("ana.prueba");
    await page.getByTestId("password").fill("clave-ficticia");
    await page.getByTestId("login").click();
    const contacts = page.locator('[data-testid^="contact-"]');
    await contacts.first().waitFor();
    assert.ok((await contacts.count()) > 0, "contacts come from the fixtures");
  } finally {
    await running.close();
  }
  assert.equal(running.info().lifecycle, "disposed");
  assert.equal(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo.dir, encoding: "utf8" }).split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
});

t("prepare → capture → reuse → compare a CSS change", async () => {
  const p = ports();
  const base = await prepareRevision({ projectDir: repo.dir, ref: "main" });
  const head = await prepareRevision({ projectDir: repo.dir, ref: "css" });
  const capture = (prepared: typeof base) => ({ prepared, consent: executionConsentFor(prepared, "user"), unisolatedConsent: unisolated(prepared.revision.buildRecipeHash) });

  const first = await captureRevision({ projectDir: repo.dir, ...capture(base), seedFlows: qaFlows(), ports: p });
  assert.deepEqual(validateContract("snapshot", first.snapshot), []);
  assert.equal(first.snapshot.status, "complete", JSON.stringify(first.snapshot.diagnostics));
  assert.ok(first.snapshot.states.length > 0);
  assert.equal(first.metrics.ai.invocations.status === "measured" && first.metrics.ai.invocations.value, 0);

  const again = await captureRevision({ projectDir: repo.dir, prepared: base, reuse: true, seedFlows: qaFlows(), ports: p });
  assert.equal(again.reused, true, "a complete snapshot of the same key is reused without consent");

  const result = await compareRevisions({
    projectDir: repo.dir, base: capture(base), head: capture(head), reuse: true, seedFlows: qaFlows(), ports: p, formats: ["markdown"],
  });
  assert.equal(result.base.reused, true);
  assert.deepEqual(validateContract("comparison", result.report), []);
  assert.deepEqual([result.report.added, result.report.removed], [[], []]);
  assert.ok(result.report.summary.visualOnly > 0, "the CSS rule changes pixels");
  assert.ok(result.files.json && result.files.markdown);
});

t("prepare → capture with the default explorer (W4), through the public pipeline", async () => {
  const prepared = await prepareRevision({ projectDir: repo.dir, ref: "main" });
  const result = await captureRevision({
    projectDir: repo.dir, prepared, consent: executionConsentFor(prepared, "user"), unisolatedConsent: unisolated(prepared.revision.buildRecipeHash),
    reuse: false, limits: { maxDurationMs: 90_000 }, ports: { chipchop: "e2e" },
  });
  assert.deepEqual(validateContract("snapshot", result.snapshot), []);
  assert.equal(result.snapshot.versions.explorer, "1.0.0");
  assert.ok(["complete", "partial"].includes(result.snapshot.status), result.snapshot.status);
  assert.ok(result.snapshot.states.some((s) => s.kind === "page" && s.status === "verified"), "W4 reaches at least one page of the app");
  assert.ok(result.snapshot.artifacts.some((a) => a.path.endsWith(".png")), "with captures");
  assert.equal(result.metrics.ai.invocations.status === "measured" && result.metrics.ai.invocations.value, 0);
  assert.equal(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo.dir, encoding: "utf8" }).split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
});

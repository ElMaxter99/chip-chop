// The v2 engine as the product composes it (pipeline-v2.ts), with every real module: W1 analysis, W2 build, W3 mocks, W4 explorer and
// W5 snapshots and comparison. No doubles and no recorded flows: what is found here is found by the engine alone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, test } from "node:test";
import { routeId, validateContract } from "../contracts/index.js";
import type { StateId } from "../contracts/index.js";
import { captureRevision, compareRevisions, prepareRevision, type CaptureResult, type CompareRevisionsResult, type PreparedRevision } from "../pipeline-v2.js";
import { aiWitness } from "./doubles.js";
import { makeQaRepo, qaExpected, qaInstalled, type QaRepo, type QaRevision } from "./fixture.js";
import { qaCapture } from "./harness.js";

const skip = qaInstalled() ? false : `AngularJS and ui-router are not installed (run "npm install --prefix examples/angularjs-demo")`;
if (skip && process.env.CI) throw new Error(skip);
const t = (title: string, fn: () => Promise<void>): void => { test(`v2 pipeline, all real modules: ${title}`, { skip, timeout: 240_000 }, fn); };

let repo: QaRepo;
let witness: ReturnType<typeof aiWitness>;
let main: PreparedRevision;
let base: CaptureResult;

const prepare = (revision: QaRevision): Promise<PreparedRevision> => prepareRevision({ projectDir: repo.dir, ref: revision === "base" ? "main" : revision });
/** Both sides as the product runs them. The base is reused from the first capture. */
async function compare(revision: QaRevision): Promise<CompareRevisionsResult> {
  const { projectDir, ports } = qaCapture(repo, main);
  const side = (prepared: PreparedRevision) => { const { consent, unisolatedConsent } = qaCapture(repo, prepared); return { prepared, consent, unisolatedConsent }; };
  const result = await compareRevisions({ projectDir, ports, base: side(main), head: side(await prepare(revision)) });
  assert.deepEqual(validateContract("comparison", result.report), []);
  assert.equal(result.base.reused, true, "the base is not captured again");
  assert.equal(result.head.snapshot.status, "complete", JSON.stringify(result.head.snapshot.diagnostics));
  return result;
}
const page = (capture: CaptureResult, path: string): StateId => {
  const state = capture.snapshot.states.find((s) => s.kind === "page" && s.routeId === routeId(path));
  assert.ok(state, path);
  return state.id;
};

before(async () => {
  if (skip) return;
  repo = makeQaRepo();
  witness = aiWitness();
  main = await prepare("base");
  base = await captureRevision(qaCapture(repo, main));
});
after(() => {
  if (skip) return;
  witness.remove();
  repo.remove();
});

t("every route of the hand-written truth is found and verified, and so are the dialog and the tab", async () => {
  assert.equal(base.snapshot.status, "complete", JSON.stringify(base.snapshot.diagnostics));
  assert.deepEqual(validateContract("snapshot", base.snapshot), []);
  const verified = base.snapshot.states.filter((s) => s.status === "verified");
  const expected = [...qaExpected("base").routes.map((r) => r.path)].map((p) => routeId(p)).sort();
  assert.deepEqual([...new Set(verified.flatMap((s) => (s.kind === "page" && s.routeId ? [s.routeId] : [])))].sort(), expected);
  assert.deepEqual(verified.filter((s) => s.kind !== "page").map((s) => [s.kind, s.parentId]).sort(), [["modal", page(base, "/contacts/:id")], ["tab", page(base, "/contacts/:id")]]);
});

/** Actions with these test ids: which ones were done, and which ones the capture says it did not try. */
const actions = ({ snapshot }: CaptureResult) => {
  const ids = ["save-contact", "confirm-delete"];
  const denied = snapshot.diagnostics.filter((d) => d.code === "destructive-not-allowed");
  return {
    done: ids.filter((id) => snapshot.transitions.some((x) => x.origin !== "static" && x.action.locator?.testId === id)),
    denied: ids.filter((id) => denied.some((d) => d.message.includes(id))),
  };
};

t("without authorization only forms with a mock are saved; nothing is deleted, and it is said", async () => {
  assert.deepEqual(actions(base), { done: ["save-contact"], denied: ["confirm-delete"] });
  assert.equal(base.snapshot.transitions.some((x) => x.outcome.kind === "failed"), false);
});

t("asking to save nothing is respected and does not reuse the capture that saved", async () => {
  const strict = await captureRevision(qaCapture(repo, main, { limits: { destructiveActions: "deny" } }));
  assert.equal(strict.reused, false);
  assert.deepEqual(actions(strict), { done: [], denied: ["save-contact", "confirm-delete"] });
});

t("a CSS change is only visual; an added route and a removed route are exactly that", async () => {
  const css = await compare("css");
  assert.deepEqual([css.report.added, css.report.removed, css.report.notObserved, css.report.blocked], [[], [], [], []]);
  assert.deepEqual([css.report.summary.visualOnly > 0, css.report.summary.structural, css.report.summary.behavioral], [true, 0, 0]);

  const added = await compare("route-added");
  assert.deepEqual([added.report.added, added.report.removed], [[page(added.head, "/settings")], []]);

  const removed = await compare("route-removed");
  assert.deepEqual([removed.report.added, removed.report.removed], [[], [page(base, "/reports")]]);
});

t("a revision that does not build fails, publishes nothing and leaves no checkout", async () => {
  await assert.rejects(captureRevision(qaCapture(repo, await prepare("broken-build"))), { code: "build-failed" });
  assert.equal(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo.dir, encoding: "utf8" }).match(/^worktree /gm)?.length, 1);
});

t("zero AI in the whole suite, by the CLIs and not only by the metrics", async () => {
  assert.deepEqual(base.metrics.ai.invocations, { status: "measured", value: 0, unit: "count", source: "chip-chop" });
  assert.equal(witness.called(), false);
});

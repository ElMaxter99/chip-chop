// The v2 composition end to end on the QA app: real git, real W1 analysis, real build (W2), simulated backend (W3),
// snapshots and comparison on disk (W5). One test uses W4's explorer, the default; the others W8's flow replay
// double, whose states are known in advance.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, copyFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { PlaywrightExplorer } from "./explorer/index.js";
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
  assert.equal(result.snapshot.versions.explorer, new PlaywrightExplorer().version);
  assert.ok(["complete", "partial"].includes(result.snapshot.status), result.snapshot.status);
  assert.ok(result.snapshot.states.some((s) => s.kind === "page" && s.status === "verified"), "W4 reaches at least one page of the app");
  assert.ok(result.snapshot.artifacts.some((a) => a.path.endsWith(".png")), "with captures");
  assert.equal(result.metrics.ai.invocations.status === "measured" && result.metrics.ai.invocations.value, 0);
  assert.equal(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo.dir, encoding: "utf8" }).split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
});

t("automatic exploration detects the changed save destination on Agenda QA", async () => {
  const side = async (ref: string) => {
    const prepared = await prepareRevision({ projectDir: repo.dir, ref });
    return { prepared, consent: executionConsentFor(prepared, "user"), unisolatedConsent: unisolated(prepared.revision.buildRecipeHash) };
  };
  const base = await side("main");
  const head = await side("nav-changed");
  const result = await compareRevisions({ projectDir: repo.dir, base, head, reuse: false, formats: ["html"] });
  assert.deepEqual(validateContract("comparison", result.report), []);
  const destinations = [result.base, result.head].map(({ snapshot, metrics, unknowns }) => {
    assert.deepEqual(validateContract("snapshot", snapshot), []);
    assert.deepEqual(validateContract("runMetrics", metrics), []);
    assert.equal(metrics.ai.invocations.status === "measured" && metrics.ai.invocations.value, 0);
    assert.equal(snapshot.coverage.routes.verified, 7);
    assert.ok(unknowns.some(u => u.summary.includes("telemetry.example.com") && u.severity === "degraded" && !u.blocks.states?.length));
    const from = snapshot.states.find(s => s.route === "/contacts/new")!;
    const transition = snapshot.transitions.find(t => t.from === from.id && t.action.locator?.testId === "save-contact")!;
    assert.equal(transition.origin, "runtime");
    assert.equal(transition.outcome.kind, "navigated");
    assert.ok(result.report.transitions.changed.includes(transition.id));
    const destination = snapshot.states.find(s => s.id === transition.to);
    return destination?.routeId;
  });
  assert.deepEqual(destinations, [base.prepared.inventory.routes.find(r => r.path === "/contacts/:id")?.id, head.prepared.inventory.routes.find(r => r.path === "/contacts")?.id]);
  const html = readFileSync(result.files.html!, "utf8");
  assert.match(html, /Cobertura por revisión/);
  assert.match(html, /Transiciones con otro resultado/);
  assert.match(html, /main \([0-9a-f]+\) → \/contacts\/:id · nav-changed/);
});

t("an imported AngularJS app without fixtures uses documented shapes and leaves other calls unknown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chip-import-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    writeFileSync(join(dir, "index.html"), '<html ng-app="app"><body ng-controller="App"><p id="entry">{{entry.title}}</p><p id="local">{{local.title}}</p><script src="angular.js"></script><script src="app.js"></script></body></html>');
    writeFileSync(join(dir, "app.js"), `
      angular.module("app", []).controller("App", function ($scope, $http) {
        function load(id) { return $http.get("/api/items/" + id); }
        load("123").then(function(r) { $scope.entry = r.data; });
        $http.get("/assets/sample.json").then(function(r) { $scope.local = r.data; });
        $http.get("/assets/absent.json").catch(angular.noop);
        $http.get("/api/unknown");
      });
    `);
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets/sample.json"), JSON.stringify({ title: "Recurso local" }));
    copyFileSync(new URL("../../../examples/angularjs-demo/node_modules/angular/angular.min.js", import.meta.url), join(dir, "angular.js"));
    writeFileSync(join(dir, "openapi.json"), JSON.stringify({
      openapi: "3.0.3", paths: { "/api/items/{itemId}": { get: { responses: { "200": {
        content: { "application/json": { schema: { type: "object", required: ["title"], properties: { title: { type: "string", enum: ["Producto de prueba"] } } } } },
      } } } } },
    }));
    git("add", ".");
    git("commit", "-m", "unknown AngularJS app with an API description");
    const prepared = await prepareRevision({ projectDir: dir, ref: "HEAD", recipe: { packageManager: "none", serve: { kind: "static", dir: "." }, origin: "manual", evidence: [] } });
    assert.deepEqual(prepared.fixtures.handlers.map(h => [h.match.method, h.match.urlPattern, h.origin]), [["GET", "/api/items/:id", "static"]]);
    assert.ok(prepared.missingFixtures.some(u => u.summary.includes("/api/unknown")));
    assert.ok(prepared.staticAssetRequests?.some(request => request.startsWith("GET /assets/")));
    assert.ok(prepared.missingFixtures.some(u => u.summary.includes("/assets/absent.json")));
    assert.ok(prepared.missingFixtures.every(u => !u.summary.includes("/assets/sample.json")));
    const demo = await openRevisionDemo({ projectDir: dir, prepared, consent: executionConsentFor(prepared, "user") });
    try {
      await demo.demo.page.locator("#entry").filter({ hasText: "Producto de prueba" }).waitFor();
      await demo.demo.page.locator("#local").filter({ hasText: "Recurso local" }).waitFor();
      const requests = demo.demo.mocks.events();
      assert.ok(requests.some(r => r.url.endsWith("/assets/sample.json") && r.decision === "passthrough"));
      assert.ok(requests.some(r => r.url.endsWith("/assets/absent.json") && r.decision === "blocked"));
    } finally { await demo.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

t("an app in a subfolder that loads its libraries from outside boots, and its nested links are explored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chip-nested-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    mkdirSync(join(dir, "app/views"), { recursive: true });
    mkdirSync(join(dir, "vendor"));
    for (const [from, to] of [["angular/angular.min.js", "angular.js"], ["angular-route/angular-route.min.js", "angular-route.js"]]) {
      copyFileSync(new URL(`../../../examples/angularjs-demo/node_modules/${from}`, import.meta.url), join(dir, "vendor", to!));
    }
    writeFileSync(join(dir, "app/index.html"), '<!doctype html><html ng-app="app"><body><div ng-view></div><script src="../vendor/angular.js"></script><script src="../vendor/angular-route.js"></script><script src="app.js"></script></body></html>');
    writeFileSync(join(dir, "app/app.js"), `
      angular.module("app", ["ngRoute"]).config(function ($routeProvider) {
        $routeProvider.when("/", { templateUrl: "views/home.html", controller: "Home" })
          .when("/files/:rest*", { templateUrl: "views/file.html", controller: "File" });
      }).controller("Home", function ($scope, $http) { $http.get("list.json").then(function (r) { $scope.list = r.data; }); })
        .controller("File", function ($scope, $routeParams) { $scope.name = $routeParams.rest; });
    `);
    writeFileSync(join(dir, "app/list.json"), JSON.stringify({ title: "Archivos" }));
    writeFileSync(join(dir, "app/views/home.html"), '<h1 id="title">{{list.title}}</h1><a href="#!/files/docs/guia">Guía</a>');
    writeFileSync(join(dir, "app/views/file.html"), '<h1 id="file">{{name}}</h1>');
    git("add", ".");
    git("commit", "-m", "app in a subfolder");
    const prepared = await prepareRevision({ projectDir: dir, ref: "HEAD" });
    assert.deepEqual(prepared.recipe.serve, { kind: "static", dir: ".", entry: "app/index.html", historyFallback: false });
    assert.deepEqual(prepared.missingFixtures, [], "list.json is a file of the revision");
    const consent = executionConsentFor(prepared, "user");
    const demo = await openRevisionDemo({ projectDir: dir, prepared, consent });
    try {
      await demo.demo.page.locator("#title").filter({ hasText: "Archivos" }).waitFor({ timeout: 15_000 });
    } finally { await demo.close(); }
    const { snapshot } = await captureRevision({ projectDir: dir, prepared, consent, ports: { chipchop: "e2e" } });
    assert.equal(snapshot.coverage.routes.verified, 2, JSON.stringify(snapshot.diagnostics));
    assert.ok(snapshot.states.some((s) => s.route === "/files/docs/guia" && s.status === "verified"), JSON.stringify(snapshot.states.map((s) => [s.route, s.status])));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

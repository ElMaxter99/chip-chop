// Acceptance suite of the v2 engine (W8): real git, real build, real browser, synthetic data.
// `v2Acceptance("doubles", qaDoubles)` proves the suite; the integrator calls it again with the real ports.
// It only asserts what the contracts promise: states are looked up by route and kind, not by a private id scheme.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import { routeId, storageLayout, validateContract } from "../contracts/index.js";
import type { ObservedState, ObservedStateKind, RevisionSnapshot, RunMetrics, SnapshotStore } from "../contracts/index.js";
import { diffPngs } from "../imagediff.js";
import {
  makeQaRepo, qaFixtureSet, qaFlows, qaInstalled, qaInventory, qaRecipe, qaRevision, qaStaticFiles, type QaRepo, type QaRevision, type QaScenario,
} from "./fixture.js";
import { runRevision, type QaPorts, type RevisionResult } from "./harness.js";

const installed = qaInstalled();
const skip = installed ? false : `AngularJS and ui-router are not installed (run "npm install --prefix examples/angularjs-demo")`;

const find = (s: RevisionSnapshot, path: string | undefined, kind: ObservedStateKind = "page"): ObservedState | undefined =>
  s.states.find((x) => x.kind === kind && (path === undefined || x.routeId === routeId(path)));
const pathOf = (s: RevisionSnapshot, id: string | undefined): string | undefined => s.states.find((x) => x.id === id)?.route;

/** Where two images differ and by how much. */
function pixelChanges(a: Buffer, b: Buffer): string {
  const [x, y] = [PNG.sync.read(a), PNG.sync.read(b)];
  if (x.width !== y.width || x.height !== y.height) return `${x.width}x${x.height} and ${y.width}x${y.height}`;
  const at = (png: PNG, p: number): string => png.data.subarray(p * 4, p * 4 + 4).toString("hex");
  const changed = Array.from({ length: x.width * x.height }, (_, p) => p).filter((p) => at(x, p) !== at(y, p));
  if (!changed.length) return "same pixels, encoded in other bytes";
  return `${changed.length} pixels differ: ${changed.slice(0, 12).map((p) => `${p % x.width},${Math.floor(p / x.width)} ${at(x, p)}>${at(y, p)}`).join("; ")}`;
}

/** Every file of a run. Read it before running the same commit again: the new snapshot has the same key and replaces this one. */
export async function readArtifacts(store: SnapshotStore, snapshot: RevisionSnapshot): Promise<Map<string, Buffer>> {
  return new Map(await Promise.all(snapshot.artifacts.map(async (ref) => [ref.path, Buffer.from(await store.readArtifact(snapshot.key, ref))] as const)));
}

/** Differences between two runs that must be identical, byte for byte. */
export function artifactDifferences(a: Map<string, Buffer>, b: Map<string, Buffer>): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap((path) => {
    const [x, y] = [a.get(path), b.get(path)];
    if (!x || !y) return [`${path}: only in one run`];
    return x.equals(y) ? [] : [`${path}: ${path.endsWith(".png") ? pixelChanges(x, y) : "different content"}`];
  });
}

export function v2Acceptance(name: string, makePorts: (projectDir: string) => QaPorts): void {
  if (!installed && process.env.CI) throw new Error(`QA fixture dependencies missing: run "npm install --prefix examples/angularjs-demo"`);
  const t = (title: string, fn: () => Promise<void>): void => { test(`v2 acceptance [${name}]: ${title}`, { skip, timeout: 180_000 }, fn); };
  let repo: QaRepo;
  let shims = "";
  let ports: QaPorts;
  let base: RevisionResult;
  const path = process.env.PATH;

  const run = (revision: QaRevision, scenario: QaScenario = "default", options: { ports?: QaPorts; signal?: AbortSignal; reuse?: boolean; flows?: string[]; log?: (line: string) => void } = {}): Promise<RevisionResult> => {
    const rev = qaRevision(repo, revision);
    return runRevision(options.ports ?? ports, {
      projectDir: repo.dir, revision: rev, recipe: qaRecipe(), inventory: qaInventory(revision, rev.repoId, rev.commit), fixtures: qaFixtureSet(scenario), staticFiles: qaStaticFiles(revision),
      flows: qaFlows().filter((f) => !options.flows || options.flows.includes(f.id)), chipchop: "qa", ...(options.signal ? { signal: options.signal } : {}), ...(options.reuse ? { reuse: true } : {}), ...(options.log ? { log: options.log } : {}),
    });
  };
  const artifact = async (s: RevisionSnapshot, path: string): Promise<Buffer> => {
    const ref = s.artifacts.find((a) => a.path === path);
    assert.ok(ref, `artifact ${path}`);
    return Buffer.from(await ports.store.readArtifact(s.key, ref));
  };
  const compare = (a: RevisionResult, b: RevisionResult) => ports.comparator.compare(a.snapshot!, b.snapshot!, {
    readArtifact: async (s, path) => artifact(s, path),
  });
  const worktrees = (): number => execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo.dir, encoding: "utf8" }).split("\n").filter((l) => l.startsWith("worktree ")).length;
  const last = (r: RevisionResult): string[] => r.metrics.phases.slice(-1).flatMap((p) => [p.phase, p.outcome]);
  const checkout = (): string => execFileSync("git", ["status", "--porcelain", "--ignored"], { cwd: repo.dir, encoding: "utf8" });

  before(async () => {
    if (skip) return;
    repo = makeQaRepo();
    // Anything that tries to start an AI CLI leaves a trace here.
    shims = mkdtempSync(join(tmpdir(), "chipchop-qa-ai-"));
    for (const cli of ["claude", "copilot", "codex"]) {
      writeFileSync(join(shims, cli), `#!/bin/sh\necho ${cli} >> "${join(shims, "called")}"\nexit 1\n`);
      chmodSync(join(shims, cli), 0o755);
      writeFileSync(join(shims, `${cli}.cmd`), `@echo ${cli}>> "${join(shims, "called")}"\r\n@exit /b 1\r\n`);
    }
    process.env.PATH = [shims, path].join(delimiter);
    ports = makePorts(repo.dir);
    base = await run("base");
  });
  after(() => {
    if (skip) return;
    process.env.PATH = path;
    repo.remove();
    rmSync(shims, { recursive: true, force: true });
  });

  t("base builds from its commit and every route of the ground truth is verified", async () => {
    assert.equal(base.failure, undefined);
    assert.equal(base.snapshot?.status, "complete", JSON.stringify(base.snapshot?.diagnostics));
    assert.deepEqual(validateContract("snapshot", base.snapshot), []);
    for (const path of ["/login", "/contacts", "/contacts/new", "/contacts/:id", "/contacts/:id/edit", "/reports", "/stats"]) {
      assert.equal(find(base.snapshot!, path)?.status, "verified", path);
    }
    assert.equal(find(base.snapshot!, undefined, "modal")?.parentId, find(base.snapshot!, "/contacts/:id")?.id, "the delete dialog hangs from the contact");
    assert.ok(find(base.snapshot!, "/contacts/:id", "tab"), "notes tab");
    assert.equal(base.snapshot!.coverage.routes.verified, 7);
  });

  t("CRUD runs on the original app: create, edit and delete reach the simulated backend and change what is rendered", async () => {
    const seen = base.snapshot!.transitions.filter((x) => x.outcome.kind === "failed" || x.outcome.kind === "blocked");
    assert.deepEqual(seen, []);
    const go = (testId: string): string[] => base.snapshot!.transitions.filter((x) => x.action.locator?.testId === testId).map((x) => pathOf(base.snapshot!, x.to)?.replace(/\/[^/]*(new-|c-)[^/]*$/, "/:id") ?? "").sort();
    assert.deepEqual(go("save-contact"), ["/contacts/:id", "/contacts/:id"], "create and edit open the contact");
    assert.deepEqual(go("confirm-delete"), ["/contacts"]);
    assert.deepEqual(go("login"), ["/contacts"]);
  });

  t("the project checkout is untouched and no worktree is left behind", async () => {
    // Only the generated files that .chipchop/.gitignore covers (ADR 0001, D5).
    for (const line of checkout().split("\n").filter(Boolean)) assert.match(line, /^!! \.chipchop\/(?:cache\/|snapshots\/|metrics\/|layout\.json)/);
    assert.equal(worktrees(), 1);
  });

  t("two captures of the same commit are identical, byte for byte", async () => {
    const first = await readArtifacts(ports.store, base.snapshot!);
    const again = await run("base");
    assert.deepEqual(artifactDifferences(first, await readArtifacts(ports.store, again.snapshot!)), []);
    assert.deepEqual(again.snapshot!.key, base.snapshot!.key);
  });

  t("CSS change: same states, same accessibility tree and requests, different pixels only where the rule applies", async () => {
    const css = await run("css");
    const report = await compare(base, css);
    assert.deepEqual([report.added, report.removed, report.notObserved, report.blocked], [[], [], [], []]);
    const changed: string[] = [];
    for (const state of base.snapshot!.states) {
      const other = css.snapshot!.states.find((s) => s.id === state.id)!;
      const [a, b] = [state.captures[0]!, other.captures[0]!];
      for (const kind of ["aria", "requests"] as const) assert.equal((await artifact(css.snapshot!, b[kind]!)).toString(), (await artifact(base.snapshot!, a[kind]!)).toString(), `${state.route} ${kind}`);
      const diff = diffPngs(await artifact(base.snapshot!, a.png!), await artifact(css.snapshot!, b.png!), { threshold: 0.1, ignoreAntialiasing: true });
      if (diff.diffPixels > 0) changed.push(`${state.kind} ${state.route}`);
    }
    assert.deepEqual(changed, ["page /contacts"]);
    if (ports.comparesPixels) {
      const list = find(base.snapshot!, "/contacts")!.id;
      for (const pair of report.pairs) assert.equal(pair.classification, pair.baseId === list ? "visual-only" : "identical", pair.baseId);
    }
  });

  t("added route: only /settings is new", async () => {
    const head = await run("route-added");
    const report = await compare(base, head);
    assert.deepEqual(report.added, [find(head.snapshot!, "/settings")!.id]);
    assert.deepEqual(report.removed, []);
  });

  t("retired route: /reports is removed, not blocked or missing", async () => {
    const report = await compare(base, await run("route-removed"));
    assert.deepEqual(report.removed, [find(base.snapshot!, "/reports")!.id]);
    assert.deepEqual([report.added, report.notObserved, report.blocked], [[], [], []]);
  });

  t("changed navigation: same states; the save action now ends in the list", async () => {
    const head = await run("nav-changed");
    const report = await compare(base, head);
    assert.deepEqual([report.added, report.removed], [[], []]);
    const moved = head.snapshot!.transitions.filter((x) => base.snapshot!.transitions.some((y) => y.id === x.id && y.to !== x.to));
    assert.deepEqual(moved.map((x) => [x.action.locator?.testId, pathOf(head.snapshot!, x.to)]), [["save-contact", "/contacts"], ["save-contact", "/contacts"]]);
    if (ports.comparesPixels) assert.deepEqual([...report.transitions.changed].sort(), moved.map((x) => x.id).sort());
  });

  t("missing mock: the page is blocked with its unknown and is never reported as removed", async () => {
    const head = await run("base", "missing-endpoint");
    const reports = find(head.snapshot!, "/reports");
    assert.equal(head.snapshot!.status, "partial");
    assert.equal(reports?.status, "blocked");
    assert.deepEqual(reports?.captures, []);
    const unknown = head.exploration!.unknowns.find((u) => reports!.blockedBy!.includes(u.id));
    assert.equal(unknown?.category, "missing-fixture");
    assert.deepEqual(validateContract("unknown", unknown), []);
    const report = await compare(base, head);
    assert.ok(!report.removed.includes(reports!.id));
    assert.ok(report.blocked.some((b) => b.stateId === reports!.id && b.side === "head"));
  });

  t("empty and error answers are their own states", async () => {
    const empty = await run("base", "empty", { flows: ["login"] });
    assert.equal(find(empty.snapshot!, "/contacts", "empty")?.status, "verified");
    const error = await run("base", "server-error", { flows: ["login"] });
    assert.equal(find(error.snapshot!, "/contacts", "error")?.status, "verified");
    assert.equal(find(error.snapshot!, "/contacts"), undefined, "an error is not a verified page");
  });

  t("without a session, protected routes are not verified: a redirect to login is not a capture", async () => {
    const anonymous = await run("base", "anonymous", { flows: ["login", "stats"] });
    assert.equal(find(anonymous.snapshot!, "/login")?.status, "verified");
    assert.equal(find(anonymous.snapshot!, "/login", "error")?.status, "verified", "rejected credentials");
    assert.notEqual(find(anonymous.snapshot!, "/stats")?.status, "verified");
    assert.ok(!anonymous.snapshot!.states.some((s) => s.routeId === routeId("/contacts") && s.status === "verified"));
  });

  t("failed build: diagnosis, no snapshot, nothing left running", async () => {
    const broken = await run("broken-build");
    assert.equal(broken.failure?.code, "build-failed");
    assert.match(broken.failure!.logTail.join("\n"), /export\.controller\.js/);
    assert.equal(broken.snapshot, undefined);
    assert.equal(broken.metrics.outcome, "failed");
    assert.deepEqual(last(broken), ["build", "failed"]);
    assert.deepEqual(await ports.store.list({ commit: repo.commits["broken-build"] }), []);
    assert.equal(worktrees(), 1);
  });

  t("cancelling during the build stops it and cleans up", async () => {
    const stop = new AbortController();
    const result = await run("hanging-build", "default", {
      signal: stop.signal, log: (line) => { if (line.includes("build waiting")) stop.abort(new DOMException("cancelled by the test", "AbortError")); },
    });
    assert.equal(result.failure?.code, "cancelled");
    assert.equal(result.metrics.outcome, "cancelled");
    assert.deepEqual(last(result), ["build", "cancelled"]);
    assert.equal(worktrees(), 1);
  });

  t("cancelling the exploration keeps the previous complete snapshot", async () => {
    const stop = new AbortController();
    const explorer = ports.explorer;
    const result = await run("base", "default", {
      signal: stop.signal,
      ports: { ...ports, explorer: { id: explorer.id, version: explorer.version, explore: (input) => { setTimeout(() => stop.abort(new DOMException("cancelled by the test", "AbortError")), 1000); return explorer.explore(input); } } },
    });
    assert.equal(result.exploration?.status, "cancelled");
    assert.deepEqual(result.published && { published: result.published.published }, { published: false });
    assert.equal(result.metrics.outcome, "cancelled");
    assert.equal((await ports.store.read(base.snapshot!.key))?.status, "complete");
    assert.equal(worktrees(), 1);
  });

  t("an unchanged commit reuses its snapshot without building or opening the app", async () => {
    const reused = await run("base", "default", { reuse: true, ports: { ...ports, runtime: { id: "must-not-start", start: () => Promise.reject(new Error("the build must not run again")) } } });
    assert.deepEqual(reused.metrics.phases.map((p) => [p.phase, p.reused]), [["snapshot", true]]);
    assert.deepEqual(reused.snapshot!.key, base.snapshot!.key);
  });

  t("nothing leaves the browser: a canary server sees no traffic with the mock session attached", async () => {
    let hits: string[] = [];
    const canary = createServer((req, res) => { hits.push(`${req.method} ${req.url}`); res.writeHead(200, { "access-control-allow-origin": "*" }).end("ok"); });
    const app = createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }).end("<p>app</p>"); });
    canary.on("upgrade", (req, socket) => { hits.push(`UPGRADE ${req.url}`); socket.destroy(); });
    const listen = async (server: Server): Promise<string> => {
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const [origin, appOrigin] = [await listen(canary), await listen(app)];
    const browser = await chromium.launch();
    try {
      const probe = async (attached: boolean): Promise<string[]> => {
        hits = [];
        const context = await browser.newContext({ serviceWorkers: "block" });
        const session = await ports.mocks.openSession({ fixtures: qaFixtureSet("default"), sessionId: "canary", policy: ports.policy(qaStaticFiles("base")), appOrigin });
        const detach = attached ? await session.attach(context) : undefined;
        const page = await context.newPage();
        // From a page of the app: Chromium does not let anyone intercept keepalive requests of the initial about:blank.
        await page.goto(appOrigin);
        await page.evaluate(async (url) => {
          const quiet = (p: Promise<unknown>): Promise<unknown> => p.catch(() => {});
          await quiet(fetch(url + "/fetch"));
          await quiet(fetch(url + "/post", { method: "POST", body: "x", mode: "no-cors" }));
          await new Promise((done) => { const i = new Image(); i.onload = i.onerror = done; i.src = url + "/image.png"; });
          await new Promise((done) => { const x = new XMLHttpRequest(); x.onloadend = done; x.open("GET", url + "/xhr"); x.send(); });
          await new Promise((done) => { const w = new WebSocket(url.replace("http", "ws") + "/socket"); w.onerror = w.onclose = done; });
          navigator.sendBeacon(url + "/beacon", "x");
        }, origin);
        await page.waitForTimeout(300);
        await detach?.();
        await session.close();
        await context.close();
        return [...hits].sort();
      };
      assert.deepEqual(await probe(false), ["GET /fetch", "GET /image.png", "GET /xhr", "POST /beacon", "POST /post", "UPGRADE /socket"], "control: without interception the canary sees every request");
      assert.deepEqual(await probe(true), []);
    } finally {
      await browser.close();
      for (const server of [canary, app]) {
        server.closeAllConnections();
        await new Promise((ok) => server.close(ok));
      }
    }
  });

  t("only the app's real files pass without a mock: a backend path that looks like a file is blocked", async () => {
    const appOrigin = "http://127.0.0.1:4999";
    const session = await ports.mocks.openSession({ fixtures: qaFixtureSet("default"), sessionId: "static-files", policy: ports.policy(qaStaticFiles("base")), appOrigin });
    try {
      const get = async (path: string): Promise<string> => (await session.handle({ method: "GET", url: appOrigin + path, headers: {}, resourceType: "xhr" })).kind;
      assert.equal(await get("/app/contacts/list.html"), "passthrough");
      for (const path of ["/api/report.html", "/api/chart.svg", "/app/contacts/missing.html"]) assert.equal(await get(path), "blocked", path);
    } finally {
      await session.close();
    }
  });

  t("the app's own calls to third parties and its live channel are blocked and counted", async () => {
    const requests = base.snapshot!.coverage.requests;
    assert.ok(requests.mocked > 0 && requests.passthrough > 0 && requests.blocked > 0, JSON.stringify(requests));
    const list = JSON.parse((await artifact(base.snapshot!, find(base.snapshot!, "/login")!.captures[0]!.requests!)).toString()) as string[];
    if (name === "doubles") assert.deepEqual(list.filter((r) => r.endsWith("blocked")), ["GET /agenda-banner.png blocked", "GET /live blocked", "POST /v1/visits blocked"]);
  });

  t("zero AI: no resolver call, no AI CLI started, and every run is recorded as valid RunMetrics", async () => {
    assert.equal(ports.aiCalls(), 0);
    assert.equal(existsSync(join(shims, "called")), false);
    const runs = readFileSync(storageLayout(repo.dir).metrics.runs, "utf8").trim().split("\n").map((l) => JSON.parse(l) as RunMetrics);
    assert.ok(runs.length >= 10);
    for (const m of runs) {
      assert.deepEqual(validateContract("runMetrics", m), []);
      assert.deepEqual(m.ai.invocations, { status: "measured", value: 0, unit: "count", source: "chip-chop" });
    }
  });
}

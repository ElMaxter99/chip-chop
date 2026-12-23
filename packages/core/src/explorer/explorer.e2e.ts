// The explorer over real AngularJS apps in Chromium, with the inventory of W1 and the mocks of W3. All data is invented.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AngularJsAdapter } from "../adapters/angularjs/angularjs-adapter.js";
import { DEFAULT_EXPLORATION_LIMITS, contentHash, routeId, validateContract } from "../contracts/index.js";
import type {
  AppInventory, ArtifactRef, ExplorationInput, ExplorationLimits, ExplorationResult, FixtureSet, MockEngine, MockHandler, ObservedState, PipelineEvent, RecordedFlow, ViewportSpec,
} from "../contracts/index.js";
import { FakeRuntimeProvider, StaticMockEngine, memoryTree } from "../contracts/testing/fakes.js";
import { BASE_COMMIT, sampleRecipe, sampleRevision } from "../contracts/testing/fixtures.js";
import { angularJsDemoModules, angularJsInstalled } from "../demoRepo.js";
import { StatefulMockEngine, demoNetworkPolicy, sealFixtureSet } from "../mocks/index.js";
import { listFiles, qaFiles, qaFixtureSet, qaInstalled } from "../qa/fixture.js";
import { PlaywrightExplorer, type PlaywrightExplorerOptions } from "./index.js";
import { BrowserPool, DEFAULT_TIMEOUTS, Scene } from "./scene.js";

const installed = angularJsInstalled() && qaInstalled();
if (!installed && process.env.CI) throw new Error('AngularJS is missing: run "npm install --prefix examples/angularjs-demo"');
const skip = installed ? false : 'AngularJS is not installed (run "npm install --prefix examples/angularjs-demo")';
const it = (name: string, fn: () => Promise<void>): void => { test(`explorer: ${name}`, { skip, timeout: 180_000 }, fn); };

const vendor = (...path: string[]): string => readFileSync(join(angularJsDemoModules, ...path), "utf8");
const DESKTOP: ViewportSpec = { name: "desktop", width: 1000, height: 700, deviceScaleFactor: 1 };

interface App {
  files: Record<string, string>;
  inventory: AppInventory;
  baseUrl: string;
  /** Every request that reached the server of the app. */
  hits: string[];
}

const servers: Server[] = [];
after(async () => { for (const s of servers) { s.closeAllConnections(); await new Promise((done) => s.close(done)); } });

async function serve(sources: Record<string, string>, libraries: Record<string, string>): Promise<App> {
  const files: Record<string, string> = { ...sources, ...libraries };
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url!, "http://x").pathname;
    hits.push(`${req.method} ${path}`);
    const body = files[path === "/" ? "index.html" : path.slice(1)];
    const type = path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html; charset=utf-8";
    res.writeHead(body === undefined ? 404 : 200, { "content-type": type }).end(body ?? "");
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { inventory } = await new AngularJsAdapter().analyze({ revision: sampleRevision(), tree: memoryTree(BASE_COMMIT, sources) });
  return { files, inventory, hits, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

interface Run extends ExplorationResult {
  artifacts: Map<string, Buffer>;
  events: PipelineEvent[];
}

async function explore(app: App, fixtures: FixtureSet, options: {
  limits?: Partial<ExplorationLimits>; viewports?: ViewportSpec[]; flows?: RecordedFlow[]; signal?: AbortSignal; engine?: MockEngine; inventory?: AppInventory; explorer?: PlaywrightExplorerOptions;
  onEvent?: (event: PipelineEvent) => void;
  /** Uses the input before the exploration starts. */
  before?: (input: ExplorationInput) => Promise<void>;
} = {}): Promise<Run> {
  const revision = sampleRevision();
  const session = await new FakeRuntimeProvider({ baseUrl: app.baseUrl, files: Object.keys(app.files).map((f) => `/${f}`) }).start({
    projectDir: "/unused", revision, recipe: sampleRecipe(), reuseBuild: false, consent: { scope: "execute", commands: [], recipeHash: revision.buildRecipeHash, grantedAt: revision.resolvedAt, grantedBy: "user" },
  });
  const runtime = await session.whenReady();
  const mocks = await (options.engine ?? new StatefulMockEngine()).openSession({ fixtures, sessionId: "w4", policy: demoNetworkPolicy({ staticFiles: await session.staticFiles!() }), appOrigin: app.baseUrl });
  const artifacts = new Map<string, Buffer>();
  const events: PipelineEvent[] = [];
  const inventory = options.inventory ?? app.inventory;
  const input: ExplorationInput = {
    runtime, mocks, inventory, fixtures, viewports: options.viewports ?? [DESKTOP],
    limits: { ...DEFAULT_EXPLORATION_LIMITS, destructiveActions: "allowlist", allowlist: inventory.actions.map((a) => a.id), ...options.limits },
    artifacts: {
      async put(path, data, mediaType): Promise<ArtifactRef> {
        assert.match(path, /^states\/st_[0-9a-f]{16}\/[\w-]+\.(?:png|aria\.yml|dom\.html|requests\.json|console\.json)$/);
        assert.ok(!artifacts.has(path), `${path} is written once`);
        const bytes = Buffer.from(data);
        artifacts.set(path, bytes);
        return { path, hash: contentHash(bytes), bytes: bytes.length, mediaType };
      },
    },
    onEvent: (event) => { events.push(event); options.onEvent?.(event); },
    ...(options.flows ? { seedFlows: options.flows } : {}), ...(options.signal ? { signal: options.signal } : {}),
  };
  try {
    await options.before?.(input);
    const result = await new PlaywrightExplorer(options.explorer).explore(input);
    check(result, inventory);
    return { ...result, artifacts, events };
  } finally {
    await mocks.close();
  }
}

/** What must be true of any result, complete or not. */
function check(result: ExplorationResult, inventory: AppInventory): void {
  const ids = new Set(result.states.map((s) => s.id));
  const known = new Set(inventory.evidence.map((e) => e.id));
  const unknowns = new Set(result.unknowns.map((u) => u.id));
  assert.equal(ids.size, result.states.length, "one entry per state");
  for (const s of result.states) {
    assert.equal(s.captures.length > 0, s.status === "verified", `${s.route} ${s.variant}: only what was verified has captures`);
    if (s.parentId) assert.ok(ids.has(s.parentId), `${s.variant}: its parent is in the catalogue`);
    for (const id of s.blockedBy ?? []) assert.ok(unknowns.has(id));
    for (const id of s.evidence) assert.ok(known.has(id), "every evidence can be looked up");
  }
  for (const t of result.transitions) {
    assert.ok(ids.has(t.from) && (!t.to || ids.has(t.to)), "transitions join states of the catalogue");
    assert.equal(t.to === undefined, ["failed", "blocked", "no-change"].includes(t.outcome.kind));
    assert.equal(t.origin === "static", t.attempts === 0);
    for (const id of t.evidence) assert.ok(known.has(id));
  }
  for (const u of result.unknowns) assert.deepEqual(validateContract("unknown", u), []);
}

const state = (r: ExplorationResult, path: string, kind: ObservedState["kind"] = "page"): ObservedState | undefined => r.states.find((s) => s.kind === kind && s.routeId === routeId(path));
const label = (r: ExplorationResult, id: string | undefined): string => {
  const s = r.states.find((x) => x.id === id);
  return s ? `${s.route?.replace(/c-\d+/, ":id")} ${s.variant}` : "-";
};
const graph = (r: ExplorationResult): string[] => r.transitions.filter((t) => t.outcome.kind !== "no-change" && t.origin !== "static").map((t) => `${label(r, t.from)} > ${t.outcome.kind} > ${label(r, t.to)}`);
const codes = (r: ExplorationResult): string[] => [...new Set(r.diagnostics.map((d) => d.code))].sort();

// ---------- The QA app: nobody tells the explorer what to do

let agenda: App;
let whole: Run;
before(async () => {
  if (skip) return;
  agenda = await serve(qaFiles("base"), {
    "vendor/angular.min.js": vendor("angular", "angular.min.js"), "vendor/angular-ui-router.min.js": vendor("@uirouter", "angularjs", "release", "angular-ui-router.min.js"),
  });
  whole = await explore(agenda, qaFixtureSet("default"));
});

it("finds pages, a tab, a dialog and the whole CRUD without recorded flows and without AI", async () => {
  assert.equal(whole.status, "complete", JSON.stringify(whole.diagnostics));
  assert.deepEqual(whole.states.map((s) => `${s.status} ${s.kind} ${s.route?.replace("c-001", ":id")}`).sort(), [
    "verified modal /contacts/:id", "verified page /contacts", "verified page /contacts/:id", "verified page /contacts/:id/edit", "verified page /contacts/new",
    "verified page /login", "verified page /reports", "verified page /stats", "verified tab /contacts/:id",
  ]);
  const page = state(whole, "/contacts/:id")!;
  assert.equal(state(whole, "/contacts/:id", "modal")!.parentId, page.id);
  assert.equal(state(whole, "/contacts/:id", "tab")!.variant, "tab:notes");
  assert.deepEqual(page.routeParams, { id: "c-001" }, "the value comes from the simulated data, not from the example of the inventory");
  const seen = graph(whole);
  for (const expected of [
    "/login default > navigated > /contacts default", // sign in
    "/contacts default > navigated > /contacts/:id default", // read
    "/contacts/new default > navigated > /contacts/:id default", // create
    "/contacts/:id/edit default > navigated > /contacts/:id default", // update
    "/contacts/:id default > opened > /contacts/:id modal:delete-contact-dialog",
    "/contacts/:id modal:delete-contact-dialog > closed > /contacts/:id default",
    "/contacts/:id modal:delete-contact-dialog > navigated > /contacts default", // delete
    "/contacts/:id default > changed > /contacts/:id tab:notes",
  ]) assert.ok(seen.includes(expected), `${expected}\n${seen.join("\n")}`);
  assert.deepEqual([whole.coverage.routes.verified, whole.coverage.routes.total, whole.coverage.transitions.failed, whole.coverage.transitions.blocked], [7, 7, 0, 0]);
});

it("a submit says which fields it needs, and they are transitions of the graph", async () => {
  const save = whole.transitions.find((t) => t.from === state(whole, "/contacts/new")!.id && t.action.locator?.testId === "save-contact")!;
  const fills = save.preconditions.map((id) => whole.transitions.find((t) => t.id === id)!.action);
  assert.deepEqual(fills, [{ kind: "fill", locator: { testId: "name" }, value: "Texto de prueba" }, { kind: "fill", locator: { testId: "phone" }, value: "Texto de prueba" }]);
});

it("the calls to other origins stay blocked and only ask for a fixture that the views do not need", async () => {
  assert.ok(whole.coverage.requests.blocked > 0);
  assert.deepEqual(whole.unknowns.map((u) => [u.category, u.severity, u.blocks]), [["missing-fixture", "degraded", {}]]);
  assert.deepEqual(agenda.hits.filter((h) => h.includes("/api/") || h.includes("/live")), [], "the server of the app never sees an API call");
  assert.ok(whole.events.some((e) => e.type === "state") && whole.events.some((e) => e.type === "unknown") && whole.events.some((e) => e.type === "progress"));
});

it("another run gives the same states, transitions and files, byte for byte", async () => {
  const again = await explore(agenda, qaFixtureSet("default"));
  assert.deepEqual(again.states, whole.states);
  assert.deepEqual(again.transitions, whole.transitions);
  assert.deepEqual([...again.artifacts.keys()], [...whole.artifacts.keys()]);
  for (const [path, data] of whole.artifacts) assert.ok(data.equals(again.artifacts.get(path)!), path);
});

it("a view reached with a click is painted like the same view painted whole", async () => {
  const before = async (input: ExplorationInput): Promise<void> => {
    const pool = new BrowserPool();
    try {
      for (const text of ["Notas", "Editar", "Notas", "Editar"]) {
        const scene = await Scene.open(input, pool, DESKTOP, DEFAULT_TIMEOUTS);
        const shot = () => scene.page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
        await scene.act({ kind: "goto", value: "/contacts/c-001" });
        await scene.act({ kind: "click", locator: { text } });
        const clicked = await shot();
        // Another size and back: nothing of the previous view is kept.
        await scene.page.setViewportSize({ width: 640, height: 480 });
        await shot();
        await scene.page.setViewportSize({ width: DESKTOP.width, height: DESKTOP.height });
        assert.ok(clicked.equals(await shot()), text);
        await scene.close();
      }
    } finally {
      await pool.close();
    }
  };
  await explore(agenda, qaFixtureSet("default"), { before, limits: { maxActions: 1 } });
});

it("destructive actions only run if they are authorized, and the prediction of the code stays apart", async () => {
  const careful = await explore(agenda, qaFixtureSet("default"), { limits: { destructiveActions: "deny" } });
  const confirm = agenda.inventory.actions.find((a) => a.locator?.testId === "confirm-delete")!;
  const save = agenda.inventory.actions.find((a) => a.handler === "vm.save()")!;
  assert.ok(confirm.destructive && save.destructive);
  assert.deepEqual(careful.transitions.filter((t) => t.origin !== "static" && [confirm.id, save.id].includes(t.action.inventoryActionId!)), []);
  assert.ok(codes(careful).includes("destructive-not-allowed"));
  assert.equal(careful.status, "complete", "not doing what was forbidden is not a gap");
  const predicted = careful.transitions.filter((t) => t.origin === "static");
  assert.ok(predicted.some((t) => t.action.inventoryActionId === save.id));
  assert.equal(careful.coverage.transitions.staticOnly, predicted.length);
});

it("a missing fixture blocks its route with a question and nothing else", async () => {
  const run = await explore(agenda, qaFixtureSet("missing-endpoint"), { limits: { maxActions: 9 } });
  const reports = state(run, "/reports")!;
  assert.equal(reports.status, "blocked");
  const question = run.unknowns.find((u) => u.id === reports.blockedBy![0])!;
  assert.deepEqual([question.category, question.severity, question.blocks], ["missing-fixture", "blocker", { states: [reports.id], routes: [routeId("/reports")] }]);
  assert.equal(state(run, "/contacts")!.status, "verified");
  assert.equal(run.status, "partial");
});

it("without a session, one question explains every route behind the login", async () => {
  const run = await explore(agenda, qaFixtureSet("anonymous"));
  assert.equal(state(run, "/login")!.status, "verified");
  assert.equal(state(run, "/login", "error")!.variant, "error:401");
  const others = run.states.filter((s) => s.routeId !== routeId("/login"));
  assert.deepEqual([...new Set(others.map((s) => s.status))], ["blocked"]);
  const login = run.unknowns.filter((u) => u.category === "auth-flow");
  assert.equal(login.length, 1);
  assert.equal(login[0]!.blocks.routes!.length, 6);
  assert.equal(run.coverage.routes.blocked, 6);
});

it("limits stop the run, keep what was seen and say which one it was", async () => {
  const cases: [Partial<ExplorationLimits>, string][] = [[{ maxActions: 4 }, "actions"], [{ maxStates: 3 }, "states"], [{ maxDepth: 0 }, "depth"], [{ maxDurationMs: 1 }, "time"]];
  for (const [limits, reason] of cases) {
    const run = await explore(agenda, qaFixtureSet("default"), { limits });
    assert.deepEqual([run.status, run.stoppedBy], ["partial", reason]);
    assert.equal(run.coverage.routes.total, 7, "the routes nobody visited are still listed");
    if (reason === "states") assert.equal(run.states.filter((s) => s.status === "verified").length, 3);
    if (reason === "actions") assert.equal(run.events.filter((e) => e.type === "progress").length, 4);
  }
});

it("a state that does not fit in the limit leaves no transition to it", async () => {
  const run = await explore(agenda, qaFixtureSet("default"), { limits: { maxStates: 1, exclude: ["/", "/login", "/contacts", "/contacts/new", "/contacts/:id/edit", "/reports", "/stats"] } });
  assert.equal(run.stoppedBy, "states");
  assert.deepEqual(run.states.filter((s) => s.status === "verified").map((s) => s.routeId), [routeId("/contacts/:id")]);
});

it("cancelling ends at once and keeps what was seen", async () => {
  const stop = new AbortController();
  let at = 0;
  const run = await explore(agenda, qaFixtureSet("default"), { signal: stop.signal, onEvent: (e) => { if (e.type === "state" && !at) { at = Date.now(); stop.abort(); } } });
  assert.ok(Date.now() - at < 5_000);
  assert.deepEqual([run.status, run.stoppedBy], ["cancelled", "cancel"]);
  assert.equal(run.states.filter((s) => s.status === "verified").length, 1);
  const before = await explore(agenda, qaFixtureSet("default"), { signal: AbortSignal.abort() });
  assert.equal(before.status, "cancelled");
});

it("excluded routes and elements are neither opened nor used", async () => {
  const run = await explore(agenda, qaFixtureSet("default"), { limits: { exclude: ["/contacts/**", "/stats", '[data-testid="report-kind"]'] } });
  assert.deepEqual(run.states.filter((s) => s.status === "verified").map((s) => s.route).sort(), ["/login", "/reports"]);
  assert.equal(state(run, "/stats")!.status, "discovered");
  assert.ok(!run.transitions.some((t) => t.action.locator?.testId === "report-kind"));
});

it("an excluded field is left alone when its form is filled in", async () => {
  const run = await explore(agenda, qaFixtureSet("default"), { limits: { exclude: ["/login", "/contacts/:id/edit", "/reports", "/stats", '[data-testid="phone"]'] } });
  const filled = run.transitions.filter((t) => t.action.kind === "fill").map((t) => JSON.stringify(t.action.locator));
  assert.ok(filled.length > 0, "the other fields are filled in");
  assert.ok(!filled.some((l) => /phone/.test(l)), filled.join());
});

it("a recorded flow reaches what the explorer would not and stops with an explanation when it breaks", async () => {
  const flow = (id: string, ...steps: RecordedFlow["steps"]): RecordedFlow => ({ id, title: id, origin: "manual", steps });
  const click = (testId: string) => ({ kind: "click" as const, locator: { testId } });
  const run = await explore(agenda, qaFixtureSet("default"), {
    limits: { maxActions: 14 },
    flows: [
      flow("delete", { kind: "goto", value: "/#!/contacts/c-002" }, click("delete-contact"), click("confirm-delete")),
      flow("gone", { kind: "goto", value: "/settings" }),
      flow("broken", { kind: "goto", value: "/contacts" }, click("no-such-button")),
    ],
  });
  const confirm = run.transitions.find((t) => t.action.locator?.testId === "confirm-delete")!;
  assert.deepEqual([confirm.origin, label(run, confirm.to)], ["manual", "/contacts default"]);
  assert.ok(codes(run).includes("flow-skipped"));
  assert.match(run.diagnostics.find((d) => d.code === "flow-stopped")!.message, /«broken», paso 2 .*no-such-button/);
  assert.ok(run.transitions.some((t) => t.outcome.kind === "failed"));
});

it("each viewport has its own capture of the same states", async () => {
  const mobile: ViewportSpec = { name: "mobile", width: 390, height: 700, deviceScaleFactor: 2 };
  const run = await explore(agenda, qaFixtureSet("default"), { viewports: [DESKTOP, mobile], limits: { exclude: ["/contacts/:id/edit", "/contacts/new", "/reports", "/stats", "/login"] } });
  assert.deepEqual(run.states.filter((s) => s.status === "verified").map((s) => s.captures.map((c) => c.viewport)), Array.from({ length: 4 }, () => ["desktop", "mobile"]));
  const png = run.artifacts.get(state(run, "/contacts")!.captures[1]!.png!)!;
  assert.equal(png.readUInt32BE(16), 780);
});

it("a mock engine that cannot intercept a browser ends in an error with its diagnosis, not in an exception", async () => {
  const run = await explore(agenda, qaFixtureSet("default"), { engine: new StaticMockEngine() });
  assert.deepEqual([run.status, run.stoppedBy, run.coverage.routes.discovered], ["partial", "error", 7]);
  assert.match(run.diagnostics[0]!.message, /StaticMockEngine/);
});

// ---------- The AngularJS demo: ngRoute, no test ids, dialog made with ng-if

it("AngularJS demo: finds the dialog by its binding and signs in, without test ids", async () => {
  const dir = fileURLToPath(new URL("../../../../examples/angularjs-demo/base", import.meta.url));
  const demo = await serve(Object.fromEntries(listFiles(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")])), {
    "vendor/angular.min.js": vendor("angular", "angular.min.js"), "vendor/angular-route.min.js": vendor("angular-route", "angular-route.min.js"),
  });
  const run = await explore(demo, fixtures([
    ["POST", "/api/login", {}], ["GET", "/api/summary", { total: 2, active: 1, weak: 1 }], ["DELETE", "/api/passwords/:id", {}],
    ["GET", "/api/passwords", [{ id: 7, title: "Ejemplo", username: "ana.prueba", isActive: true }, { id: 8, title: "Otro", username: "ana.prueba", isActive: false }]],
  ]));
  assert.equal(run.status, "complete", JSON.stringify(run.diagnostics));
  assert.deepEqual(graph(run).sort(), [
    "/home default > navigated > /passwords default",
    "/login default > changed > /login default", // the button is enabled once the form is filled
    "/login default > navigated > /home default", // sign in
    "/login default > navigated > /home default", // menu, tried only once
    "/passwords default > opened > /passwords modal:vm.todelete",
    "/passwords modal:vm.todelete > closed > /passwords default", // cancel
    "/passwords modal:vm.todelete > closed > /passwords default", // delete
  ].sort());
});

// ---------- An app where things go wrong

const HANDLERS: [string, string, unknown][] = [["GET", "/api/items", [{ id: 1 }]]];

function fixtures(answers: [string, string, unknown][]): FixtureSet {
  const { contractHash: _c, fixtureHash: _f, collections: _d, ...base } = qaFixtureSet("default");
  return sealFixtureSet({
    ...base, session: { kind: "anonymous" },
    handlers: answers.map(([method, urlPattern, json], i): MockHandler => ({
      id: `h-${i}`, match: { method: method as "GET", urlPattern }, behavior: { kind: "static", response: { status: 200, json } }, version: 1, origin: "manual", evidence: [],
    })),
  });
}

const TROUBLE: Record<string, string> = {
  "index.html": `<!doctype html><html ng-app="trouble"><head><meta charset="utf-8"><title>Problemas</title></head><body><div ng-view></div>
    <script src="vendor/angular.min.js"></script><script src="vendor/angular-route.min.js"></script><script src="app.js"></script></body></html>`,
  "app.js": `angular.module("trouble", ["ngRoute"]).config(["$routeProvider", function (r) {
      r.when("/start", { templateUrl: "views/start.html", controller: "StartCtrl as vm" })
       .when("/blank", { template: "", controller: "BlankCtrl as vm" })
       .when("/loop", { templateUrl: "views/loop.html", controller: "LoopCtrl as vm" })
       .when("/slow", { templateUrl: "views/slow.html", controller: "SlowCtrl as vm" })
       .when("/moved", { template: "<p>nunca</p>", controller: "MovedCtrl as vm" })
       .otherwise("/start"); }])
    .controller("BlankCtrl", [function () {}])
    .controller("MovedCtrl", ["$location", function ($location) { $location.path("/start"); }])
    .controller("SlowCtrl", ["$http", function ($http) { $http.get("/api/slow"); }])
    .controller("LoopCtrl", [function () { this.spin = function () { for (;;) {} }; }])
    .controller("StartCtrl", ["$window", "$http", function ($window, $http) { var vm = this; vm.count = 0;
      vm.popup = function () { $window.open("about:blank"); };
      vm.ask = function () { if ($window.confirm("?")) vm.count++; };
      vm.leave = function () { $window.location.href = "https://www.example.com/"; };
      vm.fetch = function () { $http.get("/api/unknown/42").catch(function () { vm.error = "Fallo"; }); };
      vm.invent = function () { $window.location.hash = "#!/start/extra"; };
      vm.more = function () { vm.open = true; };
      vm.send = function () {}; }]);`,
  "views/start.html": `<h1>Inicio</h1><button ng-click="vm.popup()">Ventana</button><button ng-click="vm.ask()">Preguntar</button><button ng-click="vm.leave()">Salir</button>
    <button ng-click="vm.fetch()">Pedir</button><button ng-click="vm.more()">Más</button><p ng-if="vm.open">Detalle</p><p role="alert" ng-if="vm.error">{{vm.error}}</p>
    <a href="https://www.example.com/ayuda">Ayuda</a>
    <form ng-submit="vm.send()"><input aria-label="Código" ng-model="vm.code" required pattern="[A-Z]{3}-\\\\d{4}"><button>Enviar</button></form>`,
  "views/loop.html": `<h1>Bucle</h1><button ng-click="vm.spin()">Girar</button><p>Sigue aquí</p>`,
  "views/slow.html": `<h1>Lento</h1>`,
};

it("blank pages, redirects, endless loops, native dialogs and broken forms are written down and do not stop the run", async () => {
  const app = await serve(TROUBLE, { "vendor/angular.min.js": vendor("angular", "angular.min.js"), "vendor/angular-route.min.js": vendor("angular-route", "angular-route.min.js") });
  const set = fixtures(HANDLERS);
  set.handlers.push({ id: "slow", match: { method: "GET", urlPattern: "/api/slow" }, behavior: { kind: "static", response: { status: 200, json: {}, delayMs: 20_000 } }, version: 1, origin: "manual", evidence: [] });
  const run = await explore(app, sealFixtureSet(set), { explorer: { timeouts: { hangMs: 4_000, settleMs: 2_500, actionMs: 2_000 } } });
  assert.equal(run.status, "partial");
  assert.equal(run.stoppedBy, undefined);
  assert.deepEqual(Object.fromEntries(["/start", "/blank", "/loop", "/slow", "/moved"].map((p) => [p, state(run, p)?.status])), {
    "/start": "verified", "/blank": "unreachable", "/loop": "verified", "/slow": "unreachable", "/moved": "unreachable",
  });
  const outcome = (handler: string) => run.transitions.find((t) => t.action.locator?.selector?.includes(handler) || t.action.inventoryActionId === app.inventory.actions.find((a) => a.handler?.includes(handler))?.id)?.outcome;
  assert.equal(outcome("vm.popup()")?.kind, "no-change");
  assert.equal(outcome("vm.ask()")?.kind, "no-change", "a question of the browser is answered with no");
  assert.deepEqual(outcome("vm.leave()"), { kind: "failed", error: "sale de la aplicación" });
  assert.equal(outcome("vm.fetch()")?.kind, "blocked");
  assert.equal(outcome("vm.more()")?.kind, "changed");
  assert.match(JSON.stringify(outcome("vm.spin()")), /dejó de responder/);
  assert.match(JSON.stringify(outcome("vm.send()")), /no acepta los datos sintéticos/);
  for (const code of ["native-dialog", "popup-closed", "page-hung", "route-unreachable"]) assert.ok(codes(run).includes(code), `${code}: ${codes(run)}`);
  assert.deepEqual(app.hits.filter((h) => h.includes("/api/")), []);
});

it("an app without known routes is explored from its first page", async () => {
  const app = await serve({
    "index.html": `<!doctype html><html lang="es"><body><h1>Portada</h1><button id="open" onclick="document.getElementById('box').hidden=false">Abrir</button>
      <div id="box" role="dialog" aria-modal="true" hidden><h2>Aviso</h2><button id="close" onclick="this.parentElement.hidden=true">Cerrar</button></div></body></html>`,
  }, {});
  const run = await explore(app, fixtures([]), { inventory: { ...app.inventory, routePrefix: "", routes: [], components: [], actions: [], services: [], relations: [] } });
  assert.deepEqual(run.states.map((s) => [s.kind, s.status]), [["page", "verified"], ["modal", "verified"]]);
  assert.deepEqual(run.transitions.map((t) => t.outcome.kind), ["opened", "closed"]);
  assert.equal(run.status, "complete");
});

it("names are those the browser announces, a page that breaks is said, and the marks of a framework are not content", async () => {
  const app = await serve({
    "index.html": `<!doctype html><html lang="es"><head><style>.up{text-transform:uppercase} .icon::before{content:"\\e900"} .tag{display:block}</style></head><body data-reactroot="" ng-version="4.0.0"><h1 id=":r1:" ng-reflect-name="x">Portada</h1>
      <button data-i="1"><img src="data:," alt="Foto de Ana"> ana</button><button class="up">guardar</button><button><i class="icon"></i>Buscar</button><button><span class="tag">Dos</span><span class="tag">cajas</span></button>
      <p id="out"></p><script>document.querySelectorAll("button").forEach((b, i) => b.onclick = () => { document.getElementById("out").innerHTML = '<b role="status" id="s' + "abcd"[i] + '">' + i + "</b>"; }); throw new Error("se rompe");</script></body></html>`,
  }, {});
  const run = await explore(app, fixtures([]), { inventory: { ...app.inventory, routePrefix: "", routes: [], components: [], actions: [], services: [], relations: [] } });
  assert.deepEqual(run.transitions.map((t) => t.action.locator?.name).sort(), ["Buscar", "Dos cajas", "Foto de Ana ana", "guardar"]);
  assert.deepEqual(run.transitions.filter((t) => t.outcome.kind === "failed"), []);
  assert.match(run.diagnostics.find((d) => d.code === "page-error")?.message ?? "", /se rompe/);
  const dom = [...run.artifacts].filter(([path]) => /dom/.test(path)).map(([, data]) => data.toString()).join("\n");
  assert.ok(dom.includes('<h1 id="react-id">'), dom);
  assert.doesNotMatch(dom, /reactroot|ng-reflect|ng-version/);
});

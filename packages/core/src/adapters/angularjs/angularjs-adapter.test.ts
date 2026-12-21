import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalJson, routeId, storageLayout, type AnalyzeOutput, type InventoryAction, type SourceTree } from "../../contracts/index.js";
import { adapterConformance } from "../../contracts/testing/conformance.js";
import { memoryTree } from "../../contracts/testing/fakes.js";
import { BASE_COMMIT, HEAD_COMMIT, sampleRevision } from "../../contracts/testing/fixtures.js";
import { selectAdapter } from "../registry.js";
import { loadAnalysis, saveAnalysis } from "./analysis-cache.js";
import { AngularJsAdapter, MemoryFactStore } from "./angularjs-adapter.js";

const examples = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../examples");

/** Text files of some folders, later ones over earlier ones, as a revision. */
function folders(...dirs: string[]): Record<string, string> {
  const files: Record<string, string> = {};
  for (const dir of dirs) {
    for (const entry of readdirSync(join(examples, dir), { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile()) files[relative(join(examples, dir), path).split(sep).join("/")] = readFileSync(path, "utf8");
    }
  }
  return files;
}

const AGENDA_BASE = folders("fixtures/angularjs-agenda/base");
const AGENDA_HEAD = folders("fixtures/angularjs-agenda/base", "fixtures/angularjs-agenda/head");
const VAULT = folders("angularjs-demo/base", "angularjs-demo/feature");

const analyze = (tree: SourceTree, adapter = new AngularJsAdapter(), previous?: AnalyzeOutput): Promise<AnalyzeOutput> =>
  adapter.analyze({ revision: sampleRevision(tree.commit), tree, ...(previous ? { previous: { inventory: previous.inventory, fileHashes: previous.fileHashes } } : {}) });
/** Analysis of code written in the test. `app.js` starts with the module. */
const code = (js: string, more: Record<string, string> = {}): Promise<AnalyzeOutput> => analyze(memoryTree(BASE_COMMIT, { "app.js": `var app = angular.module("app", []);\n${js}`, ...more }));

const paths = (o: AnalyzeOutput): string[] => o.inventory.routes.map((r) => r.path);
const calls = (o: AnalyzeOutput): string[] => o.inventory.services.flatMap((s) => s.calls.map((c) => `${c.method} ${c.urlPattern}${c.resolved ? "" : " ?"}`)).sort();
const codes = (o: AnalyzeOutput): string[] => o.diagnostics.map((d) => d.code);
const action = (o: AnalyzeOutput, handler: string): InventoryAction => {
  const found = o.inventory.actions.find((a) => a.handler === handler);
  assert.ok(found, `no action ${handler} in ${o.inventory.actions.map((a) => a.handler).join(" | ")}`);
  return found;
};
/** Candidate targets by readable name. */
function targets(o: AnalyzeOutput, handler: string): string[] {
  const names = new Map<string, string>();
  for (const r of o.inventory.routes) names.set(r.id, r.path);
  for (const c of o.inventory.components) names.set(c.id, c.name);
  for (const c of o.inventory.services.flatMap((s) => s.calls)) names.set(c.id, `${c.method} ${c.urlPattern}`);
  return action(o, handler).candidateTargets.map((t) => (t.kind === "route" ? `route ${names.get(t.routeId)}` : t.kind === "modal" ? `modal ${names.get(t.componentId)}` : t.kind === "request" ? `request ${names.get(t.serviceCallId)}` : "unknown")).sort();
}
const related = (o: AnalyzeOutput, kind: string, from: string): string[] => {
  const names = new Map<string, string>([...o.inventory.components, ...o.inventory.services].map((c) => [c.id, c.name]));
  for (const r of o.inventory.routes) names.set(r.id, r.path);
  return o.inventory.relations.filter((r) => r.kind === kind && names.get(r.from) === from).map((r) => names.get(r.to)!).sort();
};

/** Every id used anywhere in the output exists: relations, targets, evidence and unknowns. */
function assertClosed(o: AnalyzeOutput): void {
  const { inventory } = o;
  const ids = new Set([...inventory.routes, ...inventory.components, ...inventory.actions, ...inventory.services, ...inventory.services.flatMap((s) => s.calls)].map((x) => x.id));
  const evidence = new Set(inventory.evidence.map((e) => e.id));
  const unknowns = new Set(o.unknowns.map((u) => u.id));
  assert.equal(ids.size, inventory.routes.length + inventory.components.length + inventory.actions.length + inventory.services.length + inventory.services.flatMap((s) => s.calls).length, "ids are unique");
  for (const r of inventory.relations) assert.ok(ids.has(r.from) && ids.has(r.to), `relation ${r.kind} points to something missing`);
  for (const r of inventory.routes) {
    for (const c of r.componentIds) assert.ok(ids.has(c));
    if (r.parentId) assert.ok(ids.has(r.parentId));
  }
  for (const a of inventory.actions) {
    assert.ok(ids.has(a.componentId));
    for (const t of a.candidateTargets) assert.ok(t.kind === "unknown" ? unknowns.has(t.unknownId) : ids.has(t.kind === "route" ? t.routeId : t.kind === "modal" ? t.componentId : t.serviceCallId));
  }
  const facts = [...inventory.routes, ...inventory.components, ...inventory.actions, ...inventory.services, ...inventory.services.flatMap((s) => s.calls), ...inventory.relations, ...o.unknowns];
  for (const f of facts) {
    assert.ok(f.evidence.length, "every finding has a source");
    for (const e of f.evidence) assert.ok(evidence.has(e));
  }
  for (const e of inventory.evidence) assert.ok(e.file && e.range && o.fileHashes[e.file], "evidence points to a file that was read");
  assert.deepEqual([...unknowns].sort(), inventory.unknownIds);
}

const BROKEN = {
  "app.js": 'angular.module("app", ["ngRoute"]).config(function ($routeProvider) {\n  $routeProvider.when("/ok", { template: "<p>ok</p>" });\n});\n',
  "broken.js": 'angular.module("app").controller("HalfCtrl", function ($http) {\n  this.load = function () { return $http.get("/api/half"); };\n  this.other = function ( { ;\n});\nfunction }{',
  "odd.html": '<div ng-click="save(">x</div><table><tr ng-click="a b c"></table></span>',
  "bower.json": "{ not json",
};

adapterConformance(() => new AngularJsAdapter(), [
  { name: "agenda base", tree: memoryTree(BASE_COMMIT, AGENDA_BASE), check: assertClosed },
  { name: "agenda head", tree: memoryTree(HEAD_COMMIT, AGENDA_HEAD), check: assertClosed },
  { name: "vault demo (ngRoute)", tree: memoryTree(BASE_COMMIT, VAULT), check: assertClosed },
  { name: "broken files", tree: memoryTree(BASE_COMMIT, BROKEN), check: assertClosed },
  { name: "empty repository", tree: memoryTree(BASE_COMMIT, {}), check: assertClosed },
]);

// ---------- fixture ----------

test("nested ui-router states: full path, parent, typed parameter and layout without URL", async () => {
  const o = await analyze(memoryTree(BASE_COMMIT, AGENDA_BASE));
  assert.deepEqual(paths(o), ["/contacts", "/contacts/:id", "/contacts/:id/history", "/reports"]);
  const detail = o.inventory.routes[1]!;
  assert.equal(detail.id, routeId("/contacts/:id"));
  assert.equal(detail.name, "app.contacts.detail");
  assert.equal(detail.parentId, routeId("/contacts"));
  assert.deepEqual(detail.params, [{ name: "id", optional: false, example: "1" }]);
  assert.deepEqual(related(o, "route-renders", "/contacts"), ["ContactListController", "ShellController"]);
  assert.deepEqual(related(o, "route-renders", "/contacts/:id/history"), ["contactHistory"]);
  assert.equal(o.inventory.routePrefix, "#!");
});

test("requests behind a wrapper are listed with the URL of each caller", async () => {
  const o = await analyze(memoryTree(BASE_COMMIT, AGENDA_BASE));
  assert.deepEqual(calls(o), ["DELETE /api/contacts/:id", "GET ** ?", "GET /api/contacts", "GET /api/contacts/:contactId/notes", "GET /api/contacts/:id", "POST /api/logout"]);
});

test("a dynamic endpoint is an Unknown with its source, not a guess", async () => {
  const o = await analyze(memoryTree(BASE_COMMIT, AGENDA_BASE));
  const unknown = o.unknowns.find((u) => u.category === "dynamic-endpoint")!;
  assert.equal(unknown.producer, "w1:angularjs");
  assert.equal(unknown.fragments[0]!.file, "app/reports/reports.controller.js");
  assert.equal(unknown.fragments[0]!.range!.startLine, 5);
  const call = o.inventory.services.flatMap((s) => s.calls).find((c) => !c.resolved)!;
  assert.equal(call.unknownId, unknown.id);
  assert.ok(o.diagnostics.some((d) => d.code === "dynamic-endpoint" && d.file === "app/reports/reports.controller.js"));
});

test("actions reach dialogs, requests and routes through controllers, services and & bindings", async () => {
  const o = await analyze(memoryTree(BASE_COMMIT, AGENDA_BASE));
  assert.deepEqual(targets(o, "vm.confirmDelete()"), ["modal DeleteContactController", "request DELETE /api/contacts/:id", "route /contacts"]);
  assert.equal(action(o, "vm.confirmDelete()").destructive, true);
  assert.deepEqual(targets(o, "$ctrl.onOpen({ contact: $ctrl.contact })"), ["route /contacts/:id"]);
  assert.equal(action(o, "$ctrl.onOpen({ contact: $ctrl.contact })").locator?.testId, "contact-row");
  assert.deepEqual(targets(o, "vm.askExport()"), ["modal export-dialog"]);
  assert.deepEqual(targets(o, "vm.closeExport()"), [], "setting null closes the dialog");
  assert.equal(action(o, "shell.logout()").destructive, false, "a session request does not change data");
  assert.deepEqual(targets(o, "^"), ["route /contacts"], "relative ui-sref");
  const note = o.inventory.evidence.find((e) => e.id === action(o, "vm.confirmDelete()").evidence[0])!.note;
  assert.equal(note, "Visible when: vm.contact");
  assert.deepEqual(related(o, "component-uses-service", "ContactDetailController"), ["ContactsService", "backend"]);
});

test("each commit has its own inventory: added and removed routes, CSS changes nothing", async () => {
  const base = await analyze(memoryTree(BASE_COMMIT, AGENDA_BASE));
  const head = await analyze(memoryTree(HEAD_COMMIT, AGENDA_HEAD));
  assert.deepEqual(paths(head).filter((p) => !paths(base).includes(p)), ["/settings"]);
  assert.deepEqual(paths(base).filter((p) => !paths(head).includes(p)), ["/contacts/:id/history"]);
  assert.ok(head.inventory.evidence.every((e) => e.commit === HEAD_COMMIT));
  const css = await analyze(memoryTree(HEAD_COMMIT, { ...AGENDA_BASE, "app/style.css": "body { color: red; }" }));
  const strip = (o: AnalyzeOutput): unknown => ({ routes: o.inventory.routes.map((r) => r.id), actions: o.inventory.actions.map((a) => a.id), calls: calls(o) });
  assert.deepEqual(strip(css), strip(base));
});

// ---------- incremental ----------

test("with a previous analysis only the changed files are parsed and the output is the same", async () => {
  const adapter = new AngularJsAdapter();
  const base = await analyze(memoryTree(BASE_COMMIT, AGENDA_BASE), adapter);
  assert.equal(base.stats.filesReused, 0);
  const incremental = await analyze(memoryTree(HEAD_COMMIT, AGENDA_HEAD), adapter, base);
  const full = await analyze(memoryTree(HEAD_COMMIT, AGENDA_HEAD));
  // app.routes.js changes; the two files of settings are new.
  assert.equal(incremental.stats.filesParsed, 3);
  assert.equal(incremental.stats.filesReused, full.stats.filesParsed - 3);
  assert.equal(canonicalJson({ ...incremental, stats: null }), canonicalJson({ ...full, stats: null }));
});

test("a change in a file that others depend on reaches them without parsing them again", async () => {
  const adapter = new AngularJsAdapter();
  const base = await analyze(memoryTree(BASE_COMMIT, AGENDA_BASE), adapter);
  const moved = { ...AGENDA_BASE, "app/app.module.js": AGENDA_BASE["app/app.module.js"]!.replace('"/api"', '"/v2"') };
  const next = await analyze(memoryTree(HEAD_COMMIT, moved), adapter, base);
  assert.equal(next.stats.filesParsed, 1);
  assert.ok(calls(next).includes("GET /v2/contacts/:id"));
  assert.ok(!calls(next).some((c) => c.includes("/api/")));
});

test("a previous analysis of another adapter version is ignored", async () => {
  const adapter = new AngularJsAdapter();
  const base = await analyze(memoryTree(BASE_COMMIT, AGENDA_BASE), adapter);
  const old = { ...base, inventory: { ...base.inventory, adapter: { id: "angularjs", version: "0.0.1" } } };
  assert.equal((await analyze(memoryTree(HEAD_COMMIT, AGENDA_BASE), adapter, old)).stats.filesReused, 0);
});

test("the stored analysis is read back, feeds the next commit and is discarded when damaged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-w1-"));
  try {
    mkdirSync(join(dir, ".chipchop"));
    writeFileSync(join(dir, ".chipchop", ".gitignore"), "runs/");
    const store = new MemoryFactStore();
    const base = await analyze(memoryTree(BASE_COMMIT, AGENDA_BASE), new AngularJsAdapter({ facts: store }));
    await saveAnalysis(dir, base, store);
    await saveAnalysis(dir, base, store);
    assert.equal(readFileSync(join(dir, ".chipchop", ".gitignore"), "utf8"), "runs/\ncache/\nsnapshots/\ncomparisons/\nmetrics/\nlayout.json\n");

    const fresh = new MemoryFactStore();
    const loaded = await loadAnalysis(dir, BASE_COMMIT, fresh);
    assert.equal(canonicalJson(loaded!.output), canonicalJson(base));
    const next = await new AngularJsAdapter({ facts: fresh }).analyze({ revision: sampleRevision(HEAD_COMMIT), tree: memoryTree(HEAD_COMMIT, AGENDA_HEAD), previous: loaded!.previous });
    assert.equal(next.stats.filesParsed, 3);

    assert.equal(await loadAnalysis(dir, HEAD_COMMIT), undefined);
    writeFileSync(storageLayout(dir).cache.inventory(BASE_COMMIT, "angularjs", new AngularJsAdapter().version), '{"output":{}}');
    assert.equal(await loadAnalysis(dir, BASE_COMMIT), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credentials written in the code do not reach the stored analysis", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-w1-"));
  try {
    const store = new MemoryFactStore();
    const tree = memoryTree(BASE_COMMIT, { "app.js": `angular.module("a", []).constant("CFG", { apiKey: "hunter2", root: "https://u:hunter2@h.example/v1" }).constant("AUTH_TOKEN", "hunter2")
      .service("s", function ($http, CFG) { this.password = "hunter2"; this.go = function () { return $http.get(CFG.root + "/x?key=" + CFG.apiKey); }; });` });
    const o = await analyze(tree, new AngularJsAdapter({ facts: store }));
    await saveAnalysis(dir, o, store);
    assert.deepEqual(calls(o), ["GET https://h.example/v1/x"]);
    assert.ok(!readFileSync(storageLayout(dir).cache.inventory(BASE_COMMIT, "angularjs", new AngularJsAdapter().version), "utf8").includes("hunter2"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- robustness ----------

test("a file with a syntax error is reported and its readable part is kept", async () => {
  const o = await analyze(memoryTree(BASE_COMMIT, BROKEN));
  assert.deepEqual(paths(o), ["/ok"]);
  assert.ok(o.diagnostics.some((d) => d.code === "parser-syntax-error" && d.level === "error" && d.file === "broken.js"));
  assert.ok(o.unknowns.some((u) => u.fragments[0]!.file === "broken.js"));
  assert.ok(calls(o).includes("GET /api/half"));
  assert.ok(codes(o).includes("manifest-invalid"));
});

test("a file that cannot be read does not stop the analysis", async () => {
  const tree = memoryTree(BASE_COMMIT, AGENDA_BASE);
  const o = await analyze({ ...tree, read: async (p) => { if (p.endsWith("list.html")) throw new Error("bad object"); return tree.read(p); } });
  assert.ok(o.diagnostics.some((d) => d.code === "file-unreadable" && d.file === "app/contacts/list.html"));
  assert.equal(o.inventory.routes.length, 4);
});

test("an aborted analysis stops", async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(new AngularJsAdapter().analyze({ revision: sampleRevision(), tree: memoryTree(BASE_COMMIT, AGENDA_BASE), signal }));
});

test("variables that depend on each other do not hang the analysis", async () => {
  const rounds = Array.from({ length: 64 }, (_, i) => `${"abcd"[i % 4]} = ff(a + b, b + c, c + d, d + a, x[${i}]);`).join("\n");
  const started = Date.now();
  const o = await code(`app.factory("md5", function () { var a = 1, b = 2, c = 3, d = 4; function ff(q, r, s, t, u) { return q + r + s + t + u; }\n return function (x) { ${rounds} return a + b + c + d; }; });`);
  assert.equal(o.inventory.services[0]!.name, "md5");
  assert.ok(Date.now() - started < 5000);
});

// ---------- routes ----------

test("ngRoute: optional and rest parameters, redirects and fallback", async () => {
  const o = await code(`app.config(["$routeProvider", "$locationProvider", function (r, l) {
    l.html5Mode({ enabled: true });
    r.when("/a/:id?", { template: "<p></p>" }).when("/files/:path*", {}).when("/old", { redirectTo: "/a" }).otherwise("/a");
  }]);`);
  assert.deepEqual(paths(o), ["/a/:id?", "/files/:path", "/old"]);
  assert.equal(o.inventory.routes[0]!.params[0]!.optional, true);
  assert.equal(o.inventory.routes[2]!.redirectTo, "/a");
  assert.equal(o.inventory.routePrefix, "");
  assert.ok(codes(o).includes("default-route"));
});

test("route tables: forEach over a literal list, helper of states and nested children", async () => {
  const o = await code(`
    var table = [{ path: "/one", config: { template: "1" } }, { path: "/two", config: { template: "2" } }];
    app.config(function ($routeProvider) { table.forEach(function (r) { $routeProvider.when(r.path, r.config); }); });
    app.run(function (routerHelper) { routerHelper.configureStates(getStates(), "/three"); });
    function getStates() { return [{ state: "three", config: { url: "/three", template: "3" } }]; }
    app.config(function (stateHelperProvider) {
      stateHelperProvider.state({ name: "root", url: "/root", children: [{ name: "leaf", url: "/leaf" }] });
    });`);
  assert.deepEqual(paths(o), ["/one", "/root", "/root/leaf", "/three", "/two"]);
  assert.equal(o.inventory.routes.find((r) => r.path === "/root/leaf")!.name, "root.leaf");
});

test("ui-router: absolute URLs, regular expressions with braces, future states and orphan states", async () => {
  const o = await code(`app.config(function ($stateProvider) {
    $stateProvider.state("a", { url: "/a" })
      .state("a.b", { url: "^/b/{code:[0-9]{1,8}}?q" })
      .state("lazy.**", { url: "/lazy", lazyLoad: function () {} })
      .state("missing.child", { url: "/child" })
      .state(window.extra);
  });`);
  assert.deepEqual(paths(o), ["/a", "/b/:code", "/lazy"]);
  assert.equal(o.inventory.routes.find((r) => r.path === "/lazy")!.lazy, true);
  assert.deepEqual(codes(o).filter((c) => /state/.test(c)).sort(), ["dynamic-state", "parent-state-not-found"]);
});

test("ui-router: example values satisfy the declared type, also in inherited parameters", async () => {
  const o = await code(`app.config(function ($stateProvider) {
    $stateProvider.state("day", { url: "/day/{on:date}" }).state("day.tag", { url: "/{tag:[a-z]+}" }).state("odd", { url: "/odd/{code:[A-Z]{3}}" });
  });`);
  const params = (path: string): unknown => o.inventory.routes.find((r) => r.path === path)!.params;
  assert.deepEqual(params("/day/:on/:tag"), [{ name: "on", optional: false, example: "2026-01-15" }, { name: "tag", optional: false, example: "example" }]);
  assert.deepEqual(params("/odd/:code"), [{ name: "code", optional: false }]);
});

test("an abstract parent and its child with an empty URL are one route, named after the visible one", async () => {
  const o = await code(`app.config(function ($stateProvider) {
    $stateProvider.state("shop", { url: "/shop", abstract: true, template: "<ui-view></ui-view>" }).state("shop.home", { url: "", template: "<p>home</p>" });
  });`);
  assert.equal(o.inventory.routes.length, 1);
  assert.equal(o.inventory.routes[0]!.abstract, false);
  assert.equal(o.inventory.routes[0]!.name, "shop.home");
});

test("a state that opens a dialog in onEnter shows that dialog", async () => {
  const o = await code(`app.config(function ($stateProvider) {
    $stateProvider.state("users", { url: "/users", template: "<p></p>" }).state("users.new", { url: "/new", onEnter: ["$state", "$uibModal", function ($state, $uibModal) {
      $uibModal.open({ template: "<p>New</p>", controller: "NewUser" }).result.then(function () { $state.go("^"); });
    }] });
  }).controller("NewUser", function () {});`);
  assert.deepEqual(related(o, "route-renders", "/users/new"), ["NewUser"]);
});

test("the URL prefix follows $locationProvider or the AngularJS version", async () => {
  const pkg = (v: string): Record<string, string> => ({ "package.json": JSON.stringify({ dependencies: { angular: v } }) });
  assert.equal((await code("", pkg("~1.5.8"))).inventory.routePrefix, "#");
  assert.equal((await code("", pkg("^1.7.0"))).inventory.routePrefix, "#!");
  assert.equal((await code('app.config(function ($locationProvider) { $locationProvider.hashPrefix(""); });', pkg("1.8.3"))).inventory.routePrefix, "#");
});

// ---------- requests ----------

test("$http, $resource, fetch and jQuery calls with constants, templates and local helpers", async () => {
  const o = await code(`
    app.constant("CFG", { api: { root: "https://user:secret@api.example.com/v1" } });
    app.service("a", function ($http, CFG) {
      var base = CFG.api.root + "/items";
      this.one = function (item) { return $http.get(base + "/" + encodeURIComponent(item.id)); };
      this.page = function (n) { return $http.get(\`\${base}?page=\${n}\`); };
      this.drop = (id) => $http["delete"]([base, id].join("/"));
      this.save = function (d) { return $http({ method: "put", url: url("x"), data: d }); };
      function url(part) { return "/local/" + part + "/save"; }
      this.either = function (all) { return $http.get(all ? "/all" : "/mine"); };
    });
    app.factory("Users", function ($resource) { return $resource("/users/:id", {}, { block: { method: "POST", url: "/users/:id/block" } }); });
    app.controller("C", function (Users, $scope) {
      Users.query(); $scope.user = Users.get({ id: 1 });
      $scope.block = function () { Users.block(); };
      $scope.raw = function () { fetch("/raw", { method: "PATCH" }); $.getJSON("/legacy"); };
    });`);
  assert.deepEqual(calls(o), [
    "DELETE https://api.example.com/v1/items/:id", "GET /all", "GET /legacy", "GET /mine", "GET /users", "GET /users/:id", "GET https://api.example.com/v1/items",
    "GET https://api.example.com/v1/items/:id", "PATCH /raw", "POST /users/:id/block", "PUT /local/x/save",
  ]);
  assert.ok(!canonicalJson(o).includes("secret"), "credentials in a URL never reach the output");
});

test("a request made in a controller belongs to a service of its own", async () => {
  const o = await code('app.controller("C", function ($http) { $http.get("/api/me"); });');
  assert.deepEqual(related(o, "component-uses-service", "C"), ["C:$http"]);
});

test("destructive: changes of data, not sessions; a parameter called login is not a session", async () => {
  const o = await code(`app.controller("C", function ($http, $scope) {
    $scope.enter = function () { $http.post("/api/login"); };
    $scope.disable = function (u) { $http.put("/api/users/" + u.login, {}); };
    $scope.create = function (u) { $http.post("/api/users/" + u.login, {}); };
  });`, { "index.html": '<html ng-app><body ng-controller="C"><i ng-click="enter()"></i><i ng-click="disable(u)"></i><i ng-click="create(u)"></i><i ng-click="deleteAll()"></i></body></html>' });
  assert.deepEqual(["enter()", "disable(u)", "create(u)", "deleteAll()"].map((h) => action(o, h).destructive), [false, true, true, true]);
});

// ---------- components and templates ----------

test("ES modules: imported controllers, components, templates and API functions", async () => {
  const o = await analyze(memoryTree(BASE_COMMIT, {
    "src/index.js": 'import angular from "angular";\nimport { list } from "./list/list.component";\nimport Ctrl from "./ctrl.js";\nangular.module("m", []).component("list", list).controller("Ctrl", Ctrl).controller("Old", require("./old"));',
    "src/list/list.component.js": 'import template from "./list.html";\nimport { load } from "../api";\nclass ListCtrl { refresh() { return load("open"); } }\nexport const list = { template, controller: ListCtrl };',
    "src/list/list.html": '<button ng-click="$ctrl.refresh()">Refresh</button>',
    "src/api.ts": "import { ROOT } from './config';\nexport const load = (kind: string) => fetch(`${ROOT}/items/${kind}`);",
    "src/config.ts": "export const ROOT = '/api';",
    "src/ctrl.js": "export default class { constructor($state) { 'ngInject'; } }",
    "src/old.js": 'module.exports = function ($http) { $http.get("/old"); };',
  }));
  assert.deepEqual(o.inventory.components.map((c) => `${c.kind} ${c.name}`), ["component list", "controller Ctrl", "controller Old"]);
  assert.equal(o.inventory.components[0]!.templateFile, "src/list/list.html");
  assert.deepEqual(targets(o, "$ctrl.refresh()"), ["request GET /api/items/:kind"]);
  assert.ok(calls(o).includes("GET /old"));
});

test("inline templates, $templateCache, ng-include, nested controllers and directives", async () => {
  const o = await code(`
    app.controller("Outer", function ($scope) { $scope.go = function () {}; });
    app.controller("Inner", function ($http) { this.save = function () { $http.post("/save"); }; });
    app.run(function ($templateCache) { $templateCache.put("cached.html", '<a ng-click="go()">Go</a>'); });
    app.directive("dropZone", function ($http) {
      return { restrict: "A", link: function (scope, element) { element.on("drop", function () { $http.post("/upload"); }); } };
    });`, {
    "index.html": `<html ng-app="app"><body ng-controller="Outer">
      <div data-ng-controller="Inner as inner"><button x-ng-click="inner.save()">Save</button><i drop-zone></i></div>
      <div ng-include="'cached.html'"></div><ng-include src="'part.html'"></ng-include><div ng-include="chosen"></div>
      <script type="text/ng-template" id="part.html"><b ng-click="go()">Part</b></script></body></html>`,
  });
  assert.deepEqual(targets(o, "inner.save()"), ["request POST /save"]);
  assert.deepEqual(related(o, "component-contains", "Outer"), ["Inner", "cached.html", "part.html"]);
  assert.deepEqual(related(o, "component-contains", "Inner"), ["dropZone"]);
  assert.deepEqual(targets(o, 'element.on("drop")'), ["request POST /upload"]);
  assert.equal(codes(o).filter((c) => c === "dynamic-template").length, 1);
  assert.ok(!codes(o).includes("handler-not-found"));
});

test("a template that includes itself, directly or through another, ends and is reported", async () => {
  const o = await code('app.controller("NodeCtrl", function () { this.open = function () {}; });', {
    "tree.html": `<li ng-controller="NodeCtrl as n"><a ng-click="n.open()">x</a><div ng-include="'branch.html'"></div></li>`,
    "branch.html": `<ul ng-controller="NodeCtrl as b"><li ng-include="'tree.html'"></li></ul>`,
    "index.html": `<div ng-app="app"><div ng-include="'tree.html'"></div></div>`,
  });
  assertClosed(o);
  assert.ok(codes(o).includes("recursive-template"));
  assert.ok(action(o, "n.open()"));
});

test("templates that are missing, ambiguous or in Pug are reported", async () => {
  const o = await code('app.config(function ($routeProvider) { $routeProvider.when("/x", { templateUrl: "x.html" }).when("/y", { templateUrl: "y.html" }); });', {
    "a/y.html": "<p></p>", "b/y.html": "<p></p>", "x.pug": "p",
  });
  for (const c of ["template-not-found", "ambiguous-template", "template-language-unsupported"]) assert.ok(codes(o).includes(c), c);
});

test("locators prefer a test id, then role and fixed name, and always keep the attribute", async () => {
  const o = await code('app.controller("C", function ($scope) { $scope.a = $scope.b = $scope.c = function () {}; });', {
    "index.html": '<html ng-app><body ng-controller="C"><button data-testid="t" ng-click="a()">A</button><button ng-click="b(\'x\')">{{ label }}</button><a href="" ng-click="c()" aria-label="Close">x</a></body></html>',
  });
  assert.deepEqual(action(o, "a()").locator, { testId: "t", role: "button", name: "A", selector: 'button[ng-click="a()"]' });
  assert.deepEqual(action(o, "b('x')").locator, { selector: "button[ng-click=\"b('x')\"]" });
  assert.deepEqual(action(o, "c()").locator, { role: "link", name: "Close", selector: 'a[ng-click="c()"]' });
});

test("links and $location: parameters match, fixed segments win, other pages are left out", async () => {
  const o = await code(`app.config(function ($routeProvider) { $routeProvider.when("/u/:id", {}).when("/u/new", {}); });
    app.controller("C", function ($scope, $location, $rootScope) {
      $scope.open = function (u) { $location.path("/u/" + u.id); };
      $scope.nowhere = function () { $location.path("/nope"); };
      $scope.tell = function () { $rootScope.$broadcast("opened"); };
      $rootScope.$on("opened", function () { $location.path("/u/new"); });
    });`, {
    "index.html": `<html ng-app><body ng-controller="C"><a href="#!/u/new">New</a><a ng-href="#!/u/{{u.id}}">U</a><a href="/logout">Out</a><a href="#top">Top</a>
      <i ng-click="open(u)"></i><i ng-click="nowhere()"></i><i ng-click="tell()"></i></body></html>`,
  });
  assert.deepEqual(targets(o, "#!/u/new"), ["route /u/new"]);
  assert.deepEqual(targets(o, "#!/u/{{u.id}}"), ["route /u/:id"]);
  assert.deepEqual(targets(o, "open(u)"), ["route /u/:id"]);
  assert.deepEqual(targets(o, "nowhere()"), ["unknown"]);
  assert.deepEqual(targets(o, "tell()"), ["route /u/new"], "through $broadcast and $on");
  assert.ok(!o.inventory.actions.some((a) => a.handler === "/logout" || a.handler === "#top"));
});

test("guards, native dialogs and direct sockets are announced", async () => {
  const o = await code(`app.run(function ($rootScope, $location) { $rootScope.$on("$routeChangeStart", function () { $location.path("/login"); }); });
    app.controller("C", function ($window) { this.x = function () { if ($window.confirm("?")) new WebSocket("ws://x"); }; });`);
  assert.ok(o.unknowns.some((u) => u.category === "auth-flow"));
  assert.ok(codes(o).includes("native-dialog"));
  assert.ok(codes(o).includes("unsupported-protocol"));
});

// ---------- detection ----------

test("detect: AngularJS by manifest or page, not Angular or React", async () => {
  const adapter = new AngularJsAdapter();
  const found = await adapter.detect(memoryTree(BASE_COMMIT, AGENDA_BASE));
  assert.equal(found?.name, "AngularJS 1.8.3 + ui-router");
  assert.equal(found?.confidence, "high");
  assert.equal((await adapter.detect(memoryTree(BASE_COMMIT, VAULT)))?.framework, "angularjs");
  for (const deps of [{ "@angular/core": "18" }, { react: "18" }, {}]) {
    assert.equal(await adapter.detect(memoryTree(BASE_COMMIT, { "package.json": JSON.stringify({ dependencies: deps }), "a.js": "x()" })), null);
  }
});

test("registry: picks the AngularJS adapter or none", async () => {
  assert.equal((await selectAdapter(memoryTree(BASE_COMMIT, AGENDA_BASE)))?.adapter.id, "angularjs");
  assert.equal(await selectAdapter(memoryTree(BASE_COMMIT, { "a.py": "" })), undefined);
});

test("recipe: only when the repository leaves no doubt", async () => {
  const adapter = new AngularJsAdapter();
  const recipe = await adapter.detectRecipe(memoryTree(BASE_COMMIT, { ...AGENDA_BASE, "package-lock.json": "{}", ".nvmrc": "v18.20.0\n" }));
  assert.deepEqual(recipe?.serve, { kind: "static", dir: ".", entry: "index.html", historyFallback: false });
  assert.equal(recipe?.install, "npm ci");
  assert.equal(recipe?.nodeVersion, "18.20.0");
  assert.match(recipe!.lockfileHash!, /^sha256:/);
  const scripts = (s: object): Record<string, string> => ({ "client/package.json": JSON.stringify({ dependencies: { angular: "1.8.3" }, scripts: s, engines: { node: ">=8" } }), "client/yarn.lock": "" });
  const served = await adapter.detectRecipe(memoryTree(BASE_COMMIT, scripts({ build: "gulp", start: "http-server dist -p 9001" })));
  assert.deepEqual(served?.serve, { kind: "command", command: "yarn run start", url: "http://localhost:9001" });
  assert.equal(served?.cwd, "client");
  assert.equal(served?.build, "yarn run build");
  assert.equal(served?.nodeVersion, undefined, "a range is not a version");
  assert.equal(await adapter.detectRecipe(memoryTree(BASE_COMMIT, scripts({ start: "gulp serve" }))), null);
  assert.equal(await adapter.detectRecipe(memoryTree(BASE_COMMIT, VAULT)), null, "vendor/ is created by a script");
});

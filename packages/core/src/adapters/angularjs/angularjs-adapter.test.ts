import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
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

test("a stored analysis that was edited or cut is not used, and only its owner can read it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-w1-"));
  try {
    const store = new MemoryFactStore();
    await saveAnalysis(dir, await analyze(memoryTree(BASE_COMMIT, AGENDA_BASE), new AngularJsAdapter({ facts: store })), store);
    const path = storageLayout(dir).cache.inventory(BASE_COMMIT, "angularjs", new AngularJsAdapter().version);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
    const good = readFileSync(path, "utf8");
    const edits: Record<string, (data: { facts: Record<string, unknown>; checksum?: string }) => void> = {
      "a fact with another shape": (d) => { d.facts["app/app.routes.js"] = { type: "js" }; },
      "a fact is missing": (d) => { delete d.facts["app/app.routes.js"]; },
      "no facts": (d) => { d.facts = {}; },
      "no checksum": (d) => { delete d.checksum; },
    };
    for (const [name, edit] of Object.entries(edits)) {
      const data = JSON.parse(good) as Parameters<typeof edit>[0];
      edit(data);
      writeFileSync(path, JSON.stringify(data));
      const fresh = new MemoryFactStore();
      assert.equal(await loadAnalysis(dir, BASE_COMMIT, fresh), undefined, name);
    }
    writeFileSync(path, good.slice(0, good.length / 2));
    assert.equal(await loadAnalysis(dir, BASE_COMMIT), undefined, "cut");
    writeFileSync(path, good);
    assert.ok(await loadAnalysis(dir, BASE_COMMIT));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what looks like a credential is not kept, whatever its name; prose neither", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-w1-"));
  try {
    // Built here so that no scanner takes them for real ones.
    const secrets = ["eyJ" + "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIx", "AK" + "IAABCDEFGHIJKLMNOP", "0123456789abcdef".repeat(2), "aB3".repeat(9), "-----BEGIN" + " PRIVATE KEY-----x"];
    const store = new MemoryFactStore();
    const o = await analyze(memoryTree(BASE_COMMIT, {
      "app.js": `angular.module("a", []).constant("CFG", { ${secrets.map((s, i) => `k${i}: "${s}"`).join(", ")}, root: "/api/v2/contactDetails", legal: "This long paragraph is shown in the footer of every page" })
        .controller("C", function ($http, CFG) { this.go = function () { $http.get(CFG.root + "/list?sort=name&api_key=hunter2"); $http.get("/x/${secrets[3]}"); }; });`,
      "a.html": `<a ng-controller="C" href="/r?token=hunter2">x</a>`,
    }), new AngularJsAdapter({ facts: store }));
    await saveAnalysis(dir, o, store);
    assert.deepEqual(calls(o), ["GET /api/v2/contactDetails/list", "GET /x/:redacted"]);
    const names = await code(`app.config(function ($stateProvider) { $stateProvider.state("contactDetailsEditStep2Of3Form", { url: "/a" }); });`);
    assert.equal(names.inventory.routes[0]!.name, "contactDetailsEditStep2Of3Form", "a long name is not a secret");
    const stored = readFileSync(storageLayout(dir).cache.inventory(BASE_COMMIT, "angularjs", new AngularJsAdapter().version), "utf8");
    for (const s of [...secrets, "hunter2", "This long paragraph"]) assert.ok(!stored.includes(s), s);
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
  assert.deepEqual(paths(o), ["/a/:id?", "/files/:path*", "/old"]);
  assert.equal(o.inventory.routes[0]!.params[0]!.optional, true);
  assert.equal(o.inventory.routes[2]!.redirectTo, "/a");
  assert.equal(o.inventory.routePrefix, "");
  assert.ok(codes(o).includes("default-route"));
});

test("ngRoute: a link with several segments leads to the route with a rest parameter", async () => {
  const o = await code(`app.config(function ($routeProvider) {
    $routeProvider.when("/", { template: '<a href="#!/files/a/b">b</a> <a href="#!/files/a/b/edit">edit</a> <a href="#!/docs">docs</a>' })
      .when("/files/:rest*/edit", { template: "<p></p>" }).when("/files/:rest*", { template: "<p></p>" }).when("/docs/:rest*?", { template: "<p></p>" });
  });`);
  assert.deepEqual(paths(o), ["/", "/docs/:rest*", "/files/:rest*", "/files/:rest*/edit"]);
  assert.equal(o.inventory.routes.find((r) => r.path === "/docs/:rest*")?.params[0]?.optional, true);
  const targets = o.inventory.actions.flatMap((a) => a.candidateTargets);
  for (const path of ["/files/:rest*", "/files/:rest*/edit", "/docs/:rest*"]) assert.ok(JSON.stringify(targets).includes(routeId(path)), path);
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

test("routes registered in app.config.js and similar files are found; tool configuration is not read", async () => {
  const route = (url: string): string => `angular.module("app").config(function ($stateProvider) { $stateProvider.state("${url.slice(1)}", { url: "${url}" }); });`;
  const o = await code("", {
    "app.config.js": route("/a"), "core/router.config.js": route("/b"), "routes.config.ts": route("/c"), "app.conf.js": route("/d"), "karma.controller.js": route("/e"),
    "karma.conf.js": route("/no1"), "webpack.config.js": route("/no2"), "webpack.prod.js": route("/no3"), "protractor.conf.js": route("/no4"), "gulpfile.js": route("/no5"), "eslint.config.mjs": route("/no6"),
  });
  assert.deepEqual(paths(o), ["/a", "/b", "/c", "/d", "/e"]);
});

test("ui-router: example values satisfy the declared type, also in inherited parameters", async () => {
  const o = await code(`app.config(function ($stateProvider) {
    $stateProvider.state("day", { url: "/day/{on:date}" }).state("day.tag", { url: "/{tag:[a-z]+}" }).state("odd", { url: "/odd/{code:[A-Z]{3}}" });
  });`);
  const params = (path: string): unknown => o.inventory.routes.find((r) => r.path === path)!.params;
  assert.deepEqual(params("/day/:on/:tag"), [{ name: "on", optional: false, example: "2026-01-15" }, { name: "tag", optional: false, example: "example" }]);
  assert.deepEqual(params("/odd/:code"), [{ name: "code", optional: false }]);
});

test("a lazy state is completed by the file that registers it, with the requests of its inline controller", async () => {
  const future = 'angular.module("app").config(function ($stateProvider) { $stateProvider.state("stats.**", { url: "/stats", lazyLoad: function () {} }); });';
  const lazy = `window.lazyStats = { register: function (registry) {
    registry.register({ name: "stats", url: "/stats", template: "<a ng-click='vm.reload()'>x</a>", controllerAs: "vm", controller: ["$http", function ($http) {
      this.reload = function () { $http.post("/api/stats/refresh"); };
      $http.get("/api/stats");
    }] });
    registry.register({ name: "plugin", version: 2 });
    events.register("stats", { url: "/not-a-state" });
  } };`;
  for (const names of [["a.js", "b.js"], ["b.js", "a.js"]]) {
    const o = await code("", { [names[0]!]: future, [names[1]!]: lazy });
    assertClosed(o);
    assert.deepEqual(paths(o), ["/stats"]);
    assert.equal(o.inventory.routes[0]!.lazy, true);
    assert.deepEqual(calls(o), ["GET /api/stats", "POST /api/stats/refresh"]);
    assert.deepEqual(targets(o, "vm.reload()"), ["request POST /api/stats/refresh"]);
    assert.ok(!codes(o).includes("duplicate-state"));
    assert.equal(o.inventory.evidence.find((e) => o.inventory.routes[0]!.evidence.includes(e.id))!.confidence, "medium");
  }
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

test("the URL prefix follows the AngularJS version that is installed, not the lowest one declared", async () => {
  const prefix = async (range: string, files: Record<string, string> = {}, at = ""): Promise<string> =>
    (await code("", { [`${at}package.json`]: JSON.stringify({ dependencies: { angular: range } }), ...files })).inventory.routePrefix;
  const open = ["^1.5.0-rc.2", "^1.5.0", ">=1.4", "> 1.4.0", "1.x", "1", "~1", "*", "latest", ">=1.2 <2", "~1.4.0 || ^1.5.0", "npm:angular@^1.5.0"];
  for (const range of open) assert.equal(await prefix(range), "#!", range);
  const old = ["1.5.8", "=1.5.8", "~1.5", "1.5.x", ">=1.4 <1.6", ">=1.4 <1.6.0", ">=1.2.0 <=1.5.11", "1.2 - 1.5", "~1.4.0 || ~1.5.0", "git+https://github.com/angular/bower-angular.git#v1.5.8"];
  for (const range of old) assert.equal(await prefix(range), "#", range);
  assert.equal(await prefix(">=1.4 <1.6.5"), "#!");

  const locks: [string, string][] = [
    ["package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/angular": { version: "1.5.11" } } })],
    ["npm-shrinkwrap.json", JSON.stringify({ lockfileVersion: 1, dependencies: { angular: { version: "1.5.11" } } })],
    ["yarn.lock", 'angular-route@^1.5.0:\n  version "1.8.3"\n\nangular@^1.5.0:\n  version "1.5.11"\n\nangular@~1.7.0:\n  version "1.7.9"\n'],
    ["yarn.lock", '"angular@npm:^1.5.0":\n  version: 1.5.11\n'],
    ["pnpm-lock.yaml", "lockfileVersion: 5.4\nspecifiers:\n  angular: ^1.5.0\ndependencies:\n  angular: 1.5.11\n"],
    ["pnpm-lock.yaml", "importers:\n  .:\n    dependencies:\n      angular:\n        specifier: ^1.5.0\n        version: 1.5.11\n  admin:\n    dependencies:\n      angular:\n        specifier: ^1.5.0\n        version: 1.8.3\npackages:\n  angular@1.5.11: {}\n  angular@1.8.3: {}\n"],
  ];
  for (const [name, text] of locks) assert.equal(await prefix("^1.5.0", { [name]: text }), "#", name);
  assert.equal(await prefix("^1.5.0", { "package-lock.json": "{ broken" }), "#!");
  const workspace = JSON.stringify({ packages: { "node_modules/angular": { version: "1.8.3" }, "client/node_modules/angular": { version: "1.5.11" } } });
  assert.equal(await prefix("^1.5.0", { "package-lock.json": workspace }, "client/"), "#");
});

test("a link to a route with fixed text next to its parameter", async () => {
  const o = await code(`app.config(function ($routeProvider) {
    $routeProvider.when("/", { templateUrl: "home.html" }).when("/@:username", { template: "<p>user</p>" }).when("/:page", { template: "<p>page</p>" });
  });`, { "home.html": '<a href="#!/@{{name}}">user</a><a href="#!/about">page</a>' });
  const target = (path: string): unknown => o.inventory.routes.find((r) => r.path === path)?.id;
  const opened = JSON.stringify(o.inventory.actions);
  assert.ok(opened.includes(String(target("/@:username"))), opened);
  assert.ok(opened.includes(String(target("/:page"))), opened);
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

test("a value that the page can change is not taken for its initial one", async () => {
  const script = `app.controller("C", function ($http) {
    var vm = this; vm.kind = "monthly"; vm.fixed = "status"; vm.filter = { year: "2026" }; vm.root = "/api/v1";
    $http.get("/a/" + vm.kind); $http.get("/b/" + vm.fixed); $http.get("/c/" + vm.filter.year); $http.get(vm.root + "/d"); $http.get("/e/" + vm.tab);
    vm.tab = "all";
  });`;
  const fixed = await code(script);
  assert.deepEqual(calls(fixed), ["GET /a/monthly", "GET /api/v1/d", "GET /b/status", "GET /c/2026", "GET /e/all"]);
  const o = await code(script, { "c.html": `<div ng-controller="C as vm"><select ng-model="vm.kind"></select><input ng-model="vm.filter.year"><input ng-model="vm.root"><b ng-click="vm.tab = 'mine'">x</b></div>` });
  assert.deepEqual(calls(o), ["GET /a/** ?", "GET /api/v1/d", "GET /b/status", "GET /c/** ?", "GET /e/** ?"]);
  assert.equal(o.unknowns.filter((u) => u.category === "dynamic-endpoint").length, 3);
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
  assert.deepEqual(served, null, "http-server is not installed by the project");
  assert.equal(await adapter.detectRecipe(memoryTree(BASE_COMMIT, scripts({ start: "gulp serve" }))), null);
  assert.equal(await adapter.detectRecipe(memoryTree(BASE_COMMIT, VAULT)), null, "vendor/ is created by a script");
});

test("recipe: start commands take the port they are given, never a fixed one", async () => {
  const find = async (start: string, more: { scripts?: object; deps?: string[]; files?: Record<string, string> } = {}) => {
    const tree = memoryTree(BASE_COMMIT, {
      "client/package.json": JSON.stringify({ dependencies: { angular: "1.8.3", ...Object.fromEntries((more.deps ?? []).map((d) => [d, "1"])) }, scripts: { start, build: "gulp", ...more.scripts }, engines: { node: ">=8" } }),
      "client/yarn.lock": "", ...more.files,
    });
    const recipe = await new AngularJsAdapter().detectRecipe(tree);
    const reported = codes(await analyze(tree)).includes("serve-port-not-configurable");
    assert.equal(reported, recipe === null, `${start}: either a recipe or the reason`);
    if (recipe) assert.equal(recipe.serve.kind === "command" && recipe.serve.url, "http://localhost:{port}");
    return recipe;
  };
  const command = async (...args: Parameters<typeof find>): Promise<string | undefined> => {
    const serve = (await find(...args))?.serve;
    return serve?.kind === "command" ? serve.command : undefined;
  };
  const recipe = await find("http-server dist -p 9001 -c-1", { deps: ["http-server"] });
  assert.deepEqual(recipe?.serve, { kind: "command", command: "npx --no-install http-server dist -c-1 -p {port}", url: "http://localhost:{port}" });
  assert.equal(recipe?.cwd, "client");
  assert.equal(recipe?.build, "yarn run build");
  assert.equal(recipe?.nodeVersion, undefined, "a range is not a version");
  assert.equal(await command("http-server dist", { deps: ["http-server"] }), "npx --no-install http-server dist -p {port}");
  assert.equal(await command("webpack-dev-server --port=8080 --hot", { deps: ["webpack-dev-server"] }), "npx --no-install webpack-dev-server --hot --port {port}");
  assert.equal(await command("live-server --port=8080 app", { deps: ["live-server"] }), "npx --no-install live-server app --port={port} --no-browser");

  const reads = { files: { "client/server.js": "app.listen(process.env.PORT || 3000);" } };
  assert.equal(await command("node server.js", reads), "yarn run start");
  assert.equal(await command("PORT=3000 node server", reads), "node server");
  assert.equal(await command("cross-env NODE_ENV=production PORT=3000 node ./server.js", { ...reads, deps: ["cross-env"] }), "npx --no-install cross-env NODE_ENV=production node ./server.js");

  assert.equal(await command("node server.js", { files: { "client/server.js": "app.listen(3000);" } }), undefined, "fixed in the server");
  assert.equal(await command("http-server -p 9001"), undefined, "not a dependency");
  assert.equal(await command("http-server -p 9001", { deps: ["http-server"], scripts: { prestart: "node copy.js" } }), undefined, "the pre script would be lost");
  assert.equal(await command("gulp build && http-server -p 9001", { deps: ["http-server"] }), undefined, "several commands");
  assert.equal(await command("gulp serve --port 9001"), undefined, "unknown server");
});

test("imported AngularJS classes resolve constructor HTTP aliases and imported constants", async () => {
  const output = await code(`
    import Articles from "./articles";
    import config from "./config";
    app.constant("Config", config).service("Articles", Articles);
  `, {
    "config.js": `export default { api: "https://api.example.test" };`,
    "articles.js": `
      export default class Articles {
        constructor(Config, $http) { this.config = Config; this.client = $http; }
        list(feed) {
          const request = { method: "GET", url: this.config.api + "/articles" + (feed ? "/feed" : "") };
          return this.client(request);
        }
        remove(slug) { return this.client.delete(this.config.api + "/articles/" + slug); }
        save(article) {
          const request = {};
          if (article.slug) {
            request.method = "PUT";
            request.url = this.config.api + "/articles/" + article.slug;
          } else {
            request.method = "POST";
            request.url = this.config.api + "/articles";
          }
          return this.client(request);
        }
        unrelated() { return this.other({ url: "/not-http", method: "GET" }); }
      }
    `,
  });
  assert.deepEqual(calls(output), [
    "ANY ** ?", "DELETE https://api.example.test/articles/:slug",
    "GET https://api.example.test/articles", "GET https://api.example.test/articles/feed",
  ]);
  assert.equal(output.stats.aiCalls, 0);
  assert.ok(output.unknowns.some(u => u.category === "dynamic-endpoint"));
});

test("RequireJS callback bindings resolve an anonymous AngularJS controller export", async () => {
  const output = await analyze(memoryTree(BASE_COMMIT, {
    "js/app.js": `
      require(["angular"], function (ng) {
        require(["controllers/todo"], function (todo) {
          ng.module("app", []).controller("TodoController", todo);
        });
      });
    `,
    "js/controllers/todo.js": `
      define(["angular"], function (angular) {
        return ["$scope", function (scope) { scope.addTodo = function () {}; }];
      });
    `,
    "index.html": '<!doctype html><html><body><main ng-controller="TodoController"><form ng-submit="addTodo()"><button>Save</button></form></main></body></html>',
  }));
  assert.ok(!codes(output).includes("unresolved-registration"));
  assert.equal(action(output, "addTodo()").candidateTargets.some(t => t.kind === "unknown"), false);
});

// ---------- ui-router states defined in one file and registered in another ----------

const STATES = `
  export const appState = { name: "app", abstract: true, template: "<main></main>" };
  export const homeState = { parent: "app", name: "home", url: "/home", component: "home" };
  export const neverState = { name: "never", url: "/never", component: "home" };
`;
const register = (body: string, more: Record<string, string>): Promise<AnalyzeOutput> => analyze(memoryTree(BASE_COMMIT, {
  "app.js": `import angular from "angular";\n${body}\nangular.module("app", ["ui.router"]).component("home", { template: "<h1>Home</h1>" });`, ...more,
}));

test("ui-router: imported states registered on $uiRouter.stateRegistry; those nobody registers are not routes", async () => {
  const output = await register(`
    import { appState, homeState } from "./states";
    import * as people from "./people.states";
    angular.module("app").config(["$uiRouterProvider", ($uiRouter) => {
      const $stateRegistry = $uiRouter.stateRegistry;
      $stateRegistry.register(appState);
      $stateRegistry.register(homeState);
      $stateRegistry.register(people.listState);
      $uiRouter.stateRegistry.register(people.oneState);
      $uiRouter.urlService.rules.otherwise({ state: "home" });
    }]);`, {
    "states.js": STATES,
    "people.states.js": `
      import { appState } from "./states";
      export const listState = { name: "people", parent: appState, url: "/people", component: "home" };
      export const oneState = { name: "people.one", url: "/:id", component: "home" };`,
  });
  assert.deepEqual(paths(output), ["/home", "/people", "/people/:id"]);
  assert.deepEqual(related(output, "route-renders", "/home"), ["home", "state app"]);
  assert.ok(output.diagnostics.some((d) => d.code === "default-route" && d.message.endsWith("#!/home")), JSON.stringify(output.diagnostics));
  assert.deepEqual(output.unknowns, []);
  const home = output.inventory.routes[0]!;
  assert.ok(output.inventory.evidence.some((e) => home.evidence.includes(e.id) && e.file === "states.js"), "the evidence is where the state is defined");
  assertClosed(output);
});

test("ui-router: imported lists, objects of states, re-exports, CommonJS and configurations without a name", async () => {
  const config = (body: string): string => `angular.module("app").config(["$stateProvider", function ($stateProvider) { ${body} }]);`;
  const parents = "import { root } from './root'; export const a = { name: 'a', parent: root.name, url: '/a', component: 'home' }; export const b = { name: 'b', parent: root, url: '/b', component: 'home' };";
  const list = "export default [{ name: 'a', url: '/a', component: 'home' }, { name: 'b', url: '/b', component: 'home' }];";
  const object = "export const states = { a: { name: 'a', url: '/a', component: 'home' }, b: { name: 'b', url: '/b', component: 'home' } };";
  for (const [title, body, files] of [
    ["list", `import states from "./s"; ${config("states.forEach((s) => $stateProvider.state(s));")}`, { "s.js": list }],
    ["list, by name", `import states from "./s"; ${config("states.forEach((s) => $stateProvider.state(s.name, s));")}`, { "s.js": list }],
    ["list, angular.forEach", `import states from "./s"; ${config("angular.forEach(states, function (s) { $stateProvider.state(s); });")}`, { "s.js": list }],
    ["object", `import { states } from "./s"; ${config("$stateProvider.state(states.a).state(states.b);")}`, { "s.js": object }],
    ["re-export", `import { states } from "./index.states"; ${config("$stateProvider.state(states.a).state(states.b);")}`, { "index.states.js": 'export * from "./s";', "s.js": object }],
    ["CommonJS", `const s = require("./s"); ${config("$stateProvider.state(s.a).state(s.b);")}`, { "s.js": "exports.a = { name: 'a', url: '/a', component: 'home' }; exports.b = { name: 'b', url: '/b', component: 'home' };" }],
    ["no name", `import { a, b } from "./s"; ${config("$stateProvider.state('a', a).state('b', b);")}`, { "s.js": "export const a = { url: '/a', component: 'home' }; export const b = { url: '/b', template: '<p></p>' };" }],
    ["parent by name", `import { a, b } from "./s"; ${config("$stateProvider.state({ name: 'root', url: '', template: '<ui-view></ui-view>' }).state(a).state(b);")}`, { "s.js": parents, "root.js": "export const root = { name: 'root', url: '', template: '<ui-view></ui-view>' };" }],
    ["list of imports", `import { all } from "./all"; ${config("all.forEach((s) => $stateProvider.state(s));")}`, { "all.js": 'import { states } from "./s"; export const all = [states.a, states.b];', "s.js": object }],
  ] as [string, string, Record<string, string>][]) {
    const output = await register(body, files);
    assert.deepEqual(paths(output), ["/a", "/b"], title);
    assert.deepEqual(output.unknowns, [], title);
  }
});

test("ui-router: an imported state completes the future one that announced it", async () => {
  const output = await register(`
    import { future } from "./main.states";
    angular.module("app").config(["$stateRegistryProvider", (registry) => { registry.register(future); }]);`, {
    "main.states.js": "export const future = { name: 'people.**', url: '/people', lazyLoad: () => import('./people.module') };",
    "people.module.js": `import { people, one } from "./people.states";
      angular.module("people", ["ui.router"]).config(["$stateRegistryProvider", (registry) => { registry.register(people); registry.register(one); }]);`,
    "people.states.js": "export const people = { name: 'people', url: '/people', component: 'home' }; export const one = { name: 'people.one', url: '/:id', component: 'home' };",
  });
  assert.deepEqual(paths(output), ["/people", "/people/:id"]);
  assert.ok(!codes(output).includes("duplicate-state"));
  assert.deepEqual(output.unknowns, []);
});

test("ui-router: a registered import that cannot be read is an Unknown", async () => {
  for (const files of [{}, { "s.js": "export const missing = build();" }] as Record<string, string>[]) {
    const output = await register(`import { missing } from "./s"; angular.module("app").config(["$stateProvider", ($stateProvider) => { $stateProvider.state(missing); }]);`, files);
    assert.deepEqual(paths(output), []);
    assert.deepEqual(output.unknowns.map((u) => u.category), ["dynamic-route"]);
    assert.ok(codes(output).includes("dynamic-state"));
  }
});

test("ui-router: a change in the file of the states reaches the file that registers them", async () => {
  const app = `import angular from "angular"; import { appState, homeState } from "./states";
    angular.module("app", ["ui.router"]).component("home", { template: "<h1></h1>" }).config(["$stateProvider", ($s) => { $s.state(appState).state(homeState); }]);`;
  const adapter = new AngularJsAdapter();
  const before = await analyze(memoryTree(BASE_COMMIT, { "app.js": app, "states.js": STATES }), adapter);
  const changed = memoryTree(HEAD_COMMIT, { "app.js": app, "states.js": STATES.replace("/home", "/start") });
  const after = await analyze(changed, adapter, before);
  assert.deepEqual([paths(before), paths(after)], [["/home"], ["/start"]]);
  assert.equal(after.stats.filesParsed, 1);
  assert.equal(canonicalJson({ ...after, stats: null }), canonicalJson({ ...await analyze(changed), stats: null }));
});

test("ui-router: what is missing from an imported list is announced, and exporting a local state changes nothing", async () => {
  const output = await register(`import { all } from "./s"; angular.module("app").config(["$stateProvider", ($s) => { all.forEach((s) => $s.state(s)); }]);`, {
    "s.js": 'import { gone } from "./gone"; export const all = [{ name: "a", url: "/a", component: "home" }, build("b"), gone];',
  });
  assert.deepEqual(paths(output), ["/a"]);
  assert.deepEqual(output.unknowns.map((u) => u.category), ["dynamic-route"]);
  const local = (keyword: string): Promise<AnalyzeOutput> => register(`${keyword} const s = { name: "a", url: "/a", template: "<button ng-click='go()'>Go</button>", controller: ["$scope", "$http", function ($scope, $http) { $scope.go = () => $http.post("/api/" + x()); }] };
    angular.module("app").config(["$stateProvider", ($s) => { $s.state(s); }]);`, {});
  const [plain, exported] = [await local("      "), await local("export")];
  assert.deepEqual(exported.inventory, plain.inventory);
  assert.deepEqual([exported.unknowns, exported.diagnostics], [plain.unknowns, plain.diagnostics]);
});

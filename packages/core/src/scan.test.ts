import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { planAi } from "./ai.js";
import { concretePath, generateCatalog, scanApp, scanContext } from "./scan.js";
import { initProject } from "./init.js";
import { validateCatalogDir } from "./validate.js";

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

function ngApp(): string {
  const dir = mkdtempSync(join(tmpdir(), "cc-scan-"));
  put(dir, "package.json", JSON.stringify({ dependencies: { angular: "^1.8.0", "angular-route": "^1.8.0" } }));
  put(dir, "js/app.js", `
angular.module('app', ['ngRoute']).config(function ($routeProvider) {
  $routeProvider
    .when('/', { templateUrl: 'views/home.html', controller: 'HomeCtrl' })
    .when('/items/:id', { templateUrl: 'views/item.html', controller: 'ItemCtrl', resolve: { item: function () { return { a: 1 }; } } })
    .otherwise({ redirectTo: '/' });
});`);
  put(dir, "js/state.js", `
angular.module('app2').config(function ($stateProvider) {
  $stateProvider
    .state('shop', { abstract: true, url: '/shop', template: '<ui-view/>' })
    .state('shop.cart', { url: '/cart', templateUrl: 'views/cart.html' })
    .state({ name: 'about', url: '/about', templateUrl: 'views/about.html' });
});`);
  put(dir, "js/services.js", `
angular.module('app').factory('Api', function ($http, $resource, $uibModal) {
  return {
    list: function () { return $http.get('/api/items'); },
    save: function (x) { return $http.post("/api/items", x); },
    one: function (id) { return $http.get('/api/items/' + id); },
    raw: function () { return $http({ method: 'DELETE', url: '/api/items/1' }); },
    users: $resource('/api/users/:id'),
    ask: function () { return $uibModal.open({ templateUrl: 'views/confirm.html', controller: 'ConfirmCtrl' }); }
  };
});`);
  put(dir, "views/home.html", "<h1>Home</h1>");
  // todo esto debe ignorarse
  put(dir, "bower_components/angular-route/angular-route.js", "$routeProvider.when('/vendor', { templateUrl: 'x.html' }); $http.get('/vendor/api')");
  put(dir, "node_modules/x/index.js", "$http.get('/node/api')");
  put(dir, "js/app.min.js", "$http.get('/min/api')");
  put(dir, "js/app.spec.js", "$http.get('/spec/api')");
  return dir;
}

test("scan: rutas ngRoute y ui-router (con padre), modales y llamadas de red; ignora vendor, min y tests", () => {
  const dir = ngApp();
  try {
    const s = scanApp(dir);
    assert.equal(s.framework, "angularjs");
    assert.equal(s.routePrefix, "#!");
    const paths = s.routes.filter((r) => !r.abstract).map((r) => r.path).sort();
    assert.deepEqual(paths, ["/", "/about", "/items/:id", "/shop/cart"]);
    assert.ok(s.routes.find((r) => r.name === "shop")?.abstract);
    assert.equal(s.routes.find((r) => r.path === "/items/:id")?.template, "views/item.html");
    assert.equal(s.modals.length, 1);
    assert.equal(s.modals[0]?.templateUrl, "views/confirm.html");
    const eps = s.endpoints.map((e) => `${e.method} ${e.url}${e.resolved ? "" : "*"}`);
    assert.ok(eps.includes("GET /api/items") && eps.includes("POST /api/items") && eps.includes("DELETE /api/items/1") && eps.includes("GET /api/users/:id"));
    assert.ok(eps.includes("GET /api/items/*"), "una URL concatenada se marca como no resuelta");
    assert.ok(s.unresolved.some((u) => u.includes("URL calculada")));
    assert.ok(!s.sourceFiles.some((f) => /bower_components|node_modules|\.min\.|\.spec\./.test(f)));
    assert.ok(!eps.some((e) => /vendor|node\/|min\/|spec\//.test(e)));
    assert.match(scanContext(s), /"routes"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scan: rutas concretas (parámetros, prefijo hash y html5Mode)", () => {
  assert.equal(concretePath({ path: "/items/:id", kind: "ngRoute", file: "x" }, "#!"), "/#!/items/1");
  assert.equal(concretePath({ path: "/", kind: "ngRoute", file: "x" }, "#!"), "/#!/");
  assert.equal(concretePath({ path: "/about", kind: "ui-router", file: "x" }, ""), "/about");
  assert.equal(concretePath({ path: "/users/{id:int}", kind: "ui-router", file: "x" }, "#"), "/#/users/1");
});

test("scan: el hash cambia con el código relevante y no con ficheros ignorados", () => {
  const dir = ngApp();
  try {
    const a = scanApp(dir).hash;
    put(dir, "node_modules/x/index.js", "cambia");
    assert.equal(scanApp(dir).hash, a);
    put(dir, "js/services.js", readFileSync(join(dir, "js/services.js"), "utf8") + "\n// nuevo $http.get('/api/new')");
    assert.notEqual(scanApp(dir).hash, a);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generateCatalog: estados, flujos y mocks por código; validan y es idempotente", () => {
  const dir = ngApp();
  try {
    initProject(dir, { framework: "angularjs", force: false });
    const s = scanApp(dir);
    const g = generateCatalog(dir, s);
    assert.equal(g.states.length, 3, `estados nuevos (home ya existía): ${g.states}`);
    assert.ok(g.flows.includes("about") && g.flows.length >= 3);
    assert.deepEqual(g.mocks, ["scan/endpoints"]);
    const errors = validateCatalogDir(dir).filter((i) => i.severity === "error");
    assert.deepEqual(errors, [], errors.map((e) => `${e.file}: ${e.message}`).join("\n"));
    const states = readFileSync(join(dir, ".chipchop/states.yaml"), "utf8");
    assert.match(states, /route: \/#!\/items\/1/);
    const again = generateCatalog(dir, s);
    assert.deepEqual([again.states, again.flows, again.mocks], [[], [], []]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generateCatalog: el flujo generado carga los mocks del estado (si no, las peticiones quedan sin mock)", () => {
  const dir = ngApp();
  try {
    initProject(dir, { framework: "angularjs", force: false });
    writeFileSync(join(dir, ".chipchop/states.yaml"), "states:\n  - id: contact\n    title: Contact\n    kind: page\n    route: /contact\n    mocks: [contact/form]\n");
    generateCatalog(dir, scanApp(dir));
    assert.match(readFileSync(join(dir, ".chipchop/flows/contact.flow.yaml"), "utf8"), /mocks:\n\s+- contact\/form/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("computed login and data URLs are included in the mock discovery context", () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-dynamic-network-"));
  try {
    writeFileSync(join(dir, "package.json"), '{"dependencies":{"angular":"1.8.3"}}');
    writeFileSync(join(dir, "client.js"), 'angular.module("app").config(function($routeProvider) { $routeProvider.when("/login", { templateUrl: "login.html" }); }).service("client", function($http) { this.login = (user) => $http.post(loginUrl, user); this.data = () => fetch(endpoints.accounts); });');
    const scan = scanApp(dir);
    assert.equal(scan.endpoints.length, 0);
    assert.deepEqual(scan.networkFiles, ["client.js"]);
    assert.equal(scan.unresolved.filter((entry) => entry.includes("llamada de red")).length, 2);
    assert.equal(planAi(dir).stages.find((stage) => stage.stage === "mocks")?.willRun, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

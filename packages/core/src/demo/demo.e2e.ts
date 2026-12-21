import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { after, before, test } from "node:test";
import { angularJsDemoModules, angularJsInstalled } from "../demoRepo.js";
import type { FixtureSet, MockHandler, RuntimeSessionInfo } from "../contracts/index.js";
import { FakeRuntimeProvider } from "../contracts/testing/fakes.js";
import { sampleFixtureSet, sampleRecipe, sampleRevision } from "../contracts/testing/fixtures.js";
import { StatefulMockEngine, demoNetworkPolicy, emptyScenario, errorScenario, loadingScenario, sealFixtureSet, withHandler } from "../mocks/index.js";
import { openDemo, type DemoOptions, type DemoSession } from "./index.js";

if (!angularJsInstalled() && process.env.CI) throw new Error('AngularJS is missing: run "npm install --prefix examples/angularjs-demo"');
const skip = angularJsInstalled() ? false : 'AngularJS not installed (run "npm install --prefix examples/angularjs-demo")';

// A real AngularJS app: login, list, detail, create, edit and delete. It does not know about the mocks.
const FILES: Record<string, string> = {
  "/index.html": `<!doctype html><html ng-app="agenda"><head><meta charset="utf-8"><title>Agenda</title></head><body>
    <div ng-view></div><script src="/angular.js"></script><script src="/route.js"></script><script src="/app.js"></script></body></html>`,
  "/views/login.html": `<form ng-submit="vm.submit()"><input aria-label="Usuario" ng-model="vm.user"><button>Entrar</button><p role="alert">{{vm.error}}</p></form>`,
  "/views/list.html": `<h1>Contactos</h1><p ng-if="vm.loading">Cargando</p><p role="alert">{{vm.error}}</p><p ng-if="vm.items && !vm.items.length">Sin contactos</p>
    <ul><li ng-repeat="c in vm.items"><a ng-href="#!/contacts/{{c.id}}">{{c.name}}</a></li></ul>
    <form ng-submit="vm.create()"><input aria-label="Nuevo" ng-model="vm.name"><button>Crear</button></form><button ng-click="vm.logout()">Salir</button>`,
  "/views/detail.html": `<h1>{{vm.item.name}}</h1><form ng-submit="vm.save()"><input aria-label="Nombre" ng-model="vm.item.name"><button>Guardar</button></form>
    <button ng-click="vm.remove()">Eliminar</button>`,
  "/app.js": `angular.module("agenda", ["ngRoute"])
    .config(["$routeProvider", function (r) {
      function guard() { if (!localStorage.getItem("token")) location.hash = "#!/login"; }
      r.when("/login", { templateUrl: "views/login.html", controller: "Login as vm" })
       .when("/contacts", { templateUrl: "views/list.html", controller: "List as vm", resolve: { g: guard } })
       .when("/contacts/:id", { templateUrl: "views/detail.html", controller: "Detail as vm", resolve: { g: guard } })
       .otherwise("/contacts"); }])
    .controller("Login", ["$http", "$location", function ($http, $location) { var vm = this;
      vm.submit = function () { $http.post("/api/login", { user: vm.user }).then(function (r) { localStorage.setItem("token", r.data.token); $location.path("/contacts"); }, function () { vm.error = "Acceso denegado"; }); }; }])
    .controller("List", ["$http", "$location", function ($http, $location) { var vm = this;
      vm.load = function () { vm.loading = true; $http.get("/api/contacts").then(function (r) { vm.items = r.data; vm.loading = false; }, function (r) { vm.loading = false; vm.error = "Fallo " + r.status; }); };
      vm.create = function () { $http.post("/api/contacts", { name: vm.name }).then(vm.load); };
      vm.logout = function () { localStorage.clear(); $location.path("/login"); }; vm.load(); }])
    .controller("Detail", ["$http", "$location", "$routeParams", function ($http, $location, p) { var vm = this, url = "/api/contacts/" + p.id;
      $http.get(url).then(function (r) { vm.item = r.data; });
      vm.save = function () { $http.put(url, vm.item).then(function () { $location.path("/contacts"); }); };
      vm.remove = function () { $http["delete"](url).then(function () { $location.path("/contacts"); }); }; }]);`,
};

let app: Server;
let outside: Server;
let runtime: RuntimeSessionInfo;
let outsideUrl = "";
/** Everything that reached the two real servers. */
const appHits: string[] = [];
const outsideHits: string[] = [];
const listen = (server: Server) => new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)));

before(async () => {
  if (skip) return;
  FILES["/angular.js"] = readFileSync(join(angularJsDemoModules, "angular/angular.min.js"), "utf8");
  FILES["/route.js"] = readFileSync(join(angularJsDemoModules, "angular-route/angular-route.min.js"), "utf8");
  outside = createServer((req, res) => {
    outsideHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "access-control-allow-origin": "*" }).end("outside");
  });
  outside.on("upgrade", (req, socket) => { outsideHits.push(`UPGRADE ${req.url}`); socket.destroy(); });
  outside.on("connection", () => outsideHits.push("CONNECTION"));
  outsideUrl = `http://127.0.0.1:${await listen(outside)}`;
  app = createServer((req, res) => {
    const path = new URL(req.url!, "http://x").pathname;
    appHits.push(`${req.method} ${path}`);
    req.on("data", () => appHits.push(`BODY ${path}`));
    if (path === "/leave" || path === "/leave.js") return void res.writeHead(302, { location: `${outsideUrl}/redirected` }).end();
    if (path === "/old") return void res.writeHead(302, { location: "/#!/login" }).end();
    const body = FILES[path === "/" ? "/index.html" : path];
    const type = path.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8";
    res.writeHead(body ? 200 : 404, { "content-type": type }).end(body);
  });
  const revision = sampleRevision();
  const session = await new FakeRuntimeProvider({ baseUrl: `http://127.0.0.1:${await listen(app)}` }).start({
    projectDir: "/work/app", revision, recipe: sampleRecipe(), reuseBuild: false,
    consent: { scope: "execute", commands: [], recipeHash: revision.buildRecipeHash, grantedAt: revision.resolvedAt, grantedBy: "user" },
  });
  runtime = await session.whenReady();
});
after(async () => {
  for (const server of [app, outside]) {
    server?.closeAllConnections();
    server?.close();
  }
});

const handler = (id: string, method: MockHandler["match"]["method"], urlPattern: string, behavior: MockHandler["behavior"], bodyContains?: Record<string, unknown>): MockHandler =>
  ({ id, match: { method, urlPattern, ...(bodyContains ? { bodyContains } : {}) }, behavior, version: 1, origin: "manual", evidence: [] });

/** sampleFixtureSet (list, detail, delete) plus a login that can fail, create and edit. */
function agenda(session: FixtureSet["session"] = { kind: "anonymous" }): FixtureSet {
  const base = sampleFixtureSet();
  return sealFixtureSet({
    ...base,
    session,
    handlers: [
      handler("login-ok", "POST", "/api/login", { kind: "static", response: { status: 200, json: { token: "fake-token" } } }, { user: "ana" }),
      handler("login-ko", "POST", "/api/login", { kind: "static", response: { status: 401, json: {} } }),
      ...base.handlers.filter((h) => h.id !== "auth-login"),
      handler("contacts-create", "POST", "/api/contacts", { kind: "crud", collection: "contacts", operation: "create" }),
      handler("contacts-update", "PUT", "/api/contacts/:id", { kind: "crud", collection: "contacts", operation: "update" }),
    ],
  });
}
const loggedIn = () => agenda(sampleFixtureSet().session);
/** The app's real templates; nothing else passes by XHR. */
const policy = demoNetworkPolicy({ staticFiles: Object.keys(FILES).filter((path) => path.endsWith(".html")) });
const SEED = ["Lucía Ejemplo", "Marcos Ficticio", "Irene Inventada"];

async function withDemo(options: Partial<DemoOptions>, run: (demo: DemoSession) => Promise<void>): Promise<void> {
  const demo = await openDemo({ runtime, fixtures: loggedIn(), policy, ...options });
  try {
    await run(demo);
  } finally {
    await demo.close();
  }
}
const names = (demo: DemoSession) => demo.page.getByRole("listitem").allTextContents();
const seeList = async (demo: DemoSession, expected: string[]) => {
  await demo.page.getByRole("listitem").nth(expected.length - 1).waitFor();
  assert.deepEqual(await names(demo), expected);
};

test("login, list, detail, create, edit, delete and reset with the app's own code", { skip }, async () => {
  appHits.length = 0;
  await withDemo({ fixtures: agenda() }, async (demo) => {
    const walk = async () => {
      const { page } = demo;
      await page.getByLabel("Usuario").fill("otra");
      await page.getByRole("button", { name: "Entrar" }).click();
      await page.getByText("Acceso denegado").waitFor();
      await page.getByLabel("Usuario").fill("ana");
      await page.getByRole("button", { name: "Entrar" }).click();
      await seeList(demo, SEED);
      await page.getByLabel("Nuevo").fill("Nora Inventada");
      await page.getByRole("button", { name: "Crear" }).click();
      await seeList(demo, [...SEED, "Nora Inventada"]);
      await page.getByRole("link", { name: "Nora Inventada" }).click();
      await page.getByRole("heading", { name: "Nora Inventada" }).waitFor();
      assert.match(page.url(), /contacts\/c-004$/);
      await page.getByLabel("Nombre").fill("Nora Editada");
      await page.getByRole("button", { name: "Guardar" }).click();
      await seeList(demo, [...SEED, "Nora Editada"]);
      await page.getByRole("link", { name: "Marcos Ficticio" }).click();
      await page.getByRole("heading", { name: "Marcos Ficticio" }).waitFor();
      await page.getByRole("button", { name: "Eliminar" }).click();
      await page.getByRole("heading", { name: "Contactos" }).waitFor();
      await seeList(demo, [SEED[0]!, SEED[2]!, "Nora Editada"]);
      return demo.mocks.events().filter((e) => e.decision === "fulfill").map((e) => `${e.method} ${new URL(e.url).pathname} ${e.handlerId}`);
    };
    const first = await walk();
    await demo.reset();
    assert.equal(await demo.page.evaluate(() => localStorage.getItem("token")), null, "reset also forgets the login");
    assert.deepEqual(await walk(), first, "the same steps give the same requests and results after a reset");
    assert.deepEqual(demo.missing(), []);
  });
  assert.deepEqual(appHits.filter((h) => h.includes("/api/")), [], "no API call reaches the app's server");
});

test("fictitious session, clock and seed; a logout lasts across reloads and tabs", { skip }, async () => {
  const session: FixtureSet["session"] = {
    kind: "fictitious-user", user: { id: "u-1" },
    storage: { localStorage: { token: "fake-token" }, sessionStorage: { tab: "one" }, cookies: [{ name: "sid", value: "fake" }] },
  };
  await withDemo({ fixtures: agenda(session) }, async (demo) => {
    const state = () => demo.page.evaluate(() => ({ now: new Date().toISOString(), random: Math.random(), cookie: document.cookie, tab: sessionStorage.getItem("tab"), token: localStorage.getItem("token") }));
    await seeList(demo, SEED);
    await demo.page.reload();
    const first = await state();
    assert.deepEqual({ ...first, random: 0 }, { now: sampleFixtureSet().clock.fixedTime, random: 0, cookie: "sid=fake", tab: "one", token: "fake-token" });
    await demo.reset();
    await demo.page.reload();
    assert.deepEqual(await state(), first);

    await demo.page.getByRole("button", { name: "Salir" }).click();
    await demo.page.evaluate(() => sessionStorage.clear());
    await demo.page.reload();
    await demo.page.getByLabel("Usuario").waitFor();
    assert.deepEqual([(await state()).token, (await state()).tab], [null, null]);
    const tab = await demo.page.context().newPage();
    await tab.goto(runtime.baseUrl!);
    await tab.getByLabel("Usuario").waitFor();
  });
});

test("two demos of the same app do not share data", { skip }, async () => {
  await withDemo({}, async (a) => withDemo({}, async (b) => {
    await seeList(a, SEED);
    await a.page.getByLabel("Nuevo").fill("Solo en A");
    await a.page.getByRole("button", { name: "Crear" }).click();
    await seeList(a, [...SEED, "Solo en A"]);
    await b.page.reload();
    await seeList(b, SEED);
  }));
});

test("empty, error and loading scenarios", { skip }, async () => {
  await withDemo({ fixtures: emptyScenario(loggedIn()) }, async (demo) => {
    await demo.page.getByText("Sin contactos").waitFor();
    await demo.reset({ fixtures: errorScenario(loggedIn(), "contacts-list", 503) });
    await demo.page.getByText("Fallo 503").waitFor();
    await demo.reset({ fixtures: loadingScenario(loggedIn(), "contacts-list", 1500) });
    await demo.page.getByText("Cargando").waitFor();
    await seeList(demo, SEED);
  });
});

test("a missing fixture is blocked and reported; adding it and retrying works", { skip }, async () => {
  const fixtures = loggedIn();
  const list = fixtures.handlers.find((h) => h.id === "contacts-list")!;
  await withDemo({ fixtures: sealFixtureSet({ ...fixtures, handlers: fixtures.handlers.filter((h) => h !== list) }) }, async (demo) => {
    await demo.page.getByText("Fallo -1").waitFor();
    assert.deepEqual(demo.missing().map((u) => [u.category, u.summary]), [["missing-fixture", "No hay fixture para GET /api/contacts en el escenario «default»"]]);
    await demo.reset({ fixtures: withHandler(demo.fixtures, list) });
    await seeList(demo, SEED);
    assert.deepEqual(demo.missing(), []);
  });
});

test("nothing leaves: requests, beacons, sockets, workers, frames and redirects", { skip }, async () => {
  outsideHits.length = 0;
  appHits.length = 0;
  await withDemo({}, async (demo) => {
    await seeList(demo, SEED);
    const results = await demo.page.evaluate(async (out) => {
      const settle = (p: Promise<unknown>) => p.then(() => "ok", () => "blocked");
      const on = (target: EventTarget, good: string, bad: string) => new Promise<string>((done) => {
        target.addEventListener(good, () => done("ok"));
        target.addEventListener(bad, () => done("blocked"));
      });
      const image = new Image();
      const imageResult = on(image, "load", "error");
      image.src = `${out}/pixel.gif`;
      const script = document.createElement("script");
      const scriptResult = on(script, "load", "error");
      script.src = "/leave.js";
      document.head.append(script);
      const frame = document.createElement("iframe");
      frame.src = `${out}/frame`;
      document.body.append(frame);
      const link = Object.assign(document.createElement("link"), { rel: "prefetch", href: `${out}/prefetch` });
      const preconnect = Object.assign(document.createElement("link"), { rel: "preconnect", href: out });
      document.head.append(link, preconnect);
      navigator.sendBeacon(`${out}/beacon`, "x");
      const worker = new Worker(URL.createObjectURL(new Blob([`
        const socket = new Promise((done) => { const w = new WebSocket("${out.replace("http", "ws")}/worker-socket"); w.onopen = () => done("ok"); w.onclose = w.onerror = () => done("blocked"); });
        const get = fetch("${out}/worker").then(() => "ok", () => "blocked");
        Promise.all([get, socket]).then((r) => postMessage(r));`], { type: "text/javascript" })));
      const fromWorker = new Promise<string[]>((done) => { worker.onmessage = (e) => done(e.data); });
      return {
        fetch: await settle(fetch(`${out}/fetch`, { mode: "no-cors" })),
        post: await settle(fetch(`${out}/post`, { method: "POST", body: "x", headers: { "x-a": "1" } })),
        api: await settle(fetch("/api/unknown", { method: "POST" })),
        image: await imageResult,
        redirectedScript: await scriptResult,
        socket: await on(new WebSocket(`${out.replace("http", "ws")}/socket`), "message", "close"),
        events: await on(new EventSource(`${out}/events`), "message", "error"),
        worker: (await fromWorker).join(),
      };
    }, outsideUrl);
    assert.deepEqual(results, { fetch: "blocked", post: "blocked", api: "blocked", image: "blocked", redirectedScript: "blocked", socket: "blocked", events: "blocked", worker: "blocked,blocked" });
    await demo.page.goto(`${runtime.baseUrl}/leave`).catch(() => {});
    await demo.page.waitForTimeout(500);
    const reasons = demo.mocks.events().filter((e) => e.decision === "blocked").map((e) => `${new URL(e.url).pathname} ${e.reason}`);
    for (const expected of ["/fetch egress-denied", "/post egress-denied", "/beacon egress-denied", "/redirected egress-denied", "/socket unsupported-protocol", "/events unsupported-protocol", "/api/unknown missing-mock"]) {
      assert.ok(reasons.includes(expected), `${expected} in ${reasons.join(" | ")}`);
    }
  });
  assert.deepEqual(outsideHits, []);
  assert.deepEqual(appHits.filter((h) => h.includes("/api/")), []);
});

test("redirects inside the app still work, from the server and from a mock", { skip }, async () => {
  const fixtures = withHandler(loggedIn(), handler("moved", "GET", "/api/moved", { kind: "static", response: { status: 302, headers: { Location: "/api/contacts" } } }));
  await withDemo({ fixtures, startPath: "/old" }, async (demo) => {
    await demo.page.getByLabel("Usuario").waitFor();
    assert.equal(await demo.page.evaluate(() => fetch("/api/moved").then((r) => r.json()).then((l: unknown[]) => l.length)), 3);
  });
});

test("an API path that looks like a file never reaches the app's server", { skip }, async () => {
  await withDemo({}, async (demo) => {
    await seeList(demo, SEED);
    appHits.length = 0;
    const paths = ["/api/report.html", "/api/chart.svg", "/api/i18n/es.json"];
    assert.deepEqual(await demo.page.evaluate((all) => Promise.all(all.map((p) => fetch(p).then(() => "ok", () => "blocked"))), paths), ["blocked", "blocked", "blocked"]);
    assert.equal(demo.missing().length, 3);
    assert.deepEqual(appHits, []);
  });
});

test("a mocked POST that redirects to a static file only reads it", { skip }, async () => {
  const fixtures = withHandler(loggedIn(), handler("export", "POST", "/api/export", { kind: "static", response: { status: 303, headers: { Location: "/views/list.html" } } }));
  await withDemo({ fixtures }, async (demo) => {
    await seeList(demo, SEED);
    appHits.length = 0;
    assert.match(await demo.page.evaluate(() => fetch("/api/export", { method: "POST", body: "{}" }).then((r) => r.text())), /Contactos/);
    assert.deepEqual(appHits, ["GET /views/list.html"]);
  });
});

test("closing the mocks leaves the page without network", { skip }, async () => {
  await withDemo({}, async (demo) => {
    await seeList(demo, SEED);
    await demo.mocks.close();
    assert.equal(await demo.page.evaluate(() => fetch("/index.html").then(() => "ok", () => "blocked")), "blocked");
  });
});

test("a context stays blocked after detach and after a failed attach, and can be attached again", { skip }, async () => {
  // A plain browser: only the interception protects it, not the isolation arguments of the demo.
  const browser = await chromium.launch();
  try {
    const engine = new StatefulMockEngine();
    const appOrigin = new URL(runtime.baseUrl!).origin;
    const openMocks = (sessionId: string) => engine.openSession({ fixtures: loggedIn(), sessionId, policy, appOrigin });
    for (const failure of [undefined, "addInitScript", "routeWebSocket"] as const) {
      const context = await browser.newContext({ serviceWorkers: "block" });
      const session = await openMocks("first");
      let page: Page | undefined;
      if (failure) {
        const original = context[failure];
        context[failure] = async () => { throw new Error("attach broke"); };
        await assert.rejects(session.attach(context), /attach broke/);
        context[failure] = original as never;
        if (failure === "routeWebSocket") {
          await assert.rejects(context.newPage(), /closed/, "without the socket barrier the context is closed");
          continue;
        }
      } else {
        const detach = await session.attach(context);
        page = await context.newPage();
        await page.goto(appOrigin);
        await page.getByRole("listitem").first().waitFor();
        await detach();
      }
      page ??= await context.newPage();
      appHits.length = 0;
      outsideHits.length = 0;
      const results: string[] = await page.evaluate(async (targets) => {
        const out: string[] = [];
        for (const url of targets) {
          out.push(await fetch(url, { mode: "no-cors" }).then(() => "ok", () => "blocked"));
          out.push(await new Promise<string>((done) => {
            const socket = new WebSocket(url.replace("http", "ws"));
            socket.onclose = (event) => done(event.code === 1008 ? "blocked" : `closed ${event.code}`);
          }));
        }
        return out;
      }, [`${appOrigin}/index.html`, `${outsideUrl}/after`]);
      assert.deepEqual(results, ["blocked", "blocked", "blocked", "blocked"], failure ?? "detach");
      await assert.rejects(page.goto(appOrigin));
      assert.deepEqual([...appHits, ...outsideHits], []);

      await (await openMocks("second")).attach(context);
      const next = await context.newPage();
      await next.goto(appOrigin);
      await next.getByRole("listitem").first().waitFor();
      await context.close();
    }
    const late = await browser.newContext();
    await late.newPage();
    await assert.rejects((await openMocks("late")).attach(late), /before opening pages/);
    await assert.rejects(late.newPage(), /closed/);
  } finally {
    await browser.close();
  }
});

test("the demo refuses a runtime that is not ready or not local", { skip }, async () => {
  await assert.rejects(openDemo({ runtime: { ...runtime, lifecycle: "booting" }, fixtures: agenda() }), /not ready/);
  await assert.rejects(openDemo({ runtime: { ...runtime, baseUrl: "https://app.example.com" }, fixtures: agenda() }), /this computer/);
});

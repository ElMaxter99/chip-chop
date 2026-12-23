import assert from "node:assert/strict";
import { test } from "node:test";
import { adapterConformance } from "../../contracts/testing/conformance.js";
import { memoryTree } from "../../contracts/testing/fakes.js";
import { spaFiles } from "../../qa/spa.js";
import { analyzeFiles, summary } from "../spa/testing.js";
import { AngularAdapter } from "./angular-adapter.js";
import { parseTemplate, type TemplateNode } from "./template.js";

const adapter = new AngularAdapter();
const pkg = (more: Record<string, string> = {}): string => JSON.stringify({ name: "app", scripts: { build: "ng build" }, dependencies: { "@angular/core": "^20.0.0", "@angular/router": "^20.0.0", ...more } });
const workspace = (options: Record<string, unknown> = {}, build: Record<string, unknown> = {}): string =>
  JSON.stringify({ projects: { app: { projectType: "application", architect: { build: { builder: "@angular/build:application", options: { browser: "src/main.ts", ...options }, ...build } } } } });
const app = (files: Record<string, string>): Record<string, string> => ({ "package.json": pkg(), "angular.json": workspace(), "src/index.html": '<base href="/"><app-root></app-root>', ...files });

/** Written by hand from the source of examples/angular-demo. */
const DEMO_ROUTES = ["/ → /repairs", "/login: Login", "/repairs: Layout, Repairs", "/repairs/:repairId: Layout, RepairDetail", "/repairs/new: Layout, RepairForm", "/stats: Layout, Stats"];
const DEMO_CALLS = ["DELETE /api/repairs/:id", "DELETE /api/session", "GET /api/repairs", "GET /api/repairs/:id", "GET /api/session", "GET /api/stats", "POST /api/repairs", "POST /api/session", "PUT /api/repairs/:id"];

adapterConformance(() => new AngularAdapter(), (["main", "feature"] as const).map((revision, i) => ({
  name: `angular-demo ${revision}`, tree: memoryTree(String(i + 1).repeat(40), spaFiles("angular-demo", revision)),
  check: (out) => {
    const { routes, calls } = summary(out);
    const more = revision === "feature";
    assert.deepEqual(routes, [...DEMO_ROUTES, ...(more ? ["/customers: Customers, Layout"] : [])].sort());
    assert.deepEqual(calls, [...DEMO_CALLS, ...(more ? ["GET /api/customers"] : [])].sort());
    assert.deepEqual(out.unknowns, []);
  },
})));

test("angular: actions know what they ask for, where they go and how to find them", async () => {
  const { actions } = summary(await analyzeFiles(adapter, spaFiles("angular-demo")));
  const find = (handler: string) => actions.find((a) => a.handler === handler);
  assert.deepEqual(find("confirmed.emit()"), { component: "ConfirmDialog", event: "click", handler: "confirmed.emit()", testId: "confirm", destructive: true, targets: ["/repairs", "DELETE /api/repairs/:id"] }, "an output, followed to who listens");
  assert.deepEqual(find("submit()"), { component: "Login", event: "submit", handler: "submit()", selector: "form:has(#email)", destructive: false, targets: ["/repairs", "POST /api/session"] });
  assert.deepEqual(find("save(form)")!.targets, ["/repairs/:repairId", "POST /api/repairs"]);
  assert.deepEqual(find("['/repairs', repair.id]")!.targets, ["/repairs/:repairId"]);
  assert.deepEqual(actions.filter((a) => a.handler === "link.path").map((a) => [a.selector, a.targets[0]]), [['a[href="/repairs"]', "/repairs"], ['a[href="/stats"]', "/stats"]], "a menu written as a list");
});

test("angular: modules, children loaded later, a hash in the address, interceptors and environments", async () => {
  const out = await analyzeFiles(adapter, app({
    "angular.json": workspace({}, { configurations: { production: { fileReplacements: [{ replace: "src/env.ts", with: "src/env.prod.ts" }] } }, defaultConfiguration: "production" }),
    "src/env.ts": 'export const env = { api: "http://localhost:3000" };',
    "src/env.prod.ts": 'export const env = { api: "/v2" };',
    "src/main.ts": 'import { platformBrowserDynamic } from "@angular/platform-browser-dynamic"; import { AppModule } from "./app.module"; platformBrowserDynamic().bootstrapModule(AppModule);',
    "src/app.module.ts": `
      import { NgModule, Component } from "@angular/core"; import { RouterModule } from "@angular/router"; import { HTTP_INTERCEPTORS } from "@angular/common/http"; import { Api } from "./api"; import { env } from "./env";
      @Component({ selector: "app-root", template: "<router-outlet></router-outlet>" }) export class AppComponent {}
      @Component({ template: "<h1>Home</h1>" }) export class HomeComponent {}
      export class Prefix { intercept(req, next) { return next.handle(req.clone({ url: env.api + req.url })); } }
      @NgModule({ declarations: [AppComponent, HomeComponent], bootstrap: [AppComponent], providers: [{ provide: HTTP_INTERCEPTORS, useClass: Prefix, multi: true }],
        imports: [RouterModule.forRoot([
          { path: "", component: HomeComponent, pathMatch: "full" },
          { path: "users", loadChildren: () => import("./users.module").then((m) => m.UsersModule) },
          { path: "old", loadChildren: "./old.module#OldModule" },
          { path: "**", redirectTo: "" },
        ], { useHash: true })] })
      export class AppModule {}`,
    "src/api.ts": 'import { Injectable } from "@angular/core"; import { HttpClient } from "@angular/common/http"; @Injectable() export class Api { constructor(private http: HttpClient) {} user(id: string) { return this.http.get("/users/" + id); } remove(id: string) { return this.http.request("DELETE", `/users/${id}`); } }',
    "src/users.module.ts": `
      import { NgModule, Component } from "@angular/core"; import { RouterModule, Router, ActivatedRoute } from "@angular/router"; import { Api } from "./api";
      @Component({ templateUrl: "./user.html" }) export class UserComponent {
        constructor(private api: Api, private router: Router, private route: ActivatedRoute) {}
        ngOnInit() { this.api.user(this.route.snapshot.params["id"]).subscribe(); }
        remove(id: string) { if (confirm("?")) this.api.remove(id).subscribe(() => this.router.navigate([".."], { relativeTo: this.route })); }
      }
      @Component({ template: \`<a routerLink="7">Seven</a>\` }) export class UsersComponent {}
      @NgModule({ imports: [RouterModule.forChild([{ path: "", component: UsersComponent }, { path: ":id", component: UserComponent }])] }) export class UsersModule {}`,
    "src/user.html": '<button *ngIf="user" (click)="remove(user.id)">Remove</button>',
    "src/old.module.ts": 'import { NgModule, Component } from "@angular/core"; import { RouterModule } from "@angular/router"; @Component({ template: "" }) export class OldComponent {} @NgModule({ imports: [RouterModule.forChild([{ path: "", component: OldComponent }])] }) export class OldModule {}',
  }));
  const { routes, calls, actions } = summary(out);
  assert.equal(out.inventory.routePrefix, "#");
  assert.deepEqual(routes, ["/: HomeComponent", "/old: OldComponent", "/users/:id: UserComponent", "/users: UsersComponent"]);
  assert.deepEqual(calls, ["DELETE /v2/users/:id", "GET /v2/users/:id"], "the address of production, put by the interceptor");
  assert.deepEqual(actions.map((a) => [a.handler, a.destructive, ...a.targets]), [["remove(user.id)", true, "/users", "DELETE /v2/users/:id"], ["7", false, "/users/:id"]]);
});

test("angular: NgRx effects are reached through the action that is dispatched", async () => {
  const { actions } = summary(await analyzeFiles(adapter, app({
    "src/main.ts": `
      import { Component, Injectable, inject } from "@angular/core"; import { bootstrapApplication } from "@angular/platform-browser"; import { HttpClient, httpResource, provideHttpClient } from "@angular/common/http"; import { Store, createAction, props } from "@ngrx/store"; import { Actions, createEffect, ofType, provideEffects } from "@ngrx/effects"; import { mergeMap } from "rxjs";
      const save = createAction("[Item] Save", props<{ name: string }>());
      const other = createAction("[Item] Other");
      @Injectable() export class ItemEffects { private actions = inject(Actions); private http = inject(HttpClient); save$ = createEffect(() => this.actions.pipe(ofType(save), mergeMap((a) => this.http.post("/api/items", a)))); }
      @Component({ selector: "app-root", template: '<button (click)="run()">Save</button><button (click)="nothing()">Other</button>' })
      export class App { private store = inject(Store); list = httpResource(() => "/api/items"); run() { this.store.dispatch(save({ name: "x" })); } nothing() { this.store.dispatch(other()); } }
      bootstrapApplication(App, { providers: [provideHttpClient(), provideEffects(ItemEffects)] });`,
  })));
  assert.deepEqual(actions.map((a) => [a.handler, ...a.targets]).sort(), [["nothing()"], ["run()", "POST /api/items"]]);
});

test("angular: a dialog is drawn when the code opens it, and a component that nothing shows is not", async () => {
  const { actions } = summary(await analyzeFiles(adapter, app({
    "src/main.ts": `
      import { Component, NgModule, inject } from "@angular/core"; import { bootstrapApplication } from "@angular/platform-browser"; import { MatDialog } from "@angular/material/dialog"; import { Confirm, Forgotten } from "./parts";
      @NgModule({ declarations: [Confirm, Forgotten] }) export class Parts {}
      @Component({ selector: "app-root", template: '<button (click)="ask()">Ask</button>' }) export class App { private dialog = inject(MatDialog); last?: Forgotten; ask() { this.dialog.open(Confirm); } }
      bootstrapApplication(App);`,
    "src/parts.ts": `
      import { Component } from "@angular/core";
      @Component({ selector: "app-confirm", template: '<button (click)="yes()">Yes</button>' }) export class Confirm { yes() {} }
      @Component({ selector: "app-forgotten", template: '<button (click)="no()">No</button>' }) export class Forgotten { no() {} }`,
  })));
  assert.deepEqual(actions.map((a) => [a.handler, ...a.targets]).sort(), [["ask()", "modal Confirm"], ["yes()"]]);
});

test("angular: what cannot be known is said, not guessed", async () => {
  const out = await analyzeFiles(adapter, app({
    "src/main.ts": `
      import { Component, inject } from "@angular/core"; import { bootstrapApplication } from "@angular/platform-browser"; import { provideRouter } from "@angular/router"; import { HttpClient } from "@angular/common/http";
      @Component({ selector: "app-root", template: "<router-outlet />" }) export class App {}
      @Component({ templateUrl: "./gone.html" }) export class Home { http = inject(HttpClient); ngOnInit() { this.http.get((window as any).config.url).subscribe(); } }
      bootstrapApplication(App, { providers: [provideRouter([{ path: "", component: Home }, { path: (window as any).where, component: Home }])] });`,
  }));
  assert.deepEqual(summary(out).routes, ["/: Home"]);
  assert.deepEqual([...new Set(out.unknowns.map((u) => u.category))].sort(), ["dynamic-endpoint", "dynamic-route", "unresolved-template"]);
});

test("angular: which repositories are its own, and how they are built", async () => {
  const main = { "src/main.ts": "bootstrapApplication(App);" };
  const recipe = async (files: Record<string, string>) => { const r = await adapter.detectRecipe(memoryTree("1".repeat(40), files)); return r && [r.build, r.serve.kind === "static" ? r.serve.dir : r.serve]; };
  const detect = (files: Record<string, string>) => adapter.detect(memoryTree("1".repeat(40), files));
  assert.equal((await detect(app(main)))?.name, "Angular 20.0");
  assert.equal((await detect({ ...app(main), "package.json": pkg({ angular: "1.8.0" }) }))?.confidence, "medium", "an app that is moving from AngularJS");
  assert.equal(await detect({ "package.json": JSON.stringify({ dependencies: { angular: "1.8.0" } }), "app.js": "angular.module('app', [])" }), null);
  assert.deepEqual(await recipe(app(main)), ["npm run build", "dist/app/browser"]);
  assert.deepEqual(await recipe({ ...app(main), "angular.json": workspace({ outputPath: { base: "out", browser: "" } }) }), ["npm run build", "out"]);
  assert.deepEqual(await recipe({ ...app(main), "angular.json": workspace({ outputPath: "www" }, { builder: "@angular-devkit/build-angular:browser" }) }), ["npm run build", "www"]);
  assert.deepEqual(await recipe({ ...app(main), "src/index.html": '<base href="/portal/">' }), ["npx --no-install ng build --base-href=/", "dist/app/browser"]);
  const nx = { "package.json": pkg(), "apps/shop/project.json": JSON.stringify({ name: "shop", projectType: "application", targets: { build: { executor: "@angular/build:application", options: { browser: "apps/shop/src/main.ts", outputPath: "dist/apps/shop" } } } }), "apps/shop/src/main.ts": "bootstrapApplication(App);" };
  assert.equal((await detect(nx))?.framework, "angular");
});

test("angular: online fonts, a server and Angular CLI 1 change how it is built", async () => {
  const main = { "src/main.ts": "bootstrapApplication(App);" };
  const recipe = async (files: Record<string, string>) => { const r = await adapter.detectRecipe(memoryTree("1".repeat(40), files)); return r && [r.build, r.serve.kind === "static" ? r.serve.dir : r.serve]; };
  const page = { "src/index.html": '<base href="/"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Roboto">' };
  const option = (path: string): string => `"projects['app'].architect.build.${path}"`;
  const production = { configurations: { production: {} }, defaultConfiguration: "production" };
  assert.deepEqual(await recipe({ ...app(main), ...page, "angular.json": workspace({}, production) }), [`npx --no-install ng config ${option("configurations.chipchop.optimization.fonts")} false && npx --no-install ng build --configuration=production,chipchop`, "dist/app/browser"]);
  assert.deepEqual(await recipe({ ...app(main), ...page, "angular.json": workspace({ optimization: { fonts: true } }, production) }), [`npx --no-install ng config ${option("options.optimization.fonts")} false && npm run build`, "dist/app/browser"]);
  assert.deepEqual(await recipe({ ...app(main), ...page, "angular.json": workspace({ optimization: false }) }), ["npm run build", "dist/app/browser"]);
  assert.deepEqual(await recipe({ ...app(main), ...page, "package.json": pkg({ "@angular/core": "^9.0.0" }) }), ["npm run build", "dist/app/browser"], "Angular 9 does not copy the fonts");
  assert.deepEqual(await recipe({ ...app(main), "angular.json": workspace({ server: "src/main.server.ts", ssr: { entry: "src/server.ts" }, prerender: true }) }), ["npx --no-install ng build --ssr=false --prerender=false", "dist/app/browser"]);
  assert.deepEqual(await recipe({ ...app(main), "angular.json": workspace({ server: "src/main.server.ts", outputMode: "server" }) }), [`npx --no-install ng config ${option("options.outputMode")} undefined && npx --no-install ng build --ssr=false --prerender=false`, "dist/app/browser"]);
  const cli1 = {
    "package.json": JSON.stringify({ scripts: { build: "ng build --prod" }, dependencies: { "@angular/core": "4.4.7" }, devDependencies: { "@angular/cli": "1.4.10" } }),
    ".angular-cli.json": JSON.stringify({ project: { name: "app" }, apps: [{ root: "src", outDir: "out", index: "index.html", main: "main.ts", environmentSource: "environments/environment.ts", environments: { prod: "environments/environment.prod.ts" } }] }),
    "src/index.html": '<base href="/">', "src/main.ts": 'import { environment } from "./environments/environment"; fetch(environment.api + "/x");',
    "src/environments/environment.ts": 'export const environment = { api: "/dev" };', "src/environments/environment.prod.ts": 'export const environment = { api: "/prod" };',
  };
  assert.deepEqual(await recipe(cli1), ["npm run build", "out"]);
  assert.equal((await adapter.detect(memoryTree("1".repeat(40), cli1)))?.name, "Angular 4.4");
  assert.deepEqual(summary(await analyzeFiles(adapter, cli1)).calls, ["GET /prod/x"], "the environment that the build uses");
});

test("angular templates: blocks, plurals, interpolations with braces and tags that HTML would move", () => {
  const outline = (nodes: TemplateNode[]): unknown[] => nodes.map((n) => (n.t === "text" ? n.text.trim() : [n.t === "element" ? n.tag : `@${n.name}${n.params ? `(${n.params})` : ""}`, ...outline(n.children)]));
  assert.deepEqual(outline(parseTemplate(`<table>@for (row of rows; track row.id) {<tr><td>{{ { a: '}' }.a }}</td></tr>} @empty {<tr></tr>}</table>`)), [["table", ["@for(row of rows; track row.id)", ["tr", ["td", "{{ { a: '}' }.a }}"]]], ["@empty", ["tr"]]]]);
  assert.deepEqual(outline(parseTemplate(`@if (a(")")) { <br><p>me@example.com</p> } @else { {n, plural, =1 {one} other {many}} }<b>x</b>`)).length, 3);
  assert.doesNotThrow(() => parseTemplate("} </p> @if (a { <div (click)=> {{ x"));
});

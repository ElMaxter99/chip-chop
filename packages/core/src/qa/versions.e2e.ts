// Old and new versions of Angular and React, installed, built and explored with the recipe that is detected: nobody writes one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { MockHandler } from "../contracts/index.js";
import { sealFixtureSet } from "../mocks/index.js";
import { captureRevision, executionConsentFor, prepareRevision } from "../pipeline-v2.js";
import { qaFixtureSet } from "./fixture.js";
import { noRegistry } from "./spa-acceptance.js";

const ITEMS = [{ id: 1, name: "Rueda" }, { id: 2, name: "Freno" }];
const FONT = '<link href="https://fonts.googleapis.com/css2?family=Roboto" rel="stylesheet">';

function fixtures(): string {
  const { contractHash: _c, fixtureHash: _f, collections: _d, ...base } = qaFixtureSet("default");
  const answer = (id: string, method: "GET" | "PUT", urlPattern: string, json: unknown): MockHandler => ({ id, match: { method, urlPattern }, behavior: { kind: "static", response: { status: 200, json } }, version: 1, origin: "manual", evidence: [] });
  return JSON.stringify(sealFixtureSet({ ...base, session: { kind: "anonymous" }, handlers: [answer("list", "GET", "/api/items", ITEMS), answer("one", "GET", "/api/items/:id", ITEMS[0]), answer("save", "PUT", "/api/items/:id", ITEMS[0])] }));
}

/** Angular CLI 1 with node-sass: it needs a Node that is no longer the one of the computer. */
function angular5(): Record<string, string> {
  const packages = ["common", "compiler", "core", "forms", "http", "platform-browser", "platform-browser-dynamic", "router"].map((n) => [`@angular/${n}`, "5.2.11"]);
  return {
    "package.json": JSON.stringify({ name: "app", private: true, scripts: { build: "ng build --prod" }, dependencies: { ...Object.fromEntries(packages), "core-js": "2.6.12", rxjs: "5.5.12", "zone.js": "0.8.29" }, devDependencies: { "@angular/cli": "1.7.4", "@angular/compiler-cli": "5.2.11", typescript: "2.5.3" } }),
    ".angular-cli.json": JSON.stringify({ project: { name: "app" }, apps: [{ root: "src", outDir: "dist", index: "index.html", main: "main.ts", polyfills: "polyfills.ts", tsconfig: "tsconfig.app.json", styles: ["styles.scss"], environmentSource: "environments/environment.ts", environments: { dev: "environments/environment.ts", prod: "environments/environment.ts" } }] }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { outDir: "./out", moduleResolution: "node", emitDecoratorMetadata: true, experimentalDecorators: true, target: "es5", lib: ["es2017", "dom"] } }),
    "src/tsconfig.app.json": JSON.stringify({ extends: "../tsconfig.json", compilerOptions: { module: "es2015", types: [] } }),
    "src/polyfills.ts": "import 'core-js/es6'; import 'core-js/es7/reflect'; import 'zone.js/dist/zone';", "src/styles.scss": "$c: navy; h1 { color: $c; }", "src/environments/environment.ts": "export const environment = { production: true };",
    "src/index.html": `<!doctype html><html lang="es"><head><meta charset="utf-8"><base href="/">${FONT}</head><body><app-root></app-root></body></html>`,
    "src/main.ts": "import { enableProdMode } from '@angular/core'; import { platformBrowserDynamic } from '@angular/platform-browser-dynamic'; import { AppModule } from './app.module'; import { environment } from './environments/environment'; if (environment.production) { enableProdMode(); } platformBrowserDynamic().bootstrapModule(AppModule);",
    "src/list.ts": "import { Component } from '@angular/core'; import { HttpClient } from '@angular/common/http'; @Component({ selector: 'app-list', template: `<h1>Piezas</h1><p *ngFor=\"let i of items\"><a [routerLink]=\"['/items', i.id]\">{{ i.name }}</a></p>` }) export class List { items: any[] = []; constructor(http: HttpClient) { http.get<any[]>('/api/items').subscribe(x => this.items = x); } }",
    "src/detail.ts": "import { Component } from '@angular/core'; import { ActivatedRoute } from '@angular/router'; import { HttpClient } from '@angular/common/http'; @Component({ selector: 'app-detail', template: `<h1>{{ item?.name }}</h1><button (click)=\"save()\">Guardar</button><p *ngIf=\"saved\">Guardado</p>` }) export class Detail { item: any; saved = false; id: string; constructor(private http: HttpClient, route: ActivatedRoute) { this.id = route.snapshot.params['id']; http.get('/api/items/' + this.id).subscribe(x => this.item = x); } save() { this.http.put('/api/items/' + this.id, {}).subscribe(() => this.saved = true); } }",
    "src/about.module.ts": "import { NgModule, Component } from '@angular/core'; import { RouterModule } from '@angular/router'; @Component({ selector: 'app-about', template: '<h1>Acerca de</h1>' }) export class About {} @NgModule({ declarations: [About], imports: [RouterModule.forChild([{ path: '', component: About }])] }) export class AboutModule {}",
    "src/app.module.ts": `import { NgModule, Component } from '@angular/core'; import { BrowserModule } from '@angular/platform-browser'; import { HttpClientModule } from '@angular/common/http'; import { RouterModule } from '@angular/router'; import { List } from './list'; import { Detail } from './detail';
      @Component({ selector: 'app-root', template: '<nav><a routerLink="/items"><img src="data:," alt="Lista"> Piezas</a> <a routerLink="/about">Acerca de</a></nav><router-outlet></router-outlet>' }) export class App {}
      @NgModule({ declarations: [App, List, Detail], imports: [BrowserModule, HttpClientModule, RouterModule.forRoot([{ path: '', redirectTo: 'items', pathMatch: 'full' }, { path: 'items', component: List }, { path: 'items/:id', component: Detail }, { path: 'about', loadChildren: './about.module#AboutModule' }])], bootstrap: [App] }) export class AppModule {}`,
  };
}

/** The first React with `react-dom`, webpack 1 and a table of routes. */
const react014 = (): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "app", private: true, scripts: { build: "webpack" }, dependencies: { react: "0.14.9", "react-dom": "0.14.9", "react-router": "3.2.6" }, devDependencies: { webpack: "1.15.0", "babel-core": "6.26.3", "babel-loader": "6.4.1", "babel-preset-es2015": "6.24.1", "babel-preset-react": "6.24.1" } }),
  "webpack.config.js": 'module.exports = { entry: "./src/index.js", output: { path: __dirname + "/public/js", filename: "app.js" }, module: { loaders: [{ test: /\\.js$/, exclude: /node_modules/, loader: "babel-loader", query: { presets: ["es2015", "react"] } }] } };',
  "public/index.html": `<!doctype html><html lang="es"><head><meta charset="utf-8">${FONT}</head><body><div id="root"></div><script src="/js/app.js"></script></body></html>`,
  "src/request.js": 'export default (method, url, done) => { const x = new XMLHttpRequest(); x.open(method, url); x.onload = () => done(JSON.parse(x.responseText)); x.send(); };',
  "src/List.js": 'import React from "react"; import { Link } from "react-router"; import request from "./request"; export default React.createClass({ getInitialState() { return { items: [] }; }, componentDidMount() { request("GET", "/api/items", (items) => this.setState({ items })); }, render() { return <div><h1>Piezas</h1>{this.state.items.map((i) => <p key={i.id}><Link to={"/items/" + i.id}>{i.name}</Link></p>)}</div>; } });',
  "src/Detail.js": 'import React from "react"; import request from "./request"; export default class Detail extends React.Component { constructor(p) { super(p); this.state = {}; } componentDidMount() { request("GET", "/api/items/" + this.props.params.id, (item) => this.setState({ item })); } save() { request("PUT", "/api/items/" + this.props.params.id, () => this.setState({ saved: true })); } render() { const { item, saved } = this.state; return <div><h1>{item ? item.name : ""}</h1><button onClick={() => this.save()}>Guardar</button>{saved ? <p>Guardado</p> : null}</div>; } }',
  "src/index.js": `import React from "react"; import { render } from "react-dom"; import { Router, Route, IndexRedirect, Link, browserHistory } from "react-router"; import List from "./List"; import Detail from "./Detail";
    const App = (props) => <div><nav><Link to="/items"><img src="data:," alt="Lista" /> Piezas</Link> <Link to="/about">Acerca de</Link></nav>{props.children}</div>; const About = () => <h1>Acerca de</h1>;
    render(<Router history={browserHistory}><Route path="/" component={App}><IndexRedirect to="/items" /><Route path="items" component={List} /><Route path="items/:id" component={Detail} /><Route path="about" component={About} /></Route></Router>, document.getElementById("root"));`,
});

for (const [name, files] of [["Angular 5", angular5()], ["React 0.14", react014()]] as const) {
  test(`${name}: installed, built and explored without writing a recipe`, { skip: noRegistry(), timeout: 840_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "chipchop-version-"));
    try {
      for (const [file, text] of Object.entries({ ...files, ".chipchop/fixtures/default.fixtures.json": fixtures() })) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), text);
      }
      for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=QA", "-c", "user.email=qa@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", name]]) execFileSync("git", args, { cwd: dir, stdio: "ignore" });
      const prepared = await prepareRevision({ projectDir: dir, ref: "main" });
      assert.deepEqual(prepared.missingFixtures.map((u) => u.summary), []);
      const { snapshot } = await captureRevision({
        projectDir: dir, prepared, consent: executionConsentFor(prepared, "user"),
        // The app is ours: it may also run where the system cannot isolate commands.
        unisolatedConsent: { scope: "run-unisolated", recipeHash: prepared.revision.buildRecipeHash, grantedAt: new Date().toISOString(), grantedBy: "user" },
        log: (line) => { if (!line.startsWith("  ")) console.log(`[${name}] ${line}`); },
      });
      assert.equal(snapshot.status, "complete");
      assert.deepEqual([snapshot.coverage.routes.verified, snapshot.coverage.routes.total], [3, 3]);
      assert.equal(snapshot.coverage.transitions.failed, 0);
      assert.deepEqual(snapshot.diagnostics.filter((d) => d.level !== "info").map((d) => d.message), []);
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });
}

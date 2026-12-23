import assert from "node:assert/strict";
import { test } from "node:test";
import { adapterConformance } from "../../contracts/testing/conformance.js";
import { memoryTree } from "../../contracts/testing/fakes.js";
import { spaFiles } from "../../qa/spa.js";
import { analyzeFiles, summary } from "../spa/testing.js";
import { ReactAdapter } from "./react-adapter.js";

const adapter = new ReactAdapter();
const pkg = (dependencies: Record<string, string>, scripts: Record<string, string> = { build: "vite build" }): string => JSON.stringify({ name: "app", scripts, dependencies });
const V5 = { react: "17.0.0", "react-dom": "17.0.0", "react-router-dom": "5.3.0", vite: "4.0.0" };
const V6 = { react: "18.0.0", "react-dom": "18.0.0", "react-router-dom": "6.20.0", vite: "5.0.0" };
const MAIN = 'import { createRoot } from "react-dom/client"; import App from "./App"; createRoot(document.getElementById("root")).render(<App />);';
const NO_LOCK = "npm install || npm install --legacy-peer-deps";
const app = (files: Record<string, string>, dependencies: Record<string, string> = V6): Record<string, string> => ({ "package.json": pkg(dependencies), "src/main.jsx": MAIN, ...files });

/** Written by hand from the source of examples/react-demo. */
const DEMO_ROUTES = ["/ → /repairs", "/login: Login", "/repairs: Layout, Repairs, RequireSession", "/repairs/:repairId: Layout, RepairDetail, RequireSession", "/repairs/new: Layout, RepairForm, RequireSession", "/stats: Layout, RequireSession, Stats"];
const DEMO_CALLS = ["DELETE /api/repairs/:id", "DELETE /api/session", "GET /api/repairs", "GET /api/repairs/:id", "GET /api/session", "GET /api/stats", "POST /api/repairs", "POST /api/session", "PUT /api/repairs/:id"];

adapterConformance(() => new ReactAdapter(), (["main", "feature"] as const).map((revision, i) => ({
  name: `react-demo ${revision}`, tree: memoryTree(String(i + 1).repeat(40), spaFiles("react-demo", revision)),
  check: (out) => {
    const { routes, calls } = summary(out);
    const more = revision === "feature";
    assert.deepEqual(routes, [...DEMO_ROUTES, ...(more ? ["/customers: Customers, Layout, RequireSession"] : [])].sort());
    assert.deepEqual(calls, [...DEMO_CALLS, ...(more ? ["GET /api/customers"] : [])].sort());
    assert.deepEqual(out.unknowns, []);
  },
})));

test("react: actions know what they ask for, where they go and how to find them", async () => {
  const { actions } = summary(await analyzeFiles(adapter, spaFiles("react-demo")));
  const find = (handler: string) => actions.find((a) => a.handler === handler);
  assert.deepEqual(find("onConfirm"), { component: "ConfirmDialog", event: "click", handler: "onConfirm", testId: "confirm", role: "button", name: "Sí, eliminar", destructive: true, targets: ["/repairs", "DELETE /api/repairs/:id"] });
  assert.deepEqual(find("submit"), { component: "Login", event: "submit", handler: "submit", selector: "form:has(#email)", destructive: false, targets: ["/repairs", "POST /api/session"] });
  assert.deepEqual(find("save")!.targets, ["/repairs/:repairId", "POST /api/repairs"], "`action={save}` of a form");
  assert.deepEqual(actions.filter((a) => a.handler === "link.to").map((a) => [a.selector, a.targets[0]]), [['a[href="/repairs"]', "/repairs"], ['a[href="/stats"]', "/stats"]], "a menu written as a list");
});

test("react: React Router 5 with private routes, paths in groups, nested routes and a redirection", async () => {
  const out = await analyzeFiles(adapter, app({
    "src/App.jsx": `
      import { HashRouter, Switch, Route, Redirect } from "react-router-dom";
      import PrivateRoute from "./PrivateRoute"; import Admin from "./Admin";
      const List = () => <h1>List</h1>; const Item = ({ match }) => <p>{match.params.id}</p>; const Login = () => <form />;
      export default () => <HashRouter><Switch>
        <Redirect exact from="/" to="/public" />
        <PrivateRoute exact path="/(public|mine)"><List /></PrivateRoute>
        <PrivateRoute path="/admin"><Admin /></PrivateRoute>
        <Route path="/item/:id(\\\\d+)" component={Item} />
        <Route path={["/login", "/signin"]} render={() => <Login />} />
        <Redirect to="/public" />
      </Switch></HashRouter>;`,
    "src/PrivateRoute.jsx": `
      import { Route, Redirect } from "react-router-dom";
      export default ({ children, ...rest }) => <Route {...rest} render={() => (window.user ? children : <Redirect to="/login" />)} />;`,
    "src/Admin.jsx": `
      import { Route, useRouteMatch, Link } from "react-router-dom";
      const Users = () => <table />;
      export default function Admin() { const { path, url } = useRouteMatch(); return <><Link to={\`\${url}/users\`}>Users</Link><Route path={\`\${path}/users\`} component={Users} /></>; }`,
  }, V5));
  const { routes, actions } = summary(out);
  assert.equal(out.inventory.routePrefix, "#");
  assert.deepEqual(routes, ["/ → /public", "/admin/users: Users", "/admin: Admin", "/item/:id: Item", "/login: Login", "/mine: List", "/public: List", "/signin: Login"]);
  assert.deepEqual(actions.map((a) => [a.selector, ...a.targets]), [['a[href="#/admin/users"]', "/admin/users"]]);
});

test("react: routes as objects, lazy pages, descendant routes and a base address", async () => {
  const { routes } = summary(await analyzeFiles(adapter, app({
    "src/App.jsx": `
      import { lazy } from "react"; import { createBrowserRouter, RouterProvider, Outlet, Navigate, Routes, Route } from "react-router-dom"; import { retry } from "./retry";
      const Team = retry(() => import("./pages").then((m) => ({ default: m.Team }))); const Shell = () => <Outlet />;
      const Shop = () => <Routes><Route index element={<p />} /><Route path="cart" element={<Cart />} /></Routes>; const Cart = () => <p />;
      const router = createBrowserRouter([
        { path: "/", element: <Shell />, children: [
          { index: true, Component: () => <h1>Home</h1> },
          { path: "team/:id?", element: <Team /> },
          { path: "about", lazy: () => import("./about") },
          { path: "shop/*", element: <Shop /> },
          { path: "old", element: <Navigate to="/about" /> },
          { path: "*", element: <p>404</p> },
        ] },
      ], { basename: "/portal" });
      export default () => <RouterProvider router={router} />;`,
    "src/retry.js": 'import { lazy } from "react"; export const retry = (load) => lazy(() => new Promise((ok, no) => load().then(ok, () => load().then(ok, no))));',
    "src/pages.jsx": "export const Team = () => <h1>Team</h1>;",
    "src/about.jsx": "export function Component() { return <h1>About</h1>; }",
  })));
  assert.deepEqual(routes, ["/portal/about: Component, Shell", "/portal/old → /portal/about", "/portal/shop/cart: Cart", "/portal/shop: Shell, Shop", "/portal/team/:id?: Shell, Team", "/portal: Shell, router"]);
});

test("react: requests through a class with connect, a wrapped client, axios and RTK Query", async () => {
  const { calls, actions } = summary(await analyzeFiles(adapter, app({
    "src/App.jsx": `
      import React from "react"; import { connect } from "react-redux"; import wrap from "superagent-promise"; import superagent from "superagent"; import axios from "axios"; import { createApi, fetchBaseQuery } from "@reduxjs/toolkit/query/react";
      const agent = wrap(superagent, Promise); const API = "/v1"; const client = axios.create({ baseURL: API });
      const requests = { del: (url) => agent.del(\`\${API}\${url}\`), put: (url, body) => client.put(url, body) };
      const api = createApi({ baseQuery: fetchBaseQuery({ baseUrl: "/v1" }), endpoints: (b) => ({ getTags: b.query({ query: (kind) => \`tags/\${kind}\` }), addTag: b.mutation({ query: (body) => ({ url: "tags", method: "POST", body }) }) }) });
      const { useGetTagsQuery, useAddTagMutation } = api;
      const Tags = () => { const { data } = useGetTagsQuery("all"); const [add] = useAddTagMutation(); return <button onClick={() => add({ name: "x" })}>Add</button>; };
      class Post extends React.Component {
        save = () => this.props.onSave(this.props.id);
        render() { return <div><button id="delete" onClick={() => this.props.onDelete(this.props.id)}>x</button><button onClick={this.save}>Save</button><Tags /></div>; }
      }
      export default connect((s) => s, (dispatch) => ({ onDelete: (id) => dispatch({ payload: requests.del("/posts/" + id) }), onSave: (id) => dispatch({ payload: requests.put("/posts/" + id, {}) }) }))(Post);`,
  })));
  assert.deepEqual(calls, ["DELETE /v1/posts/:id", "GET /v1/tags/all", "POST /v1/tags", "PUT /v1/posts/:id"]);
  assert.deepEqual(actions.map((a) => [a.handler, ...a.targets]), [["() => add({ name: \"x\" })", "POST /v1/tags"], ["() => this.props.onDelete(this.props.id)", "DELETE /v1/posts/:id"], ["this.save", "PUT /v1/posts/:id"]]);
});

test("react: what cannot be known is said, not guessed", async () => {
  const out = await analyzeFiles(adapter, app({
    "src/App.jsx": `
      import { BrowserRouter, Routes, Route } from "react-router-dom"; import { paths } from "./server"; import Broken from "./Broken"; import gone from "./gone";
      const Home = () => { fetch(window.config.url); return <h1>Home</h1>; };
      export default () => <BrowserRouter><Routes><Route path="/" element={<Home />} /><Route path={paths[window.role]} element={<Broken />} /></Routes></BrowserRouter>;`,
    "src/server.js": "export const paths = JSON.parse(document.title);",
    "src/Broken.jsx": "export default function Broken() { return <div>; }",
  }));
  assert.deepEqual(summary(out).routes, ["/: Home"]);
  assert.deepEqual([...new Set(out.unknowns.map((u) => u.category))].sort(), ["dynamic-endpoint", "dynamic-route", "unsupported-pattern"]);
  assert.ok(out.diagnostics.some((d) => d.code === "import-not-found") && out.diagnostics.some((d) => d.code === "parser-syntax-error"));
});

test("react: an app without a router is one page", async () => {
  const { routes, calls } = summary(await analyzeFiles(adapter, app({ "src/App.jsx": 'export default function App() { return <button onClick={() => fetch("/api/x", { method: "POST" })}>Send</button>; }' }, { react: "18", "react-dom": "18", vite: "5" })));
  assert.deepEqual([routes, calls], [["/: App"], ["POST /api/x"]]);
});

test("react: which repositories are its own, and how they are built", async () => {
  const recipe = async (files: Record<string, string>) => { const r = await adapter.detectRecipe(memoryTree("1".repeat(40), files)); return r && [r.cwd, r.install, r.build, r.serve.kind === "static" ? [r.serve.dir, r.serve.historyFallback] : r.serve]; };
  const detect = (files: Record<string, string>) => adapter.detect(memoryTree("1".repeat(40), files));
  const base = app({ "src/App.jsx": "export default () => null;" });
  assert.equal((await detect(base))?.name, "React 18.0 + React Router 6");
  assert.equal(await detect({ ...base, "package.json": pkg({ ...V6, next: "15" }) }), null, "the pages of Next.js are decided by its folders");
  assert.equal(await detect({ "package.json": pkg({ "react-dom": "18" }), "src/Button.jsx": "export const Button = () => <button />;" }), null, "a library has nothing to open");
  assert.deepEqual(await recipe({ ...base, "package-lock.json": "{}" }), [undefined, "npm ci", "npm run build", ["dist", true]]);
  assert.deepEqual(await recipe({ ...base, "vite.config.js": 'export default { base: "/shop/", build: { outDir: "build" } };' }), [undefined, NO_LOCK, "npm run build -- --base=/", ["build", true]]);
  assert.equal(await recipe({ ...base, "vite.config.js": "export default { build: { outDir: process.env.OUT } };" }), null, "the folder is only known at runtime");
  const cra = { "web/package.json": pkg({ react: "17", "react-dom": "17", "react-scripts": "5" }, { build: "react-scripts build" }), "web/src/index.js": 'ReactDOM.render(<p />, document.body);', "yarn.lock": "" };
  assert.deepEqual(await recipe(cra), ["web", "yarn install --frozen-lockfile", "yarn run build", ["web/build", true]]);
});

test("react: React Router 1 to 3, with components written with createClass", async () => {
  const deps = { react: "15.6.2", "react-dom": "15.6.2", "react-router": "3.2.6" };
  const view = (name: string, body: string): string => `import React from "react"; import { Link } from "react-router"; const ${name} = React.createClass({ getInitialState() { return { rows: [] }; }, componentDidMount() { fetch("/api/${name.toLowerCase()}"); }, ${body} }); export default ${name};`;
  const pages = {
    "src/Users.js": view("Users", 'render() { return <ul>{this.state.rows.map((r) => <li><Link to={"/users/" + r.id}>{r.name}</Link></li>)}{this.props.children}</ul>; }'),
    "src/User.js": view("User", 'remove() { fetch("/api/user/" + this.props.params.id, { method: "DELETE" }); }, render() { return <button onClick={this.remove}>Delete</button>; }'),
    "src/About.js": "import React from 'react'; export default () => <p>About</p>;",
  };
  const start = (routes: string): Record<string, string> => ({
    "package.json": pkg(deps), ...pages,
    "src/index.js": `import React from "react"; import { render } from "react-dom"; import { Router, Route, IndexRoute, IndexRedirect, Redirect, browserHistory, hashHistory } from "react-router";
      import Users from "./Users"; import User from "./User"; const App = (props) => <main>{props.children}</main>; const Home = () => <h1>Home</h1>; ${routes}`,
  });
  const elements = await analyzeFiles(adapter, start(`render(<Router history={browserHistory}><Route path="/" component={App}><IndexRoute component={Home} />
    <Route path="users" component={Users}><Route path=":id" component={User} /></Route><Route path="old(/:page)" component={Home} />
    <Route path="about" getComponent={(location, done) => { import("./About").then((m) => done(null, m.default)); }} /><Redirect from="who" to="/about" /></Route></Router>, document.body);`));
  const { routes, calls, actions } = summary(elements);
  assert.deepEqual(routes, ["/: App, Home", "/about: About, App", "/old/:page: App, Home", "/old: App, Home", "/users/:id: App, User, Users", "/users: App, Users", "/who → /about"].sort());
  assert.deepEqual(calls, ["DELETE /api/user/:id", "GET /api/user", "GET /api/users"]);
  assert.deepEqual(actions.map((a) => [a.handler, ...a.targets]), [["this.remove", "DELETE /api/user/:id"], ['"/users/" + r.id', "/users/:id"]]);

  const objects = await analyzeFiles(adapter, start(`const routes = { path: "/", component: App, indexRoute: { onEnter() {} }, childRoutes: [{ path: "users", component: Users }, { path: "about", getComponent(l, cb) { require.ensure([], (require) => cb(null, require("./About").default)); } }] };
    render(<Router history={hashHistory} routes={routes} />, document.body);`));
  assert.deepEqual(summary(objects).routes, ["/: App", "/about: About, App", "/users: App, Users"]);
  assert.equal(objects.inventory.routePrefix, "#");
});

test("react: an index that only goes somewhere else is a redirection, also below a layout", async () => {
  const out = await analyzeFiles(adapter, app({ "src/App.jsx": `
    import { createBrowserRouter, RouterProvider, Navigate, Outlet } from "react-router-dom"; const Shell = () => <Outlet />; const List = () => <p />;
    const router = createBrowserRouter([{ path: "/", element: <Shell />, children: [{ index: true, element: <Navigate to="/items" /> }, { path: "items", element: <List /> }] }]);
    export default () => <RouterProvider router={router} />;` }));
  assert.deepEqual(summary(out).routes, ["/ → /items", "/items: List, Shell"]);
});

test("react: webpack, Rspack, Rsbuild and Parcel say where they leave the page", async () => {
  const recipe = async (dependencies: Record<string, string>, script: string | undefined, files: Record<string, string>) => {
    const r = await adapter.detectRecipe(memoryTree("1".repeat(40), { "package.json": pkg({ react: "18.0.0", "react-dom": "18.0.0", ...dependencies }, script ? { build: script } : {}), "src/index.js": MAIN, ...files }));
    return r && [r.build, r.serve.kind === "static" ? `${r.serve.dir}/${r.serve.entry}` : r.serve.kind];
  };
  const config = (output: string, page = true): string => `const path = require("path"); module.exports = { entry: "./src/index.js", output: { filename: "[name].js", ${output} }, plugins: [${page ? 'new HtmlWebpackPlugin({ template: "src/page.html" })' : ""}] };`;
  const webpack = { webpack: "5", "webpack-cli": "5" };
  assert.deepEqual(await recipe(webpack, "webpack --mode production", { "webpack.config.js": config('path: path.resolve(__dirname, "build", "web"), publicPath: "/"') }), ["npm run build", "build/web/index.html"]);
  assert.deepEqual(await recipe(webpack, "webpack", { "webpack.config.js": config('path: path.join(__dirname, "dist")') }), ["npm run build -- --output-public-path=/", "dist/index.html"], "with relative addresses only the first page works");
  assert.deepEqual(await recipe(webpack, "npm run clean && webpack --config config/prod.js", { "config/prod.js": 'module.exports = merge(require("./common.js"), { mode: "production" });', "config/common.js": config('path: path.resolve(__dirname, "../out"), publicPath: "/"') }), ["npm run build", "out/index.html"]);
  assert.deepEqual(await recipe({ webpack: "1" }, "webpack", { "webpack.config.js": config('path: __dirname + "/public/js"', false), "public/index.html": "" }), ["npm run build", "public/index.html"], "the page is written by hand");
  assert.equal(await recipe(webpack, "webpack", { "webpack.config.js": config("path: process.env.OUT") }), null, "the folder is only known at runtime");
  assert.equal(await recipe(webpack, "webpack", { "webpack.config.js": config('path: path.resolve(__dirname, "/srv/out"), publicPath: "/"') }), null, "the folder is outside the project");
  assert.equal(await recipe(webpack, "node build.js", { "webpack.config.js": config('path: "/x"') }), null, "nobody knows what the script does");
  assert.deepEqual(await recipe({ "@rspack/core": "1" }, "rspack build", { "rspack.config.js": 'module.exports = { output: { publicPath: "/" }, plugins: [new rspack.HtmlRspackPlugin()] };' }), ["npm run build", "dist/index.html"]);
  assert.deepEqual(await recipe({ "@rsbuild/core": "1" }, "rsbuild build", {}), ["npm run build", "dist/index.html"]);
  assert.deepEqual(await recipe({ parcel: "2" }, "parcel build src/index.html --dist-dir out", {}), ["npm run build", "out/index.html"]);
  const vite = app({ "src/App.jsx": "export default () => null;", "vite.config.js": 'export default { base: "./" };' });
  const given = await adapter.detectRecipe(memoryTree("1".repeat(40), { ...vite, "package.json": pkg(V6, { build: "tsc && vite build --base=/" }) }));
  assert.equal(given?.build, "npm run build", "what the command says wins over the configuration");
});

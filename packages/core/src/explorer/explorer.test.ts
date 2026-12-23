// The parts of the explorer that do not need a browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_EXPLORATION_LIMITS, componentId, contentHash, routeId, stateId, unknownId } from "../contracts/index.js";
import type { ExplorationLimits, InventoryAction, InventoryRoute } from "../contracts/index.js";
import { sampleFixtureSet, sampleInventory } from "../contracts/testing/fixtures.js";
import { FakeRuntimeProvider } from "../contracts/testing/fakes.js";
import { classify, slug, type Baseline, type SceneMemory } from "./classify.js";
import { ObservedGraph, openQuestion } from "./graph.js";
import type { ElementSeen, FieldSeen, Seen } from "./page.js";
import { inventoryHints, isDestructive, isExcludedRoute, makePlans, syntheticValue, useField, type Policy } from "./plan.js";
import { candidatePaths, fillPath, matchRoute, routePathOf, urlFor } from "./routes.js";

const route = (path: string, extra: Partial<InventoryRoute> = {}): InventoryRoute => ({
  id: routeId(path), path, params: [...path.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1]!, optional: false, example: "ejemplo" })), abstract: false, componentIds: [], origin: "static", evidence: [], ...extra,
});

// ---------- routes

test("routes: static segments win, optional and rest parameters match", () => {
  const routes = ["/contacts/:id", "/contacts/new", "/docs/:page?", "/files/:path*", "/"].map((p) => route(p));
  const at = (path: string) => { const m = matchRoute(routes, path); return m && [m.route.path, m.params]; };
  assert.deepEqual(at("/contacts/new"), ["/contacts/new", {}]);
  assert.deepEqual(at("/contacts/a%20b?x=1"), ["/contacts/:id", { id: "a b" }]);
  assert.deepEqual(at("/docs"), ["/docs/:page?", {}]);
  assert.deepEqual(at("/docs/one"), ["/docs/:page?", { page: "one" }]);
  assert.deepEqual(at("/files/a/b"), ["/files/:path*", { path: "a/b" }]);
  assert.deepEqual(at("/"), ["/", {}]);
  assert.equal(at("/contacts"), undefined);
  assert.equal(at("/contacts/1/2"), undefined);
  assert.equal(fillPath(route("/docs/:page?"), {}), "/docs");
  assert.equal(fillPath(route("/contacts/:id"), {}), undefined);
});

test("routes: a rest parameter takes several segments, and what follows it still counts", () => {
  const optional = route("/docs/:rest*", { params: [{ name: "rest", optional: true }] });
  const routes = [route("/files/:rest*"), route("/files/:rest*/edit"), optional];
  const at = (path: string) => { const m = matchRoute(routes, path); return m && [m.route.path, m.params]; };
  assert.deepEqual(at("/files/a/b"), ["/files/:rest*", { rest: "a/b" }]);
  assert.deepEqual(at("/files/a/b/edit"), ["/files/:rest*/edit", { rest: "a/b" }]);
  assert.equal(at("/files"), undefined, "it is not optional");
  assert.deepEqual(at("/docs"), ["/docs/:rest*", {}]);
  assert.equal(fillPath(routes[0]!, { rest: "a b/c" }), "/files/a%20b/c");
  assert.equal(fillPath(routes[0]!, {}), undefined);
  assert.equal(fillPath(optional, {}), "/docs");
  assert.deepEqual(candidatePaths(routes[0]!, routes, ["/files/a/b"], { ...sampleFixtureSet(), collections: {} }), ["/files/a/b", "/files/ejemplo"]);
});

test("routes: fixed text next to a parameter is part of the address", () => {
  const routes = ["/@:username", "/@:username/favorites", "/:page", "/trips/:from-:to", "/v1.0:x"].map((p) => route(p));
  const at = (path: string) => { const m = matchRoute(routes, path); return m && [m.route.path, m.params]; };
  assert.deepEqual(at("/@ana"), ["/@:username", { username: "ana" }]);
  assert.deepEqual(at("/%40ana%20b/favorites"), ["/@:username/favorites", { username: "ana b" }]);
  assert.deepEqual(at("/about"), ["/:page", { page: "about" }]);
  assert.deepEqual(at("/@"), ["/:page", { page: "@" }]);
  assert.deepEqual(at("/trips/vlc-mad"), ["/trips/:from-:to", { from: "vlc", to: "mad" }]);
  assert.deepEqual(at("/v1x07"), ["/:page", { page: "v1x07" }], "the fixed text is literal");
  assert.equal(fillPath(routes[0]!, { username: "a b" }), "/@a%20b");
  assert.equal(fillPath(routes[0]!, {}), undefined);
  assert.equal(fillPath(routes[3]!, { from: "vlc" }), undefined);
  const set = { ...sampleFixtureSet(), collections: {} };
  assert.deepEqual(candidatePaths(routes[0]!, routes, ["/@ana"], set), ["/@ana", "/@ejemplo"]);
  assert.deepEqual(candidatePaths(routes[1]!, routes, ["/@ana"], set), ["/@ana/favorites", "/@ejemplo/favorites"]);
});

test("routes: values come from links, then from the simulated data, then from the inventory", () => {
  const routes = ["/contacts", "/contacts/:id", "/contacts/:id/edit"].map((p) => route(p));
  const set = { ...sampleFixtureSet(), collections: { contacts: [{ id: "c-9" }] } };
  assert.deepEqual(candidatePaths(routes[1]!, routes, ["/contacts/c-1", "/contacts/c-2"], set), ["/contacts/c-1", "/contacts/c-9", "/contacts/ejemplo"]);
  assert.deepEqual(candidatePaths(routes[2]!, routes, ["/contacts/c-1"], set), ["/contacts/c-1/edit", "/contacts/c-9/edit", "/contacts/ejemplo/edit"]);
  assert.deepEqual(candidatePaths(routes[0]!, routes, [], set), ["/contacts"]);
});

test("routes: addresses in hash, hashbang and HTML5 modes, also under a folder", () => {
  const app = "http://127.0.0.1:4000";
  assert.equal(routePathOf(`${app}/#!/contacts/1?x=2`, app, "#!"), "/contacts/1");
  assert.equal(routePathOf(`${app}/`, app, "#!"), "/");
  assert.equal(routePathOf(`${app}/manual.pdf`, app, "#!"), undefined);
  assert.equal(routePathOf(`${app}/shop/items/`, `${app}/shop`, ""), "/items");
  assert.equal(routePathOf("https://www.example.com/#!/contacts", app, "#!"), undefined);
  assert.equal(routePathOf("chrome-error://chromewebdata/", app, "#!"), undefined);
  assert.equal(urlFor("/contacts", app, "#!"), `${app}/#!/contacts`);
  assert.equal(urlFor("/#!/contacts", app, "#!"), `${app}/#!/contacts`);
  assert.equal(urlFor("/items", `${app}/shop`, ""), `${app}/shop/items`);
});

// ---------- states

const seen = (extra: Partial<Seen> = {}): Seen => ({ href: "", blank: false, emptyView: false, password: false, title: "", tabs: [], alerts: [], empties: [], links: [], elements: [], ...extra });
const memory = (): SceneMemory => ({ failures: new Map(), baseEmpties: [] });
const contacts = { route: route("/contacts"), params: {} };
const at = { path: "/contacts", match: contacts };
const pageId = stateId({ routeId: contacts.route.id, kind: "page", variant: "default" });
const quiet = { blocked: false };

test("states: the visible text never changes an id", () => {
  const ids = ["Contactos", "Contacts"].map((title) => classify(seen({ title, overlay: { kind: "modal", key: "vm.confirming", blocking: true, title } }), at, quiet, memory(), new Map()).id);
  assert.equal(ids[0], ids[1]);
});

test("states: what a route shows from the start is not a tab, a panel or an error of its own", () => {
  const baselines = new Map<string, Baseline>();
  const m = memory();
  const arrival = seen({ tabs: ["data"], alerts: [{ key: "notice", inside: false }], overlay: { kind: "modal", key: "cookies", blocking: false, title: "" } });
  assert.equal(classify(arrival, at, quiet, m, baselines).id, pageId);
  const tab = classify({ ...arrival, tabs: ["notes"] }, at, quiet, m, baselines);
  assert.deepEqual([tab.parts.kind, tab.parts.variant, tab.parts.parentId], ["tab", "tab:notes", pageId]);
  const dialog = classify({ ...arrival, tabs: ["notes"], overlay: { kind: "modal", key: "vm.toDelete", blocking: true, title: "" } }, at, quiet, m, baselines);
  assert.deepEqual([dialog.parts.kind, dialog.parts.parentId], ["modal", pageId], "a dialog hangs from the page, whatever tab is under it");
});

test("states: errors take the status of the answer and last while the message is there", () => {
  const m = memory();
  const baselines = new Map<string, Baseline>();
  const alert = [{ key: "list-error", inside: false }];
  assert.equal(classify(seen({ alerts: alert }), at, { ...quiet, failedStatus: 500 }, m, baselines).parts.variant, "error:500");
  assert.equal(classify(seen({ alerts: alert }), at, quiet, m, baselines).parts.variant, "error:500");
  assert.equal(classify(seen(), at, quiet, m, baselines).id, pageId);
  assert.equal(classify(seen({ alerts: alert }), at, quiet, m, baselines).parts.variant, "error:list-error");
  assert.equal(classify(seen({ alerts: [{ ...alert[0]!, success: true }] }), at, quiet, m, baselines).id, pageId, "a confirmation is not an error");
  assert.equal(classify(seen({ alerts: alert }), at, { blocked: true }, memory(), new Map()).id, pageId, "a missing fixture explains the message: the page is blocked, it is not an error state");
});

test("states: empty lists, dialogs with an error and pages outside the inventory", () => {
  const empty = [{ key: "empty", inside: false }];
  assert.equal(classify(seen({ empties: empty }), at, quiet, memory(), new Map()).parts.kind, "empty");
  const m = memory();
  classify(seen(), at, quiet, m, new Map());
  const inDialog = classify(seen({ overlay: { kind: "modal", key: "new", blocking: true, title: "" }, alerts: [{ key: "e", inside: true }] }), at, { ...quiet, failedStatus: 409 }, m, new Map([[contacts.route.id, { tabs: [], alerts: [], overlays: [] }]]));
  assert.deepEqual([inDialog.parts.variant, inDialog.base.id], ["modal:new:error:409", pageId]);
  const lost = classify(seen(), { path: "/orders/1234", match: undefined }, quiet, memory(), new Map());
  assert.equal(lost.id, classify(seen(), { path: "/orders/99", match: undefined }, quiet, memory(), new Map()).id, "ids in the address do not multiply states");
  assert.equal(lost.parts.routeId, undefined);
});

test("states: every variant fits the schema and different bindings stay apart", () => {
  for (const text of ["!vm.ok", "vm.ok", "$ctrl.a && b", "Ñandú", "--", "a".repeat(200)]) assert.match(slug(text), /^[a-z0-9][a-z0-9:._-]*$/);
  assert.notEqual(slug("!vm.ok"), slug("vm.ok"));
});

// ---------- actions

const element = (extra: Partial<ElementSeen> = {}): ElementSeen => ({
  kind: "click", tag: "button", role: "button", name: "Abrir", selector: 'button[ng-click="vm.open()"]', codeSelector: true, repeated: false, shell: false, disabled: false, selected: false, excluded: false, ...extra,
});
const owner = componentId("controller", "a.js", "A");
const inventoryAction = (id: string, extra: Partial<InventoryAction> = {}): InventoryAction => ({ id, componentId: owner, event: "click", candidateTargets: [], destructive: false, origin: "static", evidence: [], ...extra });
const policy = (limits: Partial<ExplorationLimits> = {}, actions: InventoryAction[] = []): Policy => ({
  limits: { ...DEFAULT_EXPLORATION_LIMITS, ...limits }, actions: new Map(actions.map((a) => [a.id, a])), routes: ["/contacts", "/contacts/:id", "/reports"].map((p) => route(p)),
  baseUrl: "http://127.0.0.1:4000", prefix: "#!", today: "2026-01-15",
});

test("plans: one row stands for the list, but each destination of a menu counts", () => {
  const row = (id: string) => element({ tag: "a", role: "link", name: id, testId: `contact-${id}`, repeated: true, selector: 'a[ui-sref="detail"]', href: `http://127.0.0.1:4000/#!/contacts/${id}` });
  const menu = (path: string) => element({ tag: "a", role: "link", name: path, repeated: true, shell: true, selector: 'a[ui-state="link.state"]', href: `http://127.0.0.1:4000/#!${path}` });
  const { plans } = makePlans([row("1"), row("2"), menu("/reports"), menu("/contacts")], policy(), "/contacts");
  assert.deepEqual(plans.map((p) => p.action.locator), [{ selector: 'a[ui-sref="detail"]' }, { selector: 'a[href="#!/reports"]' }], "the link to the current page is not tried");
});

test("plans: without a trace of the code in the page, the rows of a list are still one", () => {
  const link = (path: string, name: string) => element({ tag: "a", role: "link", name, codeSelector: false, selector: `li:nth-of-type(${name}) > a`, href: `http://127.0.0.1:4000/#!${path}` });
  const { plans } = makePlans([link("/contacts/1", "1"), link("/contacts/2", "2"), link("/reports", "3")], policy(), "/contacts");
  assert.deepEqual(plans.map((p) => p.action.locator), [{ role: "link", name: "1" }, { role: "link", name: "3" }]);
});

test("hints: an action without a selector is found by role and name, with care when several share them", () => {
  const named = (id: string, name: string, extra: Partial<InventoryAction> = {}) => inventoryAction(id, { locator: { role: "button", name }, ...extra });
  const hints = inventoryHints({ ...sampleInventory(), actions: [
    inventoryAction("ac_1", { locator: { selector: "#a", role: "button", name: "A" } }), named("ac_2", "Guardar"), named("ac_3", "Abrir"), named("ac_4", "Abrir"),
    named("ac_5", "Eliminar"), named("ac_6", "Eliminar", { destructive: true }), inventoryAction("ac_7"),
  ] });
  assert.deepEqual(hints, [{ id: "ac_1", submit: false, selector: "#a" }, { id: "ac_2", submit: false, role: "button", name: "Guardar" }, { id: "ac_6", submit: false, role: "button", name: "Eliminar" }]);
});

test("plans: the inventory decides what is destructive; for the rest, the words do", () => {
  const remove = inventoryAction("ac_1", { destructive: true });
  const known = element({ inventoryId: "ac_1" });
  assert.equal(makePlans([known], policy({}, [remove]), "/").refused[0]?.reason, "destructive");
  assert.equal(makePlans([known], policy({ destructiveActions: "allowlist", allowlist: ["ac_2"] }, [remove]), "/").plans.length, 0);
  assert.equal(makePlans([known], policy({ destructiveActions: "allowlist", allowlist: ["ac_1"] }, [remove]), "/").plans.length, 1);
  assert.equal(makePlans([element({ inventoryId: "ac_1", name: "Eliminar" })], policy({}, [inventoryAction("ac_1")]), "/").plans.length, 1, "opening the dialog does not delete anything");
  for (const extra of [{ name: "Eliminar" }, { name: "Delete all" }, { selector: '[ng-click="vm.removeItem()"]' }, { testId: "confirm_delete" }]) assert.ok(isDestructive(element(extra)), JSON.stringify(extra));
  assert.ok(!isDestructive(element({ name: "Undeleted items" })));
});

test("plans: excluded, disabled, external and ambiguous elements are left out", () => {
  const { plans, refused } = makePlans([
    element({ excluded: true, selector: "#a" }), element({ disabled: true, selector: "#b", name: "B" }), element({ href: "https://www.example.com/", selector: "#c" }),
    element({ selector: "#d", name: "D" }), element({ selector: "#e", name: "D" }), element({ selector: "body > p", codeSelector: false, name: "D", tag: "p", repeated: true }),
    element({ selector: "#f", href: "http://127.0.0.1:4000/#!/reports", name: "F" }),
  ], policy({ exclude: ["/reports"] }), "/contacts");
  assert.deepEqual(plans.map((p) => p.action.locator), [{ role: "button", name: "D", selector: "#d" }, { selector: "#e" }, { selector: "body > p" }], "a position on the page only when nothing else tells it apart");
  assert.deepEqual(refused.map((r) => r.reason), ["excluded", "disabled", "excluded"]);
  assert.ok(isExcludedRoute(route("/admin/users"), { ...DEFAULT_EXPLORATION_LIMITS, exclude: ["/admin/**"] }));
  assert.ok(!isExcludedRoute(route("/administration"), { ...DEFAULT_EXPLORATION_LIMITS, exclude: ["/admin/**"] }));
});

const field = (extra: Partial<FieldSeen> = {}): FieldSeen => ({ tag: "input", type: "text", value: "", required: false, checked: false, selector: "#x", ...extra });

test("fields: synthetic values respect the type and the limits of the field", () => {
  const value = (extra: Partial<FieldSeen>) => syntheticValue(field(extra), "2026-01-15");
  assert.equal(value({ maxLength: 5 }), "Texto");
  assert.equal(value({ minLength: 20 })!.length, 20);
  assert.match(value({ type: "email" })!, /@example\.com$/);
  assert.equal(value({ type: "number", min: "10", max: "20" }), "10");
  assert.equal(value({ type: "number", max: "0" }), "0");
  assert.equal(value({ type: "date", min: "2027-01-01" }), "2027-01-01");
  assert.equal(useField(field({ pattern: "[A-Z]{3}" }), "2026-01-15", false), undefined, "nobody invents a value for a pattern");
  assert.equal(useField(field({ type: "checkbox" }), "2026-01-15", false), undefined);
  assert.equal(useField(field({ type: "checkbox", required: true }), "2026-01-15", false)?.kind, "click");
  const options = [{ value: "", disabled: false, selected: true }, { value: "a", disabled: true, selected: false }, { value: "b", disabled: false, selected: false }];
  assert.equal(useField(field({ type: "select-one", options }), "2026-01-15", false)?.value, "b");
});

// ---------- graph

test("graph: repeating an action says whether it is reproducible, and a state never gets worse", () => {
  const graph = new ObservedGraph([contacts.route]);
  const state = { id: pageId, kind: "page" as const, variant: "default", routeId: contacts.route.id, scenarioId: "default", captures: [], evidence: [] };
  assert.ok(graph.observe({ ...state, status: "blocked", blockedBy: ["uk_1"] }));
  assert.ok(graph.observe({ ...state, status: "verified" }));
  assert.ok(!graph.observe({ ...state, status: "unreachable" }));
  assert.deepEqual([graph.state(pageId)!.status, graph.state(pageId)!.blockedBy], ["verified", undefined]);

  const step = { from: pageId, action: { kind: "click" as const, locator: { testId: "x" } }, preconditions: [], origin: "runtime" as const, evidence: [] };
  assert.equal(graph.record({ ...step, outcome: { kind: "navigated" }, to: "st_1" }).reproducible, "untested");
  assert.equal(graph.record({ ...step, outcome: { kind: "navigated" }, to: "st_1" }).reproducible, "yes");
  assert.equal(graph.record({ ...step, outcome: { kind: "navigated" }, to: "st_2" }).reproducible, "no");
  assert.equal(graph.record({ ...step, outcome: { kind: "navigated" }, to: "st_1" }).attempts, 4);
  assert.equal(graph.allTransitions()[0]!.reproducible, "no");
});

test("graph: the same question is asked once, with everything it blocks and its worst severity", () => {
  const graph = new ObservedGraph([]);
  const fragments = [{ file: "a.js", hash: contentHash("a") }];
  const question = openQuestion("dynamic-route", "¿?", fragments, "degraded");
  assert.equal(question.id, unknownId("dynamic-route", fragments));
  assert.ok(graph.ask(question, { state: "st_1" }));
  assert.ok(!graph.ask({ ...question, severity: "blocker" }, { state: "st_2", route: "rt_1" }));
  assert.deepEqual([graph.unknowns()[0]!.blocks, graph.unknowns()[0]!.severity], [{ states: ["st_1", "st_2"], routes: ["rt_1"] }, "blocker"]);
});

test("the explorer refuses a session that is not ready or not local", async () => {
  const { PlaywrightExplorer } = await import("./index.js");
  const inventory = sampleInventory();
  const input = { mocks: undefined as never, inventory, fixtures: sampleFixtureSet(), viewports: [{ name: "d", width: 1, height: 1, deviceScaleFactor: 1 }], limits: DEFAULT_EXPLORATION_LIMITS, artifacts: undefined as never };
  const ready = async (options: ConstructorParameters<typeof FakeRuntimeProvider>[0]) => (await new FakeRuntimeProvider(options).start({
    projectDir: "/unused", revision: { schemaVersion: "1.1.0", repoId: inventory.repoId, commit: inventory.commit, framework: "angularjs", adapter: inventory.adapter, buildRecipeHash: contentHash("r"), resolvedAt: "2026-01-15T09:00:00.000Z" },
    recipe: { packageManager: "npm", serve: { kind: "static", dir: "." }, origin: "manual", evidence: [] }, reuseBuild: false,
    consent: { scope: "execute", commands: [], recipeHash: contentHash("r"), grantedAt: "2026-01-15T09:00:00.000Z", grantedBy: "user" },
  })).info();
  await assert.rejects(new PlaywrightExplorer().explore({ ...input, runtime: await ready({ failWith: "build-failed" }) }), /not ready/);
  await assert.rejects(new PlaywrightExplorer().explore({ ...input, runtime: await ready({ baseUrl: "https://www.example.com" }) }), /this computer/);
});

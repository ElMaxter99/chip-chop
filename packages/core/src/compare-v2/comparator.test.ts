import assert from "node:assert/strict";
import { test } from "node:test";
import { PNG } from "pngjs";
import {
  actionId, contentHash, fixtureHashes, routeId, snapshotKey, stateId, transitionId, validateContract,
} from "../contracts/index.js";
import type { AppInventory, FixtureSet, ObservedState, RevisionSnapshot, StateId } from "../contracts/index.js";
import { comparatorConformance } from "../contracts/testing/conformance.js";
import {
  BASE_COMMIT, HEAD_COMMIT, ROUTES, STATES, sampleComparison, sampleFixtureSet, sampleInventory, sampleSnapshot,
} from "../contracts/testing/fixtures.js";
import { expandAliases, gateReasons, parseAliases, RevisionComparator, type ComparatorDeps } from "./index.js";

comparatorConformance(() => new RevisionComparator());

type Files = Record<string, Uint8Array | string>;
interface Shot { snapshot: RevisionSnapshot; files: Files }

/** Two-colour image: never uniform. `changed` paints that many pixels of another colour. */
function picture(changed = 0, size = 20): Buffer {
  const image = new PNG({ width: size, height: size });
  image.data.fill(255);
  image.data.fill(0, 0, size * 4 * 2);
  for (let i = 0; i < size * 4 * 2; i += 4) image.data[i + 3] = 255;
  for (let i = 0; i < changed; i++) image.data.writeUInt32BE(0xff0000ff, (size * size - 1 - i) * 4);
  return PNG.sync.write(image);
}

/** The sample snapshot with real files behind every capture. */
function shot(commit: string, edit: (s: Shot, inventory: AppInventory) => void = () => {}): Shot {
  const snapshot = sampleSnapshot(commit);
  const files: Files = {};
  for (const s of snapshot.states) {
    const at = `states/${s.id}/desktop`;
    s.captures = [{ viewport: "desktop", png: `${at}.png`, aria: `${at}.aria.yml`, dom: `${at}.dom.html`, requests: `${at}.requests.json`, console: `${at}.console.json` }];
    Object.assign(files, {
      [`${at}.png`]: picture(), [`${at}.aria.yml`]: `- main: ${s.variant}\n`, [`${at}.dom.html`]: "<main></main>",
      [`${at}.requests.json`]: JSON.stringify(s.id === STATES.login ? [] : ["GET /api/contacts"]), [`${at}.console.json`]: "[]",
    });
  }
  const inventory = sampleInventory(commit);
  const result = { snapshot, files };
  edit(result, inventory);
  files["inventory.json"] ??= JSON.stringify(inventory);
  return result;
}

const file = (id: StateId, ext: string): string => `states/${id}/desktop.${ext}`;
const drop = (s: Shot, id: StateId): void => { s.snapshot.states = s.snapshot.states.filter((x) => x.id !== id); };
const state = (s: Shot, id: StateId): ObservedState => s.snapshot.states.find((x) => x.id === id)!;
const setStatus = (s: Shot, id: StateId, status: ObservedState["status"]): void => { state(s, id).status = status; };

async function compare(base: Shot, head: Shot, options: { aliases?: Record<string, string>; maxDiffPixelRatio?: number } = {}, deps: ComparatorDeps = {}) {
  const written: Files = {};
  const report = await new RevisionComparator(deps).compare(base.snapshot, head.snapshot, {
    ...options,
    readArtifact: async (snapshot, path) => {
      const data = (snapshot === base.snapshot ? base : head).files[path];
      if (data === undefined) throw new Error(`missing ${path}`);
      return Buffer.from(data);
    },
    writeArtifact: async (path, data) => { written[path] = data; },
  });
  assert.deepEqual(validateContract("comparison", report), []);
  const result = (id: StateId) => report.pairs.find((p) => p.baseId === id)?.classification;
  return { report, written, result };
}

// ---------- DoD: CSS change ----------

test("the fixture revisions give the expected comparison: CSS change on the list, /settings added", async () => {
  const head = shot(HEAD_COMMIT, (s) => { s.files[file(STATES.contacts, "png")] = picture(2); });
  const { report, written } = await compare(shot(BASE_COMMIT), head, {}, { now: () => new Date("2026-01-15T09:05:00.000Z") });
  const expected = sampleComparison();
  assert.deepEqual(report.pairs, expected.pairs);
  assert.deepEqual(report.summary, expected.summary);
  assert.deepEqual(report.transitions, expected.transitions);
  assert.equal(report.generatedAt, expected.generatedAt);
  const [diff] = report.diffs;
  assert.deepEqual(diff?.visual, { diffPixels: 2, diffRatio: 2 / 400, diffImage: `diffs/${STATES.contacts}/desktop.png` });
  assert.equal(diff?.structure, undefined);
  assert.deepEqual(Object.keys(written), [`diffs/${STATES.contacts}/desktop.png`]);
  assert.deepEqual(report.diagnostics, []);
});

test("a change under the tolerance is identical but stays on record", async () => {
  const head = shot(HEAD_COMMIT, (s) => { s.files[file(STATES.contacts, "png")] = picture(2); });
  const { report, result, written } = await compare(shot(BASE_COMMIT), head, { maxDiffPixelRatio: 0.01 });
  assert.equal(result(STATES.contacts), "identical");
  assert.equal(report.diffs[0]?.visual?.diffPixels, 2);
  assert.deepEqual(written, {});
});

test("structure, requests and console errors are told apart", async () => {
  const head = shot(HEAD_COMMIT, (s) => {
    s.files[file(STATES.contacts, "aria.yml")] = "- main: other\n";
    s.files[file(STATES.contact, "requests.json")] = JSON.stringify(["GET /api/contacts/c-001"]);
    s.files[file(STATES.login, "console.json")] = JSON.stringify([{ type: "warning", text: "deprecated" }, { type: "error", text: "boom" }]);
  });
  const { report, result } = await compare(shot(BASE_COMMIT), head);
  assert.equal(result(STATES.contacts), "structural");
  assert.equal(result(STATES.contact), "behavioral");
  assert.equal(result(STATES.login), "behavioral");
  const diff = (id: string) => report.diffs.find((d) => d.baseId === id);
  assert.deepEqual(diff(STATES.contact)?.services, { requestsAdded: ["GET /api/contacts/c-001"], requestsRemoved: ["GET /api/contacts"] });
  assert.deepEqual(diff(STATES.login)?.behavior, { consoleErrorsAdded: ["boom"] });
});

test("an error whose stack moved is not new; the same error from one more place is", async () => {
  const error = (at: string, text = "TypeError: x is undefined") => ({ type: "error", text: `${text}\n    at ${at}\n    at Array.forEach (<anonymous>)\n    at /main.js:2:3 Possibly unhandled rejection: {}` });
  const withErrors = (...list: object[]) => (s: Shot): void => { s.files[file(STATES.login, "console.json")] = JSON.stringify(list); };
  const added = async (before: object[], after: object[]): Promise<string[] | undefined> => {
    const { report } = await compare(shot(BASE_COMMIT, withErrors(...before)), shot(HEAD_COMMIT, withErrors(...after)));
    return report.diffs.find((d) => d.baseId === STATES.login)?.behavior?.consoleErrorsAdded;
  };
  const [old, moved] = [error("a (/main.js:8:17585)"), error("t (/main.js:8:19020)")];
  assert.equal(await added([old], [moved]), undefined);
  assert.deepEqual(await added([old], [old, moved]), [moved.text]);
  const other = error("a (/main.js:8:17585)", "TypeError: y is undefined");
  assert.deepEqual(await added([old], [other]), [other.text]);
  const link = (place: string) => ({ type: "error", text: `[$injector:modulerr] https://errors.angularjs.org/1.8.3/$injector/modulerr?p0=app&p1=at%20http%3A%2F%2Fx%2Fmain.js%3A${place}` });
  assert.equal(await added([link("1%3A20")], [link("3%3A9")]), undefined);
});

test("the local port of each capture is not a change", async () => {
  const at = (port: number) => (s: Shot): void => {
    s.files[file(STATES.contacts, "dom.html")] = `<a href="http://127.0.0.1:${port}/x"></a>`;
    s.files[file(STATES.contacts, "requests.json")] = JSON.stringify([{ method: "get", url: `http://localhost:${port}/api/contacts` }]);
  };
  const { result } = await compare(shot(BASE_COMMIT, at(4001)), shot(HEAD_COMMIT, at(4002)));
  assert.equal(result(STATES.contacts), "identical");
});

// ---------- DoD: screens added and removed ----------

const removeAction = sampleInventory(BASE_COMMIT).actions[1]!.id;

/** Adds an action to the revision: declared in its code and replayed. */
function addAction(s: Shot, inventory: AppInventory, from: StateId, to: StateId, kind: "opened" | "closed", testId: string): string {
  const known = inventory.actions[0]!;
  const id = actionId(known.componentId, "click", testId, { testId });
  inventory.actions.push({ ...known, id, handler: testId, locator: { testId }, candidateTargets: [] });
  const action = { kind: "click" as const, locator: { testId }, inventoryActionId: id };
  const transition = transitionId(from, action);
  s.snapshot.transitions.push({ ...s.snapshot.transitions[0]!, id: transition, from, to, action, outcome: { kind } });
  return transition;
}

const withoutSettings = (): { base: Shot; head: Shot } => ({ base: shot(HEAD_COMMIT), head: shot(BASE_COMMIT) });

test("a route that left the code is removed", async () => {
  const { base, head } = withoutSettings();
  const { report } = await compare(base, head);
  assert.deepEqual(report.removed, [STATES.settings]);
  assert.deepEqual(report.notObserved, []);
});

test("a route still in the code but never visited is not observed, not removed", async () => {
  const { report } = await compare(shot(HEAD_COMMIT), shot(HEAD_COMMIT, (s) => drop(s, STATES.settings)));
  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.notObserved.map((n) => [n.stateId, n.side]), [[STATES.settings, "head"]]);
});

test("a cut or blocked exploration never proves a removal", async () => {
  for (const edit of [
    (s: Shot) => { s.snapshot.status = "partial"; },
    (s: Shot) => { s.snapshot.status = "cancelled"; },
    (s: Shot) => { s.snapshot.coverage.routes.blocked = 1; },
  ]) {
    const { base } = withoutSettings();
    const { report } = await compare(base, shot(BASE_COMMIT, edit));
    assert.deepEqual(report.removed, []);
    assert.equal(report.notObserved[0]?.stateId, STATES.settings);
  }
});

test("a modal is not removed when the action that opens it failed or never ran", async () => {
  const noModal = (edit: (s: Shot) => void) => shot(HEAD_COMMIT, (s) => { drop(s, STATES.deleteModal); edit(s); });
  const failed = await compare(shot(BASE_COMMIT), noModal((s) => {
    const t = s.snapshot.transitions[1]!;
    delete t.to;
    Object.assign(t, { outcome: { kind: "failed", error: "timeout" }, reproducible: "untested" });
  }));
  assert.deepEqual(failed.report.removed, []);
  assert.deepEqual(failed.report.transitions, { added: [], removed: [], changed: [] });
  const cut = await compare(shot(BASE_COMMIT), noModal((s) => { s.snapshot.status = "partial"; s.snapshot.transitions.pop(); }));
  assert.deepEqual(cut.report.removed, []);
  assert.deepEqual(cut.report.transitions.removed, []);
  const replayed = await compare(shot(BASE_COMMIT), noModal((s) => {
    const t = s.snapshot.transitions[1]!;
    delete t.to;
    t.outcome = { kind: "no-change" };
  }));
  assert.deepEqual(replayed.report.removed, [STATES.deleteModal], "the action ran and nothing opened");
  assert.equal(replayed.report.transitions.changed.length, 1);
});

test("a complete exploration that never tried the opening action does not prove a removal", async () => {
  const head = (withdraw: boolean) => shot(HEAD_COMMIT, (s, inventory) => {
    drop(s, STATES.deleteModal);
    s.snapshot.transitions.pop();
    if (withdraw) inventory.actions = inventory.actions.filter((a) => a.id !== removeAction);
  });
  const skipped = await compare(shot(BASE_COMMIT), head(false));
  assert.equal(skipped.report.status, "complete");
  assert.deepEqual(skipped.report.removed, []);
  assert.deepEqual(skipped.report.notObserved.map((x) => [x.stateId, x.side]), [[STATES.deleteModal, "head"]]);
  assert.deepEqual(skipped.report.transitions, { added: [], removed: [], changed: [] });
  assert.ok(skipped.report.diagnostics.some((d) => d.code === "transition-not-observed"));

  const gone = await compare(shot(BASE_COMMIT), head(true));
  assert.deepEqual(gone.report.removed, [STATES.deleteModal], "the action left the code");
  assert.equal(gone.report.transitions.removed.length, 1);
});

test("children of a removed screen are removed with it", async () => {
  const head = shot(BASE_COMMIT, (s, inventory) => {
    drop(s, STATES.contact);
    drop(s, STATES.deleteModal);
    s.snapshot.transitions = [];
    s.snapshot.coverage.routes = { ...s.snapshot.coverage.routes, total: 2, verified: 2 };
    inventory.routes = inventory.routes.filter((r) => r.id !== ROUTES.contact);
  });
  const { report } = await compare(shot(BASE_COMMIT), head);
  assert.deepEqual(report.removed, [STATES.contact, STATES.deleteModal]);
});

test("a screen is only new if base was really explored", async () => {
  const base = shot(BASE_COMMIT, (s) => { s.snapshot.status = "partial"; });
  const { report } = await compare(base, shot(HEAD_COMMIT));
  assert.equal(report.status, "partial");
  assert.deepEqual(report.added, []);
  assert.deepEqual(report.notObserved.map((n) => [n.stateId, n.side]), [[STATES.settings, "base"]]);
});

// ---------- DoD: navigation change ----------

test("flow changes: another destination, a new action and a broken one", async () => {
  let newId = "";
  const head = shot(HEAD_COMMIT, (s, inventory) => {
    const [open, remove] = s.snapshot.transitions;
    open!.to = STATES.settings;
    delete remove!.to;
    Object.assign(remove!, { outcome: { kind: "failed", error: "button not found" }, reproducible: "yes" });
    newId = addAction(s, inventory, STATES.deleteModal, STATES.contact, "closed", "cancel");
  });
  const { report } = await compare(shot(BASE_COMMIT), head);
  assert.deepEqual(report.transitions.added, [newId]);
  assert.deepEqual(report.transitions.changed, head.snapshot.transitions.slice(0, 2).map((t) => t.id));
  assert.deepEqual(report.transitions.removed, []);
  assert.ok(gateReasons(report, "restyle").some((r) => r.includes("transición")));
});

test("a transition only predicted by the code is not a flow change", async () => {
  const { report } = await compare(shot(BASE_COMMIT), shot(HEAD_COMMIT, (s) => { s.snapshot.transitions[1]!.origin = "static"; }));
  assert.deepEqual(report.transitions, { added: [], removed: [], changed: [] });
  assert.ok(report.diagnostics.some((d) => d.code === "transition-not-observed"));
});

test("the same unexecuted action in both snapshots leaves behavioral coverage incomplete", async () => {
  const untested: Parameters<typeof shot>[1] = (s) => {
    const transition = s.snapshot.transitions[1]!;
    transition.origin = "static";
    transition.reproducible = "untested";
    transition.attempts = 0;
  };
  const { report } = await compare(shot(BASE_COMMIT, untested), shot(HEAD_COMMIT, untested));
  assert.deepEqual(report.transitions.changed, []);
  assert.ok(report.diagnostics.some((d) => d.code === "transition-not-observed" && d.message.includes("base: no ejecutada; head: no ejecutada")));
  assert.ok(gateReasons(report, "flow-audit").some((r) => r.includes("sin comprobar")));
});

// ---------- DoD: failed capture ----------

test("a missing, damaged or blank capture is incomparable, never identical", async () => {
  const blank = new PNG({ width: 4, height: 4 });
  for (const png of [undefined, "not a png", PNG.sync.write(blank)]) {
    const head = shot(HEAD_COMMIT, (s) => {
      if (png === undefined) delete s.files[file(STATES.contacts, "png")];
      else s.files[file(STATES.contacts, "png")] = png;
    });
    const { report, result } = await compare(shot(BASE_COMMIT), head);
    assert.equal(result(STATES.contacts), "incomparable");
    assert.equal(result(STATES.login), "identical");
    assert.equal(report.comparable, true);
    assert.deepEqual(report.nonComparable.map((r) => [r.code, r.states]), [["snapshot-incomplete", [STATES.contacts]]]);
    assert.ok(gateReasons(report, "flow-audit").length);
  }
});

test("without ARIA on one side nobody can say that only the pixels changed", async () => {
  const head = shot(HEAD_COMMIT, (s) => {
    s.files[file(STATES.contacts, "png")] = picture(2);
    delete state(s, STATES.contacts).captures[0]!.aria;
  });
  const { report, result } = await compare(shot(BASE_COMMIT), head);
  assert.equal(result(STATES.contacts), "incomparable");
  assert.equal(report.diffs[0]?.visual?.diffPixels, 2, "what was measured is kept");
});

test("a failed snapshot is not compared", async () => {
  const { report } = await compare(shot(BASE_COMMIT), shot(HEAD_COMMIT, (s) => { s.snapshot.status = "failed"; }));
  assert.equal(report.comparable, false);
  assert.ok(report.pairs.every((p) => p.classification === "incomparable"));
});

test("blocked and unreachable states keep their own section", async () => {
  const head = shot(HEAD_COMMIT, (s) => { setStatus(s, STATES.login, "blocked"); setStatus(s, STATES.contacts, "unreachable"); });
  const { report } = await compare(shot(BASE_COMMIT), head);
  assert.deepEqual(report.blocked, [{ stateId: STATES.login, side: "head", unknownIds: [] }]);
  assert.deepEqual(report.notObserved.map((n) => n.stateId), [STATES.contacts]);
  assert.deepEqual(report.removed, []);
});

// ---------- DoD: contract change ----------

function withFixtures(s: Shot, set: FixtureSet): FixtureSet {
  const { contractHash: _c, fixtureHash: _f, ...body } = set;
  const next = { ...body, ...fixtureHashes(body) };
  s.snapshot.scenario = { ...s.snapshot.scenario, contractHash: next.contractHash, fixtureHash: next.fixtureHash };
  s.snapshot.key = snapshotKey(s.snapshot.key.commit, next, s.snapshot.environment);
  return next;
}

const settingsHandler = { id: "settings-get", match: { method: "GET" as const, urlPattern: "/api/settings" }, behavior: { kind: "static" as const, response: { status: 200, json: {} } }, version: 1, origin: "manual" as const, evidence: [] };

test("a new endpoint only affects the states that call it, if the fixtures are known", async () => {
  const head = shot(HEAD_COMMIT, (s) => { s.files[file(STATES.contact, "requests.json")] = JSON.stringify(["GET /api/contacts", "GET /api/settings"]); });
  const base = sampleFixtureSet();
  const next = withFixtures(head, { ...base, handlers: [...base.handlers, settingsHandler] });
  const known = await compare(shot(BASE_COMMIT), head, {}, { fixtures: { base, head: next } });
  assert.equal(known.report.comparable, true);
  assert.equal(known.result(STATES.contacts), "identical");
  assert.equal(known.result(STATES.contact), "incomparable");
  assert.deepEqual(known.report.nonComparable.map((r) => [r.code, r.states]), [["contract-changed", [STATES.contact]]]);
  assert.deepEqual(known.report.diffs[0]?.services?.requestsAdded, ["GET /api/settings"], "the request is still evidence");
  assert.deepEqual(known.report.added, [STATES.settings]);

  const unknown = await compare(shot(BASE_COMMIT), head);
  assert.equal(unknown.report.comparable, false);
  assert.equal(unknown.report.nonComparable[0]?.code, "contract-changed");
});

test("changed data reaches every handler of its collection; another user reaches every state", async () => {
  const base = sampleFixtureSet();
  const data = shot(HEAD_COMMIT);
  const fewer = withFixtures(data, { ...base, collections: { contacts: base.collections!.contacts!.slice(1) } });
  const { report, result } = await compare(shot(BASE_COMMIT), data, {}, { fixtures: { base, head: fewer } });
  assert.equal(report.nonComparable[0]?.code, "scenario-not-equivalent");
  assert.equal(result(STATES.login), "identical");
  assert.equal(result(STATES.contacts), "incomparable");

  const user = shot(HEAD_COMMIT);
  const anonymous = withFixtures(user, { ...base, session: { kind: "anonymous" } });
  const other = await compare(shot(BASE_COMMIT), user, {}, { fixtures: { base, head: anonymous } });
  assert.equal(other.report.comparable, false);
});

test("a state that appears or vanishes with the simulated data is not an app change", async () => {
  const base = sampleFixtureSet();
  const empty = stateId({ routeId: ROUTES.contacts, kind: "empty", variant: "empty" });
  const head = shot(HEAD_COMMIT, (s) => {
    const list = state(s, STATES.contacts);
    s.snapshot.states.push({ ...list, id: empty, kind: "empty", variant: "empty" });
    drop(s, STATES.deleteModal);
    s.snapshot.transitions.pop();
  });
  const none = withFixtures(head, { ...base, collections: { contacts: [] } });
  const { report } = await compare(shot(BASE_COMMIT), head, {}, { fixtures: { base, head: none } });
  assert.deepEqual([report.added, report.removed], [[STATES.settings], []]);
  assert.deepEqual(report.notObserved.map((x) => [x.stateId, x.side]), [[STATES.deleteModal, "head"], [empty, "base"]]);
  assert.deepEqual(report.transitions, { added: [], removed: [], changed: [] });
});

test("a new modal with its own new endpoint is still new", async () => {
  const base = sampleFixtureSet();
  const modal = stateId({ kind: "modal", variant: "modal:share", parentId: STATES.login });
  const head = shot(HEAD_COMMIT, (s, inventory) => {
    addAction(s, inventory, STATES.login, modal, "opened", "share");
    const at = `states/${modal}/requests.json`;
    s.files[at] = JSON.stringify(["GET /api/settings"]);
    s.snapshot.states.push({ ...state(s, STATES.login), id: modal, kind: "modal", variant: "modal:share", parentId: STATES.login, captures: [{ viewport: "desktop", requests: at }] });
  });
  const next = withFixtures(head, { ...base, handlers: [...base.handlers, settingsHandler] });
  const { report } = await compare(shot(BASE_COMMIT), head, {}, { fixtures: { base, head: next } });
  assert.deepEqual(report.added, [STATES.settings, modal]);
});

test("under another scenario a missing state proves nothing", async () => {
  const head = shot(HEAD_COMMIT, (s) => { drop(s, STATES.deleteModal); s.snapshot.scenario = { ...s.snapshot.scenario, id: "empty" }; });
  const { report } = await compare(shot(BASE_COMMIT), head);
  assert.equal(report.nonComparable[0]?.code, "scenario-not-equivalent");
  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.transitions, { added: [], removed: [], changed: [] });
});

// ---------- DoD: incompatible environment ----------

test("every capture condition counts, and no pixel is compared", async () => {
  for (const change of [{ timezone: "UTC" }, { seed: 7 }, { fixedTime: "2027-01-01T00:00:00.000Z" }, { browser: { name: "chromium", version: "2" } }, { os: { platform: "win32" } }, { configHash: contentHash("x") }]) {
    const head = shot(HEAD_COMMIT, (s) => {
      s.files[file(STATES.contacts, "png")] = picture(2);
      s.snapshot.environment = { ...s.snapshot.environment, ...change };
    });
    const { report, written } = await compare(shot(BASE_COMMIT), head);
    assert.equal(report.nonComparable[0]?.code, "environment-mismatch", JSON.stringify(change));
    assert.ok(report.diffs.every((d) => !d.visual));
    assert.deepEqual(written, {});
    assert.deepEqual(report.added, [STATES.settings], "inventory changes are still reported");
  }
});

test("another build recipe is a change of the app, not of the environment", async () => {
  const head = shot(HEAD_COMMIT, (s) => { s.snapshot.environment = { ...s.snapshot.environment, buildRecipeHash: contentHash("npm ci --other") }; });
  const { report } = await compare(shot(BASE_COMMIT), head);
  assert.equal(report.comparable, true);
  assert.deepEqual(report.diagnostics.map((d) => d.code), ["build-recipe-changed"]);
});

test("a viewport with another size only discards that viewport", async () => {
  const phone = (width: number) => (s: Shot): void => {
    s.snapshot.environment.viewports.push({ name: "phone", width, height: 800, deviceScaleFactor: 1 });
    for (const x of s.snapshot.states) x.captures.push({ ...x.captures[0]!, viewport: "phone" });
  };
  const { report } = await compare(shot(BASE_COMMIT, phone(360)), shot(HEAD_COMMIT, phone(390)));
  assert.equal(report.comparable, true);
  assert.deepEqual([report.summary.identical, report.summary.incomparable], [4, 4]);
  assert.equal(report.nonComparable[0]?.code, "viewport-mismatch");
});

test("snapshots of different repositories are refused", async () => {
  const head = shot(HEAD_COMMIT, (s) => { s.snapshot.revision.repoId = "repo_ffffffffffffffff"; });
  await assert.rejects(compare(shot(BASE_COMMIT), head), /different repositories/);
});

// ---------- Aliases and rename candidates ----------

/** HEAD with /contacts/:id served at /people/:id. */
function renamedDetail(): { head: Shot; page: StateId; modal: StateId } {
  const route = routeId("/people/:id");
  const page = stateId({ routeId: route, kind: "page", variant: "default" });
  const modal = stateId({ kind: "modal", variant: "modal:delete-contact", parentId: page });
  const head = shot(BASE_COMMIT, (s, inventory) => {
    Object.assign(state(s, STATES.contact), { id: page, routeId: route, route: "/people/c-001" });
    Object.assign(state(s, STATES.deleteModal), { id: modal, parentId: page });
    const [open, remove] = s.snapshot.transitions;
    open!.to = page;
    Object.assign(remove!, { id: transitionId(page, remove!.action), from: page, to: modal });
    Object.assign(inventory.routes.find((r) => r.id === ROUTES.contact)!, { id: route, path: "/people/:id" });
  });
  return { head, page, modal };
}

test("an unconfirmed rename stays as removed and added, with a candidate to review", async () => {
  const { head, page } = renamedDetail();
  const { report } = await compare(shot(BASE_COMMIT), head);
  assert.ok(report.removed.includes(STATES.contact) && report.added.includes(page));
  assert.deepEqual(report.renamed, [{ baseId: STATES.contact, headId: page, status: "candidate", source: "heuristic", score: 1 }]);
});

test("a route alias pairs the screen, its modal and its transitions", async () => {
  const { head, page, modal } = renamedDetail();
  const base = shot(BASE_COMMIT);
  const aliases = expandAliases(parseAliases("version: 1\nroutes:\n  /contacts/{id}: /people/:id\n"), base.snapshot, head.snapshot);
  assert.deepEqual(aliases, { [STATES.contact]: page, [STATES.deleteModal]: modal });
  const { report } = await compare(base, head, { aliases });
  assert.deepEqual([report.added, report.removed], [[], []]);
  assert.deepEqual(report.transitions, { added: [], removed: [], changed: [] });
  assert.equal(report.summary.identical, 4);
  assert.ok(report.renamed.every((r) => r.status === "confirmed"));
  // A state alias of the page is enough: what hangs from it follows.
  const viaState = await compare(base, head, { aliases: { [STATES.contact]: page } });
  assert.equal(viaState.report.summary.renamed, 2);
});

test("aliases that point nowhere or collide are reported and ignored", async () => {
  const { report } = await compare(shot(BASE_COMMIT), shot(HEAD_COMMIT), { aliases: { [STATES.login]: "st_ffffffffffffffff", [STATES.contacts]: STATES.settings } });
  assert.deepEqual(report.diagnostics.map((d) => d.code).sort(), ["alias-ignored", "alias-target-missing"]);
  assert.deepEqual(report.added, [STATES.settings]);
});

test("aliases.yaml is validated", () => {
  assert.deepEqual(parseAliases(""), { routes: {}, states: {} });
  for (const text of ["routes: {}", "version: 2", "version: 1\nroute: {}", "version: 1\nstates: { login: home }", "version: 1\nroutes: [a]", "- a"]) {
    assert.throws(() => parseAliases(text), /aliases\.yaml/, text);
  }
});

test("gates: restyle accepts only visual changes, flow-audit any verified change", async () => {
  const visual = await compare(shot(BASE_COMMIT), shot(BASE_COMMIT, (s) => { s.files[file(STATES.login, "png")] = picture(3); }));
  assert.deepEqual([gateReasons(visual.report, "restyle"), gateReasons(visual.report, "flow-audit")], [[], []]);
  const added = await compare(shot(BASE_COMMIT), shot(HEAD_COMMIT));
  assert.deepEqual(gateReasons(added.report, "flow-audit"), []);
  assert.deepEqual(gateReasons(added.report, "restyle"), ["1 estado(s) nuevos"]);
});

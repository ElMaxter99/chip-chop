// W5 end to end on the static demo: real pages in Chromium, snapshots on disk, comparison and the
// report opened in the browser. The capture loop stands in for the explorer (W4) and serves every
// request itself, so nothing leaves the machine.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import {
  CONTRACTS_VERSION, actionId, componentId, fixtureHashes, routeId, snapshotKey, stateId, transitionId,
} from "../contracts/index.js";
import type { AppInventory, FixtureSet, ObservedState, ObservedTransition, SnapshotKey, StateId } from "../contracts/index.js";
import { ADAPTER, REPO_ID, sampleEnvironment, sampleFixtureSet, sampleRevision } from "../contracts/testing/fixtures.js";
import { DiskSnapshotStore } from "../snapshots/index.js";
import { compareSnapshots, gateReasons } from "./index.js";

const demo = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../examples/static-demo");
const APP = "http://demo.test";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

type Version = "base" | "restyle" | "feature";
const COMMITS: Record<Version | "base-again", string> = { base: "a".repeat(40), restyle: "b".repeat(40), feature: "c".repeat(40), "base-again": "d".repeat(40) };

const PAGES = ["/login", "/home", "/passwords"];
const pageState = (path: string): StateId => stateId({ routeId: routeId(path), kind: "page", variant: "default" });
const modalState = (name: string): StateId => stateId({ kind: "modal", variant: `modal:${name}`, parentId: pageState("/passwords") });
const LIST = componentId("controller", "app.js", "passwords");
const MODALS = { delete: { role: "button", name: "Delete" }, share: { role: "button", name: "Share" } };
type Modal = keyof typeof MODALS;
const modalsOf = (version: Version): Modal[] => (version === "feature" ? ["delete", "share"] : ["delete"]);
const modalAction = (modal: Modal) => ({ kind: "click" as const, locator: MODALS[modal], inventoryActionId: actionId(LIST, "click", modal, MODALS[modal]) });

function fixturesOf(version: Version): FixtureSet {
  const get = (id: string, urlPattern: string, json: unknown) => ({
    id, match: { method: "GET" as const, urlPattern }, behavior: { kind: "static" as const, response: { status: 200, json } }, version: 1, origin: "manual" as const, evidence: [],
  });
  const { contractHash: _c, fixtureHash: _f, collections: _d, ...sample } = sampleFixtureSet();
  const body = {
    ...sample,
    handlers: [
      get("summary", "/api/summary", { total: 2, active: 1, weak: 1 }),
      get("passwords", "/api/passwords", [{ id: 1, title: "Correo", username: "ana", isActive: true }, { id: 2, title: "Banco", username: "ana", isActive: false }]),
      ...(version === "feature" ? [get("share", "/api/share-options", ["Equipo", "Familia"])] : []),
    ],
  };
  return { ...body, ...fixtureHashes(body) };
}

function inventoryOf(version: Version, commit: string): AppInventory {
  return {
    schemaVersion: CONTRACTS_VERSION, repoId: REPO_ID, commit, adapter: ADAPTER, routePrefix: "#!",
    routes: PAGES.map((path) => ({ id: routeId(path), path, params: [], abstract: false, componentIds: [], origin: "static", evidence: [] })),
    components: [{ id: LIST, kind: "controller", name: "passwords", file: "app.js", origin: "static", evidence: [] }],
    actions: modalsOf(version).map((modal) => ({ id: modalAction(modal).inventoryActionId, componentId: LIST, event: "click", handler: modal, locator: MODALS[modal], candidateTargets: [], destructive: false, origin: "static", evidence: [] })),
    services: [], relations: [], evidence: [], unknownIds: [],
  };
}

let browser: Browser;
let project: string;
before(async () => {
  browser = await chromium.launch();
  project = mkdtempSync(join(tmpdir(), "chip-chop-w5-e2e-"));
});
after(async () => {
  await browser?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

let captures = 0;

/** Captures one version of the demo, or reuses its snapshot. `skip`: modals the explorer never tried. */
async function snapshot(version: Version, commit: string, skip: Modal[] = []): Promise<SnapshotKey> {
  const fixtures = fixturesOf(version);
  const environment = { ...sampleEnvironment(), browser: { name: "chromium", version: browser.version() }, os: { platform: process.platform } };
  const key = snapshotKey(commit, fixtures, environment);
  const store = new DiskSnapshotStore(project);
  if (await store.findReusable(key)) return key;
  captures++;

  const [viewport] = environment.viewports;
  const context = await browser.newContext({ viewport: { width: viewport!.width, height: viewport!.height }, locale: environment.locale, timezoneId: environment.timezone });
  const writer = await store.begin(key);
  try {
    const requests = new Set<string>();
    const errors: string[] = [];
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== APP) return route.abort();
      if (url.pathname.startsWith("/api/")) {
        requests.add(`${route.request().method()} ${url.pathname}`);
        const handler = fixtures.handlers.find((h) => h.match.urlPattern === url.pathname);
        assert.ok(handler?.behavior.kind === "static", `no fixture for ${url.pathname}`);
        return route.fulfill({ json: handler.behavior.response.json });
      }
      const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const file = [join(demo, version, name), join(demo, "base", name)].find((f) => existsSync(f));
      return file ? route.fulfill({ body: readFileSync(file), contentType: TYPES[extname(file)] ?? "application/octet-stream" }) : route.fulfill({ status: 404 });
    });
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    await page.clock.setFixedTime(environment.fixedTime);

    const states: ObservedState[] = [];
    const transitions: ObservedTransition[] = [];
    const save = async (id: StateId, state: Partial<ObservedState>): Promise<void> => {
      const at = `states/${id}/${viewport!.name}`;
      const put = async (ext: string, data: Uint8Array | string, type: string) => (await writer.artifacts.put(`${at}.${ext}`, data, type)).path;
      states.push({
        id, kind: "page", variant: "default", scenarioId: fixtures.scenario.id, status: "verified", evidence: [], ...state,
        captures: [{
          viewport: viewport!.name,
          png: await put("png", await page.screenshot({ animations: "disabled" }), "image/png"),
          aria: await put("aria.yml", await page.locator("body").ariaSnapshot(), "text/yaml"),
          requests: await put("requests.json", JSON.stringify([...requests].sort()), "application/json"),
          console: await put("console.json", JSON.stringify(errors), "application/json"),
        }],
      });
    };
    for (const path of PAGES) {
      requests.clear();
      await open(page, path);
      await save(pageState(path), { routeId: routeId(path), route: path });
    }
    for (const modal of modalsOf(version).filter((m) => !skip.includes(m))) {
      requests.clear();
      await open(page, "/passwords");
      await page.getByRole("button", { name: MODALS[modal].name }).first().click();
      await page.getByRole("dialog").waitFor();
      await save(modalState(modal), { kind: "modal", variant: `modal:${modal}`, parentId: pageState("/passwords") });
      const action = modalAction(modal);
      transitions.push({ id: transitionId(pageState("/passwords"), action), from: pageState("/passwords"), to: modalState(modal), action, preconditions: [], outcome: { kind: "opened" }, origin: "runtime", reproducible: "yes", attempts: 1, evidence: [] });
    }

    const count = (n: number) => ({ total: n, discovered: 0, verified: n, blocked: 0, unreachable: 0, unsupported: 0 });
    const outcome = await writer.publish({
      schemaVersion: CONTRACTS_VERSION, key, revision: sampleRevision(commit, version), environment, states, transitions,
      inventory: await writer.artifacts.put("inventory.json", JSON.stringify(inventoryOf(version, commit)), "application/json"),
      scenario: { id: fixtures.scenario.id, fixtureSetId: fixtures.id, contractHash: fixtures.contractHash, fixtureHash: fixtures.fixtureHash },
      status: "complete", startedAt: environment.fixedTime, finishedAt: environment.fixedTime,
      coverage: { routes: count(PAGES.length), states: count(states.length), transitions: { total: transitions.length, replayed: transitions.length, failed: 0, blocked: 0, staticOnly: 0 }, requests: { mocked: requests.size, blocked: 0, passthrough: 0 } },
      unknownIds: [], artifacts: [], versions: { contracts: CONTRACTS_VERSION, chipchop: "0.0.0-e2e", adapter: ADAPTER.version }, diagnostics: [],
    });
    assert.equal(outcome.published, true);
  } catch (error) {
    await writer.abort();
    throw error;
  } finally {
    await context.close();
  }
  return key;
}

async function open(page: Page, path: string): Promise<void> {
  await page.goto("about:blank");
  await page.goto(`${APP}/#!${path}`);
  await page.locator("#view h2").waitFor();
  await page.getByText("Loading…").waitFor({ state: "detached" });
}

const compare = async (base: [Version, string], head: [Version, string], skip: Modal[] = []) => compareSnapshots({
  projectDir: project, base: await snapshot(...base), head: await snapshot(...head, skip),
  fixtures: { base: fixturesOf(base[0]), head: fixturesOf(head[0]) },
});

/** Opens the report as a person would and returns its visible text. */
async function readReport(file: string): Promise<string> {
  const page = await browser.newPage();
  try {
    await page.goto(pathToFileURL(file).href);
    await page.locator("details").evaluateAll((all) => all.forEach((d) => d.setAttribute("open", "")));
    const images = page.locator("img");
    assert.ok(await images.count(), "the report shows captures");
    for (const image of await images.all()) {
      await image.scrollIntoViewIfNeeded();
      await image.evaluate((img) => (img as unknown as { decode(): Promise<void> }).decode());
    }
    return await page.locator("body").innerText();
  } finally {
    await page.close();
  }
}

test("the same app at two commits has no differences", { timeout: 120_000 }, async () => {
  const { report } = await compare(["base", COMMITS.base], ["base", COMMITS["base-again"]]);
  assert.deepEqual([report.comparable, report.summary.identical, report.pairs.length], [true, 4, 4]);
  assert.deepEqual(report.diffs, []);
});

test("a CSS change is only visual in every screen and base is not captured again", { timeout: 120_000 }, async () => {
  await snapshot("base", COMMITS.base);
  const before = captures;
  const { report, files } = await compare(["base", COMMITS.base], ["restyle", COMMITS.restyle]);
  assert.equal(captures, before + 1, "only the new revision is captured");
  assert.deepEqual([report.summary.visualOnly, report.pairs.length], [4, 4]);
  assert.deepEqual(gateReasons(report, "restyle"), []);
  const text = await readReport(files.html!);
  assert.match(text, /Solo visual: 4/);
  assert.match(text, /\/passwords · modal:delete/);
});

test("a new dialog with its own endpoint is added, with its flow", { timeout: 120_000 }, async () => {
  const { report, files } = await compare(["base", COMMITS.base], ["feature", COMMITS.feature]);
  assert.equal(report.comparable, true);
  assert.deepEqual(report.added, [modalState("share")]);
  assert.deepEqual([report.removed, report.notObserved, report.blocked], [[], [], []]);
  assert.deepEqual(report.transitions, { added: [transitionId(pageState("/passwords"), modalAction("share"))], removed: [], changed: [] });
  assert.equal(report.pairs.find((p) => p.baseId === pageState("/passwords"))?.classification, "structural", "the list gained a button");
  assert.deepEqual(gateReasons(report, "flow-audit"), []);
  assert.ok(gateReasons(report, "restyle").length);
  const text = await readReport(files.html!);
  assert.match(text, /Pantallas nuevas\s+\/passwords · modal:share/);
  assert.match(text, /button "Share"/, "the accessibility change is explained");
});

test("a dialog that left the code is removed; one that was not tried is not observed", { timeout: 120_000 }, async () => {
  const gone = await compare(["feature", COMMITS.feature], ["base", COMMITS.base]);
  assert.deepEqual([gone.report.removed, gone.report.notObserved], [[modalState("share")], []]);
  assert.match(await readReport(gone.files.html!), /Pantallas retiradas\s+\/passwords · modal:share/);

  const untried = await compare(["feature", COMMITS.feature], ["feature", "e".repeat(40)], ["share"]);
  assert.deepEqual(untried.report.removed, []);
  assert.deepEqual(untried.report.notObserved.map((n) => [n.stateId, n.side]), [[modalState("share"), "head"]]);
  assert.match(await readReport(untried.files.html!), /Sin observar/);
});

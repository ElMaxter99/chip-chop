import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import type { AnalyzeOutput, InventoryAction, InventoryRoute } from "../../contracts/index.js";
import { memoryTree } from "../../contracts/testing/fakes.js";
import { BASE_COMMIT, HEAD_COMMIT, sampleRevision } from "../../contracts/testing/fixtures.js";
import { angularJsDemoModules, angularJsInstalled } from "../../demoRepo.js";
import { freePort } from "../../runner.js";
import { serveStatic } from "../../static-server.js";
import { matchUrl } from "../../urlMatch.js";
import { AngularJsAdapter } from "./angularjs-adapter.js";

// What the analyzer says of an app, checked against the same app running in Chromium: its routes
// open, its locators find the element and each action does one of the things it was said to do.

const skip = angularJsInstalled() ? false : `AngularJS not installed (run "npm install --prefix examples/angularjs-demo")`;
if (skip && process.env.CI) throw new Error(skip);

const demo = fileURLToPath(new URL("../../../../../examples/angularjs-demo", import.meta.url));
const API: Record<string, unknown> = {
  "POST /api/login": {}, "GET /api/summary": { total: 2, active: 1, weak: 1 }, "GET /api/passwords": [{ id: 7, title: "Example", username: "ada", isActive: true }],
  "GET /api/share-options": ["Team"], "POST /api/share": {}, "DELETE /api/passwords/7": {},
};

let browser: Browser;
before(async () => { if (!skip) browser = await chromium.launch(); });
after(() => browser?.close());

/** The demo as it is served, and its inventory, made from the source files only. */
async function openApp(commit: string, ...layers: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-w1-e2e-"));
  for (const layer of layers) cpSync(join(demo, layer), dir, { recursive: true });
  const files = Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
    const path = join(e.parentPath, e.name);
    return [relative(dir, path).split(sep).join("/"), readFileSync(path, "utf8")];
  }));
  const output = await new AngularJsAdapter().analyze({ revision: sampleRevision(commit), tree: memoryTree(commit, files) });
  mkdirSync(join(dir, "vendor"));
  for (const name of ["angular", "angular-route"]) cpSync(join(angularJsDemoModules, name, `${name}.min.js`), join(dir, "vendor", `${name}.min.js`));
  const port = await freePort();
  const stop = await serveStatic(dir, ".", port);
  const page = await browser.newPage();
  const requests: string[] = [];
  const errors: string[] = [];
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (e) => errors.push(e.message));
  // Nothing leaves this machine: the API is answered here and any other host is blocked.
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.host !== `localhost:${port}`) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const call = `${route.request().method()} ${url.pathname}`;
    requests.push(call);
    return Object.hasOwn(API, call) ? route.fulfill({ json: API[call] }) : route.fulfill({ status: 404, json: {} });
  });
  const close = async (): Promise<void> => {
    await page.close();
    await stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  return { output, page, requests, errors, close, base: `http://localhost:${port}/` };
}

/** AngularJS itself says when its requests, templates and digests have ended. */
const settled = (page: Page): Promise<void> => page.evaluate(`new Promise((done) => setTimeout(() => angular.getTestability(document.documentElement).whenStable(() => setTimeout(done))))`);

async function perform(page: Page, action: InventoryAction): Promise<void> {
  const element = page.locator(action.locator!.selector!);
  assert.equal(await element.count(), 1, `${action.handler}: its locator finds one element`);
  if (action.locator!.role) assert.equal(await page.getByRole(action.locator!.role as "button", { name: action.locator!.name!, exact: true }).and(element).count(), 1, `${action.handler}: role and name`);
  if (action.event === "submit") {
    for (const input of await element.locator("input").all()) await input.fill("example");
    await element.locator("input").last().press("Enter");
  } else await element.click();
}

/** Runs every action of the inventory from its own route and compares what happens with its targets. */
async function checkAgainstBrowser(app: Awaited<ReturnType<typeof openApp>>): Promise<{ actions: number }> {
  const { page, requests, base } = app;
  const { inventory } = app.output as AnalyzeOutput;
  const calls = inventory.services.flatMap((s) => s.calls);
  const callId = (seen: string): string => {
    const [method, path] = seen.split(" ") as [string, string];
    const call = calls.find((c) => c.method === method && matchUrl(c.urlPattern, base.slice(0, -1) + path));
    assert.ok(call, `${seen} was sent by the app and is not in the inventory`);
    return call.id;
  };
  const open = async (route: InventoryRoute): Promise<void> => {
    await page.goto("about:blank");
    await page.goto(`${base}${inventory.routePrefix}${route.path}`);
    await settled(page);
    assert.equal(new URL(page.url()).hash, `${inventory.routePrefix}${route.path}`, "the route exists: it is not redirected");
  };
  const parent = new Map(inventory.relations.filter((r) => r.kind === "component-contains").map((r) => [r.to, r.from]));
  const seenCalls = new Set<string>();
  let actions = 0;
  for (const route of inventory.routes) {
    await open(route);
    requests.forEach((r) => seenCalls.add(callId(r)));
    for (const action of inventory.actions) {
      const inPage = action.event === "navigate" && !inventory.routes.some((r) => r.componentIds.includes(action.componentId));
      const container = parent.get(action.componentId);
      const inDialog = !!container && route.componentIds.includes(container);
      if (!(inPage || inDialog || route.componentIds.includes(action.componentId))) continue;
      await open(route);
      if (inDialog) {
        const opener = inventory.actions.find((a) => a.candidateTargets.some((t) => t.kind === "modal" && t.componentId === action.componentId));
        assert.ok(opener, `${action.handler}: some action opens its dialog`);
        await perform(page, opener);
        await page.getByRole("dialog").waitFor();
        await settled(page);
      }
      requests.length = 0;
      const dialogs = await page.getByRole("dialog").count();
      const from = page.url();
      await perform(page, action);
      await settled(page);
      const targets = action.candidateTargets;
      const navigates = targets.filter((t) => t.kind === "route").map((t) => `${inventory.routePrefix}${inventory.routes.find((r) => r.id === t.routeId)!.path}`);
      if (navigates.length) assert.ok(navigates.includes(new URL(page.url()).hash), `${action.handler} goes to ${navigates.join(" or ")}`);
      else assert.equal(page.url(), from, `${action.handler} does not navigate`);
      if (targets.some((t) => t.kind === "modal")) await page.getByRole("dialog").waitFor();
      else assert.ok((await page.getByRole("dialog").count()) <= dialogs, `${action.handler} opens no dialog`);
      const declared = targets.flatMap((t) => (t.kind === "request" ? [t.serviceCallId] : []));
      const sent = requests.map(callId);
      sent.forEach((id) => seenCalls.add(id));
      for (const id of declared) assert.ok(sent.includes(id), `${action.handler} sends ${calls.find((c) => c.id === id)!.urlPattern}`);
      // Entering another route sends its own requests: only the others must have been declared.
      if (!navigates.length) assert.deepEqual([...new Set(sent)].sort(), [...declared].sort(), `${action.handler} sends nothing else`);
      actions++;
    }
  }
  assert.deepEqual([...seenCalls].sort(), calls.map((c) => c.id).sort(), "every request of the inventory was seen, and no other");
  assert.deepEqual(app.errors, []);
  return { actions };
}

for (const [name, commit, layers, dialogs] of [["base", BASE_COMMIT, ["base"], 1], ["feature", HEAD_COMMIT, ["base", "feature"], 2]] as const) {
  test(`the inventory of the AngularJS demo (${name}) is what the app does in Chromium`, { skip, timeout: 180_000 }, async () => {
    const app = await openApp(commit, ...layers);
    try {
      const { inventory } = app.output;
      assert.equal(inventory.routes.length, 3);
      assert.equal(inventory.components.filter((c) => c.kind === "modal").length, dialogs);
      const { actions } = await checkAgainstBrowser(app);
      assert.ok(actions >= inventory.actions.length, "no action was left out");
    } finally {
      await app.close();
    }
  });
}

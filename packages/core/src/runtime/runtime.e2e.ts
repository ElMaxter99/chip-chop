import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Browser, type Page } from "playwright";
import { CONTRACTS_VERSION, recipeHash, type BuildRecipe } from "../contracts/index.js";
import { loadCatalog } from "../catalog.js";
import { openDemo } from "../demo/index.js";
import { demoNetworkPolicy, fixturesFromLegacy } from "../mocks/index.js";
import { angularJsDemoModules, angularJsInstalled, makeAngularJsRepo } from "../demoRepo.js";
import { GitRuntimeProvider, recipeCommands, resolveRevision, type GitRuntimeSession, type RuntimeFailureError } from "./index.js";

// The original AngularJS demo, installed, built and served by W2 at two commits and used in a real
// browser. npm installs from local folders and the API is answered in the browser: no real network.
const installed = angularJsInstalled();
if (!installed && process.env.CI) throw new Error('AngularJS is not installed: run "npm install --prefix examples/angularjs-demo"');
const skip = installed ? false : 'AngularJS not installed (run "npm install --prefix examples/angularjs-demo")';

// A copy on the same disk as the app, like the packages of a real project (CI has them on another drive).
const packagesDir = mkdtempSync(join(realpathSync(tmpdir()), "chipchop-packages-"));
const packageNames = ["angular", "angular-route"];
const packages = packageNames.map((name) => `"${join(packagesDir, name)}"`).join(" ");
const recipe = (serve: BuildRecipe["serve"]): BuildRecipe => ({
  packageManager: "npm", install: `npm install --offline --install-links --loglevel=verbose ${packages}`, build: "node build.mjs", serve, origin: "manual", evidence: [],
});
const command = recipe({ kind: "command", command: "node server.mjs {port}", url: "http://localhost:{port}" });
const files = recipe({ kind: "static", dir: "." });

let app = "";
let browser: Browser;
const sessions: GitRuntimeSession[] = [];
const git = (...args: string[]): string => execFileSync("git", args, { cwd: app, encoding: "utf8" });

before(async () => {
  if (skip) return;
  for (const name of packageNames) cpSync(join(angularJsDemoModules, name), join(packagesDir, name), { recursive: true });
  app = makeAngularJsRepo();
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  for (const session of sessions) await session.dispose();
  rmSync(packagesDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  if (app) rmSync(app, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function run(ref: string, from: BuildRecipe): Promise<GitRuntimeSession> {
  const hash = recipeHash(from);
  const revision = { schemaVersion: CONTRACTS_VERSION, ...await resolveRevision(app, ref), framework: "angularjs" as const, adapter: { id: "manual", version: "1" }, buildRecipeHash: hash };
  const grantedAt = new Date().toISOString();
  // Windows, macOS and some Linux runners cannot isolate commands: this demo is ours, so it may run there too.
  const provider = new GitRuntimeProvider({ unisolatedConsents: [{ scope: "run-unisolated", recipeHash: hash, grantedAt, grantedBy: "user" }] });
  const session = await provider.start({
    projectDir: app, revision, recipe: from, reuseBuild: true,
    consent: { scope: "execute", commands: recipeCommands(from), recipeHash: hash, grantedAt, grantedBy: "user" },
  });
  sessions.push(session);
  await session.whenReady().catch((error: RuntimeFailureError) => assert.fail(`${error.message}\n${error.logTail.join("\n")}`));
  return session;
}

/** Opens the app with a synthetic backend. Anything that is not the app is cut and recorded. */
async function open(session: GitRuntimeSession): Promise<{ page: Page; paths: Set<string>; outside: string[]; errors: string[] }> {
  const { baseUrl } = session.info();
  const page = await (await browser.newContext()).newPage();
  const paths = new Set<string>(), outside: string[] = [], errors: string[] = [];
  let items = [{ id: 1, title: "Email", username: "ana@example.com", isActive: true }, { id: 2, title: "Bank", username: "ana.perez", isActive: true }];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== new URL(baseUrl!).origin) { outside.push(url.href); return route.abort(); }
    if (!url.pathname.startsWith("/api/")) { paths.add(url.pathname); return route.continue(); }
    if (url.pathname === "/api/login") return route.fulfill({ json: { ok: true } });
    if (url.pathname === "/api/summary") return route.fulfill({ json: { total: items.length, active: 2, weak: 0 } });
    if (url.pathname === "/api/share-options") return route.fulfill({ json: ["Team"] });
    if (request.method() === "DELETE") { items = items.filter((item) => item.id !== Number(url.pathname.split("/").at(-1))); return route.fulfill({ json: {} }); }
    return route.fulfill({ json: items });
  });
  await page.goto(baseUrl + "/#!/login");
  return { page, paths, outside, errors };
}

/** Uses the app's own form, routes, table and dialog. */
async function loginAndDelete(page: Page): Promise<void> {
  await page.getByLabel("User").fill("demo");
  await page.getByLabel("Password").fill("demo");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByText("Total: 2").waitFor();
  await page.goto(page.url().replace(/#.*/, "#!/passwords"));
  await page.getByRole("row", { name: /Email/ }).getByRole("button", { name: "Delete" }).click();
  await page.getByRole("dialog", { name: "Delete password" }).getByRole("button", { name: "Confirm" }).click();
  await page.getByRole("row", { name: /Email/ }).waitFor({ state: "detached" });
  assert.equal(await page.getByRole("row", { name: /Bank/ }).count(), 1);
}

test("the AngularJS demo works in the browser at two commits at once, and the checkout does not change", { skip, timeout: 300_000 }, async () => {
  const before = [git("status", "--porcelain"), git("for-each-ref"), git("rev-parse", "HEAD")];
  const [base, head] = await Promise.all([run("develop", command), run("feature", files)]);
  const [baseApp, headApp] = await Promise.all([open(base), open(head)]);
  await Promise.all([loginAndDelete(baseApp.page), loginAndDelete(headApp.page)]);

  // Each URL serves its own commit: only `feature` has the share dialog.
  assert.equal(await baseApp.page.getByRole("button", { name: "Share" }).count(), 0);
  await headApp.page.getByRole("button", { name: "Share" }).click();
  await headApp.page.getByRole("dialog", { name: "Share password" }).waitFor();
  assert.deepEqual([...baseApp.errors, ...headApp.errors], []);

  // Every file the browser needed is in the list W3 uses for its network policy.
  const listed = new Set(await head.staticFiles());
  const needed = [...headApp.paths].filter((path) => path !== "/" && path !== "/favicon.ico");
  assert.ok(needed.includes("/views/passwords.html") && needed.includes("/vendor/angular.min.js"), needed.join(" "));
  assert.deepEqual(needed.filter((path) => !listed.has(path)), []);

  const url = base.info().baseUrl!;
  await Promise.all([base.dispose(), head.dispose()]);
  await assert.rejects(baseApp.page.goto(url + "/?after-dispose"), /ERR_CONNECTION_REFUSED/);
  assert.deepEqual([git("status", "--porcelain"), git("for-each-ref"), git("rev-parse", "HEAD")], before);
  assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
});

test("the second start reuses the build and the app still works", { skip, timeout: 300_000 }, async () => {
  const session = await run("develop", command);
  assert.equal(session.info().reusedBuild, true);
  assert.equal(session.info().phases.find((phase) => phase.phase === "install")?.outcome, "skipped");
  await loginAndDelete((await open(session)).page);
});

test("W2 + W3: templateUrl from the project's own server works with an explicit list and is blocked without it", { skip, timeout: 300_000 }, async () => {
  const session = await run("feature", command);
  const { fixtures } = fixturesFromLegacy(loadCatalog(app), { assetsDir: app, mocks: ["passwords/list-with-data", "home/summary"] });
  const views = ["/views/home.html", "/views/login.html", "/views/passwords.html"];
  const blocked = async (staticFiles: string[] | undefined): Promise<string[]> => {
    const demo = await openDemo({ runtime: session.info(), fixtures, policy: demoNetworkPolicy({ staticFiles }), startPath: "/#!/passwords" });
    try {
      if (staticFiles?.length) {
        await demo.page.getByRole("row", { name: /Email/ }).getByRole("button", { name: "Share" }).waitFor();
        await demo.page.goto(session.info().baseUrl + "/#!/home");
        await demo.page.getByText("Total: 3").waitFor();
      } else {
        for (let i = 0; i < 200 && !demo.mocks.events().some((event) => event.decision === "blocked"); i++) await delay(25);
        assert.equal(await demo.page.getByRole("row").count(), 0);
      }
      return demo.mocks.events().filter((event) => event.decision === "blocked").map((event) => new URL(event.url).pathname);
    } finally {
      await demo.close();
    }
  };
  assert.equal(await session.staticFiles(), undefined);
  assert.ok((await blocked(undefined)).includes("/views/passwords.html"));

  const confirmed = await session.staticFiles([...views, "/views/missing.html", "/api/summary"]);
  assert.deepEqual(confirmed, views);
  assert.deepEqual((await blocked(confirmed)).filter((path) => path.startsWith("/views/")), []);
});

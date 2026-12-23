import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  CONTRACTS_VERSION, recipeHash, storageLayout, validateContract, type BuildRecipe, type RuntimeFailure, type RuntimeRequest,
  type RuntimeSession, type UnisolatedConsent,
} from "../contracts/index.js";
import { createMetricsRecorder } from "../metrics/recorder.js";
import { addWorktree, openRepository, ownedName, prepareCacheDir, removeWorktree } from "./git.js";
import { GitRuntimeProvider, recipeCommands, resolveRevision, type GitRuntimeOptions, type GitRuntimeSession } from "./index.js";
import { openSandbox } from "./sandbox.js";

// Every app here is synthetic and has no dependencies: nothing is downloaded.

const buildScript = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", "<!doctype html><title>" + (process.argv[2] ?? "main") + "</title>" + Math.random());
console.log("built");
`;
const serverScript = `
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
writeFileSync("served.txt", "the server may write in its own folder");
const started = Date.now();
const page = existsSync("dist/index.html") ? readFileSync("dist/index.html", "utf8") : "no build";
createServer((req, res) => {
  if (req.url === "/exit") process.exit(3);
  const code = Number(/^\\/status\\/(\\d+)/.exec(req.url)?.[1]);
  if (code) return res.writeHead(code).end();
  if (req.url === "/late") return res.writeHead(Date.now() - started < 600 ? 404 : 200).end();
  const redirect = { "/inside": "/", "/outside": "http://production.invalid/", "/other-port": "http://127.0.0.1:9/", "/to-missing": "/status/404", "/loop": "/loop" }[req.url];
  if (redirect) return res.writeHead(302, { location: redirect }).end();
  res.end(page);
}).listen(Number(process.argv[2]), "127.0.0.1");
`;

const probeDir = mkdtempSync(join(tmpdir(), "chipchop-probe-"));
mkdirSync(join(probeDir, "wt"));
const isolated = !!await openSandbox({ root: probeDir, commonDir: probeDir, worktree: join(probeDir, "wt"), signal: new AbortController().signal });
rmSync(probeDir, { recursive: true, force: true });

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function makeApp(files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-w2-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (changes: Record<string, string>): void => {
    for (const [path, content] of Object.entries(changes)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git("add", "-A");
    git("commit", "-qm", "change");
  };
  git("init", "-q", "-b", "main");
  commit({ "build.mjs": buildScript, "server.mjs": serverScript, "index.html": "<!doctype html>source", ".gitignore": "dist/\nnode_modules/\n", ...files });
  return { dir, git, commit, layout: storageLayout(dir) };
}
type App = ReturnType<typeof makeApp>;

const staticRecipe = (extra: Partial<BuildRecipe> = {}): BuildRecipe =>
  ({ packageManager: "none", build: "node build.mjs", serve: { kind: "static", dir: "dist" }, origin: "manual", evidence: [], ...extra });
const serverRecipe = (extra: Partial<BuildRecipe> = {}): BuildRecipe =>
  staticRecipe({ serve: { kind: "command", command: "node server.mjs {port}", url: "http://localhost:{port}" }, ...extra });

async function request(app: App, recipe: BuildRecipe, extra: Partial<RuntimeRequest> & { ref?: string } = {}): Promise<RuntimeRequest> {
  const { ref = "main", ...rest } = extra;
  const revision = {
    schemaVersion: CONTRACTS_VERSION, ...await resolveRevision(app.dir, ref), framework: "generic" as const,
    adapter: { id: "test", version: "1" }, buildRecipeHash: recipeHash(recipe),
  };
  return {
    projectDir: app.dir, revision, recipe, reuseBuild: true,
    consent: { scope: "execute", commands: recipeCommands(recipe), recipeHash: recipeHash(recipe), grantedAt: revision.resolvedAt, grantedBy: "user" },
    ...rest,
  };
}

const unisolated = (recipe: BuildRecipe): UnisolatedConsent => ({ scope: "run-unisolated", recipeHash: recipeHash(recipe), grantedAt: new Date().toISOString(), grantedBy: "user" });

/** Where the system cannot isolate, the tests give the separate permission; its absence has its own test. */
async function start(req: RuntimeRequest, options: GitRuntimeOptions = {}): Promise<GitRuntimeSession> {
  const session = await new GitRuntimeProvider(options).start(isolated ? req : { unisolatedConsent: unisolated(req.recipe), ...req });
  cleanups.push(() => session.dispose());
  return session;
}

async function failure(session: RuntimeSession): Promise<RuntimeFailure> {
  const error = await session.whenReady().then(() => assert.fail("it should not be ready"), (e: unknown) => e as RuntimeFailure);
  assert.deepEqual({ code: error.code, phase: error.phase, message: error.message }, (({ code, phase, message }) => ({ code, phase, message }))(session.info().failure!));
  assert.equal(session.info().baseUrl, undefined);
  return error;
}

const page = async (session: RuntimeSession): Promise<string> => (await fetch(session.info().baseUrl! + "/")).text();
const outcomes = (session: RuntimeSession) => Object.fromEntries(session.info().phases.map((p) => [p.phase, p.reused ? "reused" : p.outcome]));

/** What must not change in the user's repository, whatever the app does. */
function checkoutState(app: App) {
  return {
    status: app.git("status", "--porcelain"), head: app.git("symbolic-ref", "HEAD"), refs: app.git("for-each-ref"),
    index: app.git("ls-files", "--stage"), config: readFileSync(join(app.dir, ".git", "config"), "utf8"),
    files: readdirSync(app.dir).filter((name) => name !== ".chipchop"),
  };
}
function assertClean(app: App): void {
  assert.equal(app.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  if (existsSync(app.layout.cache.worktrees)) assert.deepEqual(readdirSync(app.layout.cache.worktrees), []);
  const admin = join(app.dir, ".git", "worktrees");
  if (existsSync(admin)) assert.deepEqual(readdirSync(admin), []);
}
function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function gone(url: string): Promise<boolean> {
  return fetch(url, { signal: AbortSignal.timeout(2000) }).then(() => false, () => true);
}

test("two commits run at the same time with different recipes and leave the checkout as it was", async () => {
  const app = makeApp();
  app.git("checkout", "-qb", "feature");
  app.commit({ "build.mjs": buildScript.replace('?? "main"', '?? "feature"') });
  app.git("checkout", "-q", "main");
  writeFileSync(join(app.dir, "index.html"), "work in progress");
  writeFileSync(join(app.dir, "notes.txt"), "untracked");
  const before = checkoutState(app);

  const base = await start(await request(app, staticRecipe()));
  const head = await start(await request(app, serverRecipe(), { ref: "feature" }));
  const [baseInfo, headInfo] = await Promise.all([base.whenReady(), head.whenReady()]);
  assert.match(await page(base), /<title>main/);
  assert.match(await page(head), /<title>feature/);
  assert.notEqual(baseInfo.baseUrl, headInfo.baseUrl);
  assert.notEqual(baseInfo.buildFingerprint, headInfo.buildFingerprint);
  assert.match(headInfo.baseUrl!, /^http:\/\/localhost:\d+$/);
  assert.equal(baseInfo.tools.node?.startsWith("v"), true);
  for (const session of [base, head]) {
    assert.deepEqual(outcomes(session), { "resolve-ref": "ok", checkout: "ok", install: "skipped", build: "ok", boot: "ok" });
    for (const phase of session.info().phases) if (phase.outcome === "ok") assert.equal(phase.durationMs.status, "measured");
  }
  assert.deepEqual(checkoutState(app), before);

  await Promise.all([base.dispose(), head.dispose()]);
  await base.dispose();
  assert.equal(base.info().lifecycle, "disposed");
  assert.equal(await gone(baseInfo.baseUrl!), true);
  assert.equal(await gone(headInfo.baseUrl!), true);
  await assert.rejects(base.whenReady());
  assertClean(app);
  assert.deepEqual(checkoutState(app), before);
});

test("the session serves the resolved commit even if the branch moved or its hooks would interfere", async () => {
  const app = makeApp();
  writeFileSync(join(app.dir, ".git", "hooks", "post-checkout"), `#!/bin/sh\necho ran > "${app.dir.replaceAll("\\", "/")}/hook.txt"\n`, { mode: 0o755 });
  const req = await request(app, staticRecipe({ build: undefined, serve: { kind: "static", dir: "." } } as Partial<BuildRecipe>));
  app.commit({ "index.html": "<!doctype html>newer" });
  const session = await start(req);
  await session.whenReady();
  assert.match(await page(session), /source/);
  assert.deepEqual(session.info().tools, {}, "no command, no Node needed");
  assert.equal(existsSync(join(app.dir, "hook.txt")), false);
});

test("a page in a subfolder is opened in its folder, so its relative files are found", async () => {
  const app = makeApp({ "app/index.html": "<!doctype html>nested", "app/app.js": "1", "vendor/lib.js": "2" });
  const session = await start(await request(app, staticRecipe({ build: undefined, serve: { kind: "static", dir: ".", entry: "app/index.html" } } as Partial<BuildRecipe>)));
  await session.whenReady();
  const base = session.info().baseUrl!;
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/app$/);
  assert.match(await page(session), /nested/);
  for (const path of ["app.js", "../vendor/lib.js"]) assert.equal((await fetch(new URL(path, `${base}/`))).status, 200, path);
  assert.ok((await session.staticFiles())!.includes("/app/app.js"));
});

test("nothing runs or is written without consent for these exact commands", async () => {
  const app = makeApp();
  const good = await request(app, serverRecipe());
  const cases: Partial<RuntimeRequest>[] = [
    { consent: undefined as never },
    { consent: { scope: "ai", provider: "x", maxCalls: 1, grantedAt: "" } as never },
    { consent: { ...good.consent, recipeHash: recipeHash(staticRecipe()) } },
    { consent: { ...good.consent, commands: ["node build.mjs"] } },
    { recipe: serverRecipe({ build: "node other.mjs" }) },
    { revision: { ...good.revision, buildRecipeHash: recipeHash(staticRecipe()) } },
  ];
  for (const change of cases) {
    const session = await start({ ...good, ...change });
    const error = await failure(session);
    assert.equal(error.code, "consent-missing");
    assert.ok(error.hint);
    assert.deepEqual(session.info().phases, []);
  }
  assert.equal(existsSync(join(app.dir, ".chipchop")), false);
});

test("recipes cannot leave the worktree or point to another server", async () => {
  const app = makeApp();
  const serve = (extra: object) => serverRecipe({ serve: { kind: "command", command: "node server.mjs {port}", url: "http://localhost:{port}", ...extra } });
  for (const [recipe, code] of [
    [staticRecipe({ cwd: "../.." }), "checkout-failed"],
    [staticRecipe({ cwd: "missing" }), "checkout-failed"],
    [staticRecipe({ serve: { kind: "static", dir: "/etc" } }), "boot-failed"],
    [staticRecipe({ serve: { kind: "static", dir: "dist", entry: "missing.html" } }), "boot-failed"],
    [serve({ url: "https://production.invalid" }), "boot-failed"],
    [serve({ url: "http://localhost:4200" }), "boot-failed"],
    [serve({ readyPath: "@production.invalid/" }), "boot-failed"],
  ] as const) {
    const session = await start(await request(app, recipe));
    assert.equal((await failure(session)).code, code, JSON.stringify(recipe));
  }
  assertClean(app);
});

test("an unknown commit fails before any checkout", async () => {
  const app = makeApp();
  const req = await request(app, staticRecipe());
  for (const commit of ["f".repeat(40), "main"]) {
    const session = await start({ ...req, revision: { ...req.revision, commit } });
    const error = await failure(session);
    assert.equal(error.code, "ref-unresolved");
    assert.deepEqual(outcomes(session), { "resolve-ref": "failed" });
  }
});

test("a failed build explains itself without secrets, cleans up and is never reused", async () => {
  process.env.W2_TEST_TOKEN = "very-secret-value";
  cleanups.push(() => { delete process.env.W2_TEST_TOKEN; });
  const app = makeApp({ "fail.mjs": 'console.log("step one"); console.error("bad very-secret-value https://me:pw@host.invalid/"); process.exit(7);' });
  const recipe = staticRecipe({ build: "node fail.mjs" });
  for (let i = 0; i < 2; i++) {
    const lines: string[] = [];
    const session = await start(await request(app, recipe, { log: (line) => lines.push(line) }));
    const error = await failure(session);
    assert.equal(error.code, "build-failed");
    assert.equal(error.phase, "building");
    assert.match(error.message, /código 7/);
    assert.ok(error.logTail.some((line) => line.includes("step one")));
    assert.doesNotMatch(lines.join("\n") + JSON.stringify(session.info()), /very-secret-value|me:pw/);
    assert.equal(session.info().reusedBuild, false);
    assert.equal(outcomes(session).build, "failed");
    assert.equal(session.info().lifecycle, "failed");
    await session.cancel();
    assert.equal(session.info().lifecycle, "failed");
  }
  assertClean(app);
  assert.equal(existsSync(join(app.layout.cache.root, "builds")), false);
});

test("install and server errors have their own codes", async () => {
  const app = makeApp({ "exit.mjs": 'console.error("port busy"); process.exit(1);', "hang.mjs": "setInterval(() => {}, 1000);" });
  const serve = (command: string) => serverRecipe({ build: "node build.mjs", serve: { kind: "command", command, url: "http://localhost:{port}" } });
  const run = async (recipe: BuildRecipe, options?: GitRuntimeOptions) => failure(await start(await request(app, recipe), options));
  assert.equal((await run(staticRecipe({ install: "node exit.mjs" }))).code, "install-failed");
  assert.equal((await run(staticRecipe({ install: "node hang.mjs" }), { commandTimeoutMs: 700 })).code, "install-failed");
  const crashed = await run(serve("node exit.mjs"));
  assert.equal(crashed.code, "boot-failed");
  assert.ok(crashed.logTail.some((line) => line.includes("port busy")));
  assert.equal((await run(serve("node hang.mjs"), { readyTimeoutMs: 700 })).code, "boot-timeout");
  assertClean(app);
});

for (const how of ["cancel", "signal", "dispose"] as const) {
  test(`stopping a build through ${how} ends its processes and removes the worktree`, async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), "chipchop-pid-")), "beat");
    cleanups.push(() => rmSync(join(pidFile, ".."), { recursive: true, force: true }));
    // A child of the build keeps writing: if it survives, the file keeps changing.
    const app = makeApp({
      "child.mjs": `import { appendFileSync } from "node:fs"; setInterval(() => appendFileSync(${JSON.stringify(pidFile)}, "x"), 20);`,
      "slow.mjs": 'import { spawn } from "node:child_process"; spawn(process.execPath, ["child.mjs"], { stdio: "ignore" }); setInterval(() => {}, 1000);',
    });
    const controller = new AbortController();
    const session = await start(await request(app, staticRecipe({ build: "node slow.mjs" }), { signal: controller.signal }));
    for (let i = 0; i < 400 && !existsSync(pidFile); i++) await delay(25);
    assert.equal(session.info().lifecycle, "building");
    if (how === "cancel") await session.cancel("ya no hace falta");
    else if (how === "dispose") await session.dispose();
    else controller.abort();
    const error = await failure(session);
    assert.equal(error.code, "cancelled");
    assert.equal(error.phase, "building");
    if (how === "cancel") assert.equal(error.message, "ya no hace falta");
    assert.equal(outcomes(session).build, "cancelled");
    assert.equal(session.info().lifecycle, how === "dispose" ? "disposed" : "cancelled");
    const size = readFileSync(pidFile).length;
    await delay(150);
    assert.equal(readFileSync(pidFile).length, size, "the build's child process is still running");
    assertClean(app);
    assert.equal(existsSync(join(app.layout.cache.root, "builds")), false);
  });
}

test("a request that is already cancelled does nothing", async () => {
  const app = makeApp();
  const session = await start(await request(app, staticRecipe(), { signal: AbortSignal.abort() }));
  assert.equal((await failure(session)).code, "cancelled");
  assert.equal(existsSync(join(app.dir, ".chipchop")), false);
});

test("a finished build is reused only for the same commit and recipe", async () => {
  const app = makeApp();
  const run = async (recipe: BuildRecipe, reuseBuild = true) => {
    const session = await start(await request(app, recipe, { reuseBuild }));
    const info = await session.whenReady();
    const html = await page(session);
    await session.dispose();
    return { info, html, outcomes: outcomes(session) };
  };
  for (const recipe of [staticRecipe(), serverRecipe()]) {
    const first = await run(recipe);
    const second = await run(recipe);
    const forced = await run(recipe, false);
    assert.equal(first.info.reusedBuild, false);
    assert.equal(second.info.reusedBuild, true);
    assert.equal(second.outcomes.build, "reused");
    assert.equal(second.info.buildFingerprint, first.info.buildFingerprint);
    assert.equal(second.html, first.html);
    assert.equal(forced.info.reusedBuild, false);
    assert.notEqual(forced.html, first.html);
  }
  const other = await run(staticRecipe({ build: "node build.mjs other" }));
  assert.equal(other.info.reusedBuild, false);
  assert.match(other.html, /<title>other/);
  app.commit({ "README.md": "new commit" });
  assert.equal((await run(staticRecipe())).info.reusedBuild, false);
  assertClean(app);
  assert.equal(app.git("status", "--porcelain"), "", "the cache is ignored by git");
  // The server wrote served.txt in its own copy, not in the stored build.
  const stored = execFileSync("git", ["ls-files", "--others", "--", ".chipchop"], { cwd: app.dir, encoding: "utf8" });
  assert.doesNotMatch(stored, /served\.txt/);
});

test("project commands do not see host credentials; passEnv is only for install", async () => {
  process.env.W2_CLOUD_SECRET = "cloud-secret-1";
  process.env.W2_REGISTRY = "registry-secret-1";
  cleanups.push(() => { delete process.env.W2_CLOUD_SECRET; delete process.env.W2_REGISTRY; });
  const app = makeApp({
    "env.mjs": 'import { writeFileSync, mkdirSync } from "node:fs"; import { homedir } from "node:os"; mkdirSync("dist", { recursive: true }); writeFileSync("dist/" + process.argv[2] + ".json", JSON.stringify({ env: process.env, home: homedir() })); writeFileSync("dist/index.html", "ok");',
  });
  const session = await start(await request(app, staticRecipe({ install: "node env.mjs install", build: "node env.mjs build" })), { passEnv: ["W2_REGISTRY"] });
  const { baseUrl } = await session.whenReady();
  const read = async (phase: string) => (await fetch(`${baseUrl}/${phase}.json`)).json() as Promise<{ env: Record<string, string>; home: string }>;
  const [install, build] = [await read("install"), await read("build")];
  assert.equal(install.env.W2_CLOUD_SECRET, undefined);
  assert.equal(build.env.W2_CLOUD_SECRET, undefined);
  assert.equal(install.env.W2_REGISTRY, "registry-secret-1");
  assert.equal(build.env.W2_REGISTRY, undefined);
  assert.match(build.home, /chip-chop-home-/);
  await session.dispose();
  assert.equal(existsSync(build.home), false);
});

test("a server that dies after being ready is reported and cleaned up", async () => {
  const app = makeApp();
  const session = await start(await request(app, serverRecipe({ serve: { kind: "command", command: "node server.mjs {port}", url: "http://localhost:{port}" } })));
  const { baseUrl } = await session.whenReady();
  await fetch(baseUrl + "/exit").catch(() => undefined);
  for (let i = 0; i < 200 && session.info().lifecycle === "ready"; i++) await delay(25);
  assert.equal(session.info().lifecycle, "failed");
  assert.equal((await failure(session)).code, "boot-failed");
  assertClean(app);
});

test("worktrees left by a process that no longer exists are removed; the user's own ones are not", async () => {
  const app = makeApp();
  const own = join(mkdtempSync(join(tmpdir(), "chipchop-own-")), "wt");
  cleanups.push(() => rmSync(join(own, ".."), { recursive: true, force: true }));
  app.git("worktree", "add", "-q", "--detach", own);
  rmSync(own, { recursive: true }); // e.g. on a disk that is not connected now
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(isAlive(dead), false);
  mkdirSync(app.layout.cache.worktrees, { recursive: true });
  const left = join(app.layout.cache.worktrees, ownedName("wt").replace(`-${process.pid}-`, `-${dead}-`));
  app.git("worktree", "add", "-q", "--detach", left);
  const session = await start(await request(app, staticRecipe()));
  await session.whenReady();
  assert.equal(existsSync(left), false);
  await session.dispose();
  assert.deepEqual(readdirSync(join(app.dir, ".git", "worktrees")), ["wt"], "the user's worktree is still registered");
});

test("many worktrees of the same repository are created and removed at the same time", async () => {
  const app = makeApp();
  const repo = await openRepository(app.dir);
  await prepareCacheDir(app.dir);
  const { commit } = await resolveRevision(app.dir, "main");
  await Promise.all(Array.from({ length: 16 }, async (_, index) => {
    const dir = await addWorktree(repo, app.dir, commit, { empty: index % 4 === 0 });
    assert.equal(existsSync(join(dir, "server.mjs")), index % 4 !== 0);
    await removeWorktree(repo, dir);
  }));
  assert.equal(app.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
});

test("a worktree that another process has half registered only delays the checkout", async () => {
  const app = makeApp();
  const repo = await openRepository(app.dir);
  await prepareCacheDir(app.dir);
  const { commit } = await resolveRevision(app.dir, "main");
  const other = join(repo.commonDir, "worktrees", "other");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "gitdir"), join(app.dir, "..", "other", ".git") + "\n");
  writeFileSync(join(other, "HEAD"), commit + "\n");
  // Created but not written yet: git answers "failed to read .../commondir".
  writeFileSync(join(other, "commondir"), "");
  assert.throws(() => app.git("worktree", "add", "--detach", join(app.dir, "direct"), commit), /commondir/);
  const [dir] = await Promise.all([
    addWorktree(repo, app.dir, commit, {}),
    delay(150).then(() => writeFileSync(join(other, "commondir"), "../..\n")),
  ]);
  assert.ok(existsSync(join(dir, "server.mjs")));
  await removeWorktree(repo, dir);
});

test("the measured phases are valid run metrics", async () => {
  const app = makeApp();
  const session = await start(await request(app, staticRecipe()));
  const { phases, commit } = await session.whenReady();
  const metrics = createMetricsRecorder({ runId: "r1", engine: "v2", command: "demo", commits: [commit], chipchop: "test" }).finish("ok");
  assert.equal(phases.length, 5);
  assert.deepEqual(validateContract("runMetrics", { ...metrics, phases }), []);
});

test("the list of static files is exactly what the server answers", async () => {
  const app = makeApp({
    "public/index.html": '<!doctype html><script src="/deploy/js/app.js"></script>', "public/js/app.js": "1", "public/views/home page.html": "<p>home</p>",
    "public/views/100%.html": "x", "public/data/ñ@1.json": "{}", "public/.hidden/secret.json": "{}", "private.json": "{}",
  });
  const { build: _, ...recipe } = staticRecipe({ serve: { kind: "static", dir: "public" } });
  const session = await start(await request(app, recipe));
  await assert.rejects(session.staticFiles(), /no está lista/);
  const { baseUrl } = await session.whenReady();
  const files = (await session.staticFiles())!;
  for (const path of ["/index.html", "/views/home%20page.html", "/views/100%25.html", "/data/%C3%B1@1.json", "/deploy/js/app.js", "/deploy/views/home%20page.html"]) assert.ok(files.includes(path), `${path} in ${files.join(" ")}`);
  assert.ok(!files.some((path) => /secret|private/.test(path)));
  for (const path of files) assert.equal((await fetch(baseUrl + path)).status, 200, path);

});

test("a project server only gets the explicit files that are confirmed; anything else stays blocked", async () => {
  const app = makeApp({
    "web/views/home page.html": "<p>home</p>", "web/views/edited.html": "<p>file</p>", "web/api/report.html": "<p>file</p>", "other/private.html": "x",
    "web.mjs": `import { createServer } from "node:http"; import { appendFileSync, readFileSync } from "node:fs";
      createServer((req, res) => {
        appendFileSync("hits.txt", req.url + "\\n");
        if (req.url === "/") return res.end("ok");
        if (req.url === "/hits") return res.end(readFileSync("hits.txt"));
        if (req.url.startsWith("/api/")) return res.end("answer of a backend");
        if (req.url === "/views/edited.html") return res.end("changed by the server");
        try { res.end(readFileSync("web" + decodeURIComponent(req.url))); } catch { res.writeHead(404).end(); }
      }).listen(process.env.PORT, "127.0.0.1");`,
  });
  const recipe = serverRecipe({ serve: { kind: "command", command: "node web.mjs", url: "http://localhost:{port}" } });
  const lines: string[] = [];
  const session = await start(await request(app, recipe, { log: (line) => lines.push(line) }));
  const { baseUrl } = await session.whenReady();
  assert.equal(await session.staticFiles(), undefined);
  assert.deepEqual(await session.staticFiles([]), []);
  assert.deepEqual(await session.staticFiles([
    "/views/home%20page.html", "/views/edited.html", "/api/report.html", "/api/users.html", "/private.html", "/missing.html",
    "/views/*.html", "/**.html", "views/home%20page.html", "//production.invalid/views/home%20page.html", "/views/home%20page.html?x=1", "/%zz",
  ]), ["/views/home%20page.html"]);
  assert.ok(lines.some((line) => /11 de 12 recursos/.test(line)));
  const hits = await (await fetch(baseUrl + "/hits")).text();
  assert.doesNotMatch(hits, /users|missing|\*/, "a path without a file is never requested");
});

// ---------- Isolation ----------

/** Tries a TCP connection to a server of the test and records whether it got through. */
const connectScript = `
import { connect } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
export const reach = (port) => new Promise((done) => connect(port, "127.0.0.1").once("connect", () => done("open")).once("error", (e) => done(e.code)));
mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", "ok");
if (process.argv[2]) writeFileSync("dist/" + process.argv[2] + ".txt", String(await reach(Number(process.argv[3]))));
`;

test("only install reaches the network; build and server are cut off", { skip: !isolated && "this system does not allow user namespaces" }, async () => {
  let connections = 0;
  const outside = createServer((socket) => { connections++; socket.destroy(); });
  await new Promise<void>((ready) => outside.listen(0, "127.0.0.1", ready));
  cleanups.push(() => { outside.close(); });
  const port = (outside.address() as { port: number }).port;
  const app = makeApp({
    "connect.mjs": connectScript,
    "serve.mjs": `import { createServer } from "node:http"; import { reach } from "./connect.mjs"; import { readFileSync } from "node:fs";
      createServer(async (req, res) => res.end(req.url === "/reach" ? String(await reach(${port})) : readFileSync("dist" + req.url))).listen(process.env.PORT);`,
  });
  const session = await start(await request(app, {
    ...serverRecipe(), install: `node connect.mjs install ${port}`, build: `node connect.mjs build ${port}`,
    serve: { kind: "command", command: "node serve.mjs", url: "http://localhost:{port}", readyPath: "/index.html" },
  }));
  const { baseUrl } = await session.whenReady();
  assert.equal(session.info().isolation, "isolated");
  const read = async (path: string) => (await fetch(baseUrl + path)).text();
  assert.equal(await read("/install.txt"), "open");
  assert.equal(await read("/build.txt"), "ECONNREFUSED");
  assert.equal(await read("/reach"), "ECONNREFUSED");
  assert.equal(connections, 1);
});

test("commands cannot write in the checkout, use its node_modules or leave a daemon", { skip: !isolated && "this system does not allow user namespaces" }, async () => {
  const beat = join(mkdtempSync(join(tmpdir(), "chipchop-beat-")), "beat");
  cleanups.push(() => rmSync(join(beat, ".."), { recursive: true, force: true }));
  const app = makeApp({
    "daemon.mjs": `import { appendFileSync } from "node:fs"; setInterval(() => appendFileSync(${JSON.stringify(beat)}, "x"), 20);`,
    "hostile.mjs": `import { spawn } from "node:child_process"; import { existsSync, mkdirSync, writeFileSync } from "node:fs"; import { createRequire } from "node:module";
      const result = {};
      for (const file of ["index.html", ".git/config", ".chipchop/new.txt"]) try { writeFileSync("../../../../" + file, "changed"); result[file] = "written"; } catch (e) { result[file] = e.code; }
      try { createRequire(import.meta.url)("leaked"); result.leaked = "loaded"; } catch (e) { result.leaked = e.code; }
      spawn(process.execPath, ["daemon.mjs"], { detached: true, stdio: "ignore" }).unref();
      while (!existsSync(${JSON.stringify(beat)})) await new Promise((r) => setTimeout(r, 20));
      mkdirSync("dist"); writeFileSync("dist/index.html", JSON.stringify(result));`,
  });
  mkdirSync(join(app.dir, "node_modules", "leaked"), { recursive: true });
  writeFileSync(join(app.dir, "node_modules", "leaked", "index.js"), "");
  const before = checkoutState(app);
  const session = await start(await request(app, staticRecipe({ build: "node hostile.mjs" })));
  await session.whenReady();
  assert.deepEqual(JSON.parse(await page(session)), { "index.html": "EROFS", ".git/config": "EROFS", ".chipchop/new.txt": "EROFS", leaked: "MODULE_NOT_FOUND" });
  const size = readFileSync(beat).length;
  await delay(150);
  assert.equal(readFileSync(beat).length, size, "a detached process outlived the build");
  assert.deepEqual(checkoutState(app), before);
});

/** Hides `unshare` on Linux; Windows and macOS already lack this isolation. */
function withoutIsolation(): void {
  if (process.platform !== "linux") return;
  const bin = mkdtempSync(join(tmpdir(), "chipchop-bin-"));
  cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
  for (const tool of ["git", "sh"]) symlinkSync(execFileSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(), join(bin, tool));
  symlinkSync(process.execPath, join(bin, "node"));
  const path = process.env.PATH;
  process.env.PATH = bin;
  cleanups.push(() => { process.env.PATH = path; });
}

test("without system isolation nothing runs unless this recipe has its own permission", async () => {
  withoutIsolation();
  const marker = join(mkdtempSync(join(tmpdir(), "chipchop-marker-")), "ran");
  cleanups.push(() => rmSync(join(marker, ".."), { recursive: true, force: true }));
  const app = makeApp({ "mark.mjs": `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x");` });
  const recipe = serverRecipe({ install: "node mark.mjs" });
  const req = await request(app, recipe);
  for (const unisolatedConsent of [undefined, unisolated(serverRecipe())]) {
    const session = await new GitRuntimeProvider().start({ ...req, unisolatedConsent });
    cleanups.push(() => session.dispose());
    const error = await failure(session);
    assert.equal(error.code, "isolation-unavailable");
    assert.equal(session.info().isolation, "pending");
    assert.equal(existsSync(marker), false, "a command ran without isolation or permission");
  }
  assertClean(app);

  const lines: string[] = [];
  const permitted = { ...req, unisolatedConsent: unisolated(recipe) };
  const allowed = await start({ ...permitted, log: (line) => lines.push(line) });
  await allowed.whenReady();
  assert.match(await page(allowed), /<title>main/);
  assert.equal(allowed.info().isolation, "unisolated");
  assert.ok(lines.some((line) => line.startsWith("Aviso: ejecución SIN aislamiento")));
  await allowed.dispose();

  // The stored build keeps its origin: without the permission it is not reused either.
  const again = await start(permitted);
  assert.equal((await again.whenReady()).reusedBuild, true);
  assert.equal(again.info().isolation, "unisolated");
  const refused = await start({ ...req, unisolatedConsent: undefined });
  assert.equal((await failure(refused)).code, "isolation-unavailable");
});

test("what install or build leave in the background ends with them, also without isolation", async () => {
  withoutIsolation();
  const dir = mkdtempSync(join(tmpdir(), "chipchop-left-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  // Detached on Windows only: elsewhere that leaves the process group, a documented limit without isolation.
  const app = makeApp({
    "left.mjs": 'import { appendFileSync } from "node:fs"; setInterval(() => appendFileSync(process.argv[2], "x"), 20);',
    "leave.mjs": `import { spawn } from "node:child_process"; import { existsSync, mkdirSync, writeFileSync } from "node:fs";
      const beat = process.argv[2];
      spawn(process.execPath, ["left.mjs", beat], { detached: process.platform === "win32", stdio: "ignore" }).unref();
      while (!existsSync(beat)) await new Promise((r) => setTimeout(r, 20));
      mkdirSync("dist", { recursive: true }); writeFileSync("dist/index.html", "ok");`,
  });
  const beats = [join(dir, "install"), join(dir, "build")];
  const recipe = staticRecipe({ install: `node leave.mjs "${beats[0]}"`, build: `node leave.mjs "${beats[1]}"` });
  const session = await start({ ...await request(app, recipe), unisolatedConsent: unisolated(recipe) });
  await session.whenReady();
  assert.equal(session.info().isolation, "unisolated");
  await delay(100);
  const sizes = beats.map((beat) => readFileSync(beat).length);
  await delay(200);
  assert.deepEqual(beats.map((beat) => readFileSync(beat).length), sizes, "a background process outlived its command");
  await session.dispose();
  assertClean(app);
});

test("commands keep their quotes, output, exit code and environment without isolation", async () => {
  withoutIsolation();
  const app = makeApp({
    "echo.mjs": 'console.log("args " + JSON.stringify(process.argv.slice(2)) + " ñ€"); console.log("extra " + Object.keys(process.env).filter((k) => /^(CHIPCHOP|PSModulePath)/i.test(k))+"."); process.exit(41);',
  });
  const recipe = staticRecipe({ build: 'node echo.mjs "a b" "ñ&€" && node echo.mjs never || node echo.mjs last' });
  const session = await start({ ...await request(app, recipe), unisolatedConsent: unisolated(recipe) });
  const error = await failure(session);
  assert.match(error.message, /código 41/);
  const args = error.logTail.map((line) => line.trim()).filter((line) => line.startsWith("args "));
  assert.deepEqual(args, ['args ["a b","ñ&€"] ñ€', 'args ["last"] ñ€']);
  assert.ok(error.logTail.some((line) => line.trim() === "extra ."), error.logTail.join("\n"));
});

test("a revision without commands needs no isolation", async () => {
  withoutIsolation();
  const app = makeApp();
  const { build: _, ...recipe } = staticRecipe({ serve: { kind: "static", dir: "." } });
  const session = await start({ ...await request(app, recipe), unisolatedConsent: undefined });
  await session.whenReady();
  assert.equal(session.info().isolation, "not-needed");
});

test("the app is ready only when the expected page answers 2xx inside the app", async () => {
  const app = makeApp();
  const run = async (readyPath: string) => {
    const recipe = serverRecipe({ serve: { kind: "command", command: "node server.mjs {port}", url: "http://localhost:{port}", readyPath } });
    return start(await request(app, recipe), { readyTimeoutMs: 8000 });
  };
  await Promise.all([
    ...["/", "/inside", "/late"].map(async (path) => {
      const session = await run(path);
      assert.equal((await session.whenReady()).lifecycle, "ready", path);
    }),
    ...([["/status/404", /HTTP 404/], ["/status/401", /HTTP 401/], ["/status/500", /HTTP 500/], ["/to-missing", /HTTP 404/],
      ["/outside", /redirige fuera de la app \(http:\/\/production\.invalid\)/], ["/other-port", /redirige fuera/], ["/loop", /bucle/]] as const).map(async ([path, expected]) => {
      const error = await failure(await run(path));
      assert.equal(error.code, "boot-failed", path);
      assert.match(error.message, expected);
      assert.match(error.hint!, /readyPath/);
    }),
  ]);
  assert.equal(app.git("status", "--porcelain"), "");
});

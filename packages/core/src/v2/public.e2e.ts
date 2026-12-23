// The public path: the installed command and the local app exactly as they are started, with no engine, explorer or
// resolver passed in. If a default is missing, this is the test that fails.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright";
import { storageLayout, type RunMetrics } from "../contracts/index.js";
import { makeQaRepo, qaInstalled } from "../qa/fixture.js";
import { startUi } from "../server.js";

const installed = qaInstalled();
if (!installed && process.env.CI) throw new Error(`QA fixture dependencies missing: run "npm install --prefix examples/angularjs-demo"`);
const skip = installed ? false : `AngularJS and ui-router are not installed (run "npm install --prefix examples/angularjs-demo")`;
const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));
// The second one is only used where the system cannot isolate the commands.
const PERMISSIONS = ["--authorize", "--authorize-unisolated"];

/** The local app opens the demo in a visible window: without a display (CI on Linux), a virtual one. */
async function display(): Promise<() => void> {
  if (process.platform !== "linux" || process.env.DISPLAY) return () => {};
  const server = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1280x900x24", "-nolisten", "tcp"], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
  const number = await Promise.race([
    new Promise<string>((resolve, reject) => {
      server.on("error", () => reject(new Error("This test needs a display or Xvfb (apt install xvfb).")));
      server.stdio[3]!.once("data", (data: Buffer) => resolve(data.toString().trim()));
    }),
    wait(15_000, undefined, { ref: false }).then(() => { server.kill(); throw new Error("Xvfb did not start"); }),
  ]);
  process.env.DISPLAY = `:${number}`;
  return () => { delete process.env.DISPLAY; server.kill(); };
}

const assertNoAi = (dir: string): void => {
  const { runs } = storageLayout(dir).metrics;
  const metrics = readFileSync(runs, "utf8").trim().split("\n").map((line) => JSON.parse(line) as RunMetrics);
  assert.ok(metrics.length);
  for (const { ai } of metrics) {
    for (const calls of [ai.invocations, ai.usage.calls]) assert.deepEqual(calls, { status: "measured", value: 0, unit: "count", source: "chip-chop" });
  }
};

test("command: analyze, demo, snapshot and compare with the defaults", { skip, timeout: 500_000 }, async () => {
  const repo = makeQaRepo();
  /** `stopAt`: interrupts the command, as Ctrl+C does, once it prints that. */
  const chipchop = (args: string[], stopAt?: RegExp) => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: repo.dir, env: { ...process.env, CHIPCHOP_HOME: join(repo.dir, "chipchop-home") } });
    let out = "", err = "", stopped = false;
    const check = (): void => { if (stopAt && !stopped && stopAt.test(out + err)) { stopped = true; child.kill("SIGINT"); } };
    child.stdout.on("data", (chunk) => { out += chunk; check(); });
    child.stderr.on("data", (chunk) => { err += chunk; check(); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
  try {
    const analyzed = await chipchop(["analyze", "--ref", "main"]);
    assert.equal(analyzed.code, 0, analyzed.err);

    const demo = await chipchop(["demo", "--ref", "main", "--no-open", ...PERMISSIONS], /abierta en http:\/\/127\.0\.0\.1/);
    // Windows has no signals between processes: there `kill` ends the command at once, without its own exit code.
    assert.equal(demo.code, process.platform === "win32" ? null : 0, demo.err);

    const denied = await chipchop(["snapshot", "--ref", "main"]);
    assert.equal(denied.code, 1);
    assert.match(denied.err, /--authorize/);

    const captured = await chipchop(["snapshot", "--ref", "main", "--json", ...PERMISSIONS]);
    assert.equal(captured.code, 0, captured.err);
    const { snapshot } = JSON.parse(captured.out);
    assert.equal(snapshot.status, "complete");
    assert.ok(snapshot.states.length > 5);

    const again = await chipchop(["snapshot", "--ref", "main"]);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /reutilizadas/);

    const compare = async (head: string) => {
      const result = await chipchop(["compare", "--base", "main", "--head", head, "--json", ...PERMISSIONS]);
      assert.ok(result.out, result.err);
      const { report, files } = JSON.parse(result.out);
      assert.ok(existsSync(files.html));
      return report.summary;
    };
    const style = await compare("css");
    assert.ok(style.visualOnly > 0, JSON.stringify(style));
    assert.equal(style.added + style.removed, 0, JSON.stringify(style));
    const route = await compare("route-added");
    assert.ok(route.added >= 1, JSON.stringify(route));
    assertNoAi(repo.dir);
  } finally {
    repo.remove();
  }
});

test("local app: demo, capture and comparison with the defaults", { skip, timeout: 500_000 }, async () => {
  const stopDisplay = await display();
  const repo = makeQaRepo();
  process.env.CHIPCHOP_HOME = join(repo.dir, "chipchop-home");
  const ui = await startUi(repo.dir);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(20_000);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    /** Accepts what is asked until the result shows up; the second question depends on the system. */
    const authorizeUntil = async (heading: RegExp): Promise<void> => {
      const done = page.getByRole("heading", { name: heading });
      const yes = button("Autorizar y continuar").or(button("Ejecutar sin aislar"));
      for (;;) {
        await done.or(yes).first().waitFor({ timeout: 180_000 });
        if (await done.isVisible()) return;
        await yes.click();
      }
    };
    await page.goto(ui.url);
    await page.getByLabel("Rama, etiqueta o commit").fill("main");
    await button("Analizar").click();
    await page.getByRole("heading", { name: /^main/ }).waitFor();

    await button("Demo").click();
    await button("Abrir demo").click();
    await authorizeUntil(/^Demo abierta/);
    await button("Cerrar demo").click();
    await button("Abrir demo").waitFor();

    await button("Vistas").click();
    await button("Explorar y capturar").click();
    await authorizeUntil(/^Capturas/);
    assert.ok(await page.locator(".v2-view img").count() > 5);

    await button("Comparación").click();
    await page.getByLabel("Antes").fill("route-removed");
    await page.getByLabel("Qué se espera").selectOption("flow-audit");
    await button("Comparar").click();
    await authorizeUntil(/^route-removed → main$/);
    assertNoAi(repo.dir);
  } finally {
    await browser.close();
    await ui.close();
    delete process.env.CHIPCHOP_HOME;
    stopDisplay();
    repo.remove();
  }
});

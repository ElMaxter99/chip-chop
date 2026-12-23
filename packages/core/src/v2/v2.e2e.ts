// The v2 flow as a person does it, from the terminal and from the local app: import, demo, views, flows and comparison.
// Build, simulated backend, captures and comparison are the real modules; the explorer (W4) is the flow-replay double.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright";
import { FakeResolver } from "../contracts/testing/fakes.js";
import { makeQaRepo, qaFlows, qaInstalled } from "../qa/fixture.js";
import { startUi } from "../server.js";
import { parseV2Command, runV2Command, type CliIo } from "./cli.js";
import { V2Service } from "./service.js";
import { testEngine } from "./testing.js";

const installed = qaInstalled();
if (!installed && process.env.CI) throw new Error(`QA fixture dependencies missing: run "npm install --prefix examples/angularjs-demo"`);
const skip = installed ? false : `AngularJS and ui-router are not installed (run "npm install --prefix examples/angularjs-demo")`;
const shots = process.env.CHIPCHOP_SHOTS;
const flows = qaFlows().filter((f) => ["detail", "reports", "settings"].includes(f.id));
const HANDLER = { id: "reports-monthly", match: { method: "GET", urlPattern: "/api/reports/:kind" }, behavior: { kind: "static", response: { status: 200, json: { created: 3 } } }, version: 1, origin: "ai", evidence: [] };

test("terminal: import, demo and comparison without AI", { skip, timeout: 300_000 }, async () => {
  const repo = makeQaRepo();
  const resolver = new FakeResolver();
  const service = new V2Service(repo.dir, { engine: testEngine({ flows }), createResolver: async () => resolver });
  const stop = new AbortController();
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { out: (l) => void out.push(l), err: (l) => { err.push(l); if (/^Petición bloqueada.*reports/.test(l)) stop.abort(); }, signal: stop.signal };
  try {
    const run = (name: "demo" | "compare" | "snapshot", o: Record<string, string | boolean>, with_ = io) => runV2Command(parseV2Command(name, repo.dir, o), service, o, with_);
    assert.equal(await run("demo", { ref: "main", scenario: "missing-endpoint", authorize: true, "no-open": true }), 0);
    assert.match(out.join("\n"), /Demo de main .* abierta en http:\/\/127\.0\.0\.1/);
    assert.match(err.join("\n"), /Petición bloqueada: .*\/api\/reports\/monthly/);
    assert.equal(await service.demo(), undefined, "stopping the command closes the demo");

    out.length = 0;
    const next: CliIo = { ...io, signal: new AbortController().signal };
    const compared = await run("compare", { base: "main", head: "route-added", mode: "flow-audit", authorize: true, json: true }, next);
    const { report, files } = JSON.parse(out.join("\n"));
    assert.ok(report.summary.added >= 1, JSON.stringify(report.summary));
    assert.equal(compared, JSON.parse(out.join("\n")).reasons.length ? 1 : 0);
    assert.match(readFileSync(files.html, "utf8"), /settings/);

    // Both captures are already there: no permission is needed because nothing runs.
    assert.equal(await run("snapshot", { ref: "main" }, next), 0);
    assert.equal(resolver.calls, 0);
  } finally {
    await service.close();
    repo.remove();
  }
});

test("local app: demo, answers, views, flows and comparison, asking for each permission", { skip, timeout: 400_000 }, async () => {
  const repo = makeQaRepo();
  process.env.CHIPCHOP_HOME = join(repo.dir, "chipchop-home");
  // The id of the question depends on the analysis, so the double answers the same to any.
  const resolver = new FakeResolver(new Proxy({}, { has: () => true, get: () => HANDLER }));
  const engine = testEngine({ flows, isolates: false });
  const ui = await startUi(repo.dir, 0, { v2: new V2Service(repo.dir, { engine, createResolver: async () => resolver }) });
  const browser = await chromium.launch();
  if (shots) mkdirSync(shots, { recursive: true });
  const shot = async (page: Page, name: string): Promise<void> => { if (shots) await page.screenshot({ path: `${shots}/v2-${name}.png`, fullPage: true }); };
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: shots ? 2 : 1 });
    page.setDefaultTimeout(20_000);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(ui.url);
    const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });

    // Import: the code only.
    await page.getByLabel("Rama, etiqueta o commit").fill("main");
    await button("Analizar").click();
    await page.getByRole("heading", { name: /^main/ }).waitFor();
    await button("Vistas").click();
    assert.ok(await page.getByText("Solo en el código").count() > 3);
    assert.deepEqual(engine.calls, ["prepare main"]);

    // Demo: refusing runs nothing; without isolation there is a second and different question.
    await page.getByLabel("Datos de ejemplo").selectOption("missing-endpoint");
    await page.locator(".runstrip.ok").waitFor();
    await button("Demo").click();
    await button("Abrir demo").click();
    await page.getByRole("alertdialog", { name: "Autorizar ejecución" }).getByText("$ node build.mjs").waitFor();
    await shot(page, "permiso");
    await button("Volver").click();
    assert.ok(!engine.calls.includes("demo"));
    await button("Abrir demo").click();
    await button("Autorizar y continuar").click();
    await page.getByRole("alertdialog", { name: "Este sistema no puede aislar la ejecución" }).waitFor();
    await shot(page, "sin-aislar");
    await button("Ejecutar sin aislar").click();
    await page.getByRole("heading", { name: /^Demo abierta/ }).waitFor({ timeout: 120_000 });
    await page.getByText("Ejecución sin aislar").waitFor();
    const missing = page.locator(".v2-unknown").filter({ hasText: "/api/reports/monthly" });
    await missing.waitFor();
    await shot(page, "demo");

    // The demo survives a reload of the page.
    await page.reload();
    await page.getByRole("heading", { name: /^Demo abierta/ }).waitFor();

    // AI: the exact text first, then an explicit yes, then a proposal that a person saves.
    await page.locator(".v2-unknown").filter({ hasText: "/api/reports/**" }).getByRole("button", { name: "Preguntar a la IA…" }).click();
    const dialog = page.getByRole("dialog");
    assert.ok(await button("Enviar").isDisabled());
    await button("Ver qué se enviaría").click();
    await dialog.locator("pre").filter({ hasText: "/api/reports/" }).waitFor();
    await shot(page, "ia");
    await button("Enviar").click();
    assert.equal(resolver.calls, 0, "without the box checked nothing is sent");
    for (const box of await dialog.getByRole("checkbox").all()) await box.check();
    await button("Enviar").click();
    const proposal = page.getByRole("dialog", { name: "Revisa la propuesta de la IA" });
    await proposal.waitFor();
    assert.equal(resolver.calls, 1);
    await proposal.getByRole("textbox").fill("{");
    await button("Guardar").click();
    await proposal.getByText("No es un JSON válido").waitFor();
    await proposal.getByRole("textbox").fill(JSON.stringify(HANDLER));
    // A look at the demo that started before saving and arrives after it must not bring the old status back.
    let letGo = (): void => {};
    const saved = new Promise<void>((resolve) => { letGo = resolve; });
    let delivered: Promise<void> | undefined;
    const isDemo = (url: URL): boolean => url.pathname === "/api/v2/demo";
    await page.route(isDemo, async (route) => {
      const response = await route.fetch();
      delivered = saved.then(() => route.fulfill({ response }));
    }, { times: 1 });
    while (!delivered) await page.waitForTimeout(50);
    await button("Guardar").click();
    await page.getByText("Respuesta guardada.").waitFor();
    letGo();
    await delivered;
    await button("Volver a los datos iniciales").click();
    await missing.getByText("Resuelta con IA").waitFor();
    await page.locator('[data-v="mocked"]').filter({ hasText: /[1-9]/ }).waitFor();
    await missing.getByText("Resuelta con IA").waitFor();
    await button("Cerrar demo").click();
    await button("Abrir demo").waitFor();

    // Views and flows with evidence. The permission of this plan is asked again after the reload.
    await button("Vistas").click();
    await button("Explorar y capturar").click();
    await button("Autorizar y continuar").click();
    await button("Ejecutar sin aislar").click();
    await page.getByRole("heading", { name: /^Capturas/ }).waitFor({ timeout: 180_000 });
    const image = page.locator(".v2-view img").first();
    await image.scrollIntoViewIfNeeded();
    assert.ok(await image.evaluate((img: HTMLImageElement) => img.decode().then(() => img.naturalWidth > 0)));
    await shot(page, "vistas");
    await button("Flujos").click();
    await page.locator("td").getByText("Visto una vez").first().waitFor();
    await shot(page, "flujos");

    // Comparison, with the permissions of the other ref only.
    await button("Comparación").click();
    await page.getByLabel("Antes").fill("route-removed");
    await page.getByLabel("Qué se espera").selectOption("flow-audit");
    await button("Comparar").click();
    await page.getByRole("alertdialog", { name: "Autorizar ejecución" }).getByText(/route-removed/).waitFor();
    await button("Autorizar y continuar").click();
    await button("Ejecutar sin aislar").click();
    await page.getByRole("heading", { name: "route-removed → main" }).waitFor({ timeout: 180_000 });
    await shot(page, "comparacion");
    const [report] = await Promise.all([page.waitForEvent("popup"), page.locator('[data-v="result"]').getByRole("link", { name: "Abrir informe" }).click()]);
    await report.waitForLoadState();
    assert.ok(await report.locator("img").first().evaluate((img: HTMLImageElement) => { img.loading = "eager"; return img.decode().then(() => img.naturalWidth > 0); }));

    // An error of the project ends in something that can be acted on.
    await page.getByLabel("Rama, etiqueta o commit").fill("broken-build");
    await button("Analizar").click();
    await page.getByRole("heading", { name: /^broken-build/ }).waitFor();
    await button("Demo").click();
    await button("Abrir demo").click();
    await button("Autorizar y continuar").click();
    await button("Ejecutar sin aislar").click();
    await page.getByRole("alert").getByText("Últimas líneas del registro", { exact: true }).click();
    await page.getByRole("alert").getByText(/export\.controller\.js/).first().waitFor();
    await shot(page, "error");
    assert.deepEqual(errors, []);
    assert.equal(resolver.calls, 1, "only the question that was asked");
  } finally {
    await browser.close();
    await ui.close();
    delete process.env.CHIPCHOP_HOME;
    repo.remove();
  }
});

test("local app: with the legacy engine nothing changes", async () => {
  const repo = makeQaRepo();
  process.env.CHIPCHOP_ENGINE = "legacy";
  const ui = await startUi(repo.dir);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const asked: string[] = [];
    page.on("request", (r) => { if (r.url().includes("/api/v2/")) asked.push(r.url()); });
    await page.goto(ui.url);
    await page.getByRole("button", { name: "Informes" }).waitFor();
    await page.locator("#proyecto h1").waitFor({ state: "attached" });
    assert.equal(await page.locator('[data-tab="explorar"]').isVisible(), false);
    assert.equal(await page.locator("#espacios").isVisible(), true);
    assert.deepEqual(asked, []);
  } finally {
    await browser.close();
    await ui.close();
    delete process.env.CHIPCHOP_ENGINE;
    repo.remove();
  }
});

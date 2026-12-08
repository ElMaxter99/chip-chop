import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright";
import { stringify } from "yaml";
import { makeRepo } from "./demoRepo.js";
import { startUi } from "./server.js";

async function openSettings(page: Page) {
  await page.getByRole("button", { name: "Configuración del proyecto", exact: true }).click();
}

async function openAdvanced(page: Page, name = "Preparación avanzada") {
  await openSettings(page);
  await page.getByRole("button", { name, exact: true }).click();
}

test("local app: generation validates both selected branches before comparison", { timeout: 300000 }, async () => {
  const dir = makeRepo();
  process.env.CHIPCHOP_HOME = join(dir, "chipchop-home");
  const fakeAi = join(dir, "fake-ai.mjs");
  writeFileSync(fakeAi, `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
assert.ok(readFileSync(0, "utf8").includes('{"base":"develop","head":"restyle"}'));
while (!existsSync("ai-release")) await setTimeout(50);
`);
  writeFileSync(join(dir, ".chipchop", "ai.yaml"), stringify({
    providers: { test: { type: "custom", command: process.execPath, args: [fakeAi], promptVia: "stdin" } },
    stages: Object.fromEntries(["discover", "flows", "mocks", "repair"].map((stage) => [stage, { provider: "test" }])),
  }));
  let ui = await startUi(dir);
  const browser = await chromium.launch();
  try {
    let page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    await page.goto(ui.url);
    await openAdvanced(page);
    await page.getByRole("heading", { name: "Preparar la app" }).waitFor();
    assert.equal(await page.locator("#app").textContent(), basename(dir));
    assert.equal(await page.locator(".active-project").getAttribute("title"), dir);
    await page.getByText("Comprobando").waitFor({ state: "detached", timeout: 30000 });
    if (process.env.CHIPCHOP_SHOTS) await page.screenshot({ path: `${process.env.CHIPCHOP_SHOTS}/proyecto.png` });

    for (const [id, query, ref] of [["project-base", "devel", "develop"], ["project-head", "resty", "restyle"]] as const) {
      const combo = page.locator(`[data-for="${id}"]`);
      await combo.locator(".md-trigger").click();
      await combo.locator(".md-search").fill(query);
      await combo.getByRole("option", { name: ref, exact: true }).waitFor();
      assert.equal(await combo.getByRole("option", { name: "feature", exact: true }).count(), 0);
      const [, saved] = await Promise.all([
        combo.locator(".md-search").press("Enter"),
        page.waitForResponse((response) => new URL(response.url()).pathname === "/api/project/branches"),
      ]);
      assert.equal(saved.status(), 200);
      assert.equal(await page.locator(`#${id}`).inputValue(), ref);
      assert.equal(await combo.locator(".md-trigger").getAttribute("aria-expanded"), "false");
    }
    await page.context().close();
    await ui.close();
    ui = await startUi(dir);
    page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    await page.goto(ui.url);
    await openAdvanced(page);
    await page.locator("#project-head").waitFor({ state: "attached" });
    assert.equal(await page.locator("#project-base").inputValue(), "develop");
    assert.equal(await page.locator("#project-head").inputValue(), "restyle");
    const denied = await page.request.post(new URL(`/api/compare?token=${ui.token}`, ui.url).href, {
      data: { base: "develop", head: "restyle" },
    });
    assert.equal(denied.status(), 403);
    await page.locator("#gen").click();
    await page.getByRole("button", { name: "Volver", exact: true }).click();
    assert.equal((await (await page.request.get(new URL(`/api/project?token=${ui.token}`, ui.url).href)).json()).jobs.length, 0);
    const [started] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === "/api/ai/run"),
      page.locator("#gen").click().then(() => page.getByRole("button", { name: "Autorizar y continuar" }).click()),
    ]);
    assert.equal(started.status(), 200);
    await page.context().close();
    page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    await page.goto(ui.url);
    await openAdvanced(page);
    await page.locator("#genRun .runstrip").waitFor();
    assert.equal(await page.locator("#gen").isDisabled(), true);
    writeFileSync(join(dir, "ai-release"), "");
    await page.getByText("10 pares de capturas comparables").waitFor({ timeout: 120000 });
    assert.equal(await page.locator("#validation-result img").count(), 2);
    assert.ok(await page.locator("#validation-result img").first().evaluate((img: HTMLImageElement) => img.decode().then(() => img.naturalWidth > 0)));

    await openAdvanced(page, "Comparación manual");
    assert.equal(await page.locator("#base").inputValue(), "develop");
    assert.equal(await page.locator("#head").inputValue(), "restyle");
    assert.match(await page.locator("#compare-validation").innerText(), /Capturas verificadas/);
    for (const [id, ref] of [["base", "develop"], ["head", "restyle"]] as const) {
      await page.locator(`[data-for="${id}"] .md-trigger`).click();
      await page.locator(`[data-for="${id}"] .md-search`).fill(ref);
      await page.keyboard.press("Enter");
      assert.equal(await page.locator(`#${id}`).inputValue(), ref);
    }
    const [comparing] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === "/api/compare"),
      page.locator("#cmp").click().then(() => page.getByRole("button", { name: "Autorizar y continuar" }).click()),
    ]);
    assert.equal(comparing.status(), 200);
    await page.reload();
    await openAdvanced(page, "Comparación manual");
    await page.locator("#cmpRun .runstrip").waitFor();
    await page.locator(".chip").first().waitFor({ timeout: 240000 });
    const text = await page.locator("#result").innerText();
    assert.match(text, /Solo visual/);
    assert.match(text, /Pasa\./);
    if (process.env.CHIPCHOP_SHOTS) await page.screenshot({ path: `${process.env.CHIPCHOP_SHOTS}/comparar.png`, fullPage: true });

    await page.getByRole("button", { name: "Informes" }).click();
    await page.getByText("develop → restyle").waitFor();
    if (process.env.CHIPCHOP_SHOTS) await page.screenshot({ path: `${process.env.CHIPCHOP_SHOTS}/informes.png` });

    await openAdvanced(page);
    await page.locator("#val").click();
    await page.getByRole("button", { name: "Autorizar y continuar" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancelar tarea" }).click();
    await page.locator("#validation-run").getByText(/Cancelada/).waitFor();
    await page.locator(".runmodal [data-m=x]").click();
    await page.locator("#validation-result").getByText("Validación cancelada", { exact: true }).waitFor();

    await openAdvanced(page, "IA del proyecto");
    await page.getByRole("heading", { name: "Configuración de IA" }).waitFor();
    if (process.env.CHIPCHOP_SHOTS) await page.screenshot({ path: `${process.env.CHIPCHOP_SHOTS}/ia.png` });

    await page.locator("#ver").click();
    await page.getByRole("heading", { name: "Actualizaciones" }).waitFor();
    await page.locator("#chk").waitFor();
    if (process.env.CHIPCHOP_SHOTS) await page.screenshot({ path: `${process.env.CHIPCHOP_SHOTS}/actualizar.png` });

    // protected: no token, no data
    const r = await fetch(ui.url.split("?")[0] + "api/project");
    assert.equal(r.status, 401);
  } finally {
    await browser.close();
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("IA renders saved selections during slow detection and reports can recover after a load error", async () => {
  const dir = makeRepo();
  writeFileSync(join(dir, ".chipchop", "ai.yaml"), stringify({
    providers: { copilot: { type: "copilot" } },
    stages: { discover: { provider: "copilot", model: "very-long-model-name-that-must-wrap-on-narrow-viewports" } },
  }));
  const ui = await startUi(dir);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 400, height: 900 }, reducedMotion: "reduce" });
    let releaseDetection!: () => void;
    const detection = new Promise<void>((resolve) => { releaseDetection = resolve; });
    let probes = 0;
    await page.route(/\/api\/ai\/info\?/, async (route) => {
      probes++;
      await detection;
      await route.fulfill({ json: { copilot: { type: "copilot", found: { path: "/fake/copilot" }, models: { options: [], source: "none" } } } });
    });
    await page.goto(ui.url);
    await openAdvanced(page);
    await page.getByRole("heading", { name: "Preparar la app" }).waitFor();
    await openAdvanced(page, "IA del proyecto");
    const row = page.locator('[data-stage="discover"]');
    await row.getByText("GitHub Copilot CLI").first().waitFor();
    await page.getByText("Comprobando proveedores y modelos…").waitFor();
    assert.equal(await page.locator("#ia").evaluate((el) => getComputedStyle(el).animationName), "none");
    const model = row.getByRole("button", { name: "Modelo de Descubrir pantallas" });
    assert.match(await model.innerText(), /very-long-model-name/);
    assert.equal(await row.getByRole("button", { name: "Probar descubrir pantallas" }).isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "the IA layout must fit at 400 px");

    let reportRequests = 0;
    await page.route(/\/api\/reports\?/, (route) => {
      reportRequests++;
      return reportRequests === 1 ? route.fulfill({ status: 500, json: { error: "Fallo de prueba" } }) : route.fulfill({ json: [] });
    });
    await page.getByRole("button", { name: "Informes", exact: true }).click();
    await page.getByText("No se pudieron cargar los informes").waitFor();
    await page.locator("#informes").getByRole("button", { name: "Reintentar" }).click();
    await page.getByText("Aún no hay informes", { exact: false }).waitFor();
    await openAdvanced(page, "IA del proyecto");
    releaseDetection();
    await row.locator(".pv-trigger").getByText("Disponible").waitFor();
    assert.equal(probes, 1, "returning to IA does not start a duplicate check");
    assert.match(await model.innerText(), /very-long-model-name/);
  } finally {
    await browser.close();
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the project can set Node globally and customize the install and server for another branch", async () => {
  const dir = makeRepo();
  const ui = await startUi(dir);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(ui.url);
    await openSettings(page);
    await page.getByText("Configuración de ejecución", { exact: true }).click();
    const form = page.locator(".runtime-form");
    await form.getByLabel("Versión de Node.js").fill("14");
    await form.getByRole("button", { name: "Guardar configuración" }).click();
    await form.getByText("Configuración guardada.").waitFor();
    await page.getByLabel("Aplicar a").selectOption("restyle");
    assert.equal(await form.getByLabel("Versión de Node.js").inputValue(), "14");
    assert.equal(await form.getByLabel("Versión de Node.js").isDisabled(), true);
    await form.getByLabel("Personalizar Node y compilación").check();
    await form.getByLabel("Versión de Node.js").fill("22");
    await form.getByLabel("Comando de instalación").fill("npm ci");
    await form.getByLabel("Personalizar el servidor").check();
    await form.locator('select[name="serveMode"]').selectOption("static");
    await form.getByLabel("Carpeta con la página inicial").fill("dist");
    await form.getByRole("button", { name: "Guardar configuración" }).click();
    await form.getByText("Configuración guardada.").waitFor();
    const url = new URL("/api/project/runtime?token=" + ui.token, ui.url).href;
    const runtime = await (await page.request.get(url)).json();
    assert.equal(runtime.build.nodeVersion, "14");
    assert.deepEqual(runtime.branchOverrides.restyle.build, { nodeVersion: "22", install: "npm ci" });
    assert.equal(runtime.branchOverrides.restyle.serve.staticDir, "dist");
    await page.reload();
    await openSettings(page);
    await page.getByText("Configuración de ejecución", { exact: true }).click();
    await page.getByLabel("Aplicar a").selectOption("restyle");
    assert.equal(await form.getByLabel("Versión de Node.js").inputValue(), "22");
    await form.getByLabel("Personalizar Node y compilación").uncheck();
    await form.getByLabel("Personalizar el servidor").uncheck();
    await form.getByRole("button", { name: "Guardar configuración" }).click();
    await form.getByText("Configuración guardada.").waitFor();
    assert.deepEqual((await (await page.request.get(url)).json()).branchOverrides, {});
  } finally {
    await browser.close();
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first project visit proposes Vue and waits for confirmation before writing the generic config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-onboarding-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { vue: "^3.0.0" } }));
  const ui = await startUi(dir);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(ui.url);
    await openSettings(page);
    await page.getByText(/Vue detectado/).waitFor();
    assert.equal(existsSync(join(dir, ".chipchop")), false);
    assert.equal(await page.locator("#fw").inputValue(), "other");
    await page.getByRole("button", { name: "Confirmar configuración" }).click();
    await page.getByText("Catálogo y guías guardados en .chipchop.").waitFor();
    assert.equal(existsSync(join(dir, ".chipchop", "config.yaml")), true);
    await page.evaluate(`(() => {
      const run = window.ChipRun.start({ host: document.getElementById("genRun"), title: "Generar con IA" });
      run.push("== mocks: omitida — no se detectaron llamadas de red");
      run.push("== repair: copilot / gpt-6-luna");
      run.finish("done", { runs: [{ stage: "repair", ms: 1000, usage: { aiCredits: 0.27, premiumRequests: 1 } }] });
    })()`);
    const stages = page.locator(".runstages li");
    assert.doesNotMatch(await stages.nth(0).innerText(), /credits|premium/i);
    assert.match(await stages.nth(1).innerText(), /0,27 AI credits.*1 premium request/);
  } finally {
    await browser.close();
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("choosing two branches and authorizing once prepares a new catalog and validates both branches", async () => {
  const dir = makeRepo();
  const previous = process.env.CHIPCHOP_HOME;
  const settings = join(dir, "test-settings");
  process.env.CHIPCHOP_HOME = settings;
  mkdirSync(settings);
  rmSync(join(dir, ".chipchop"), { recursive: true, force: true });
  const executable = join(dir, "ai-fixture.mjs");
  const states = stringify({ states: [
    { id: "home", title: "Home", kind: "page", route: "/" },
    { id: "login", title: "Login", kind: "page", route: "/#/login" },
  ] });
  writeFileSync(executable, `import { writeFileSync } from "node:fs"; writeFileSync(".chipchop/states.yaml", ${JSON.stringify(states)});`);
  writeFileSync(join(settings, "ai.yaml"), stringify({
    providers: { fixture: { type: "custom", command: process.execPath, args: [executable], promptVia: "stdin" } },
    stages: Object.fromEntries(["discover", "flows", "mocks", "repair"].map((stage) => [stage, { provider: "fixture" }])),
  }));
  const ui = await startUi(dir);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    await page.goto(ui.url);
    await openAdvanced(page);
    await page.locator("#project-head").waitFor({ state: "attached" });
    const combo = page.locator('[data-for="project-head"]');
    await combo.locator(".md-trigger").click();
    await combo.locator(".md-search").fill("restyle");
    await combo.getByRole("option", { name: "restyle", exact: true }).click();
    const prepare = page.getByRole("button", { name: "Preparar y validar" });
    await prepare.click();
    await page.getByRole("button", { name: "Volver", exact: true }).click();
    assert.equal(existsSync(join(dir, ".chipchop", "config.yaml")), false);
    await prepare.click();
    await page.getByRole("button", { name: "Autorizar y continuar" }).click();
    await page.locator("#validation-result").getByText(/pares de capturas comparables/).waitFor({ timeout: 90000 });
    assert.equal(await page.locator("#validation-result img").count(), 2);
    assert.equal(await page.getByRole("alertdialog", { name: "Autorizar ejecución" }).count(), 0);
  } finally {
    await browser.close();
    await ui.close();
    if (previous === undefined) delete process.env.CHIPCHOP_HOME;
    else process.env.CHIPCHOP_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("guided workspaces persist, invalidate the moving branch, reuse the other and keep both reports", async () => {
  const dir = makeRepo();
  const previous = process.env.CHIPCHOP_HOME;
  process.env.CHIPCHOP_HOME = join(dir, "test-workspace-home");
  const browser = await chromium.launch();
  let ui = await startUi(dir);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
  try {
    let page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    await page.goto(ui.url);
    await page.getByRole("button", { name: "Nuevo espacio", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "Nuevo espacio de trabajo" });
    await modal.getByLabel("Nombre").fill("Revisar ventas");
    await modal.getByLabel("Rama base").fill("develop");
    await modal.getByLabel("Rama a comparar").fill("restyle");
    await modal.getByRole("button", { name: "Guardar espacio" }).click();
    await page.getByRole("heading", { name: "Camino al informe" }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "Qué se ejecutará ahora" }).count(), 1);
    const workspaceList = async () => (await (await page.request.get(new URL("/api/workspaces?token=" + ui.token, ui.url).href)).json());
    const created = (await workspaceList()).items[0];
    const denied = await page.request.post(new URL("/api/workspaces/" + created.id + "/run?token=" + ui.token, ui.url).href, { data: {} });
    assert.equal(denied.status(), 403);
    async function run(label: string) {
      const [started] = await Promise.all([
        page.waitForResponse((response) => /\/api\/workspaces\/[a-f0-9]+\/run$/.test(new URL(response.url()).pathname)),
        page.getByRole("button", { name: label, exact: true }).click().then(() => page.getByRole("button", { name: "Autorizar y continuar" }).click()),
      ]);
      assert.equal(started.status(), 200);
      const { job } = await started.json();
      return job as string;
    }
    await run("Preparar y generar informe");
    await page.getByRole("link", { name: "Abrir informe", exact: true }).waitFor({ timeout: 120000 });
    const first = (await workspaceList()).items[0];
    assert.equal(first.reports.length, 1);
    const firstPath = await page.getByRole("link", { name: "Abrir informe", exact: true }).getAttribute("href");
    git("checkout", "develop");
    git("commit", "--allow-empty", "-m", "New base");
    await page.context().close();
    await ui.close();
    ui = await startUi(dir);
    page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    await page.goto(ui.url);
    await page.getByRole("button", { name: "Abrir espacio", exact: true }).click();
    await page.getByText("Hay resultados desactualizados").waitFor();
    const stale = (await workspaceList()).items[0];
    assert.equal(stale.branches[0].state, "outdated");
    assert.equal(stale.branches[1].state, "ready");
    assert.equal(await page.getByRole("link", { name: "Ver informe anterior" }).getAttribute("href"), firstPath);
    const job = await run("Actualizar y continuar");
    await page.getByText("Historial de informes", { exact: true }).waitFor({ timeout: 120000 });
    const second = (await workspaceList()).items[0];
    assert.equal(second.reports.length, 2);
    assert.notEqual(second.reports[0].baseCommit, first.reports[0].baseCommit);
    assert.equal(second.reports[0].headCommit, first.reports[0].headCommit);
    assert.notEqual(second.reports[0].dir, first.reports[0].dir);
    const outcome = await (await page.request.get(new URL("/api/jobs/" + job + "?token=" + ui.token, ui.url).href)).json();
    assert.ok(outcome.lines.some((line: string) => line.includes("Reutilizando capturas de restyle")));
    assert.equal((await page.request.get(new URL(firstPath!, ui.url).href)).status(), 200);
    const another = await page.request.post(new URL("/api/workspaces?token=" + ui.token, ui.url).href, {
      data: { name: "Otra revisión", base: "develop", head: "restyle", mode: "restyle" },
    });
    assert.equal(another.status(), 200);
    const separate = await another.json();
    assert.notEqual(separate.id, created.id);
    assert.equal(separate.reports.length, 0);
    assert.equal((await workspaceList()).items.find((item: { id: string }) => item.id === created.id).reports.length, 2);
    rmSync(join(dir, ".chipchop", "reports", second.reports[0].dir, "report.html"));
    const restored = (await workspaceList()).items.find((item: { id: string }) => item.id === created.id);
    assert.equal(restored.report, undefined);
    assert.deepEqual(restored.reports.map((report: { dir: string }) => report.dir), [first.reports[0].dir]);
    const available = await (await page.request.get(new URL("/api/reports?token=" + ui.token, ui.url).href)).json();
    assert.deepEqual(available.map((report: { dir: string }) => report.dir), [first.reports[0].dir]);
  } finally {
    await browser.close();
    await ui.close();
    if (previous === undefined) delete process.env.CHIPCHOP_HOME;
    else process.env.CHIPCHOP_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the shared header opens app sections and remembers the workspace across desktop navigation", async () => {
  const dir = makeRepo();
  const previous = process.env.CHIPCHOP_HOME;
  process.env.CHIPCHOP_HOME = join(dir, "test-workspace-home");
  const browser = await chromium.launch();
  const ui = await startUi(dir);
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 650 } });
    await page.goto(ui.url);
    const header = page.getByRole("navigation", { name: "Secciones" });
    assert.deepEqual(await header.getByRole("button").allTextContents(), ["Proyectos", "IA", "Ajustes"]);
    await header.getByRole("button", { name: "IA" }).click();
    await page.getByRole("heading", { name: "Configuración de IA" }).waitFor();
    await header.getByRole("button", { name: "Ajustes" }).click();
    await page.getByRole("heading", { name: "Actualizaciones" }).waitFor();
    await header.getByRole("button", { name: "Proyectos" }).click();
    await page.getByRole("heading", { name: "Espacios de trabajo" }).waitFor();

    const saved = await page.request.post(new URL("/api/workspaces", ui.url).href, {
      data: { name: "Continuar revisión", base: "develop", head: "restyle", mode: "restyle" },
    });
    assert.equal(saved.status(), 200);
    await page.addInitScript(() => {
      Object.defineProperty(window, "chipchop", { value: { invoke() {} } });
      window.open = (url) => {
        sessionStorage.setItem("navigationTarget", String(url));
        return null;
      };
    });
    await page.reload();
    await page.getByRole("button", { name: "Abrir espacio", exact: true }).click();
    await page.getByRole("heading", { name: "Continuar revisión" }).waitFor();
    await header.getByRole("button", { name: "IA" }).click();
    assert.equal(await page.evaluate(() => sessionStorage.getItem("navigationTarget")), "chipchop-home://ia");
    await page.goto("about:blank");
    await page.goto(ui.url);
    await page.getByRole("heading", { name: "Continuar revisión" }).waitFor();
    await page.getByRole("button", { name: "Configuración del proyecto", exact: true }).click();
    await page.getByRole("button", { name: "IA del proyecto", exact: true }).waitFor();
  } finally {
    await browser.close();
    await ui.close();
    if (previous === undefined) delete process.env.CHIPCHOP_HOME;
    else process.env.CHIPCHOP_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { makeRepo } from "./demoRepo.js";
import { runCompare } from "./pipeline.js";
import { startUi } from "./server.js";

test("the report opens with real images and explains a failed capture without hiding the other branch", async () => {
  const dir = makeRepo();
  const catalog = join(dir, ".chipchop");
  const save = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: dir });
  let ui: Awaited<ReturnType<typeof startUi>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    rmSync(catalog, { recursive: true, force: true });
    mkdirSync(join(catalog, "flows"), { recursive: true });
    writeFileSync(join(catalog, "config.yaml"), `app: Ventas
framework: angularjs
serve: { staticDir: ".", url: "http://localhost:{port}" }
viewports: [{name: desktop, width: 800, height: 600}]
`);
    writeFileSync(join(catalog, "states.yaml"), `states:
  - { id: login, kind: page, route: "/#/login" }
  - { id: client-data, kind: page, route: "/#/client-data" }
`);
    writeFileSync(join(catalog, "flows", "login.flow.yaml"), "id: login\nsteps: [{ capture: login }]\n");
    writeFileSync(join(catalog, "flows", "client-data.flow.yaml"), "id: client-data\nsteps: [{ goto: /client-data }, { capture: client-data }]\n");
    const html = (clientScript: string) => `<!doctype html><main></main><script>
      if (location.hash === "#/login") {
        document.querySelector("main").textContent = "Acceder a Ventas";
      } else if (location.hash === "#/client-data") {
        const script = document.createElement("script");
        script.src = ${JSON.stringify(clientScript)};
        document.head.append(script);
      }
    </script>`;
    writeFileSync(join(dir, "index.html"), html("/client.js"));
    writeFileSync(join(dir, "client.js"), 'document.querySelector("main").textContent = "Datos del cliente";');
    save("add", "-A");
    save("commit", "-qm", "Base completa");
    save("checkout", "-qb", "incomplete");
    writeFileSync(join(dir, "index.html"), html("/missing-client.js"));
    save("commit", "-qam", "Falta script al compilar");
    const { report, dir: output } = await runCompare({
      appDir: dir,
      base: { label: "develop", ref: "develop" },
      head: { label: "incomplete", ref: "incomplete" },
      mode: "flow-audit",
      install: false,
    });
    assert.equal(report.summary.identical, 1);
    assert.equal(report.summary.failed, 1);
    const failed = report.states.find((state) => state.id === "client-data");
    assert.match(failed?.error ?? "", /un solo color.*HTTP 404 \/missing-client\.js/);
    assert.ok(failed?.visual?.baseImage);
    assert.equal(failed?.visual?.headImage, undefined);

    ui = await startUi(dir);
    browser = await chromium.launch();
    const page = await browser.newPage();
    const url = new URL("/reports/develop__vs__incomplete/report.html", ui.url);
    url.searchParams.set("token", ui.token);
    await page.goto(url.href);
    const login = page.locator(".card").filter({ has: page.getByRole("heading", { name: /login/ }) });
    await login.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => [...document.querySelectorAll('.card[data-status="identical"] img')].every((img) => (img as HTMLImageElement).naturalWidth > 0));
    assert.equal(await login.locator("img:visible").count(), 2);
    await page.getByRole("link", { name: "1 comparación incompleta" }).click();
    assert.equal(await login.isVisible(), false);
    await page.getByText("Sin captura disponible", { exact: true }).waitFor();
    await page.getByText(/HTTP 404 \/missing-client\.js/).waitFor();
    assert.equal(await page.locator(".card:visible img").count(), 1);
    rmSync(join(output, failed!.visual!.baseImage!));
    await page.reload();
    await page.locator(".missing:visible").filter({ hasText: "No se pudo cargar el archivo de la captura." }).waitFor();
  } finally {
    await browser?.close();
    await ui?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

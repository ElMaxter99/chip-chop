// What W9 has to prove for each framework, with the real modules and Chromium: capture, comparison and demo of an app that is
// installed and built from its repository. Test support only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { routeId } from "../contracts/index.js";
import type { RevisionSnapshot } from "../contracts/index.js";
import { compareRevisions, executionConsentFor, openRevisionDemo, prepareRevision } from "../pipeline-v2.js";
import { makeSpaRepo, type SpaDemo } from "./spa.js";

const PAGES = ["/login Entrar", "/repairs Reparaciones", "/repairs/:repairId Bicicleta urbana azul", "/repairs/new Nueva reparación", "/stats Resumen"];
const DIALOG = "/repairs/:repairId ¿Eliminar la reparación?";

/** The build of the app installs its own packages. */
export function noRegistry(): string | false {
  if (process.env.CI) return false;
  try {
    execFileSync("npm", ["ping", "--fetch-timeout=5000", "--fetch-retries=0"], { stdio: "ignore", shell: process.platform === "win32" });
    return false;
  } catch {
    return "the npm registry cannot be reached";
  }
}

/** On Windows the two installs of Angular alone take six minutes in the CI, hence the time given. */
export function spaAcceptance(demo: SpaDemo): void {
  test(`${demo}: captured, compared and opened with the real modules`, { skip: noRegistry(), timeout: 840_000 }, async () => {
    const repo = makeSpaRepo(demo);
    const started = Date.now();
    // Installing and building take minutes on some machines: if the time runs out, this says where it went.
    const log = (line: string): void => { if (!line.startsWith("  ")) console.log(`[${demo} ${Math.round((Date.now() - started) / 1000)} s] ${line}`); };
    try {
      const side = async (ref: string) => {
        const prepared = await prepareRevision({ projectDir: repo.dir, ref });
        assert.deepEqual(prepared.missingFixtures.map((u) => u.summary), [], `${ref}: its scenario answers every request`);
        const grantedAt = new Date().toISOString();
        return {
          prepared, consent: executionConsentFor(prepared, "user"),
          // The app is ours: it may also run where the system cannot isolate commands.
          unisolatedConsent: { scope: "run-unisolated" as const, recipeHash: prepared.revision.buildRecipeHash, grantedAt, grantedBy: "user" as const },
        };
      };
      const [base, head] = [await side("main"), await side("feature")];
      const { base: before, head: after, report } = await compareRevisions({ projectDir: repo.dir, base, head, formats: ["markdown"], log });

      const patterns = new Map(head.prepared.inventory.routes.map((r) => [r.id, r.path]));
      const names = (s: RevisionSnapshot): string[] => s.states.map((x) => `${patterns.get(x.routeId!)} ${x.title}`).sort();
      assert.deepEqual(names(before.snapshot), [...PAGES, DIALOG].sort());
      assert.deepEqual(names(after.snapshot), [...PAGES, DIALOG, "/customers Clientes"].sort());
      for (const { snapshot, metrics } of [before, after]) {
        assert.equal(snapshot.status, "complete");
        assert.deepEqual([snapshot.coverage.routes.verified, snapshot.coverage.states.verified], [snapshot.coverage.routes.total, snapshot.coverage.states.total]);
        assert.equal(snapshot.coverage.transitions.failed, 0);
        assert.equal(snapshot.coverage.requests.blocked, 0);
        assert.deepEqual([metrics.ai.invocations.status, "value" in metrics.ai.invocations && metrics.ai.invocations.value], ["measured", 0]);
      }

      const added = after.snapshot.states.filter((s) => report.added.includes(s.id));
      assert.deepEqual(added.map((s) => s.routeId), [routeId("/customers")]);
      assert.deepEqual([report.removed, report.transitions.removed], [[], []]);
      const destination = ({ snapshot }: typeof before): (string | undefined)[] => {
        const by = new Map(snapshot.states.map((s) => [s.id, patterns.get(s.routeId!)]));
        return snapshot.transitions.filter((t) => report.transitions.changed.includes(t.id)).map((t) => `${by.get(t.from)} → ${by.get(t.to!)}`);
      };
      assert.deepEqual([destination(before), destination(after)], [["/repairs/new → /repairs/:repairId"], ["/repairs/new → /repairs"]], "saving goes somewhere else");
      const login = before.snapshot.states.find((s) => s.routeId === routeId("/login"))!.id;
      assert.equal(report.pairs.find((p) => p.baseId === login)?.classification, "identical", "a page that did not change is not a difference");

      const opened = await openRevisionDemo({ projectDir: repo.dir, ...base, startPath: "/repairs/r-001", log });
      try {
        const { page } = opened.demo;
        await page.getByRole("button", { name: "Eliminar" }).click();
        await page.getByRole("button", { name: "Sí, eliminar" }).click();
        await page.getByRole("heading", { name: "Reparaciones" }).waitFor();
        await page.getByRole("link", { name: "Nueva reparación" }).waitFor();
        await page.waitForFunction(() => !document.body.innerText.includes("Bicicleta urbana azul"));
        await opened.demo.reset();
        await opened.demo.page.goto(new URL("/repairs", opened.info().baseUrl).href);
        await opened.demo.page.getByRole("link", { name: "Bicicleta urbana azul" }).waitFor();
      } finally { await opened.close(); }
    } finally { repo.remove(); }
  });
}

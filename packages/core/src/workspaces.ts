import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { chromium } from "playwright";
import { runAi } from "./ai.js";
import { hasCatalog, loadCatalog } from "./catalog.js";
import { compareRuns, type Mode } from "./compare.js";
import { captureCompatibility } from "./compatibility.js";
import { ensureDir, readStructured, writeJson } from "./fsutil.js";
import { detectFramework } from "./framework.js";
import { initProject } from "./init.js";
import { chipDir, hasHtmlReport } from "./paths.js";
import { runCapture } from "./pipeline.js";
import { readConfigOnly, resolveCommit } from "./runner.js";
import type { RunInfo } from "./types.js";
import { formatIssues, validatePreparedCatalog } from "./validate.js";

const sides = ["base", "head"] as const;
type Side = typeof sides[number];

interface BranchResult {
  ref: string;
  commit: string;
  key: string;
  built?: boolean;
  captures?: number;
  failed?: number;
  unmocked?: number;
  error?: string;
}

interface WorkspaceReport {
  dir: string;
  base: string;
  head: string;
  baseCommit: string;
  headCommit: string;
  generatedAt: string;
  mode: Mode;
  keys: [string, string];
  pairs?: number;
  failed?: number;
}

export interface Workspace {
  id: string;
  name: string;
  base: string;
  head: string;
  mode: Mode;
  updatedAt: string;
  branches: Partial<Record<Side, BranchResult>>;
  reports: WorkspaceReport[];
}

export class WorkspaceReferenceError extends Error {}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class Workspaces {
  constructor(private readonly appDir: string, private readonly store: string) {}

  get(id: string): Workspace | undefined {
    if (!/^[a-f0-9]{16}$/.test(id)) return;
    try { return readStructured<Workspace>(join(this.store, id + ".json")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  private write(workspace: Workspace): void {
    ensureDir(this.store);
    const file = join(this.store, workspace.id + ".json");
    const pending = file + "." + randomBytes(8).toString("hex");
    try {
      writeJson(pending, workspace);
      renameSync(pending, file);
    } finally { rmSync(pending, { force: true }); }
  }

  private fingerprints() {
    try {
      const catalog = loadCatalog(this.appDir);
      const config = catalog.config;
      const assets = join(chipDir(this.appDir), "assets");
      const browser = chromium.executablePath();
      const version = existsSync(browser) ? statSync(browser).mtimeMs : null;
      const capture = captureCompatibility(catalog, config.viewports, browser + ":" + version, false, assets);
      const initial = catalog.states.length === 1 && catalog.states[0]?.id === "home" && catalog.states[0]?.title === "Home" && catalog.flows.length === 1 && catalog.flows[0]?.id === "home" && catalog.mocks.length === 0;
      return { capture, config, counts: { states: initial ? 0 : catalog.states.length, flows: catalog.flows.length, mocks: catalog.mocks.length } };
    } catch { return undefined; }
  }

  private targets(workspace: Workspace, context = { input: this.fingerprints(), refs: new Map<string, string | undefined>() }) {
    const { input, refs } = context;
    return sides.map((side) => {
      const ref = workspace[side];
      if (!refs.has(ref)) {
        let revision: string | undefined;
        try { revision = resolveCommit(this.appDir, ref); } catch { /* a deleted or unavailable ref */ }
        refs.set(ref, revision);
      }
      const commit = refs.get(ref);
      const override = input?.config.branchOverrides;
      const recipe = [input?.config.framework, input?.config.executionMode, input?.config.build, input?.config.serve, override && Object.hasOwn(override, ref) ? override[ref] : undefined];
      const key = commit && hash([ref, commit, input?.capture, recipe, "deployment-templates-and-hash-routes"]);
      return { side, ref, commit, key };
    });
  }

  view(workspace: Workspace, context = { input: this.fingerprints(), refs: new Map<string, string | undefined>() }) {
    const targets = this.targets(workspace, context);
    const branches = targets.map((target) => {
      const saved = workspace.branches[target.side];
      const manifest = saved?.built && join(chipDir(this.appDir), "runs", "workspace-" + workspace.id, saved.key, "run.json");
      const last = context.input && (!manifest || existsSync(manifest)) ? saved : undefined;
      const state = !target.key ? "unavailable" : !last ? "pending" : last.key !== target.key ? "outdated" : last.error || last.failed || !last.captures ? "failed" : "ready";
      return { ...target, last, state };
    });
    const reports = workspace.reports.filter((item) => hasHtmlReport(this.appDir, item.dir));
    const report = reports.find((item) => item.base === workspace.base && item.head === workspace.head && item.mode === workspace.mode &&
      item.keys[0] === targets[0]?.key && item.keys[1] === targets[1]?.key);
    return { ...workspace, catalog: context.input?.counts, branches, reports, report };
  }

  list() {
    if (!existsSync(this.store)) return [];
    const context = { input: this.fingerprints(), refs: new Map<string, string | undefined>() };
    return readdirSync(this.store).filter((file) => file.endsWith(".json")).flatMap((file) => {
      const workspace = this.get(basename(file, ".json"));
      return workspace ? [this.view(workspace, context)] : [];
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  save(details: { name: string; base: string; head: string; mode: Mode }, existing?: Workspace) {
    for (const side of sides) {
      try { resolveCommit(this.appDir, details[side]); }
      catch { throw new WorkspaceReferenceError(`No se encontró la rama «${details[side]}» en el repositorio.`); }
    }
    const workspace: Workspace = {
      id: randomBytes(8).toString("hex"), reports: [], branches: {}, ...existing,
      ...details, updatedAt: new Date().toISOString(),
    };
    this.write(workspace);
    return this.view(workspace);
  }

  async run(workspace: Workspace, log: (line: string) => void, signal: AbortSignal, regenerate: boolean) {
    const targets = this.targets(workspace);
    if (targets.some((target) => !target.commit)) throw new Error("Una de las ramas ya no está disponible. Edita el espacio para continuar.");
    if (!hasCatalog(this.appDir)) initProject(this.appDir, { framework: detectFramework(this.appDir).framework });
    const recipe = () => {
      const config = readConfigOnly(this.appDir);
      return JSON.stringify([config?.executionMode, config?.build, config?.serve, config?.branchOverrides]);
    };
    const catalog = this.fingerprints();
    if (regenerate || !catalog?.counts.states) {
      const before = recipe();
      log("== preparando estados, flujos y mocks");
      const generated = await runAi({
        appDir: this.appDir, signal, log, force: regenerate,
        extra: `Prepara un catálogo compartido para comparar estas referencias Git: ${JSON.stringify({ base: workspace.base, head: workspace.head })}. Conserva los comandos de ejecución y los estados válidos. Crea mocks solo para llamadas respaldadas por el código.`,
      });
      signal.throwIfAborted();
      if (!generated.ok) throw new Error(generated.issues || "No se pudo preparar el catálogo.");
      if (before !== recipe()) throw new Error("La IA cambió la receta de ejecución. Revísala en Configuración antes de reintentar.");
    }

    const issues = validatePreparedCatalog(this.appDir, log);
    if (issues.some((issue) => issue.severity === "error")) throw new Error(formatIssues(issues));
    const currentInputs = this.targets(workspace);
    const captures: ({ dir: string; run: RunInfo; key: string } | undefined)[] = [];
    const errors: string[] = [];
    for (const [index, target] of currentInputs.entries()) {
      signal.throwIfAborted();
      if (!target.commit || !target.key || target.commit !== targets[index]?.commit) throw new Error("Una rama cambió mientras se preparaba el espacio. Vuelve a ejecutar para comparar sus commits actuales.");
      const parent = join(chipDir(this.appDir), "runs", "workspace-" + workspace.id);
      const final = join(parent, target.key);
      const manifest = join(final, "run.json");
      let run: RunInfo | undefined;
      if (existsSync(manifest)) {
        const previous = readStructured<RunInfo>(manifest);
        if (!previous.cancelled && previous.commit === target.commit && previous.results.length && previous.results.every((result) => result.ok)) run = previous;
      }
      const evidence = { ref: target.ref, commit: target.commit, key: target.key };
      if (run) log(`Reutilizando capturas de ${target.ref} en ${target.commit.slice(0, 7)}.`);
      else {
        ensureDir(parent);
        const temporary = mkdtempSync(join(parent, "capture-"));
        try {
          log(`== compilando y capturando ${target.ref}`);
          run = await runCapture({ appDir: this.appDir, target: { label: target.ref, ref: target.ref, commit: target.commit }, outDir: temporary, catalog: "cwd", allowAiRuntime: true, log, signal });
          signal.throwIfAborted();
          rmSync(final, { recursive: true, force: true });
          renameSync(temporary, final);
        } catch (error) {
          if (!signal.aborted) {
            workspace.branches[target.side] = { ...evidence, error: (error as Error).message };
            this.write(workspace);
          }
          signal.throwIfAborted();
          errors.push(`${target.ref} · ${(error as Error).message}`);
          log(errors.at(-1)!);
          continue;
        } finally {
          if (signal.aborted && existsSync(join(temporary, "run.json"))) log(`Capturas parciales guardadas en ${temporary}.`);
          else rmSync(temporary, { recursive: true, force: true });
        }
      }
      const failed = run.results.filter((item) => !item.ok).length;
      workspace.branches[target.side] = { ...evidence, built: true, captures: run.results.length - failed, failed, unmocked: run.unmocked.length };
      this.write(workspace);
      captures[index] = { dir: final, run, key: target.key };
    }

    const [base, head] = captures;
    if (!base || !head) throw new Error(errors.join("\n") || "Faltan capturas de una de las ramas.");
    const keys = new Set(base.run.results.filter((r) => r.ok).map((r) => JSON.stringify([r.id, r.viewport])));
    if (!head.run.results.some((r) => r.ok && keys.has(JSON.stringify([r.id, r.viewport])))) {
      const firstFailures = [base.run, head.run].flatMap((run) => {
        const first = run.results.find((result) => !result.ok);
        return first ? [`${run.ref ?? run.label} · ${first.id} · ${first.error}`] : [];
      });
      throw new Error(["No hay pares de capturas comparables.", ...firstFailures].join("\n"));
    }
    if (this.targets(workspace).some((target, i) => target.key !== captures[i]?.key)) throw new Error("Cambió la configuración o una de las ramas durante la captura. Vuelve a ejecutar para compararlas.");
    signal.throwIfAborted();
    log("== generando el informe");
    const config = loadCatalog(this.appDir).config;
    const reports = join(chipDir(this.appDir), "reports");
    ensureDir(reports);
    const dir = `workspace-${workspace.id}-${randomBytes(6).toString("hex")}`;
    const temporary = mkdtempSync(join(reports, ".workspace-"));
    try {
      const report = compareRuns({
        appDir: this.appDir, appName: config.app, compare: config.compare, mode: workspace.mode,
        baseLabel: workspace.base, headLabel: workspace.head, baseDir: base.dir, headDir: head.dir, outputDir: temporary,
      });
      const pairs = report.states.filter(({ visual }) => visual?.baseImage && visual.headImage).length;
      renameSync(temporary, join(reports, dir));
      workspace.reports.unshift({
        dir, base: workspace.base, head: workspace.head, baseCommit: base.run.commit!, headCommit: head.run.commit!,
        generatedAt: report.generatedAt, mode: workspace.mode, keys: [base.key, head.key], pairs, failed: report.summary.failed,
      });
      workspace.updatedAt = report.generatedAt;
      this.write(workspace);
      log(`Informe guardado · ${pairs} pares de capturas · ${report.summary.failed} comparaciones incompletas.`);
      return { workspaceId: workspace.id, dir };
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }
}

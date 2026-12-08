import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { capture } from "./capture.js";
import { hasCatalog, loadCatalog, resolveConfig } from "./catalog.js";
import { compareRuns, reportDir, runDir, type Mode } from "./compare.js";
import { chipDir } from "./paths.js";
import { prepareTarget, type Target } from "./runner.js";
import type { Report, RunInfo } from "./types.js";
import { formatIssues, validateCatalogDir } from "./validate.js";
import { ensureDir, readStructured, writeJson } from "./fsutil.js";

export interface CaptureJob {
  appDir: string;
  outDir?: string;
  target: Target;
  catalog?: "auto" | "cwd" | "ref";
  install?: boolean;
  keepWorktree?: boolean;
  allowAiRuntime?: boolean;
  only?: string[];
  viewport?: string;
  headed?: boolean;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

function publishRun(source: string, destination: string): void {
  if (!existsSync(destination)) {
    renameSync(source, destination);
    return;
  }
  const backup = mkdtempSync(join(dirname(destination), ".previous-"));
  const previous = join(backup, "run");
  renameSync(destination, previous);
  try {
    renameSync(source, destination);
  } catch (error) {
    renameSync(previous, destination);
    throw error;
  }
  rmSync(backup, { recursive: true, force: true });
}

export async function runCapture(job: CaptureJob): Promise<RunInfo> {
  const log = job.log ?? (() => {});
  const finalDir = job.outDir ?? runDir(job.appDir, job.target.label);
  ensureDir(dirname(finalDir));
  const staging = !job.outDir ? mkdtempSync(finalDir + "-partial-") : undefined;
  let retained = false;
  try {
    const prepared = await prepareTarget({
      hostAppDir: job.appDir,
      target: job.target,
      catalog: job.catalog ?? "auto",
      install: job.install ?? true,
      keepWorktree: job.keepWorktree ?? false,
      ...(job.allowAiRuntime && { allowAiRuntime: true }),
      ...(job.signal && { signal: job.signal }),
      log,
    });
    try {
      const run = await capture({
        target: prepared,
        outDir: staging ?? finalDir,
        assetsDir: join(chipDir(job.appDir), "assets"),
        ...(job.only ? { only: job.only } : {}),
        ...(job.viewport ? { viewport: job.viewport } : {}),
        ...(job.headed ? { headed: job.headed } : {}),
        ...(job.signal && { signal: job.signal }),
        log,
      });
      if (run.cancelled) {
        retained = true;
        log(`Captura cancelada. Resultados parciales: ${staging ?? finalDir}`);
      } else {
        if (staging) publishRun(staging, finalDir);
        if (!job.outDir) log(`Capturas guardadas: ${finalDir}`);
      }
      return run;
    } finally {
      await prepared.cleanup();
    }
  } finally {
    if (staging && !retained) rmSync(staging, { recursive: true, force: true });
  }
}

interface BranchValidation {
  ref: string;
  captured: number;
  failed: number;
  unmocked?: number;
  missingMocks?: string[];
  preview?: { id: string; viewport: string; png: string };
  error?: string;
}

export async function validateCaptures(appDir: string, refs: [string, string], log: (line: string) => void, signal?: AbortSignal, allowAiRuntime = false) {
  const issues = validateCatalogDir(appDir);
  const text = issues.length ? formatIssues(issues) : "";
  if (text) log(text);
  const branches: BranchValidation[] = [];
  if (issues.some((issue) => issue.severity === "error")) return { text, branches, pairs: 0, ok: false };

  const runs = join(chipDir(appDir), "runs");
  if (signal) ensureDir(runs);
  const dir = mkdtempSync(join(signal ? runs : tmpdir(), "validacion-"));
  const capturedKeys: Set<string>[] = [];
  try {
    for (const [index, ref] of refs.entries()) {
      if (signal?.aborted) break;
      log(`== comprobando capturas de ${ref}`);
      const outDir = join(dir, String(index));
      try {
        const run = await runCapture({ appDir, outDir, target: { label: ref, ref }, catalog: "cwd", log, allowAiRuntime, ...(signal && { signal }) });
        const captures = run.results.filter((result) => result.ok);
        const failures = run.results.filter((result) => !result.ok);
        const missingMocks = run.unmocked.slice(0, 10)
          .map(({ method, url, state }) => `${method} ${url.split("?")[0]} (${state})`);
        for (const request of missingMocks) log(`  sin mock: ${request}`);
        const first = captures[0];
        const preview = first ? {
          id: first.id,
          viewport: first.viewport,
          png: readFileSync(join(outDir, `${first.id}.${first.viewport}.png`)).toString("base64"),
        } : undefined;
        branches.push({
          ref, captured: captures.length, failed: failures.length, unmocked: run.unmocked.length,
          ...(missingMocks.length ? { missingMocks } : {}),
          ...(preview ? { preview } : {}),
          ...(failures[0]?.error ? { error: failures[0].error } : {}),
        });
        capturedKeys.push(new Set(captures.map(({ id, viewport }) => JSON.stringify([id, viewport]))));
      } catch (error) {
        if (signal?.aborted) break;
        const message = error instanceof Error ? error.message : String(error);
        log(message);
        branches.push({ ref, captured: 0, failed: 0, error: message });
        capturedKeys.push(new Set<string>());
      }
    }
    const [base, head] = capturedKeys;
    const pairs = [...(base ?? [])].filter((key) => head?.has(key)).length;
    const result = { text, branches, pairs, ok: !signal?.aborted && pairs > 0 && branches.every((branch) => branch.failed === 0 && !branch.error) };
    if (signal?.aborted) {
      const partial = { ...result, cancelled: true, partialDir: dir };
      writeJson(join(dir, "validation.json"), { cancelled: true, refs, pairs, branches: branches.map(({ preview, ...branch }) => branch) });
      log(`Validación cancelada. Resultados parciales: ${dir}`);
      return partial;
    }
    return result;
  } finally {
    if (!signal?.aborted) rmSync(dir, { recursive: true, force: true });
  }
}

export interface CompareJob extends Omit<CaptureJob, "target" | "outDir"> {
  base: Target;
  head: Target;
  mode: Mode;
  reuse?: boolean;
  allowIncompatible?: boolean;
}

export async function runCompare(job: CompareJob): Promise<{ report: Report; dir: string }> {
  const log = job.log ?? (() => {});
  for (const t of [job.base, job.head]) {
    job.signal?.throwIfAborted();
    const manifest = join(runDir(job.appDir, t.label), "run.json");
    if (job.reuse && existsSync(manifest) && !readStructured<RunInfo>(manifest).cancelled) {
      log(`reusing capture "${t.label}"`);
      continue;
    }
    log(`== capturing ${t.label}`);
    await runCapture({ ...job, target: t });
  }
  job.signal?.throwIfAborted();
  log("== comparing");
  const host = hasCatalog(job.appDir) ? loadCatalog(job.appDir).config : undefined;
  const config = host ?? resolveConfig({ app: "app", framework: "other", serve: { command: "", url: "" } });
  const report = compareRuns({
    appDir: job.appDir,
    baseLabel: job.base.label,
    headLabel: job.head.label,
    mode: job.mode,
    appName: config.app,
    compare: config.compare,
    ...(job.allowIncompatible && { allowIncompatible: true }),
  });
  const dir = reportDir(job.appDir, job.base.label, job.head.label);
  log(`report: ${join(dir, "report.html")}`);
  return { report, dir };
}

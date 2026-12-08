import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ResolvedConfig } from "./catalog.js";
import { incompatibilities } from "./compatibility.js";
import { captureFileName, ensureDir, readStructured, safeLabel, writeJson, writeText } from "./fsutil.js";
import { diffPngs, isUniformPng, pngSize } from "./imagediff.js";
import { chipDir } from "./paths.js";
import { renderHtml, renderMarkdown } from "./render.js";
import type { GraphEdge, Report, RunInfo, StateResult } from "./types.js";
import { validateAgainst } from "./validate.js";

export type Mode = "restyle" | "flow-audit";

export interface CompareOptions {
  appDir: string;
  baseLabel: string;
  headLabel: string;
  mode: Mode;
  appName: string;
  compare: ResolvedConfig["compare"];
  allowIncompatible?: boolean;
  baseDir?: string;
  headDir?: string;
  outputDir?: string;
}

export function runDir(appDir: string, label: string): string {
  return join(chipDir(appDir), "runs", safeLabel(label));
}

export function reportDir(appDir: string, baseLabel: string, headLabel: string): string {
  return join(chipDir(appDir), "reports", `${safeLabel(baseLabel)}__vs__${safeLabel(headLabel)}`);
}

function readLines(path: string): string[] {
  return existsSync(path) ? readStructured<string[]>(path) : [];
}

function edgeKey(e: GraphEdge): string {
  return `${e.from}->${e.to}`;
}

export function compareRuns(opts: CompareOptions): Report {
  const baseDir = opts.baseDir ?? runDir(opts.appDir, opts.baseLabel);
  const headDir = opts.headDir ?? runDir(opts.appDir, opts.headLabel);
  if (!existsSync(join(baseDir, "run.json"))) throw new Error(`no capture found for "${opts.baseLabel}" (expected ${baseDir}/run.json)`);
  if (!existsSync(join(headDir, "run.json"))) throw new Error(`no capture found for "${opts.headLabel}" (expected ${headDir}/run.json)`);
  const base = readStructured<RunInfo>(join(baseDir, "run.json"));
  const head = readStructured<RunInfo>(join(headDir, "run.json"));
  if (base.cancelled || head.cancelled) throw new Error("Una pasada fue cancelada. Vuelve a capturarla antes de comparar.");
  const compatibilityWarnings = incompatibilities(base, head);
  if (compatibilityWarnings.length && !opts.allowIncompatible) {
    throw new Error(`Capturas incompatibles. ${compatibilityWarnings.join(" ")}`);
  }
  const out = opts.outputDir ?? reportDir(opts.appDir, opts.baseLabel, opts.headLabel);
  ensureDir(join(out, "images", "base"));
  ensureDir(join(out, "images", "head"));
  ensureDir(join(out, "diff"));

  const baseHas = new Set(base.states.map((s) => s.id));
  const headHas = new Set(head.states.map((s) => s.id));
  const keys = new Map<string, { id: string; viewport: string }>();
  const res = (run: RunInfo, id: string, vp: string) => run.results.find((r) => r.id === id && r.viewport === vp);
  for (const run of [base, head]) for (const r of run.results) keys.set(`${r.id}|${r.viewport}`, { id: r.id, viewport: r.viewport });

  const states: StateResult[] = [];
  const cfg = opts.compare;

  for (const { id, viewport } of [...keys.values()].sort((a, b) => `${a.id}|${a.viewport}`.localeCompare(`${b.id}|${b.viewport}`))) {
    const b = res(base, id, viewport);
    const h = res(head, id, viewport);
    const file = captureFileName(id, viewport);
    const readCapture = (result: typeof b, directory: string) => {
      if (!result?.ok) return { error: result?.error ?? "No se obtuvo una captura" };
      const path = join(directory, `${file}.png`);
      if (!existsSync(path)) return { error: "Falta el archivo de la captura" };
      const png = readFileSync(path);
      if (isUniformPng(png)) return { error: "La captura quedó en blanco o de un solo color" };
      return { png, path };
    };
    const baseCapture = readCapture(b, baseDir);
    const headCapture = readCapture(h, headDir);
    const needsBase = baseHas.has(id);
    const needsHead = headHas.has(id);
    const copyCapture = (capture: typeof baseCapture, side: "base" | "head") => {
      if (!capture.path) return undefined;
      const image = `images/${side}/${file}.png`;
      copyFileSync(capture.path, join(out, image));
      return image;
    };
    const baseImage = copyCapture(baseCapture, "base");
    const headImage = copyCapture(headCapture, "head");
    const errors = [
      needsBase && baseCapture.error ? `${base.ref ?? base.label} · ${baseCapture.error}` : "",
      needsHead && headCapture.error ? `${head.ref ?? head.label} · ${headCapture.error}` : "",
    ].filter(Boolean);
    if (errors.length || !baseCapture.png || !headCapture.png) {
      states.push({
        id, viewport,
        status: errors.length ? "failed" : needsHead ? "added" : "removed",
        ...(errors.length && { error: errors.join("\n") }),
        visual: {
          ...(baseImage && baseCapture.png && { baseImage, baseSize: pngSize(baseCapture.png) }),
          ...(headImage && headCapture.png && { headImage, headSize: pngSize(headCapture.png) }),
        },
      });
      continue;
    }

    const diff = diffPngs(baseCapture.png, headCapture.png, { threshold: cfg.pixelThreshold, ignoreAntialiasing: cfg.ignoreAntialiasing });
    const visualChanged = diff.ratio > cfg.maxDiffPixelRatio || (cfg.maxDiffPixelRatio === 0 && diff.diffPixels > 0);
    if (visualChanged) writeFileSync(join(out, "diff", `${file}.png`), diff.diffPng);

    const aria = cfg.structural.aria
      ? readFileSync(join(baseDir, `${file}.aria.yml`), "utf8") !== readFileSync(join(headDir, `${file}.aria.yml`), "utf8")
      : false;
    const bReq = readLines(join(baseDir, `${file}.requests.json`));
    const hReq = readLines(join(headDir, `${file}.requests.json`));
    const requestsAdded = cfg.structural.requests ? hReq.filter((r) => !bReq.includes(r)) : [];
    const requestsRemoved = cfg.structural.requests ? bReq.filter((r) => !hReq.includes(r)) : [];
    const bErr = readLines(join(baseDir, `${file}.console.json`));
    const newConsoleErrors = cfg.structural.consoleErrors ? readLines(join(headDir, `${file}.console.json`)).filter((e) => !bErr.includes(e)) : [];

    const unverified = !visualChanged && compatibilityWarnings.length > 0;
    const structural = aria || requestsAdded.length > 0 || requestsRemoved.length > 0 || newConsoleErrors.length > 0 || unverified;
    states.push({
      id,
      viewport,
      status: structural ? "structural" : visualChanged ? "visual-only" : "identical",
      visual: {
        diffPixels: diff.diffPixels,
        diffRatio: Number(diff.ratio.toFixed(6)),
        baseImage,
        baseSize: diff.baseSize,
        headImage,
        headSize: diff.headSize,
        ...(visualChanged ? { diffImage: `diff/${file}.png` } : {}),
      },
      ...(structural ? { structural: { ariaChanged: aria, requestsAdded, requestsRemoved, newConsoleErrors, ...(unverified ? { compatibilityUnverified: true } : {}) } } : {}),
    });
  }

  const count = (s: StateResult["status"]): number => states.filter((x) => x.status === s).length;
  const bEdges = new Map(base.graph.edges.map((e) => [edgeKey(e), e]));
  const hEdges = new Map(head.graph.edges.map((e) => [edgeKey(e), e]));
  const bNodes = new Set(base.graph.nodes);
  const hNodes = new Set(head.graph.nodes);

  const report: Report = {
    app: opts.appName,
    base: { name: base.ref ?? base.label, ...(base.commit ? { commit: base.commit } : {}) },
    head: { name: head.ref ?? head.label, ...(head.commit ? { commit: head.commit } : {}) },
    mode: opts.mode,
    generatedAt: new Date().toISOString(),
    ...(compatibilityWarnings.length ? { compatibilityWarnings } : {}),
    summary: {
      identical: count("identical"),
      visualOnly: count("visual-only"),
      structural: count("structural"),
      added: count("added"),
      removed: count("removed"),
      failed: count("failed"),
    },
    states,
    unmockedRequests: [
      ...base.unmocked.map((u) => ({ ref: "base" as const, ...u })),
      ...head.unmocked.map((u) => ({ ref: "head" as const, ...u })),
    ],
    flowGraph: {
      addedStates: [...hNodes].filter((n) => !bNodes.has(n)),
      removedStates: [...bNodes].filter((n) => !hNodes.has(n)),
      addedTransitions: [...hEdges.entries()].filter(([k]) => !bEdges.has(k)).map(([, e]) => e),
      removedTransitions: [...bEdges.entries()].filter(([k]) => !hEdges.has(k)).map(([, e]) => e),
    },
  };

  const problems = validateAgainst("report", report);
  if (problems.length) throw new Error(`internal: generated report is invalid: ${problems.join("; ")}`);

  writeJson(join(out, "report.json"), report);
  writeText(join(out, "report.html"), renderHtml(report, { baseGraph: base.graph, headGraph: head.graph }));
  writeText(join(out, "REPORT.md"), renderMarkdown(report, { headGraph: head.graph }));
  return report;
}

/** Re-renders HTML and Markdown from an existing report.json. */
export function rerender(appDir: string, baseLabel: string, headLabel: string): string {
  const out = reportDir(appDir, baseLabel, headLabel);
  const report = readStructured<Report>(join(out, "report.json"));
  const head = readStructured<RunInfo>(join(runDir(appDir, headLabel), "run.json"));
  const base = readStructured<RunInfo>(join(runDir(appDir, baseLabel), "run.json"));
  writeText(join(out, "report.html"), renderHtml(report, { baseGraph: base.graph, headGraph: head.graph }));
  writeText(join(out, "REPORT.md"), renderMarkdown(report, { headGraph: head.graph }));
  return out;
}

/** Exit-code policy. restyle is a gate; flow-audit only fails when something could not be captured. */
export function failureReasons(report: Report): string[] {
  const s = report.summary;
  const reasons: string[] = [];
  if (s.failed > 0) reasons.push(`${s.failed} state(s) could not be captured`);
  if (report.mode === "restyle") {
    if (s.structural > 0) reasons.push(`${s.structural} state(s) changed structurally or could not be verified as identical`);
    if (s.added > 0) reasons.push(`${s.added} state(s) were added`);
    if (s.removed > 0) reasons.push(`${s.removed} state(s) were removed`);
    const unmocked = (report.unmockedRequests ?? []).filter((u) => u.ref === "head").length;
    if (unmocked > 0) reasons.push(`${unmocked} request(s) in head had no mock`);
  }
  return reasons;
}

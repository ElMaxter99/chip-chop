import type { ComparisonReport } from "../contracts/index.js";

export type GateMode = "restyle" | "flow-audit";

/**
 * Why a CI job should fail, empty = pass. Same policy as the legacy `failureReasons`: restyle
 * accepts only visual changes; flow-audit accepts any change that could be verified.
 */
export function gateReasons(report: ComparisonReport, mode: GateMode): string[] {
  const { summary: s, transitions: t } = report;
  const reasons: string[] = [];
  const add = (count: number, text: string): void => { if (count) reasons.push(`${count} ${text}`); };
  if (!report.comparable) reasons.push("las capturas no son comparables");
  if (report.status !== "complete") reasons.push("al menos una captura está incompleta");
  add(s.blocked, "estado(s) bloqueados");
  add(s.notObserved, "estado(s) sin observar");
  add(s.incomparable, "captura(s) sin comparar");
  add(report.diagnostics.filter((d) => d.code === "transition-not-observed").length, "transición(es) sin comprobar");
  if (report.diagnostics.some((d) => d.code === "flows-not-compared")) reasons.push("escenarios no equivalentes para comparar flujos");
  if (mode === "restyle") {
    add(s.behavioral, "captura(s) con cambios de comportamiento");
    add(s.structural, "captura(s) con cambios de estructura");
    add(s.added, "estado(s) nuevos");
    add(s.removed, "estado(s) retirados");
    add(t.added.length + t.removed.length + t.changed.length, "transición(es) con cambios");
  }
  return reasons;
}

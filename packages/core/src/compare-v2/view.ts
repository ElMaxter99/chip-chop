import { join } from "node:path";
import { locatorKey, transitionId } from "../contracts/index.js";
import type { ComparisonReport, ObservedTransition, RevisionSnapshot, StateDiff, StateId, StatePair } from "../contracts/index.js";
import { toMermaid } from "../graph.js";
import { writeDurable } from "../snapshots/fs.js";
import { loadText, type Reader } from "./evidence.js";

/** The snapshots behind a report. Without them the renderer only has ids to show. */
export interface ReportSources {
  base: RevisionSnapshot;
  head: RevisionSnapshot;
  readArtifact: Reader;
}

type SideName = "base" | "head";
const MAX_LINES = 40;

export interface PairView {
  pair: StatePair;
  diff?: StateDiff;
  name: string;
  images: { side: SideName; path: string }[];
  ariaLines: string[];
  /** Files of the snapshots that support this card. */
  evidence: string[];
}

/** Names, images and line diffs of a report, shared by the HTML and Markdown formats. */
export class ReportView {
  private readonly transitions: Map<string, ObservedTransition>;

  constructor(readonly report: ComparisonReport, private readonly sources?: ReportSources) {
    if (sources && (sources.base.key.commit !== report.base.commit || sources.head.key.commit !== report.head.commit)) {
      throw new Error("the snapshots do not belong to this report");
    }
    this.transitions = new Map([...(sources?.base.transitions ?? []), ...(sources?.head.transitions ?? [])].map((t) => [t.id, t]));
  }

  ref(side: SideName): string {
    const commit = this.report[side].commit.slice(0, 7);
    const ref = this.sources?.[side].revision.ref;
    return ref ? `${ref} (${commit})` : commit;
  }

  coverage(side: SideName): RevisionSnapshot["coverage"] | undefined {
    return this.sources?.[side].coverage;
  }

  stateName(id: StateId): string {
    for (const side of ["head", "base"] as const) {
      const state = this.sources?.[side].states.find((s) => s.id === id);
      if (!state) continue;
      const parent = !state.route && state.parentId ? this.sources![side].states.find((s) => s.id === state.parentId) : undefined;
      const place = state.route ?? parent?.route;
      return [place, state.variant === "default" ? undefined : state.variant].filter(Boolean).join(" · ") || `${state.kind} ${id}`;
    }
    return id;
  }

  transitionName(id: string): string {
    const t = this.transitions.get(id);
    if (!t) return id;
    const action = t.action.kind === "goto" ? `goto ${t.action.value ?? ""}` : `${t.action.kind} ${locatorKey(t.action.locator)}`;
    return `${this.stateName(t.from)} → ${t.to ? this.stateName(t.to) : t.outcome.kind} (${action.trim()})`;
  }

  changedTransitionName(id: string): string {
    const head = this.sources?.head.transitions.find((t) => t.id === id);
    if (!head) return this.transitionName(id);
    const baseFrom = this.report.renamed.find((r) => r.status === "confirmed" && r.headId === head.from)?.baseId ?? head.from;
    const baseId = transitionId(baseFrom, head.action);
    const base = this.sources?.base.transitions.find((t) => t.id === baseId);
    if (!base) return this.transitionName(id);
    const result = (t: ObservedTransition, side: SideName): string => {
      if (!t.to) return t.outcome.kind;
      const state = this.sources?.[side].states.find((s) => s.id === t.to);
      if (!state?.route || !state.routeParams) return this.stateName(t.to);
      // A state may first have been captured with a different example id than the transition used.
      const params = Object.entries(state.routeParams);
      const route = state.route.split("/").map(segment => {
        const param = params.find(([, value]) => segment === value || segment === encodeURIComponent(value));
        return param ? `:${param[0]}` : segment;
      }).join("/");
      return state.variant === "default" ? route : `${route} · ${state.variant}`;
    };
    return `${this.stateName(head.from)} · ${head.action.kind} ${locatorKey(head.action.locator)} · ${this.ref("base")} → ${result(base, "base")} · ${this.ref("head")} → ${result(head, "head")}`;
  }

  mermaid(): string {
    if (!this.sources) return "";
    const label = (id: StateId): string => `${this.stateName(id).replace(/[`\s]+/g, " ")} [${id.slice(3, 9)}]`;
    const edges = (ts: ObservedTransition[]) => ts.flatMap((t) => (t.to ? [{ from: label(t.from), to: label(t.to), via: t.action.kind }] : []));
    const { base, head } = this.sources;
    const { added, removed } = this.report.transitions;
    return toMermaid({ nodes: head.states.map((s) => label(s.id)), edges: edges(head.transitions.filter((t) => t.origin !== "static")) }, {
      added: this.report.added.map(label), removed: this.report.removed.map(label),
      addedEdges: edges(head.transitions.filter((t) => added.includes(t.id))),
      removedEdges: edges(base.transitions.filter((t) => removed.includes(t.id))),
    });
  }

  /** Copies the images it needs into `outDir`, so the report folder can be moved or uploaded alone. */
  async pairs(outDir?: string): Promise<PairView[]> {
    const views: PairView[] = [];
    for (const pair of this.report.pairs) {
      const diff = this.report.diffs.find((d) => d.baseId === pair.baseId && d.headId === pair.headId && d.viewport === pair.viewport);
      const captures = { base: this.capture("base", pair.baseId, pair.viewport), head: this.capture("head", pair.headId, pair.viewport) };
      views.push({
        pair, ...(diff ? { diff } : {}),
        name: this.stateName(pair.headId),
        images: outDir ? [...await this.image("base", pair.baseId, pair.viewport, outDir), ...await this.image("head", pair.headId, pair.viewport, outDir)] : [],
        ariaLines: diff?.structure?.ariaChanged ? await this.ariaLines(captures.base?.aria, captures.head?.aria) : [],
        evidence: (["base", "head"] as const).flatMap((side) => {
          const { viewport: _, ...files } = captures[side] ?? { viewport: "" };
          return Object.values(files).map((file) => `${side}: ${file}`);
        }),
      });
    }
    return views;
  }

  /** One image per viewport of a state that exists on one side only. */
  async stateImages(side: SideName, id: StateId, outDir: string): Promise<PairView["images"]> {
    const captures = this.sources?.[side].states.find((s) => s.id === id)?.captures ?? [];
    return (await Promise.all(captures.map((c) => this.image(side, id, c.viewport, outDir)))).flat();
  }

  private capture(side: SideName, id: StateId, viewport: string) {
    return this.sources?.[side].states.find((s) => s.id === id)?.captures.find((c) => c.viewport === viewport);
  }

  private async image(side: SideName, id: StateId, viewport: string, outDir: string): Promise<PairView["images"]> {
    const png = this.capture(side, id, viewport)?.png;
    if (!png) return [];
    try {
      const data = await this.sources!.readArtifact(this.sources![side], png);
      if (!data.byteLength) return [];
      const path = `images/${side}/${id}.${viewport.replace(/[^A-Za-z0-9-]+/g, "_")}.png`;
      await writeDurable(join(outDir, path), data);
      return [{ side, path }];
    } catch {
      return []; // The report already says that the capture is missing.
    }
  }

  private async ariaLines(base?: string, head?: string): Promise<string[]> {
    if (!this.sources) return [];
    const { readArtifact, base: b, head: h } = this.sources;
    const [before, after] = await Promise.all([loadText(readArtifact, b, base), loadText(readArtifact, h, head)]);
    if (before.status !== "ok" || after.status !== "ok") return [];
    const [old, next] = [before.value.split("\n"), after.value.split("\n")];
    const lines = [...old.filter((l) => !next.includes(l)).map((l) => `- ${l}`), ...next.filter((l) => !old.includes(l)).map((l) => `+ ${l}`)];
    return lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `… y ${lines.length - MAX_LINES} líneas más`] : lines;
  }
}

export const CLASS_LABEL: Record<StatePair["classification"], string> = {
  behavioral: "Cambio de comportamiento",
  structural: "Cambio de estructura",
  "visual-only": "Solo cambio visual",
  incomparable: "Sin comparar",
  identical: "Sin cambios",
};
export const CLASS_ORDER = Object.keys(CLASS_LABEL) as StatePair["classification"][];

/** What changed in a pair, one sentence per fact. */
export function facts(diff: StateDiff | undefined): string[] {
  if (!diff) return [];
  const out: string[] = [];
  if (diff.visual) out.push(`${diff.visual.diffPixels} píxeles distintos (${(diff.visual.diffRatio * 100).toFixed(2)} %)`);
  if (diff.structure?.ariaChanged) out.push("Cambió el árbol de accesibilidad");
  if (diff.structure?.domChanged) out.push("Cambió el DOM");
  for (const r of diff.services?.requestsAdded ?? []) out.push(`Petición nueva: ${r}`);
  for (const r of diff.services?.requestsRemoved ?? []) out.push(`Petición retirada: ${r}`);
  for (const e of diff.behavior?.consoleErrorsAdded ?? []) out.push(`Error de consola nuevo: ${e}`);
  return out;
}

import { join } from "node:path";
import type { ComparisonReport, ReportFormat, ReportRenderer } from "../contracts/index.js";
import { writeDurable } from "../snapshots/fs.js";
import { CLASS_LABEL, CLASS_ORDER, ReportView, facts, type PairView, type ReportSources } from "./view.js";

const FILES: Record<ReportFormat, string> = { json: "report.json", html: "report.html", markdown: "REPORT.md" };

/** Writes a comparison as JSON (the contract), HTML (with captures) or Markdown (for a PR). */
export class ComparisonRenderer implements ReportRenderer {
  readonly formats: ReportFormat[] = ["json", "html", "markdown"];

  constructor(private readonly sources?: ReportSources) {}

  async render(report: ComparisonReport, format: ReportFormat, outDir: string): Promise<string> {
    const path = join(outDir, FILES[format]);
    if (format === "json") await writeDurable(path, `${JSON.stringify(report, null, 2)}\n`);
    else {
      const view = new ReportView(report, this.sources);
      await writeDurable(path, format === "html" ? await html(view, outDir) : await markdown(view));
    }
    return path;
  }
}

/** Sections that both formats list the same way: title and one line per entry. */
function sections(view: ReportView): { title: string; items: string[] }[] {
  const { report: r } = view;
  const side = (s: "base" | "head"): string => view.ref(s);
  const coverage = (["base", "head"] as const).flatMap((key) => {
    const c = view.coverage(key);
    if (!c) return [];
    const t = c.transitions;
    return [`${side(key)} · Rutas verificadas ${c.routes.verified}/${c.routes.total} · Vistas verificadas ${c.states.verified}/${c.states.total} · Transiciones verificadas ${t.replayed}/${t.total}, estáticas ${t.staticOnly}, bloqueadas ${t.blocked}, fallidas ${t.failed}`];
  });
  return [
    { title: "Cobertura por revisión", items: coverage },
    { title: "Por qué no se compara", items: r.nonComparable.map((n) => `${n.detail}${n.states?.length ? ` Afecta a: ${[...new Set(n.states.map((s) => view.stateName(s)))].join(", ")}.` : ""}`) },
    { title: "Transiciones nuevas", items: r.transitions.added.map((t) => view.transitionName(t)) },
    { title: "Transiciones retiradas", items: r.transitions.removed.map((t) => view.transitionName(t)) },
    { title: "Transiciones con otro resultado", items: r.transitions.changed.map((t) => view.changedTransitionName(t)) },
    { title: "Renombrados", items: r.renamed.map((n) => `${view.stateName(n.baseId)} (${n.baseId}) → ${view.stateName(n.headId)} (${n.headId})${n.status === "candidate" ? `: posible, sin confirmar (${Math.round((n.score ?? 0) * 100)} %). Añade el alias en .chipchop/aliases.yaml si es la misma pantalla.` : ""}`) },
    { title: "Bloqueados", items: r.blocked.map((b) => `${view.stateName(b.stateId)} en ${side(b.side)}${b.unknownIds.length ? `: ${b.unknownIds.join(", ")}` : ""}`) },
    { title: "Sin observar", items: r.notObserved.map((n) => `${view.stateName(n.stateId)} en ${side(n.side)}: ${n.reason}`) },
    { title: "Transiciones sin comprobar", items: r.diagnostics.filter((d) => d.code === "transition-not-observed").map((d) => d.message) },
    { title: "Avisos", items: r.diagnostics.filter((d) => d.code !== "transition-not-observed").map((d) => d.message) },
  ].filter((s) => s.items.length);
}

const totals = ({ summary: s }: ComparisonReport): [string, number][] => [
  ["Comportamiento", s.behavioral], ["Estructura", s.structural], ["Solo visual", s.visualOnly], ["Capturas idénticas", s.identical],
  ["Nuevos", s.added], ["Retirados", s.removed], ["Renombrados", s.renamed], ["Sin observar", s.notObserved], ["Bloqueados", s.blocked], ["Sin comparar", s.incomparable],
];

const verdict = (r: ComparisonReport): string[] => [
  ...(r.diagnostics.some((d) => ["transition-not-observed", "flows-not-compared"].includes(d.code))
    ? ["Comportamiento sin comprobar en parte de los flujos. Las capturas idénticas solo describen las vistas comparadas."] : []),
  ...(r.comparable ? [] : ["Las capturas no son comparables: no se comparan píxeles."]),
  ...(r.status === "partial" ? ["Informe parcial: al menos una captura está incompleta. Lo que falta no cuenta como retirado."] : []),
];

const byImportance = (views: PairView[]): PairView[] => [...views].sort((a, b) =>
  CLASS_ORDER.indexOf(a.pair.classification) - CLASS_ORDER.indexOf(b.pair.classification)
  || (b.diff?.visual?.diffRatio ?? 0) - (a.diff?.visual?.diffRatio ?? 0));

// ---------- HTML ----------

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const STYLE = `:root{color-scheme:light dark;--bg:#f7f7f8;--fg:#1b1b1f;--mut:#5f5f6b;--card:#fff;--bd:#e3e3e8}
@media(prefers-color-scheme:dark){:root{--bg:#141417;--fg:#ececf1;--mut:#a3a3af;--card:#1c1c21;--bd:#2c2c33}}
*{box-sizing:border-box}body{margin:0 auto;max-width:1200px;padding:16px 20px;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
h1{font-size:20px;margin:0}h2{font-size:16px;margin:24px 0 8px}h3{font-size:14px;margin:0 0 8px}small,.mut{color:var(--mut);font-weight:400}
li,h3,small{overflow-wrap:anywhere}.warn{border-left:4px solid #d97706;padding:8px 12px;background:var(--card)}
.totals{display:flex;flex-wrap:wrap;gap:8px;padding:0;list-style:none}.totals li,.card{background:var(--card);border:1px solid var(--bd);border-radius:8px;padding:6px 10px}
.card{padding:12px 14px;margin:10px 0}.badge{font-size:12px;font-weight:600;padding:2px 8px;border-radius:99px;background:#e5e7eb;color:#1f2937}
.behavioral{background:#fee2e2;color:#991b1b}.structural{background:#fef3c7;color:#92400e}.visual-only{background:#e0e7ff;color:#3730a3}.identical{background:#dcfce7;color:#166534}
.views{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,270px),1fr));gap:16px;margin-top:12px}figure{margin:0}
img{width:100%;height:auto;border:1px solid var(--bd);display:block}pre{overflow:auto;border:1px solid var(--bd);padding:10px;border-radius:8px}details{margin-top:12px}`;

const list = (items: string[]): string => `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`;

const figure = (label: string, path: string): string =>
  `<figure><figcaption>${esc(label)}</figcaption><a href="${esc(path)}"><img loading="lazy" src="${esc(path)}" alt="${esc(label)}"></a></figure>`;

function card(v: PairView, view: ReportView): string {
  const c = v.pair.classification;
  const changes = facts(v.diff);
  const diffImage = v.diff?.visual?.diffImage;
  return `<section class="card">
<h3>${esc(v.name)} <small>[${esc(v.pair.viewport)}]</small> <span class="badge ${c}">${CLASS_LABEL[c]}</span></h3>
${changes.length ? list(changes) : ""}
${v.images.length || diffImage ? `<div class="views">${v.images.map((i) => figure(view.ref(i.side), i.path)).join("")}${diffImage ? figure("Diferencias", diffImage) : ""}</div>` : ""}
${v.ariaLines.length ? `<details><summary>Cambios en el árbol de accesibilidad</summary><pre>${esc(v.ariaLines.join("\n"))}</pre></details>` : ""}
${v.evidence.length ? `<details><summary>Evidencias</summary>${list(v.evidence)}</details>` : ""}
</section>`;
}

async function html(view: ReportView, outDir: string): Promise<string> {
  const { report: r } = view;
  const single = async (title: string, side: "base" | "head", ids: string[]): Promise<string> => {
    if (!ids.length) return "";
    const cards = await Promise.all(ids.map(async (id) => `<section class="card"><h3>${esc(view.stateName(id))} <small>${esc(id)}</small></h3><div class="views">${(await view.stateImages(side, id, outDir)).map((i) => figure(view.ref(side), i.path)).join("")}</div></section>`));
    return `<h2>${title}</h2>\n${cards.join("\n")}`;
  };
  const pairs = byImportance(await view.pairs(outDir));
  const same = pairs.filter((p) => p.pair.classification === "identical");
  const rest = pairs.filter((p) => p.pair.classification !== "identical");
  const mermaid = view.mermaid();
  const title = `${view.ref("base")} → ${view.ref("head")}`;
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head><body>
<header><h1>${esc(title)}</h1><p class="mut">${esc(r.id)} · ${esc(r.generatedAt)}</p>
${verdict(r).map((v) => `<p class="warn">${esc(v)}</p>`).join("")}
<ul class="totals">${totals(r).map(([label, n]) => `<li>${label}: <strong>${n}</strong></li>`).join("")}</ul></header>
<main>
${rest.length ? `<h2>Pantallas con cambios o sin comparar</h2>\n${rest.map((p) => card(p, view)).join("\n")}` : ""}
${await single("Pantallas nuevas", "head", r.added)}
${await single("Pantallas retiradas", "base", r.removed)}
${sections(view).map((s) => `<h2>${esc(s.title)}</h2>${list(s.items)}`).join("\n")}
${same.length ? `<details><summary>Sin cambios (${same.length})</summary>${same.map((p) => card(p, view)).join("\n")}</details>` : ""}
${mermaid ? `<details><summary>Diagrama de flujos (Mermaid)</summary><pre>${esc(mermaid)}</pre></details>` : ""}
</main></body></html>
`;
}

// ---------- Markdown ----------

/** Text from the app never becomes Markdown, HTML or a mention. */
const md = (s: string): string =>
  s.replace(/\s+/g, " ").replace(/[\\`*_{}[\]<>|#~]/g, "\\$&").replace(/@/g, "@\u200b");

async function markdown(view: ReportView): Promise<string> {
  const { report: r } = view;
  const pairs = byImportance(await view.pairs()).filter((p) => p.pair.classification !== "identical");
  const names = (title: string, ids: string[]) => ({ title, items: ids.map((id) => `${view.stateName(id)} (${id})`) });
  const lists = [names("Pantallas nuevas", r.added), names("Pantallas retiradas", r.removed), ...sections(view)].filter((s) => s.items.length);
  const mermaid = view.mermaid();
  const columns = totals(r);
  return [
    `# ${md(view.ref("base"))} → ${md(view.ref("head"))}`,
    ...verdict(r).map((v) => `> ${v}`),
    `| ${columns.map(([label]) => label).join(" | ")} |\n|${columns.map(() => "---").join("|")}|\n| ${columns.map(([, n]) => n).join(" | ")} |`,
    ...(pairs.length ? [`## Pantallas con cambios o sin comparar\n\n| Pantalla | Ventana | Resultado | Cambios |\n|---|---|---|---|\n${pairs.map((p) => `| ${md(p.name)} | ${md(p.pair.viewport)} | ${CLASS_LABEL[p.pair.classification]} | ${facts(p.diff).map(md).join("<br>")} |`).join("\n")}`] : []),
    ...lists.map((s) => `## ${s.title}\n\n${s.items.map((i) => `- ${md(i)}`).join("\n")}`),
    ...(mermaid ? [`## Diagrama de flujos\n\n\`\`\`mermaid\n${mermaid}\`\`\``] : []),
  ].join("\n\n") + "\n";
}

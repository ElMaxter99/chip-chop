import { toMermaid } from "./graph.js";
import type { GraphEdge, Report, StateResult } from "./types.js";

type Graph = { nodes: string[]; edges: GraphEdge[] };

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const LABEL: Record<StateResult["status"], string> = {
  identical: "Identical",
  "visual-only": "Visual only",
  structural: "Structural",
  added: "Added",
  removed: "Removed",
  failed: "Failed",
};

function mermaidFor(report: Report, graph: Graph | undefined): string {
  if (!graph) return "";
  const fg = report.flowGraph ?? {};
  return toMermaid(graph, {
    added: fg.addedStates ?? [],
    removed: fg.removedStates ?? [],
    addedEdges: fg.addedTransitions ?? [],
    removedEdges: fg.removedTransitions ?? [],
  });
}

const REPORT_LABEL: Record<StateResult["status"], string> = {
  identical: "Sin cambios",
  "visual-only": "Cambio visual",
  structural: "Cambio en la interfaz o su comportamiento",
  added: "Pantalla nueva",
  removed: "Pantalla retirada",
  failed: "Captura incompleta",
};

function figure(label: string, image?: string, size?: { width: number; height: number }): string {
  const dimensions = size ? ` · ${size.width} × ${size.height} px` : "";
  return `<figure><figcaption>${esc(label)}${dimensions}</figcaption>${image
    ? `<a href="${esc(image)}" target="_blank" rel="noopener"><img class="evidence" loading="lazy" src="${esc(image)}" alt="${esc(label)}"${size ? ` width="${size.width}" height="${size.height}"` : ""}></a><p class="missing" hidden>No se pudo cargar el archivo de la captura.</p>`
    : '<p class="missing">Sin captura disponible</p>'}</figure>`;
}

function card(s: StateResult, report: Report): string {
  const v = s.visual ?? {};
  const pct = v.diffRatio !== undefined ? `${(v.diffRatio * 100).toFixed(2)} % de píxeles distintos` : "";
  const items: string[] = [];
  let label = REPORT_LABEL[s.status];
  if (s.structural) {
    const st = s.structural;
    if (st.ariaChanged) items.push("Cambió el árbol de accesibilidad.");
    for (const r of st.requestsAdded ?? []) items.push(`Solicitud nueva <code>${esc(r)}</code>`);
    for (const r of st.requestsRemoved ?? []) items.push(`Solicitud retirada <code>${esc(r)}</code>`);
    for (const e of st.newConsoleErrors ?? []) items.push(`Error nuevo de consola <code>${esc(e)}</code>`);
    if (st.compatibilityUnverified) {
      if (!items.length) label = "Comparación sin verificar";
      items.push("Las condiciones de captura cambiaron entre ramas.");
    }
  }
  return `<section class="card" data-status="${s.status}">
<h3>${esc(s.id)} <small>[${esc(s.viewport)}]</small></h3>
<p class="state-result"><span class="badge ${s.status}">${label}</span>${pct ? ` <small>${pct}</small>` : ""}</p>
${s.error ? `<p class="err">${esc(s.error)}</p>` : ""}
<div class="views">
${figure(`Base · ${report.base.name}`, v.baseImage, v.baseSize)}
${figure(`Comparada · ${report.head.name}`, v.headImage, v.headSize)}
</div>
${v.diffImage ? `<details><summary>Ver mapa de cambios</summary>${figure("Diferencias resaltadas", v.diffImage)}</details>` : ""}
${v.baseImage && v.headImage && s.status !== "identical" ? `<details><summary>Superponer capturas</summary><div class="slider" style="--pos:50%">
  <img loading="lazy" src="${esc(v.headImage)}" alt=""><img class="top" loading="lazy" src="${esc(v.baseImage)}" alt="">
  <input type="range" min="0" max="100" value="50" aria-label="Deslizar entre las dos capturas">
</div></details>` : ""}
${items.length ? `<details><summary>Ver cambios de comportamiento</summary><ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul></details>` : ""}
</section>`;
}

export function renderHtml(report: Report, graphs: { baseGraph?: Graph; headGraph?: Graph }): string {
  const s = report.summary;
  const pairs = report.states.filter(({ visual }) => visual?.baseImage && visual.headImage).length;
  const counts: [StateResult["status"] | "all", string, number][] = [
    ["all", "Todas", report.states.length],
    ["visual-only", "Solo cambios visuales", s.visualOnly],
    ["structural", "Estructura y verificación", s.structural],
    ["identical", "Sin cambios", s.identical],
    ["added", "Nuevas", s.added],
    ["removed", "Retiradas", s.removed],
    ["failed", "Incompletas", s.failed],
  ];
  const order: StateResult["status"][] = ["visual-only", "structural", "added", "removed", "identical", "failed"];
  const states = [...report.states].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status)
    || (b.visual?.diffRatio ?? 0) - (a.visual?.diffRatio ?? 0));
  const fg = report.flowGraph ?? {};
  const unmocked = report.unmockedRequests ?? [];
  const mermaid = mermaidFor(report, graphs.headGraph);
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(report.app)}: ${esc(report.base.name)} vs ${esc(report.head.name)}</title>
<style>
:root{--bg:#f7f7f8;--fg:#1b1b1f;--mut:#6b6b76;--card:#fff;--bd:#e3e3e8}
@media(prefers-color-scheme:dark){:root{--bg:#141417;--fg:#ececf1;--mut:#9a9aa6;--card:#1c1c21;--bd:#2c2c33}}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header,main{max-width:1200px;margin:0 auto;padding:16px 20px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 8px}h3{font-size:14px;margin:0 0 8px}
.mut,small{color:var(--mut);font-weight:400}code{font:12px ui-monospace,monospace;background:var(--bg);padding:1px 4px;border-radius:4px}
.filters{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}.filters button{border:1px solid var(--bd);background:var(--card);color:var(--fg);padding:6px 10px;border-radius:8px;cursor:pointer}
.filters button.on{outline:2px solid #3b82f6}
.card{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:12px 14px;margin:10px 0}
.badge{font-size:11px;padding:2px 8px;border-radius:99px;margin-left:6px;font-weight:600}
.identical{background:#dcfce7;color:#166534}.visual-only{background:#e0e7ff;color:#3730a3}.structural{background:#fef3c7;color:#92400e}
.added{background:#d1fae5;color:#065f46}.removed{background:#fee2e2;color:#991b1b}.failed{background:#fecaca;color:#7f1d1d}
.views{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,270px),1fr));gap:16px}
figure{margin:0;min-width:0}figcaption{font-weight:600;margin-bottom:6px;overflow-wrap:anywhere}
img{max-width:100%;height:auto;border:1px solid var(--bd);display:block}
.evidence{width:100%;background:var(--bg)}.state-result{margin:0 0 12px}.badge{margin-left:0}
.missing{color:var(--mut);padding:14px;border:1px dashed var(--bd);border-radius:8px;margin:0}
details{margin-top:12px}summary{cursor:pointer}.err{white-space:pre-line;overflow-wrap:anywhere}
.overview{margin:12px 0}.overview a{color:inherit}
.slider{position:relative;margin-top:12px;max-width:100%}.slider .top{position:absolute;inset:0;clip-path:inset(0 calc(100% - var(--pos)) 0 0);border:0}
.slider input{width:100%;margin-top:6px}.err{color:#b91c1c}pre{background:var(--card);border:1px solid var(--bd);padding:10px;border-radius:8px;overflow:auto}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid var(--bd);padding:4px 8px;text-align:left}
</style></head><body>
<header>
<h1>${esc(report.app)}</h1>
<div class="mut">${esc(report.base.name)}${report.base.commit ? ` (${esc(report.base.commit)})` : ""} → ${esc(report.head.name)}${report.head.commit ? ` (${esc(report.head.commit)})` : ""} · ${esc(report.generatedAt)}</div>
<p class="overview"><strong>${pairs === 1 ? "1 par de capturas comparable" : `${pairs} pares de capturas comparables`}</strong>${s.failed ? ` · <a href="#capturas" data-show-failed>${s.failed === 1 ? "1 comparación incompleta" : `${s.failed} comparaciones incompletas`}</a>` : ""}</p>
<div class="filters" aria-label="Filtrar pantallas">${counts.filter(([key, , count]) => key === "all" || count > 0).map(([key, label, count]) => `<button data-f="${key}" aria-pressed="${key === "all"}" class="${key === "all" ? "on" : ""}">${label} (${count})</button>`).join("")}</div>
</header>
<main>
<h2 id="capturas">Capturas por pantalla</h2>
${states.map((state) => card(state, report)).join("\n")}
${report.compatibilityWarnings?.length ? `<h2>Avisos de compatibilidad</h2><ul>${report.compatibilityWarnings.map((warning) => `<li>${esc(warning)}</li>`).join("")}</ul>` : ""}
${(fg.addedStates?.length || fg.removedStates?.length || fg.addedTransitions?.length || fg.removedTransitions?.length) ? `<h2>Cambios en los flujos</h2><ul>
${(fg.addedStates ?? []).map((n) => `<li>Pantalla nueva <code>${esc(n)}</code></li>`).join("")}
${(fg.removedStates ?? []).map((n) => `<li>Pantalla retirada <code>${esc(n)}</code></li>`).join("")}
${(fg.addedTransitions ?? []).map((e) => `<li>Transición nueva <code>${esc(e.from)}</code> → <code>${esc(e.to)}</code>${e.via ? ` <span class="mut">(${esc(e.via)})</span>` : ""}</li>`).join("")}
${(fg.removedTransitions ?? []).map((e) => `<li>Transición retirada <code>${esc(e.from)}</code> → <code>${esc(e.to)}</code></li>`).join("")}
</ul>` : ""}
${unmocked.length ? `<details><summary>Solicitudes sin mock (${unmocked.length})</summary><table><tr><th>Rama</th><th>Pantalla</th><th>Solicitud</th></tr>${unmocked.map((u) => `<tr><td>${esc(u.ref === "base" ? report.base.name : report.head.name)}</td><td>${esc(u.state)}</td><td><code>${esc(u.method)} ${esc(u.url)}</code></td></tr>`).join("")}</table></details>` : ""}
${mermaid ? `<details><summary>Diagrama de flujos · Mermaid</summary><pre>${esc(mermaid)}</pre></details>` : ""}
</main>
<script>
const buttons = [...document.querySelectorAll('.filters button')];
function filter(status) {
  buttons.forEach(button => {
    const active = button.dataset.f === status;
    button.classList.toggle('on', active);
    button.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('.card').forEach(card => { card.hidden = status !== 'all' && card.dataset.status !== status; });
}
buttons.forEach(button => button.addEventListener('click', () => filter(button.dataset.f)));
document.querySelector('[data-show-failed]')?.addEventListener('click', () => filter('failed'));
document.querySelectorAll('.slider input').forEach(input => input.addEventListener('input', () => input.parentElement.style.setProperty('--pos', input.value + '%')));
document.querySelectorAll('.evidence').forEach(img => {
  const unavailable = () => {
    img.parentElement.nextElementSibling.hidden = false;
    img.parentElement.hidden = true;
  };
  img.addEventListener('error', unavailable);
  if (img.complete && !img.naturalWidth) unavailable();
});
</script>
</body></html>`;
}

export function renderMarkdown(report: Report, graphs: { headGraph?: Graph }): string {
  const s = report.summary;
  const rows = report.states
    .map((x) => {
      const v = x.visual?.diffRatio !== undefined ? `${(x.visual.diffRatio * 100).toFixed(2)}%` : "";
      return `| ${x.id} | ${x.viewport} | ${LABEL[x.status]} | ${v} |`;
    })
    .join("\n");
  const fg = report.flowGraph ?? {};
  const list = (title: string, items: string[]): string => (items.length ? `\n### ${title}\n${items.map((i) => `- ${i}`).join("\n")}\n` : "");
  const details = report.states
    .filter((x) => x.structural || x.error)
    .map((x) => {
      const st = x.structural;
      const bits: string[] = [];
      if (x.error) bits.push(x.error);
      if (st?.ariaChanged) bits.push("accessibility tree changed");
      for (const r of st?.requestsAdded ?? []) bits.push(`new request \`${r}\``);
      for (const r of st?.requestsRemoved ?? []) bits.push(`request gone \`${r}\``);
      for (const e of st?.newConsoleErrors ?? []) bits.push(`new console error \`${e}\``);
      return `- **${x.id}** [${x.viewport}]: ${bits.join("; ")}`;
    });
  const mermaid = mermaidFor(report, graphs.headGraph);
  return `# ${report.app}: ${report.base.name} → ${report.head.name}

Mode: **${report.mode}** · ${report.generatedAt}

${list("Compatibility warnings", report.compatibilityWarnings ?? [])}

| Identical | Visual only | Structural | Added | Removed | Failed |
|---|---|---|---|---|---|
| ${s.identical} | ${s.visualOnly} | ${s.structural} | ${s.added} | ${s.removed} | ${s.failed} |

## States

| State | Viewport | Status | Changed pixels |
|---|---|---|---|
${rows}
${list("Details", details)}${list("New states", (fg.addedStates ?? []).map((n) => `\`${n}\``))}${list("Removed states", (fg.removedStates ?? []).map((n) => `\`${n}\``))}${list("New transitions", (fg.addedTransitions ?? []).map((e) => `\`${e.from}\` → \`${e.to}\`${e.via ? ` (${e.via})` : ""}`))}${list("Requests without a mock", (report.unmockedRequests ?? []).map((u) => `${u.ref}: \`${u.method} ${u.url}\` in ${u.state}`))}
${mermaid ? `\n## Flow graph (head)\n\n\`\`\`mermaid\n${mermaid}\`\`\`\n` : ""}`;
}

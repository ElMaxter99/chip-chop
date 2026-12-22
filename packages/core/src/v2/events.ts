import type { Coverage, PhaseName, PipelineEvent, RuntimeSessionInfo } from "../contracts/index.js";

const PHASE: Record<PhaseName, string> = {
  "resolve-ref": "Localizar el commit", checkout: "Preparar una copia aparte", install: "Instalar dependencias", build: "Compilar", boot: "Arrancar la aplicación",
  analyze: "Analizar el código", mocks: "Preparar los datos simulados", explore: "Explorar la aplicación", capture: "Capturar", snapshot: "Guardar las capturas",
  compare: "Comparar", report: "Escribir el informe", "ai-resolve": "Preguntar a la IA", "legacy-ai": "Preparar el catálogo con IA",
};
const PHASE_STATUS = { started: "…", finished: ": listo", failed: ": ha fallado", skipped: ": no hace falta" };
export const STATUS_LABEL: Record<string, string> = {
  "in-code": "Solo en el código", discovered: "Sin comprobar", verified: "Verificada", blocked: "Bloqueada", unreachable: "No alcanzada", unsupported: "No compatible",
};
const SNAPSHOT_STATUS = { complete: "completas", partial: "parciales", cancelled: "canceladas", failed: "fallidas" };

/** One line of progress for the terminal and for the log of the local app. */
export function describeEvent(event: PipelineEvent): string {
  switch (event.type) {
    case "phase": return `${PHASE[event.phase]}${event.reused && event.status === "finished" ? ": se reutiliza lo anterior" : PHASE_STATUS[event.status]}`;
    case "log": return `${event.level === "info" ? "" : event.level === "warning" ? "Aviso: " : "Error: "}${event.message}`;
    case "state": return `Vista ${event.stateId}: ${STATUS_LABEL[event.status]!.toLowerCase()}`;
    case "unknown": return `Falta por resolver: ${event.unknown.summary}`;
    case "progress": return `${event.label} (${event.done}${event.total === undefined ? "" : ` de ${event.total}`})`;
    case "snapshot": return `Capturas ${SNAPSHOT_STATUS[event.status]}`;
  }
}

/**
 * What the runtime demonstrably did, install apart from build and serve (ADR 0001, D7). It never says that the
 * code is harmless, and anything that is not known counts as not isolated.
 */
export function describeIsolation(isolation: RuntimeSessionInfo["isolation"] | "unknown"): { isolated: boolean; title: string; detail: string } {
  if (isolation === "isolated") {
    return { isolated: true, title: "Ejecución aislada", detail: "Tu carpeta y su .git estaban protegidos contra escritura. La instalación pudo usar la red; la compilación y el servidor, no. No es una protección contra código malicioso." };
  }
  if (isolation === "not-needed") return { isolated: true, title: "Sin comandos del proyecto", detail: "Solo se sirven los archivos de esta revisión." };
  return { isolated: false, title: "Ejecución sin aislar", detail: "Los comandos se ejecutaron con tu usuario: pudieron usar la red y escribir en tu carpeta." };
}

export function describeCoverage({ routes, states, transitions, requests }: Coverage): string {
  return [
    `rutas ${routes.verified} de ${routes.total} verificadas${routes.blocked ? `, ${routes.blocked} bloqueadas` : ""}`,
    `vistas ${states.verified} de ${states.total} verificadas${states.blocked ? `, ${states.blocked} bloqueadas` : ""}`,
    `acciones ${transitions.replayed} de ${transitions.total} comprobadas`,
    ...(requests.blocked ? [`${requests.blocked} peticiones bloqueadas`] : []),
  ].join(" · ");
}

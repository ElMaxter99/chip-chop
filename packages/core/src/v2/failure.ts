import type { RuntimeFailure } from "../contracts/index.js";
import { RuntimeFailureError } from "../runtime/index.js";

/** One revision whose commands a person has to allow. The hash ties the answer to exactly these commands. */
export interface PermissionRequest {
  plan: string;
  ref: string;
  commit: string;
  commands: string[];
  recipeHash: string;
}

export interface V2Failure {
  code: RuntimeFailure["code"] | "plan-unknown" | "demo-closed" | "unknown-not-found" | "invalid-answer" | "error";
  message: string;
  hint?: string;
  phase?: RuntimeFailure["phase"];
  logTail?: string[];
  /** Only for `consent-missing` and `isolation-unavailable`: what has to be asked, and then the same action can be repeated. */
  permissions?: PermissionRequest[];
}

/** An expected failure of a v2 action. CLI and UI show it the same way. */
export class V2Error extends Error {
  constructor(readonly failure: V2Failure) {
    super(failure.message);
    this.name = "V2Error";
  }
}

/** Steps that the engine cannot start (`PipelineV2Error`), in the words of the app. */
const CANNOT_START: Record<string, { message: string; hint: string }> = {
  "no-adapter": { message: "Chip Chop no reconoce la aplicación de esta revisión.", hint: "El motor v2 solo entiende AngularJS por ahora. Para este proyecto usa `engine: legacy`." },
  "no-recipe": { message: "No se sabe cómo compilar y servir esta revisión.", hint: "Indica build y serve en .chipchop/config.yaml." },
  "inconsistent-input": { message: "Los datos de ejemplo o la configuración han cambiado desde el análisis.", hint: "Analiza de nuevo la rama." },
  "no-explorer": { message: "Explorar y capturar todavía no está disponible en el motor v2.", hint: "Mientras tanto puedes abrir la demo." },
};

/** Turns what the engine throws into something a person can act on. Cancellation is not a failure: it goes on as it is. */
export function toFailure(error: unknown, permission?: PermissionRequest): V2Failure {
  if (error instanceof V2Error) return error.failure;
  if (error instanceof RuntimeFailureError) {
    const { code, message, hint, phase, logTail } = error;
    const asks = permission && (code === "consent-missing" || code === "isolation-unavailable");
    return { code, message, phase, logTail, ...(hint ? { hint } : {}), ...(asks ? { permissions: [permission] } : {}) };
  }
  const known = (error as Error)?.name === "PipelineV2Error" ? CANNOT_START[(error as { code?: string }).code ?? ""] : undefined;
  if (known) return { code: "error", ...known };
  const message = error instanceof Error ? error.message : String(error);
  // Playwright answers with a banner in English for the most common problem of a new installation.
  if (message.includes("Executable doesn't exist")) return { code: "error", message: "Falta el navegador que usa Chip Chop.", hint: "Instálalo con: npx playwright install chromium" };
  if (/Missing X server|\$DISPLAY/.test(message)) return { code: "error", message: "Este equipo no tiene pantalla donde abrir la ventana de la demo.", hint: "En la terminal, usa --no-open y abre la dirección en tu navegador." };
  return { code: "error", message };
}

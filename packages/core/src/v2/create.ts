import type { V2Engine } from "./engine.js";
import { V2Error } from "./failure.js";
import { V2Service } from "./service.js";

let loaded: Promise<V2Engine> | undefined;
/** Loaded on first use, so the legacy commands do not pay for it. */
const engine = (): Promise<V2Engine> => (loaded ??= (async () => {
  const module: string = "../pipeline-v2.js";
  try {
    return (await import(module)) as V2Engine;
  } catch (error) {
    loaded = undefined;
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw new V2Error({ code: "error", message: "El motor v2 todavía no está incluido en esta versión.", hint: "Usa `engine: legacy` mientras tanto." });
  }
})());

/** The service with the real engine. */
export const createV2Service = (projectDir: string): V2Service => new V2Service(projectDir, {
  engine: {
    prepareRevision: async (input) => (await engine()).prepareRevision(input),
    openRevisionDemo: async (input) => (await engine()).openRevisionDemo(input),
    captureRevision: async (input) => (await engine()).captureRevision(input),
    resolveUnknowns: async (input) => (await engine()).resolveUnknowns(input),
  },
});

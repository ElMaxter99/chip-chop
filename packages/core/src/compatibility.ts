import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { release } from "node:os";
import type { Catalog } from "./catalog.js";
import type { RunInfo, Viewport } from "./types.js";

export interface CaptureCompatibility {
  browser: string;
  system: string;
  configHash: string;
  inventoryHash: string;
  fixturesHash: string;
}

function canonical(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const object = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
}

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fingerprint = (value: unknown) => hash(JSON.stringify(value, canonical));

export function fixturePath(assetsDir: string, file: string): string {
  const root = realpathSync(assetsDir);
  const target = realpathSync(resolve(root, file));
  const sub = relative(root, target);
  if (!sub || isAbsolute(sub) || sub === ".." || sub.startsWith(".." + sep)) {
    throw new Error("Mock fixture must be a file inside .chipchop/assets");
  }
  return target;
}

export function captureCompatibility(catalog: Catalog, viewports: Viewport[], browser: string, headed: boolean, assetsDir: string): CaptureCompatibility {
  const { determinism, ready, auth, passthrough, externalAssets, compare } = catalog.config;
  const files = new Map<string, string>();
  for (const mock of catalog.mocks) {
    for (const { response } of mock.requests) {
      if (!response.file || response.json !== undefined || response.text !== undefined || files.has(response.file)) continue;
      try {
        files.set(response.file, hash(readFileSync(fixturePath(assetsDir, response.file))));
      } catch {
        files.set(response.file, "unavailable");
      }
    }
  }
  return {
    browser: `chromium ${browser}`,
    system: `${process.platform} ${process.arch} ${release()}`,
    configHash: fingerprint({ determinism, ready, auth, passthrough, externalAssets, compare, viewports, headed }),
    inventoryHash: fingerprint({ states: catalog.states, flows: catalog.flows }),
    fixturesHash: fingerprint({ mocks: catalog.mocks, files: Object.fromEntries(files) }),
  };
}

export function incompatibilities(base: RunInfo, head: RunInfo): string[] {
  if (!base.compatibility || !head.compatibility) return ["Faltan datos de compatibilidad. Vuelve a capturar las dos ramas."];
  const fields: Record<keyof CaptureCompatibility, string> = {
    browser: "Cambió la versión del navegador.",
    system: "Cambió el sistema operativo o la arquitectura.",
    configHash: "Cambió la configuración de captura o comparación.",
    inventoryHash: "Cambió el inventario de estados o flujos.",
    fixturesHash: "Cambiaron los mocks o sus archivos de datos.",
  };
  return (Object.keys(fields) as (keyof CaptureCompatibility)[])
    .filter((key) => base.compatibility?.[key] !== head.compatibility?.[key])
    .map((key) => fields[key]);
}

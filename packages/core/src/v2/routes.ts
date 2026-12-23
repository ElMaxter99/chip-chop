import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { loadAiConfig } from "../ai.js";
import { storageLayout } from "../contracts/index.js";
import type { GateMode } from "../compare-v2/index.js";
import { describeCoverage, describeEvent, describeIsolation } from "./events.js";
import { V2Error, toFailure, type V2Failure } from "./failure.js";
import type { AiPermission, DemoView, Permissions, RunControls, V2Service } from "./service.js";

/** What the local server lends to these routes. */
export interface V2Host {
  send(res: ServerResponse, code: number, body: unknown): void;
  body(req: IncomingMessage): Promise<Record<string, unknown>>;
  /** Runs in the background with progress and cancellation; one task at a time. Returns the id of the job. */
  start(title: string, work: (log: (line: string) => void, signal: AbortSignal) => Promise<unknown>): string;
}

export type V2JobResult = ({ ok: true } & Record<string, unknown>) | { ok: false; failure: V2Failure };

/**
 * Only what the reports and the captures need. Everything else a snapshot holds (the DOM of the audited app
 * above all) would run in the origin of this server, which holds its session.
 */
const FILES: Record<"comparisons" | "snapshots", Record<string, string>> = {
  comparisons: { ".html": "text/html; charset=utf-8", ".png": "image/png", ".json": "application/json", ".md": "text/markdown; charset=utf-8" },
  snapshots: { ".png": "image/png" },
};
const REPORT_POLICY = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

const isText = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 256;
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

function permissions(value: unknown): Permissions {
  const { execute, unisolated } = record(value);
  return { ...(typeof execute === "string" ? { execute } : {}), ...(typeof unisolated === "string" ? { unisolated } : {}) };
}

function aiPermission(input: Record<string, unknown>): AiPermission {
  const { provider, model, maxCalls, maxCostUsd } = input;
  const invalid = (message: string): never => { throw new V2Error({ code: "invalid-answer", message }); };
  if (!isText(provider)) return invalid("Elige un proveedor de IA.");
  if (typeof maxCalls !== "number" || !Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 10) return invalid("El límite de llamadas debe estar entre 1 y 10.");
  if (maxCostUsd !== undefined && !(typeof maxCostUsd === "number" && maxCostUsd > 0)) return invalid("El límite en dólares debe ser mayor que 0.");
  return { provider, maxCalls, acceptSoftBudget: input.acceptSoftBudget === true, retry: input.retry === true, ...(isText(model) ? { model } : {}), ...(maxCostUsd !== undefined ? { maxCostUsd: maxCostUsd as number } : {}) };
}

const demoBody = (demo: DemoView | undefined) => ({ demo: demo ? { ...demo, isolationText: describeIsolation(demo.isolation) } : null });

/** Expected failures travel in the result, with the permissions to ask for; the rest are failures of the job. */
async function outcome(work: () => Promise<Record<string, unknown>>, log: (line: string) => void): Promise<V2JobResult> {
  try {
    return { ok: true, ...(await work()) };
  } catch (error) {
    if ((error as Error)?.name === "AbortError") throw error;
    const failure = toFailure(error);
    if (!failure.permissions?.length) log(`error: ${failure.message}`);
    return { ok: false, failure };
  }
}

/** Every route of the v2 flow, under `/api/v2/` and `/v2/`. The server has already checked the session of the request. */
export function v2Routes(service: V2Service, host: V2Host) {
  const { send } = host;
  const job = (title: string, work: (controls: RunControls) => Promise<Record<string, unknown>>): { job: string } => ({
    job: host.start(title, (log, signal) => outcome(() => work({ signal, log, onEvent: (event) => log(describeEvent(event)) }), log)),
  });

  const post: Record<string, (input: Record<string, unknown>) => unknown> = {
    analyze: ({ ref, scenario }) => {
      if (!isText(ref)) throw new V2Error({ code: "invalid-answer", message: "Elige una rama o etiqueta." });
      return job("v2-analyze", async (controls) => ({ plan: await service.analyze({ ref: ref.trim(), ...(isText(scenario) ? { scenario } : {}), ...controls }) }));
    },
    demo: ({ plan, permissions: given }) => job("v2-demo", async (controls) => demoBody(await service.openDemo(String(plan), permissions(given), controls))),
    "demo/reset": async () => demoBody(await service.resetDemo()),
    "demo/close": async () => { await service.closeDemo(); return demoBody(undefined); },
    capture: ({ plan, permissions: given, reuse }) => job("v2-capture", async (controls) => {
      const { snapshot, reused, published } = await service.capture(String(plan), permissions(given), { ...controls, reuse: reuse !== false });
      return { status: snapshot.status, reused, keptPrevious: reuse === false && published?.published === false, coverage: describeCoverage(snapshot.coverage) };
    }),
    compare: ({ base, head, mode, permissions: given }) => {
      if (!isText(base) || !isText(head) || base === head) throw new V2Error({ code: "invalid-answer", message: "Elige dos revisiones distintas." });
      return job("v2-compare", async (controls) => {
        const all = record(given);
        const { report, dir, reasons } = await service.compare(
          { base: { plan: base, permissions: permissions(all[base]) }, head: { plan: head, permissions: permissions(all[head]) } },
          { ...controls, mode: (mode === "flow-audit" ? mode : "restyle") as GateMode },
        );
        return { summary: report.summary, comparable: report.comparable, dir: dir.split(sep).pop(), reasons };
      });
    },
    "unknowns/preview": ({ plan, unknown, provider, model }) => {
      if (!isText(provider)) throw new V2Error({ code: "invalid-answer", message: "Elige un proveedor de IA." });
      return service.previewAi(String(plan), String(unknown), { provider, ...(isText(model) ? { model } : {}) });
    },
    "unknowns/ask": (input) => {
      const permission = aiPermission(input);
      if (input.authorizeAi !== true) throw new V2Error({ code: "consent-missing", message: "Falta tu permiso para enviar los fragmentos a la IA." });
      return job("v2-ai", async (controls) => ({ answer: await service.askAi(String(input.plan), String(input.unknown), permission, controls) }));
    },
    "unknowns/answer": ({ plan, unknown, handler }) => service.answer(String(plan), String(unknown), handler),
    "unknowns/discard": ({ plan, unknown }) => ({ unknowns: service.discard(String(plan), String(unknown)) }),
  };

  const get: Record<string, (query: URLSearchParams) => unknown> = {
    plan: (query) => service.plan(query.get("plan") ?? ""),
    catalogue: async (query) => {
      const data = await service.catalogue(query.get("plan") ?? "");
      return { ...data, ...(data.snapshot ? { coverageText: describeCoverage(data.snapshot.coverage) } : {}), unknowns: service.unknowns(query.get("plan") ?? "") };
    },
    demo: async () => demoBody(await service.demo()),
    comparisons: () => service.comparisons().map(({ dir, report, html }) => ({ dir, html, base: report.base.commit, head: report.head.commit, generatedAt: report.generatedAt, status: report.status, comparable: report.comparable, summary: report.summary })),
    "unknowns/draft": (query) => ({ handler: service.draft(query.get("plan") ?? "", query.get("unknown") ?? "") }),
    providers: () => Object.entries(loadAiConfig(service.projectDir).providers).filter(([, p]) => p.type !== "custom").map(([id, { type }]) => ({ id, type })),
  };

  const file = (res: ServerResponse, area: "comparisons" | "snapshots", path: string): void => {
    const { root } = storageLayout(service.projectDir)[area];
    const parts = decodeURIComponent(path).split("/");
    const target = resolve(join(root, ...parts));
    const type = FILES[area][extname(target)];
    if (!type || parts.some((part) => part.startsWith(".")) || !target.startsWith(root + sep) || !existsSync(target) || !statSync(target).isFile()) return send(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-store", ...(type.startsWith("text/html") ? { "content-security-policy": REPORT_POLICY } : {}) }).end(readFileSync(target));
  };

  /** false = the address is not one of these. */
  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    const stored = /^\/v2\/(comparisons|snapshots)\/(.+)$/.exec(url.pathname);
    if (stored && req.method === "GET") {
      file(res, stored[1] as "comparisons", stored[2]!);
      return true;
    }
    if (!url.pathname.startsWith("/api/v2/")) return false;
    const name = url.pathname.slice("/api/v2/".length);
    const table = req.method === "GET" ? get : req.method === "POST" ? post : {};
    if (!Object.hasOwn(table, name)) {
      send(res, 404, { error: "not found" });
      return true;
    }
    try {
      send(res, 200, await (req.method === "GET" ? get[name]!(url.searchParams) : post[name]!(await host.body(req))));
    } catch (error) {
      const failure = toFailure(error);
      const status = failure.code === "consent-missing" ? 403 : failure.code === "plan-unknown" || failure.code === "demo-closed" ? 409 : error instanceof V2Error ? 400 : 500;
      send(res, status, { error: failure.message + (failure.hint ? `\n${failure.hint}` : ""), code: failure.code });
    }
    return true;
  };
}

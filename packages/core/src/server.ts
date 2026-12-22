import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { loadAiConfig, planAi, runAi, testProvider } from "./ai.js";
import { summarizeUsage } from "./aiUsage.js";
import { findFirst, hasCatalog, loadCatalog } from "./catalog.js";
import { failureReasons, reportDir } from "./compare.js";
import { currentVersion } from "./updater.js";
import type { Config, Report } from "./types.js";
import { doctor } from "./doctor.js";
import { aiInfo, aiProblems } from "./aiInfo.js";
import { exists, writeText } from "./fsutil.js";
import { initProject } from "./init.js";
import { detectFramework } from "./framework.js";
import { runCapture, runCompare, validateCaptures } from "./pipeline.js";
import { listRefs, readConfigOnly } from "./runner.js";
import { automaticRuntime } from "./runtime.js";
import { Workspaces, WorkspaceReferenceError } from "./workspaces.js";
import { chipDir, hasHtmlReport, projectDataDir, uiDir } from "./paths.js";
import type { StageName } from "./types.js";
import { formatIssues, validateAgainst, validateCatalogDir } from "./validate.js";
import { parseDocument, stringify } from "yaml";
import { resolveEngineMode } from "./contracts/index.js";
import { createV2Service, v2Routes, type V2Service } from "./v2/index.js";
import { checkForUpdate, getChannel, installUpdate, normalizeChannel, setChannel } from "./updater.js";

interface BranchPair { base: string; head: string }

interface Job {
  id: string;
  title: string;
  status: "running" | "done" | "failed" | "cancelled";
  controller?: AbortController;
  settled?: Promise<void>;
  startedAt: number;
  finishedAt?: number;
  pair?: BranchPair;
  workspaceId?: string;
  lines: string[];
  listeners: Set<ServerResponse>;
  result?: unknown;
}

function jobSummary(job: Job) {
  const { id, title, status, startedAt, finishedAt, pair, workspaceId } = job;
  const unsuccessful = status === "done" && (title === "ai" || title === "validate" || title.startsWith("v2-"))
    && (job.result as { ok?: boolean } | undefined)?.ok === false;
  return { id, title, status: unsuccessful ? "failed" as const : status, cancelling: status === "running" && !!job.controller?.signal.aborted,
    canCancel: status === "running" && !!job.controller, startedAt, finishedAt, pair, workspaceId, lastLine: job.lines.at(-1) };
}

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".md": "text/markdown; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

export interface UiServer {
  server: Server;
  url: string;
  token: string;
  task(): ReturnType<typeof jobSummary> | undefined;
  close(): Promise<void>;
}

/** Hooks para quien incrusta la app (la de escritorio sustituye la instalación de actualizaciones por la suya). */
export interface UiOptions {
  installUpdate?: (log: (l: string) => void) => Promise<unknown>;
  /** Avisa de que un trabajo en segundo plano (capture, compare, ai, update) empieza o termina. */
  onJob?: (e: { title: string; state: "start" | "done" | "failed" | "cancelled" }) => void;
  /** Servicio del flujo nuevo (`engine: v2`). Las pruebas pasan uno con dobles. */
  v2?: V2Service;
}

export async function startUi(appDir: string, port = 0, options: UiOptions = {}): Promise<UiServer> {
  const projectName = basename(resolve(appDir)) || resolve(appDir);
  const token = randomBytes(16).toString("hex");
  const selectionDir = projectDataDir(appDir);
  const workspaces = new Workspaces(appDir, join(selectionDir, "workspaces"));
  const readBranch = (side: "base" | "head"): string | undefined => {
    const file = join(selectionDir, side);
    return exists(file) ? readFileSync(file, "utf8") : undefined;
  };
  const jobs = new Map<string, Job>();
  const recent = new Map<string, Job>();
  let current: Job | undefined;
  let closing: Promise<void> | undefined;

  const send = (res: ServerResponse, code: number, body: unknown): void => {
    res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  const body = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  };
  const emit = (job: Job, line: string): void => {
    job.lines.push(line);
    for (const l of job.listeners) l.write(`id: ${job.lines.length}\ndata: ${JSON.stringify(line)}\n\n`);
  };
  const start = <T>(title: string, fn: (log: (l: string) => void, signal: AbortSignal) => Promise<T>, pair?: BranchPair, next?: (result: T) => void): Job => {
    if (closing) throw new Error("Se está cerrando el proyecto.");
    if (current?.status === "running") throw new Error(`another job is still running (${current.title})`);
    const controller = new AbortController();
    const { signal } = controller;
    const job: Job = { id: randomBytes(4).toString("hex"), title, status: "running", startedAt: Date.now(),
      ...(title !== "update" && { controller }), ...(pair && { pair }), lines: [], listeners: new Set() };
    jobs.set(job.id, job);
    recent.set(title, job);
    current = job;
    options.onJob?.({ title, state: "start" });
    job.settled = Promise.resolve().then(() => fn((l) => emit(job, l), signal))
      .then((r) => {
        job.result = r;
        job.status = signal.aborted ? "cancelled" : "done";
      })
      .catch((e: Error) => {
        job.status = signal.aborted ? "cancelled" : "failed";
        if (!signal.aborted) emit(job, `error: ${e.message}`);
      })
      .finally(() => {
        job.finishedAt = Date.now();
        if (job.status === "cancelled") emit(job, "Trabajo cancelado. Se conservaron los resultados guardados hasta ese momento.");
        options.onJob?.({ title, state: jobSummary(job).status as "done" | "failed" | "cancelled" });
        for (const l of job.listeners) {
          l.write(`event: end\ndata: ${JSON.stringify(job.status)}\n\n`);
          l.end();
        }
        job.listeners.clear();
        if (job.status === "done") next?.(job.result as T);
      });
    return job;
  };
  const startValidation = (pair: BranchPair, allowAiRuntime = false) => start("validate", (log, signal) => validateCaptures(appDir, [pair.base, pair.head], log, signal, allowAiRuntime), pair);
  const executionRecipe = () => {
    const config = readConfigOnly(appDir);
    return JSON.stringify([config?.executionMode, config?.build, config?.serve, config?.branchOverrides]);
  };
  const authorized = (input: Record<string, unknown>, res: ServerResponse) => {
    if (input.authorizeExecution === true) return true;
    send(res, 403, { code: "execution-authorization", error: "Autoriza la ejecución de los comandos del proyecto para continuar." });
    return false;
  };

  // The new flow: none of it exists for a project that uses the legacy engine.
  const engineMode = () => { try { return resolveEngineMode(readConfigOnly(appDir)); } catch { return resolveEngineMode(undefined); } };
  let v2: { service: V2Service; handle: ReturnType<typeof v2Routes> } | undefined;
  const v2Flow = () => {
    if (!v2) {
      const service = options.v2 ?? createV2Service(appDir);
      v2 = { service, handle: v2Routes(service, { send, body, start: (title, work) => start(title, work).id }) };
    }
    return v2;
  };

  const reportsRoot = join(chipDir(appDir), "reports");
  const server = createServer(async (req, res) => {
    try {
      if (closing) return void send(res, 503, { error: "Se está cerrando el proyecto." });
      const u = new URL(req.url ?? "/", "http://localhost");
      // DNS-rebinding guard: only loopback host names are served.
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      if (host !== "127.0.0.1" && host !== "localhost") return void send(res, 403, { error: "bad host" });
      const cookieOk = (req.headers.cookie ?? "").split(/;\s*/).includes(`cc=${token}`);
      const authed = u.searchParams.get("token") === token || req.headers["x-chipchop-token"] === token || cookieOk;

      if (req.method === "GET" && (u.pathname === "/" || /^\/(app\.js|workspaces\.js|ai-editor\.js|v2\.js|update-modal\.js|run-modal\.js|icons\/[\w.-]+|style\.css|favicon\.svg|index\.html|fonts\/[\w.-]+)$/.test(u.pathname))) {
        const rel = u.pathname === "/" ? "index.html" : u.pathname.slice(1);
        const f = resolve(uiDir, rel);
        if (!f.startsWith(uiDir + sep) || !exists(f)) return void send(res, 404, { error: "not found" });
        res.writeHead(200, { "content-type": MIME[extname(f)] ?? "application/octet-stream", "cache-control": rel.startsWith("fonts/") ? "max-age=86400" : "no-store", ...(rel === "index.html" && u.searchParams.get("token") === token ? { "set-cookie": `cc=${token}; HttpOnly; SameSite=Strict; Path=/` } : {}) }).end(readFileSync(f));
        return;
      }
      if (!authed) return void send(res, 401, { error: "missing or wrong token" });

      if (u.pathname.startsWith("/reports/")) {
        const file = resolve(reportsRoot, "." + decodeURIComponent(u.pathname.slice("/reports".length)));
        if (!file.startsWith(reportsRoot + sep) || !exists(file) || statSync(file).isDirectory()) return void send(res, 404, { error: "not found" });
        const type = extname(file);
        const session = type === ".html" && u.searchParams.get("token") === token
          ? { "set-cookie": `cc=${token}; HttpOnly; SameSite=Strict; Path=/`, "referrer-policy": "no-referrer" }
          : {};
        res.writeHead(200, { "content-type": MIME[type] ?? "application/octet-stream", ...session }).end(readFileSync(file));
        return;
      }

      if (/^\/(?:api\/)?v2\//.test(u.pathname) && engineMode() === "v2" && await v2Flow().handle(req, res, u)) return;

      if (u.pathname === "/api/project" && req.method === "GET") {
        const refs = (() => {
          try {
            return listRefs(appDir);
          } catch {
            return { branches: [], tags: [] };
          }
        })();
        const reports = exists(reportsRoot) ? readdirSync(reportsRoot).filter((d) => hasHtmlReport(appDir, d)) : [];
        const counts = (() => {
          try {
            const c = loadCatalog(appDir);
            return { states: c.states.length, flows: c.flows.length, mocks: c.mocks.length };
          } catch {
            return { states: 0, flows: 0, mocks: 0 };
          }
        })();
        const branchPair = { base: readBranch("base"), head: readBranch("head") };
        const initialized = hasCatalog(appDir);
        const detection = detectFramework(appDir);
        const framework = (() => { try { return readConfigOnly(appDir)?.framework; } catch { return undefined; } })();
        return void send(res, 200, { appDir, projectName, engine: engineMode(), version: currentVersion(), hasCatalog: initialized, detection, framework, counts, refs, reports, branchPair, jobs: [...recent.values()].map(jobSummary) });
      }
      if (u.pathname === "/api/project/branches" && req.method === "PUT") {
        const { side, ref } = await body(req);
        if ((side !== "base" && side !== "head") || typeof ref !== "string" || !ref.trim()) {
          return void send(res, 400, { error: "La selección de rama no es válida." });
        }
        const file = join(selectionDir, side);
        const pending = file + "." + randomBytes(8).toString("hex");
        try {
          writeText(pending, ref.trim());
          renameSync(pending, file);
        } finally {
          rmSync(pending, { force: true });
        }
        return void send(res, 200, { ok: true });
      }
      if (u.pathname === "/api/workspaces" && req.method === "GET") {
        return void send(res, 200, { items: workspaces.list(), tasks: [...jobs.values()].filter((job) => job.workspaceId).map(jobSummary) });
      }
      const workspaceRoute = /^\/api\/workspaces(?:\/([a-f0-9]{16}))?(\/run)?$/.exec(u.pathname);
      if (workspaceRoute && req.method === "POST") {
        const change = await body(req);
        const id = workspaceRoute[1];
        const existing = id ? workspaces.get(id) : undefined;
        if (id && !existing) return void send(res, 404, { error: "No se encontró el espacio de trabajo." });
        if (current?.status === "running") return void send(res, 409, { error: "Ya hay otra tarea en marcha. Espera a que termine." });
        if (workspaceRoute[2] && existing) {
          if (!authorized(change, res)) return;
          const task = start("workspace", (log, signal) => workspaces.run(existing, log, signal, change.regenerate === true), { base: existing.base, head: existing.head });
          task.workspaceId = existing.id;
          return void send(res, 200, { job: task.id });
        }
        const { name, base, head, mode } = change;
        if (typeof name !== "string" || !name.trim() || name.trim().length > 100 || typeof base !== "string" || typeof head !== "string" ||
          !base.trim() || !head.trim() || base.trim().length > 256 || head.trim().length > 256 || (mode !== "restyle" && mode !== "flow-audit")) {
          return void send(res, 400, { error: "Indica un nombre, dos ramas válidas y el modo de comparación." });
        }
        try { return void send(res, 200, workspaces.save({ name: name.trim(), base: base.trim(), head: head.trim(), mode }, existing)); }
        catch (error) {
          if (error instanceof WorkspaceReferenceError) return void send(res, 400, { error: error.message });
          throw error;
        }
      }
      if (u.pathname === "/api/project/runtime" && (req.method === "GET" || req.method === "PUT")) {
        const change = req.method === "PUT" ? await body(req) : null;
        if (change && current?.status === "running") return void send(res, 409, { error: "Espera a que termine la tarea en curso para cambiar la configuración de ejecución." });
        const file = findFirst(chipDir(appDir), "config");
        if (!file) return void send(res, 404, { error: "Confirma primero la configuración inicial del proyecto." });
        const contents = readFileSync(file, "utf8");
        const yaml = file.endsWith(".json") ? null : parseDocument(contents);
        if (yaml?.errors.length) return void send(res, 400, { error: "Corrige el YAML de configuración antes de editarlo." });
        const config = (yaml ? yaml.toJS() : JSON.parse(contents)) as Config;
        if (change) {
          const { ref, build, serve, executionMode } = change;
          if (ref !== undefined && (typeof ref !== "string" || !ref.trim() || ref.trim() !== ref)) {
            return void send(res, 400, { error: "Selecciona una referencia Git válida." });
          }
          if (typeof ref === "string") {
            const overrides = Object.fromEntries(Object.entries(config.branchOverrides ?? {}).filter(([key]) => key !== ref));
            const override = { ...(build !== null && build !== undefined && { build }), ...(serve !== null && serve !== undefined && { serve }) };
            const all = Object.keys(override).length ? { ...overrides, [ref]: override } : overrides;
            if (Object.keys(all).length) config.branchOverrides = all as NonNullable<Config["branchOverrides"]>;
            else delete config.branchOverrides;
            if (!config.branchOverrides) yaml?.delete("branchOverrides");
            else if (Object.hasOwn(config.branchOverrides, ref)) yaml?.setIn(["branchOverrides", ref], override);
            else yaml?.deleteIn(["branchOverrides", ref]);
          } else {
            if (executionMode !== undefined) {
              if (executionMode !== "auto" && executionMode !== "manual") return void send(res, 400, { error: "Modo de ejecución no válido." });
              config.executionMode = executionMode;
              yaml?.set("executionMode", executionMode);
            }
            if (change.framework !== undefined) {
              const { framework } = change;
              if (framework !== "angularjs" && framework !== "angular" && framework !== "react" && framework !== "other") {
                return void send(res, 400, { error: "Framework no válido." });
              }
              config.framework = framework;
              yaml?.set("framework", framework);
            } else {
              config.build = build as NonNullable<Config["build"]>;
              config.serve = serve as Config["serve"];
              yaml?.set("build", config.build);
              yaml?.set("serve", config.serve);
            }
          }
          const issues = validateAgainst("config", config);
          if (issues.length) return void send(res, 400, { error: "Configuración no válida. " + issues.join(" · ") });
          const pending = file + "." + randomBytes(8).toString("hex");
          try {
            writeFileSync(pending, yaml ? yaml.toString() : JSON.stringify(config, null, 2) + "\n", { mode: statSync(file).mode & 0o777, flag: "wx" });
            renameSync(pending, file);
          } finally {
            rmSync(pending, { force: true });
          }
        }
        return void send(res, 200, { executionMode: automaticRuntime(config) ? "auto" : "manual", build: config.build ?? {}, serve: config.serve, branchOverrides: config.branchOverrides ?? {} });
      }
      if (u.pathname === "/api/reports" && req.method === "GET") {
        const list = (exists(reportsRoot) ? readdirSync(reportsRoot) : [])
          .filter((d) => hasHtmlReport(appDir, d))
          .map((d) => {
            try {
              const r = JSON.parse(readFileSync(join(reportsRoot, d, "report.json"), "utf8")) as Report;
              return { dir: d, base: r.base.name, head: r.head.name, baseCommit: r.base.commit, headCommit: r.head.commit, mode: r.mode, generatedAt: r.generatedAt, summary: r.summary, reasons: failureReasons(r) };
            } catch {
              return undefined;
            }
          })
          .filter((x) => x !== undefined)
          .sort((a, b) => b!.generatedAt.localeCompare(a!.generatedAt));
        return void send(res, 200, list);
      }
      if (u.pathname === "/api/init" && req.method === "POST") {
        const b = await body(req);
        const framework = b.framework ?? detectFramework(appDir).framework;
        if (framework !== "angularjs" && framework !== "angular" && framework !== "react" && framework !== "other") return void send(res, 400, { error: "Framework no válido." });
        return void send(res, 200, initProject(appDir, { framework, force: !!b.force }));
      }
      if (u.pathname === "/api/validate" && req.method === "POST") {
        const issues = validateCatalogDir(appDir);
        return void send(res, 200, { issues, text: formatIssues(issues) });
      }
      if (u.pathname === "/api/validate/captures" && req.method === "POST") {
        const request = await body(req);
        if (!authorized(request, res)) return;
        const { base, head } = request;
        if (typeof base !== "string" || !base.trim() || typeof head !== "string" || !head.trim()) {
          return void send(res, 400, { error: "Selecciona las dos ramas que quieres comprobar." });
        }
        const job = startValidation({ base: base.trim(), head: head.trim() }, request.allowAiRuntime === true);
        return void send(res, 200, { job: job.id });
      }
      if (u.pathname === "/api/update" && req.method === "GET") {
        return void send(res, 200, await checkForUpdate().catch((e: Error) => ({ error: e.message, channel: getChannel(), available: false })));
      }
      if (u.pathname === "/api/update/channel" && req.method === "POST") {
        const b = await body(req);
        if (b.channel !== "stable" && b.channel !== "latest") return void send(res, 400, { error: "channel must be stable or latest" });
        setChannel(normalizeChannel(b.channel));
        return void send(res, 200, { channel: b.channel });
      }
      if (u.pathname === "/api/update/install" && req.method === "POST") {
        const job = start("update", (log) => (options.installUpdate ? options.installUpdate(log) : installUpdate({ log })));
        return void send(res, 200, { job: job.id });
      }
      if (u.pathname === "/api/doctor" && req.method === "GET") return void send(res, 200, await doctor(appDir));
      if (u.pathname === "/api/ai/info" && req.method === "GET") return void send(res, 200, await aiInfo(loadAiConfig(appDir), u.searchParams.get("refresh") === "1"));
      if (u.pathname === "/api/ai" && req.method === "GET") return void send(res, 200, loadAiConfig(appDir));
      if (u.pathname === "/api/ai" && req.method === "PUT") {
        const b = await body(req);
        const out = { providers: b.providers ?? {}, stages: b.stages ?? {}, settings: b.settings ?? {} };
        writeText(join(chipDir(appDir), "ai.yaml"), stringify(out));
        loadAiConfig(appDir); // throws if invalid
        return void send(res, 200, { ok: true });
      }
      if (u.pathname === "/api/ai/usage" && req.method === "GET") return void send(res, 200, summarizeUsage(appDir));
      if (u.pathname === "/api/ai/test" && req.method === "POST") {
        const b = await body(req);
        if (!authorized(b, res)) return;
        return void send(res, 200, await testProvider(appDir, String(b.provider), b.model ? String(b.model) : undefined));
      }
      if (u.pathname === "/api/ai/plan" && req.method === "GET") return void send(res, 200, planAi(appDir, undefined, u.searchParams.get("force") === "1"));
      if (u.pathname === "/api/ai/run" && req.method === "POST") {
        const b = await body(req);
        if (!b.dryRun && !authorized(b, res)) return;
        const validate = b.validateAfter as Partial<BranchPair> | undefined;
        const pair = typeof validate?.base === "string" && validate.base.trim() && typeof validate.head === "string" && validate.head.trim()
          ? { base: validate.base.trim(), head: validate.head.trim() } : undefined;
        const stages = Array.isArray(b.stages) ? b.stages as StageName[] : undefined;
        const problems = async (signal?: AbortSignal) => {
          const cfg = loadAiConfig(appDir);
          return aiProblems(cfg, await aiInfo(cfg, true, signal), stages);
        };
        const describeProblems = (probs: Awaited<ReturnType<typeof problems>>) =>
          `La configuración de IA necesita atención: ${probs.map((p) => `${p.stage}: ${p.message}`).join("; ")}`;
        if (!pair && !b.dryRun) {
          const found = await problems();
          if (found.length) return void send(res, 409, { error: describeProblems(found), code: "ai-config", problems: found });
        }
        const initialize = !!pair && !b.dryRun && b.initialize === true && !hasCatalog(appDir);
        const originalRecipe = pair && !initialize ? executionRecipe() : undefined;
        const job = start("ai", async (log, signal) => {
          if (initialize) {
            const detected = detectFramework(appDir);
            log(`Preparando el catálogo de ${detected.name}…`);
            initProject(appDir, { framework: detected.framework });
          }
          const approvedRecipe = initialize ? executionRecipe() : originalRecipe;
          if (pair && !b.dryRun) {
            log("Comprobando que el proveedor y el modelo de IA están disponibles…");
            const found = await problems(signal);
            if (found.length) {
              const issues = describeProblems(found);
              log(`error: ${issues}`);
              return { ok: false, issues, problems: found };
            }
          }
          const result = await runAi({ appDir, log, signal, ...(stages && { stages }), ...(b.extra ? { extra: String(b.extra) } : {}), dryRun: !!b.dryRun, force: !!b.force });
          if (result.ok && approvedRecipe && executionRecipe() !== approvedRecipe) {
            log("Cambió la configuración de los comandos. Revisa los cambios y autoriza la tarea desde «Validar capturas».");
            return { ...result, validationNeedsApproval: true };
          }
          return result;
        }, pair,
          (r) => { if (r.ok && pair && !b.dryRun && !("validationNeedsApproval" in r)) startValidation(pair, b.allowAiRuntime === true); });
        if (pair && !b.dryRun) recent.delete("validate");
        return void send(res, 200, { job: job.id });
      }
      if (u.pathname === "/api/capture" && req.method === "POST") {
        const b = await body(req);
        if (!authorized(b, res)) return;
        const ref = String(b.ref);
        const job = start("capture", (log, signal) => runCapture({ appDir, target: { label: String(b.label ?? ref), ref }, log, signal, allowAiRuntime: b.allowAiRuntime === true }));
        return void send(res, 200, { job: job.id });
      }
      if (u.pathname === "/api/compare" && req.method === "POST") {
        const b = await body(req);
        if (!authorized(b, res)) return;
        const job = start("compare", async (log, signal) => {
          const r = await runCompare({ appDir, base: { label: String(b.base), ref: String(b.base) }, head: { label: String(b.head), ref: String(b.head) }, catalog: b.catalog === "cwd" ? "cwd" : "auto", mode: b.mode === "flow-audit" ? "flow-audit" : "restyle", allowIncompatible: b.allowIncompatible === true, allowAiRuntime: b.allowAiRuntime === true, log, signal });
          return { summary: r.report.summary, dir: r.dir.split(sep).pop(), reasons: failureReasons(r.report), compatibilityWarnings: r.report.compatibilityWarnings };
        }, { base: String(b.base), head: String(b.head) });
        return void send(res, 200, { job: job.id });
      }
      const m = /^\/api\/jobs\/([a-f0-9]+)(\/events|\/cancel)?$/.exec(u.pathname);
      if (m) {
        const job = jobs.get(m[1]!);
        if (!job) return void send(res, 404, { error: "unknown job" });
        if (m[2] === "/cancel" && req.method === "POST") {
          if (job.status !== "running" || !job.controller) return void send(res, 409, { error: "Este trabajo ya no se puede cancelar." });
          if (!job.controller.signal.aborted) {
            emit(job, "Cancelando…");
            job.controller.abort();
          }
          return void send(res, 200, jobSummary(job));
        }
        if (req.method !== "GET" || m[2] === "/cancel") return void send(res, 405, { error: "method not allowed" });
        if (!m[2]) return void send(res, 200, { ...jobSummary(job), lines: job.lines, result: job.result });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        const offset = Number(req.headers["last-event-id"]);
        const first = Number.isSafeInteger(offset) && offset > 0 ? Math.min(offset, job.lines.length) : 0;
        for (let i = first; i < job.lines.length; i++) res.write(`id: ${i + 1}\ndata: ${JSON.stringify(job.lines[i])}\n\n`);
        if (job.status !== "running") {
          res.write(`event: end\ndata: ${JSON.stringify(job.status)}\n\n`);
          return void res.end();
        }
        job.listeners.add(res);
        req.on("close", () => job.listeners.delete(res));
        return;
      }
      send(res, 404, { error: "not found" });
    } catch (e) {
      send(res, 500, { error: (e as Error).message });
    }
  });

  await new Promise<void>((ok) => server.listen(port, "127.0.0.1", ok));
  const addr = server.address();
  const p = typeof addr === "object" && addr ? addr.port : port;
  return {
    server,
    token,
    task: () => current && jobSummary(current),
    url: `http://127.0.0.1:${p}/?token=${token}`,
    close: () => (closing ??= (async () => {
      const stopped = new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections?.(); });
      current?.controller?.abort();
      await current?.settled;
      await v2?.service.close();
      await stopped;
    })()),
  };
}

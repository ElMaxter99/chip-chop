import { spawn } from "node:child_process";
import { stopChildTree } from "./process-tree.js";
import { needsShell, quoteForCmd, resolveCommand } from "./tools.js";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { exists, listFiles, readStructured, writeText } from "./fsutil.js";
import { chipDir } from "./paths.js";
import type { AiLimits, AiSettings, ProviderConfig, StageConfig, StageName } from "./types.js";
import { createHash } from "node:crypto";
import { supportedFlags } from "./aiInfo.js";
import { generateCatalog, scanApp, scanContext, type ScanResult } from "./scan.js";
import { formatIssues, validateAgainst, validatePreparedCatalog } from "./validate.js";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { describeEvent, formatUsage, parseOutput, recordRun, type AiUsage, type ParserKind, type StageRun } from "./aiUsage.js";

export const STAGES: StageName[] = ["discover", "flows", "mocks", "repair"];

export type AiRunSettings = AiLimits & { maxRepairs: number; promptsDir?: string };

export const DEFAULT_AI: Required<Pick<AiSettings, "providers" | "stages">> & { settings: AiRunSettings } = {
  providers: {
    claude: { type: "claude", command: "claude", timeoutMs: 900000 },
    copilot: { type: "copilot", command: "copilot", timeoutMs: 900000 },
    codex: { type: "codex", command: "codex", timeoutMs: 900000 },
  },
  stages: {
    discover: { provider: "claude", model: "sonnet" },
    flows: { provider: "claude", model: "haiku" },
    mocks: { provider: "claude", model: "sonnet" },
    repair: { provider: "claude", model: "sonnet" },
  },
  // Topes pensados para que un proyecto pequeño no pueda gastar sin freno: ver docs («Consumo de IA»).
  settings: { maxRepairs: 1, maxTurns: 30, maxBudgetUsd: 2, maxAiCredits: 60, maxRunAiCredits: 150, maxRunCostUsd: 6, lean: true },
};

export function globalAiPath(): string {
  return join(process.env.CHIPCHOP_HOME ?? join(homedir(), ".chipchop"), "ai.yaml");
}

function read(path: string): AiSettings {
  if (!exists(path)) return {};
  return (readStructured<AiSettings>(path) ?? {}) as AiSettings;
}

/** defaults < ~/.chipchop/ai.yaml < <app>/.chipchop/ai.yaml. Stages and providers merge per key. */
export function loadAiConfig(appDir: string): { providers: Record<string, ProviderConfig>; stages: Partial<Record<StageName, StageConfig>>; settings: AiRunSettings } {
  const layers = [read(globalAiPath()), read(join(chipDir(appDir), "ai.yaml"))];
  const providers: Record<string, ProviderConfig> = { ...DEFAULT_AI.providers };
  const stages: Partial<Record<StageName, StageConfig>> = { ...DEFAULT_AI.stages };
  const settings = { ...DEFAULT_AI.settings } as AiRunSettings;
  for (const l of layers) {
    for (const [k, v] of Object.entries(l.providers ?? {})) providers[k] = { ...(providers[k] ?? {}), ...v };
    for (const [k, v] of Object.entries(l.stages ?? {})) stages[k as StageName] = { ...(stages[k as StageName] ?? { provider: "claude" }), ...v } as StageConfig;
    Object.assign(settings, l.settings ?? {});
  }
  const problems = validateAgainst("ai", { providers, stages, settings });
  if (problems.length) throw new Error(`invalid AI configuration: ${problems.join("; ")}`);
  return { providers, stages, settings };
}

export interface Invocation {
  command: string;
  args: string[];
  stdin?: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** cómo leer la salida del CLI (eventos JSON) para enseñar los pasos y medir el consumo */
  parser?: ParserKind;
}

/** Turns provider + stage settings into a concrete process to spawn. Pure, so it is unit-testable. */
export interface InvocationCaps {
  /** flags que el CLI documenta; solo se añade lo que está aquí */
  flags: Set<string>;
  limits: AiLimits;
}

export function buildInvocation(p: ProviderConfig, stage: StageConfig, prompt: string, caps?: InvocationCaps): Invocation {
  const model = stage.model;
  const extra = [...(p.extraArgs ?? []), ...(stage.extraArgs ?? [])];
  const env = p.env ?? {};
  const timeoutMs = p.timeoutMs ?? 900000;
  const has = (f: string): boolean => !!caps?.flags.has(f);
  const lim = caps?.limits ?? {};
  // Límites y contexto mínimo: solo si el CLI instalado los documenta (si no, se ejecuta como antes).
  const guard: string[] = [];
  if (p.type === "claude") {
    if (lim.maxTurns && has("--max-turns")) guard.push("--max-turns", String(lim.maxTurns));
    if (lim.maxBudgetUsd && has("--max-budget-usd")) guard.push("--max-budget-usd", String(lim.maxBudgetUsd));
    if (lim.lean !== false && has("--strict-mcp-config")) guard.push("--strict-mcp-config");
  } else if (p.type === "copilot") {
    if (lim.maxAiCredits && has("--max-ai-credits")) guard.push("--max-ai-credits", String(lim.maxAiCredits));
    if (lim.lean !== false) for (const f of ["--no-custom-instructions", "--disable-builtin-mcps"]) if (has(f)) guard.push(f);
    if (lim.effort && has("--effort")) guard.push("--effort", lim.effort);
  } else if (p.type === "codex" && lim.effort) guard.push("-c", `model_reasoning_effort="${lim.effort}"`);
  if (p.type === "claude") {
    const args = ["-p", ...(model ? ["--model", model] : []), "--output-format", "stream-json", "--verbose", "--permission-mode", p.permissionMode ?? "acceptEdits", "--allowedTools", (p.allowedTools ?? ["Read", "Glob", "Grep", "Write", "Edit"]).join(","), ...guard, ...extra];
    return { command: p.command ?? "claude", args, stdin: prompt, env, timeoutMs, parser: "claude" };
  }
  if (p.type === "copilot") {
    const args = ["-p", prompt, ...(model ? ["--model", model] : []), ...(p.allowTools ?? ["write"]).map((t) => `--allow-tool=${t}`), ...(p.denyTools ?? ["shell"]).map((t) => `--deny-tool=${t}`), "--output-format", "json", ...guard, ...extra];
    return { command: p.command ?? "copilot", args, env, timeoutMs, parser: "copilot" };
  }
  if (p.type === "codex") {
    // `codex exec` es el modo no interactivo; el prompt entra por stdin ("-"). Necesita poder escribir .chipchop/, pero nada más.
    const args = ["exec", "--sandbox", p.sandbox ?? "workspace-write", "--skip-git-repo-check", "--color", "never", "--json", ...(model ? ["--model", model] : []), ...guard, ...extra, "-"];
    return { command: p.command ?? "codex", args, stdin: prompt, env, timeoutMs, parser: "codex" };
  }
  if (!p.command) throw new Error("custom provider needs a `command`");
  const sub = (s: string): string => s.replaceAll("{prompt}", prompt).replaceAll("{model}", model ?? "");
  const viaStdin = p.promptVia === "stdin";
  const args = (p.args ?? []).map(sub).filter((a, i, all) => !(a === "" && all[i - 1]?.startsWith("--"))).concat(extra);
  return { command: p.command, args, ...(viaStdin ? { stdin: prompt } : {}), env, timeoutMs };
}

export async function execInvocation(inv: Invocation, cwd: string, log: (l: string) => void, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string; usage: AiUsage | null; isError: boolean; providerError?: string }> {
  // Localiza el ejecutable aunque no esté en el PATH de esta app (instalador nativo de Claude Code, npm, winget…).
  const found = await resolveCommand(inv.command);
  signal?.throwIfAborted();
  const exe = found?.path ?? inv.command;
  const shell = needsShell(exe);
  return new Promise((resolve, reject) => {
    const child = shell
      ? spawn(quoteForCmd(exe), inv.args.map(quoteForCmd), { cwd, detached: process.platform !== "win32", env: { ...process.env, ...inv.env }, stdio: ["pipe", "pipe", "pipe"], shell: true, windowsHide: true })
      : spawn(exe, inv.args, { cwd, detached: process.platform !== "win32", env: { ...process.env, ...inv.env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    let killing: Promise<void> | undefined;
    let timedOut = false;
    const abort = () => { killing ??= stopChildTree(child); };
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; abort(); }, inv.timeoutMs);
    // Con eventos JSON se enseñan pasos legibles («lee x», «escribe y»); si el CLI no los emite, la línea tal cual.
    let pending = "";
    const show = (line: string): void => {
      if (!line.trim()) return;
      if (inv.parser && line.trimStart().startsWith("{")) {
        for (const l of describeEvent(inv.parser, line)) log(`  ai: ${l}`);
        return;
      }
      log(`  ai: ${line}`);
    };
    child.stdout.on("data", (d: Buffer) => {
      const s = d.toString();
      out += s;
      const parts = (pending + s).split("\n");
      pending = parts.pop() ?? "";
      for (const line of parts) show(line);
    });
    child.stderr.on("data", (d: Buffer) => {
      err = (err + d.toString()).slice(-4000);
      log(`  ai! ${d.toString().trimEnd()}`);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`could not start "${inv.command}": ${e.message}. Is it installed? chip-chop also looks in the usual install folders; you can set the full path in "command:" of ai.yaml.`));
    });
    child.on("close", async (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      await killing;
      if (timedOut && !signal?.aborted) {
        return reject(new Error(`${inv.command} timed out after ${Math.round(inv.timeoutMs / 1000)}s`));
      }
      show(pending);
      const parsed = inv.parser ? parseOutput(inv.parser, out) : null;
      resolve({ code: code ?? 1, stdout: parsed?.parsed ? parsed.text : out, stderr: err, usage: parsed?.usage ?? null, isError: parsed?.isError ?? false, ...(parsed?.error ? { providerError: parsed.error } : {}) });
    });
    if (inv.stdin !== undefined) child.stdin.end(inv.stdin);
    else child.stdin.end();
  });
}

const SCOPE = "Read only the files named here; never read node_modules, bower_components, vendor, dist, build or minified files, and do not explore the rest of the repo. Do not re-read a file you already read. Do not run shell commands.";
const KEEP_RUNTIME = "Preserve build.nodeVersion and branchOverrides in .chipchop/config.yaml. When executionMode is auto, preserve executionMode, build and serve exactly: Chip Chop detects these independently for each branch.";

/** Con el escáner de código ya hecho, la IA solo completa lo que el código estático no ve. */
const SCANNED_PROMPTS: Record<StageName, string> = {
  discover: `chip-chop already scanned the code: .chipchop/ai/scan.json lists the routes, modals, templates, route files and network files it found,
and .chipchop/states.yaml already has one page per route. Read the guide for this app's framework in .chipchop/ai/guides/ (SKILL.md only if something is unclear).
Your job is only what a static scan cannot see: add the modals, drawers and tabs (kind modal|drawer|tab, with opensFrom and via), improve titles, add ready/mask where a page needs it,
and fix .chipchop/config.yaml (build/serve/node) from package.json. Items in "unresolved" are the only routes you may have to find yourself.
Add a ready selector only if the corresponding template renders it when opened with the recorded route and fixture. A form hidden by a login or data guard requires that setup before capture.
Keep existing state ids. ${KEEP_RUNTIME} ${SCOPE} Stop as soon as the catalog validates.
{{extra}}`,
  flows: `Deterministic flows already exist (one goto + capture per page). Read .chipchop/ai/guides/states-and-flows.md, .chipchop/states.yaml and .chipchop/ai/scan.json.
Write .chipchop/flows/<id>.flow.yaml ONLY for journeys that need interaction (open a modal, fill a form, switch a tab), using only state ids that exist.
Every flow must include id, title and steps. Keep the existing titles when editing flows.
Start by opening the page using the exact route in states.yaml, including any hash prefix. Then establish the required session or data, run the actions and capture after they make the target visible.
Do not duplicate the existing flows. ${SCOPE} {{extra}}`,
  mocks: `Read .chipchop/ai/guides/mocks.md and .chipchop/ai/scan.json. If .chipchop/mocks/scan/endpoints.mock.json exists, fill its response and responseSchema entries without changing their matches.
Read the files in "networkFiles" to resolve dynamic URLs, identify login/data requests and infer the response shape. Create mocks for calls you can substantiate in code and attach them to the states or flows that need them.
If "networkFiles" is empty and this stage was requested, inspect the route files and their directly referenced client or service modules, as well as requests listed in the latest capture manifests if present. A login form alone does not establish an API endpoint. Do not invent endpoints. ${SCOPE} {{extra}}`,
  repair: `chip-chop validate reported these problems in .chipchop/. Fix the files, not the schemas. Edit only the files named in the problems and do not re-read the rest of the catalog.
${KEEP_RUNTIME} If a problem cannot be fixed, say which and stop. Problems:
{{problems}}
{{extra}}`,
};

/** Sin análisis útil (framework desconocido, nada detectado) se usan las instrucciones abiertas de siempre, ahora acotadas. */
const DEFAULT_PROMPTS: Record<StageName, string> = {
  discover: `Read .chipchop/ai/SKILL.md and the guide for this app's framework in .chipchop/ai/guides/.
Then read the source code and write .chipchop/config.yaml (fix build/serve/node settings) and .chipchop/states.yaml
with every capturable state (pages, modals, drawers, tabs). Use a ready selector only if the template renders it with the recorded route and fixture. Keep existing state ids. ${KEEP_RUNTIME} ${SCOPE} Stop as soon as the catalog validates.
{{extra}}`,
  flows: `Read .chipchop/ai/guides/states-and-flows.md and .chipchop/states.yaml.
Write one .chipchop/flows/<id>.flow.yaml per user journey, using only state ids that exist. Every flow must include id, title and steps. Begin by opening the exact page route from states.yaml, including any hash prefix. {{extra}}`,
  mocks: `Read .chipchop/ai/guides/mocks.md, .chipchop/states.yaml and .chipchop/flows/.
Read the source code that performs network calls and write typed .chipchop/mocks/**/<id>.mock.json files,
each with a responseSchema inferred from the code and a matching response. ${SCOPE} {{extra}}`,
  repair: SCANNED_PROMPTS.repair,
};

const CATALOG_ONLY = "Write only the catalog files requested for this stage. Do not create documentation, summaries, checklists or other deliverables, even inside .chipchop. Report the outcome briefly in your response.";

export function promptFor(stage: StageName, appDir: string, vars: { extra?: string; problems?: string; scanned?: boolean }, promptsDir?: string): string {
  let t = `${(vars.scanned ? SCANNED_PROMPTS : DEFAULT_PROMPTS)[stage]}\n${CATALOG_ONLY}`;
  if (promptsDir) {
    const dir = promptsDir.startsWith("/") ? promptsDir : join(appDir, promptsDir);
    const f = join(dir, `${stage}.md`);
    if (exists(f)) t = readFileSync(f, "utf8");
  }
  return t.replaceAll("{{extra}}", vars.extra ?? "").replaceAll("{{problems}}", vars.problems ?? "");
}

export interface AiRunOptions {
  appDir: string;
  stages?: StageName[];
  extra?: string;
  log?: (l: string) => void;
  dryRun?: boolean;
  signal?: AbortSignal;
  /** ejecuta las etapas aunque nada haya cambiado desde la última vez */
  force?: boolean;
}

const sha = (...parts: string[]): string => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);

/** Huella del catálogo (config, states, flows, mocks): sirve para saber si una etapa cambió algo y como entrada de la caché. */
export function catalogHash(appDir: string): string {
  const dir = chipDir(appDir);
  const h = createHash("sha256");
  for (const f of ["config.yaml", "config.yml", "config.json", "states.yaml", "states.yml", "states.json"]) {
    const full = join(dir, f);
    if (existsSync(full)) h.update(f).update(readFileSync(full));
  }
  for (const sub of ["flows", "mocks"]) {
    const d = join(dir, sub);
    if (!existsSync(d)) continue;
    for (const f of listFiles(d).sort()) h.update(f).update(readFileSync(f));
  }
  return h.digest("hex").slice(0, 16);
}
const partHash = (appDir: string, ...paths: string[]): string => {
  const h = createHash("sha256");
  for (const rel of paths) {
    const d = join(chipDir(appDir), rel);
    if (!existsSync(d)) continue;
    for (const f of (rel.includes(".") ? [d] : listFiles(d).sort())) h.update(f).update(readFileSync(f));
  }
  return h.digest("hex").slice(0, 16);
};

const cacheFile = (appDir: string): string => join(chipDir(appDir), "ai-cache.json");
function readCache(appDir: string): Record<string, { key: string; at: string }> {
  try {
    return JSON.parse(readFileSync(cacheFile(appDir), "utf8")) as Record<string, { key: string; at: string }>;
  } catch {
    return {};
  }
}
function writeCache(appDir: string, c: Record<string, { key: string; at: string }>): void {
  try {
    writeFileSync(cacheFile(appDir), JSON.stringify(c, null, 1));
    const gi = join(chipDir(appDir), ".gitignore");
    if (existsSync(gi)) {
      const cur = readFileSync(gi, "utf8");
      const missing = ["ai-cache.json", "ai/scan.json"].filter((l) => !cur.split("\n").some((x) => x.trim() === l));
      if (missing.length) appendFileSync(gi, `${cur.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`);
    }
  } catch {
    /* la caché es una optimización */
  }
}

const isStub = (appDir: string): boolean => {
  try {
    const d = readStructured<{ states?: { id: string; route?: string }[] }>(join(chipDir(appDir), "states.yaml"));
    return (d?.states ?? []).length <= 1;
  } catch {
    return false;
  }
};

export interface AiPlanStage {
  stage: StageName;
  provider: string;
  model: string;
  willRun: boolean;
  reason: string;
  /** tamaño aproximado de lo que se le manda, en tokens (bytes/4), sin contar lo que la IA lea por su cuenta */
  promptTokens: number;
  /** invocaciones como máximo */
  max: number;
}
export interface AiPlan {
  stages: AiPlanStage[];
  maxInvocations: number;
  limits: AiRunSettings;
  scan: { framework: string; routes: number; modals: number; endpoints: number; unresolved: number; files: number };
  /** avisos que el usuario debería ver antes de lanzar (p. ej. un modelo sin definir en Copilot) */
  warnings: string[];
}

function decide(stage: StageName, scan: ScanResult, explicit: boolean, appDir: string, key: string, cache: Record<string, { key: string }>, force: boolean): { run: boolean; reason: string } {
  if (force) return { run: true, reason: "forzado" };
  if (cache[stage]?.key === key) return { run: false, reason: "sin cambios desde la última vez (caché)" };
  if (explicit) return { run: true, reason: "pedida expresamente" };
  const scanned = scan.routes.length > 0;
  if (stage === "flows" && scanned) {
    const states = (() => {
      try {
        return readStructured<{ states?: { kind: string }[] }>(join(chipDir(appDir), "states.yaml"))?.states ?? [];
      } catch {
        return [];
      }
    })();
    if (!states.some((s) => s.kind !== "page") && !scan.modals.length) return { run: false, reason: "los flujos por página ya los genera el código; no hay modales ni pestañas que recorrer" };
  }
  if (stage === "mocks" && scanned && !scan.networkFiles.length) return { run: false, reason: "el análisis no encontró llamadas de red; puedes revisar los mocks desde Proyecto" };
  return { run: true, reason: scanned ? "completa lo que el código no ve" : "sin análisis previo: la IA descubre" };
}

/** Qué hará «Generar con IA» y cuánto como máximo, sin ejecutar nada. */
export function planAi(appDir: string, stages?: StageName[], force = false): AiPlan {
  const cfg = loadAiConfig(appDir);
  const scan = scanApp(appDir);
  const cache = readCache(appDir);
  const order = (stages ?? (["discover", "flows", "mocks"] as StageName[])).filter((s) => s !== "repair");
  const warnings: string[] = [];
  const out: AiPlanStage[] = order.map((stage) => {
    const sc = cfg.stages[stage];
    const prompt = promptFor(stage, appDir, {}, cfg.settings.promptsDir);
    const scanned = scan.routes.length > 0;
    const d = decide(stage, scan, !!stages, appDir, stageKey(stage, scan, sc, promptFor(stage, appDir, { scanned }, cfg.settings.promptsDir), appDir), cache, force);
    if (sc && cfg.providers[sc.provider]?.type === "copilot" && !sc.model && d.run) warnings.push(`${stage}: Copilot sin modelo elegido usa el predeterminado de tu cuenta, que puede ser caro. Elige uno más barato en la pestaña IA.`);
    return { stage, provider: sc?.provider ?? "?", model: sc?.model ?? "", willRun: d.run, reason: d.reason, promptTokens: Math.ceil(Buffer.byteLength(prompt, "utf8") / 4), max: d.run ? 1 : 0 };
  });
  const maxInvocations = out.reduce((n, x) => n + x.max, 0) + cfg.settings.maxRepairs;
  return { stages: out, maxInvocations, limits: cfg.settings, scan: { framework: scan.framework, routes: scan.routes.length, modals: scan.modals.length, endpoints: scan.endpoints.length, unresolved: scan.unresolved.length, files: scan.sourceFiles.length }, warnings };
}

function stageKey(stage: StageName, scan: ScanResult, sc: StageConfig | undefined, prompt: string, appDir: string): string {
  // discover depende del código; flows y mocks, además, del catálogo del que parten.
  const catalog = stage === "discover" ? "" : stage === "flows" ? partHash(appDir, "states.yaml") : partHash(appDir, "states.yaml", "flows");
  return sha(stage, prompt, sc?.provider ?? "", sc?.model ?? "", scan.hash, catalog);
}

/** discover -> flows -> mocks, validando tras cada etapa y reparando solo si hace falta. */
export async function runAi(opts: AiRunOptions): Promise<{ ok: boolean; issues: string; runs: StageRun[]; warnings: string[] }> {
  const log = opts.log ?? (() => {});
  opts.signal?.throwIfAborted();
  const cfg = loadAiConfig(opts.appDir);
  const explicit = !!opts.stages;
  const stages = opts.stages ?? (["discover", "flows", "mocks"] as StageName[]);
  const runs: StageRun[] = [];
  const warnings: string[] = [];
  const limits: AiLimits = cfg.settings;

  // 1. Código, no IA: análisis estático + lo mecánico del catálogo
  const scan = scanApp(opts.appDir);
  const scanned = scan.routes.length > 0;
  log(`análisis del código: ${scan.framework}, ${scan.routes.length} ruta(s), ${scan.modals.length} modal(es), ${scan.endpoints.length} llamada(s) de red, ${scan.sourceFiles.length} fichero(s) propios${scan.unresolved.length ? `, ${scan.unresolved.length} sin resolver` : ""}`);
  const before = catalogHash(opts.appDir);
  if (!opts.dryRun) {
    try {
      mkdirSync(join(chipDir(opts.appDir), "ai"), { recursive: true });
      writeText(join(chipDir(opts.appDir), "ai", "scan.json"), scanContext(scan));
    } catch {
      /* sin carpeta .chipchop no hay nada que escribir */
    }
    if (stages.some((s) => s !== "repair")) {
      const g = generateCatalog(opts.appDir, scan);
      if (g.states.length || g.flows.length || g.mocks.length) log(`generado por código (sin IA): ${g.states.length} estado(s), ${g.flows.length} flujo(s), ${g.mocks.length} esqueleto(s) de mocks`);
    }
  }

  const cache = readCache(opts.appDir);
  const flags: Record<string, Set<string>> = {};
  const flagsFor = async (provider: ProviderConfig): Promise<Set<string>> => {
    if (provider.type === "custom") return new Set();
    const cmd = (await resolveCommand(provider.command ?? provider.type))?.path ?? provider.command ?? provider.type;
    return (flags[cmd] ??= await supportedFlags(cmd, opts.signal).catch(() => new Set<string>()));
  };

  const spend = (): { credits: number; usd: number } => ({
    credits: runs.reduce((n, r) => n + (r.usage?.aiCredits ?? 0), 0),
    usd: runs.reduce((n, r) => n + (r.usage?.costUsd ?? 0), 0),
  });
  const overBudget = (): string | null => {
    const t = spend();
    if (limits.maxRunAiCredits && t.credits > limits.maxRunAiCredits) return `se han gastado ${t.credits.toFixed(1)} AI credits y el tope de la generación es ${limits.maxRunAiCredits}`;
    if (limits.maxRunCostUsd && t.usd > limits.maxRunCostUsd) return `el coste informado es $${t.usd.toFixed(2)} y el tope de la generación es $${limits.maxRunCostUsd}`;
    return null;
  };

  const run = async (stage: StageName, vars: { extra?: string; problems?: string }): Promise<void> => {
    const sc = cfg.stages[stage];
    if (!sc) throw new Error(`no configuration for stage "${stage}"`);
    const provider = cfg.providers[sc.provider];
    if (!provider) throw new Error(`stage "${stage}" uses unknown provider "${sc.provider}"`);
    const caps: InvocationCaps = { flags: opts.dryRun ? new Set() : await flagsFor(provider), limits };
    const inv = buildInvocation(provider, sc, promptFor(stage, opts.appDir, { ...vars, scanned }, cfg.settings.promptsDir), caps);
    log(`== ${stage}: ${sc.provider}${sc.model ? ` / ${sc.model}` : ""}`);
    if (opts.dryRun) {
      log(`  would run: ${inv.command} ${inv.args.map((a) => (a.length > 60 ? `${a.slice(0, 57)}...` : a)).join(" ")}`);
      return;
    }
    if (provider.type === "copilot" && !sc.model) log("  aviso: sin modelo elegido, Copilot usa el predeterminado de tu cuenta (puede ser caro)");
    const t0 = Date.now();
    const r = await execInvocation(inv, opts.appDir, log, opts.signal);
    const rec: StageRun = { at: new Date().toISOString(), stage, provider: sc.provider, model: sc.model ?? "", ms: Date.now() - t0, ok: !opts.signal?.aborted && r.code === 0 && !r.isError, usage: r.usage };
    runs.push(rec);
    recordRun(opts.appDir, rec);
    log(`  uso: ${formatUsage(r.usage)} · ${(rec.ms / 1000).toFixed(0)} s`);
    opts.signal?.throwIfAborted();
    if (r.code !== 0) {
      const stderr = r.stderr.trim().split(/\r?\n/).find((line) => /(?:^|\s)error\b/i.test(line)) ?? r.stderr.trim();
      const detail = r.providerError || stderr.slice(0, 500) || (provider.type === "copilot" ? "Copilot no indicó el motivo. En IA, usa «Probar» en la etapa para comprobar la sesión y el modelo." : "");
      throw new Error(`${stage} stage failed (exit ${r.code})${detail ? `: ${detail}` : ""}`);
    }
    // Con exit 0 pero error informado (API caída, límite alcanzado) no se sigue pagando etapas.
    if (r.isError) throw new Error(`${stage} stage reported an error: ${r.providerError || r.stdout.trim().slice(0, 300) || "(sin detalle)"}`);
  };

  /** Valida y repara; devuelve los errores que quedan (vacío = catálogo bueno). Cada intento va solo con lo que falla. */
  const maxRepairs = stages.includes("repair") ? Math.max(1, cfg.settings.maxRepairs) : cfg.settings.maxRepairs;
  let repairsUsed = 0;
  let lastIssues = "";
  const settle = async (): Promise<string> => {
    for (;;) {
      opts.signal?.throwIfAborted();
      const errors = validatePreparedCatalog(opts.appDir, log).filter((x) => x.severity === "error");
      if (errors.length === 0) return "";
      const text = formatIssues(errors);
      if (opts.dryRun || repairsUsed >= maxRepairs) return text;
      if (text === lastIssues) {
        log("  la reparación no ha cambiado nada: no se reintenta");
        return text;
      }
      const why = overBudget();
      if (why) {
        log(`  presupuesto agotado (${why}): no se repara`);
        return text;
      }
      lastIssues = text;
      repairsUsed++;
      log(`validation found ${errors.length} problem(s); repair attempt ${repairsUsed}/${maxRepairs}`);
      // Copilot takes the prompt as an argument. Keep large diagnostics off the command line.
      if (Buffer.byteLength(text, "utf8") <= 4000) {
        await run("repair", { problems: text, extra: opts.extra });
        continue;
      }
      const dir = mkdtempSync(join(chipDir(opts.appDir), ".repair-"));
      try {
        writeFileSync(join(dir, "diagnostics.txt"), text, { mode: 0o600 });
        const path = `.chipchop/${basename(dir)}/diagnostics.txt`;
        const problems = `Read "${path}" for all ${errors.length} validation errors. Read it in sections if needed. Fix the catalog files listed there. Do not edit the diagnostics file.`;
        log(`  diagnósticos de reparación en ${path}`);
        await run("repair", { problems, extra: opts.extra });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };

  let aiRan = false;
  for (const s of stages) {
    opts.signal?.throwIfAborted();
    if (s === "repair") {
      if (opts.dryRun) await run(s, { extra: opts.extra });
      continue;
    }
    const sc = cfg.stages[s];
    const prompt = promptFor(s, opts.appDir, { scanned }, cfg.settings.promptsDir);
    let key = stageKey(s, scan, sc, prompt, opts.appDir);
    const d = decide(s, scan, explicit, opts.appDir, key, cache, !!opts.force);
    if (!d.run && !opts.dryRun) {
      log(`== ${s}: omitida — ${d.reason}`);
      continue;
    }
    // Un catálogo roto no se hereda: antes de seguir se arregla (o se corta).
    if (!opts.dryRun) {
      const broken = await settle();
      if (broken) return { ok: false, issues: broken, runs, warnings };
      const why = overBudget();
      if (why) {
        warnings.push(`Generación detenida antes de ${s}: ${why}.`);
        log(`  ${warnings[warnings.length - 1]}`);
        return { ok: false, issues: warnings.join("\n"), runs, warnings };
      }
      if (s !== "discover") key = stageKey(s, scan, sc, prompt, opts.appDir);
    }
    const h0 = catalogHash(opts.appDir);
    await run(s, { extra: opts.extra });
    if (opts.dryRun) continue;
    aiRan = true;
    if (catalogHash(opts.appDir) === h0) {
      const w = `La etapa ${s} no modificó ningún archivo del catálogo.`;
      warnings.push(w);
      log(`  aviso: ${w}`);
    }
    // La clave se calcula con las entradas de después de la etapa anterior, igual que en la próxima ejecución.
    cache[s] = { key, at: new Date().toISOString() };
  }
  if (opts.dryRun) return { ok: true, issues: "", runs, warnings };
  const issues = await settle();
  if (issues) return { ok: false, issues, runs, warnings };
  writeCache(opts.appDir, cache);
  if (aiRan && isStub(opts.appDir) && catalogHash(opts.appDir) === before) {
    const w = "La IA no cambió el catálogo: sigue siendo el de partida (una sola página). Revisa el registro y el modelo elegido.";
    return { ok: false, issues: w, runs, warnings: [...warnings, w] };
  }
  return { ok: true, issues: "", runs, warnings };
}

/** Small round-trip to confirm a provider answers with the configured model. */
export interface TestResult {
  ok: boolean;
  output: string;
  /** la herramienta responde bien sin indicar modelo: lo que falla es el modelo elegido */
  modelRejected?: boolean;
  /** lo que el programa escribió por stderr (el motivo real cuando falla) */
  stderr: string;
  /** consumo de la prueba, si el CLI lo informa */
  usage?: AiUsage | null;
  /** qué se ejecutó, para enseñarlo al usuario */
  command: string;
  args: string[];
  prompt: string;
  model: string;
  foundAt: string | null;
  ms: number;
  exitCode: number | null;
}

export async function testProvider(appDir: string, providerName: string, model?: string): Promise<TestResult> {
  const cfg = loadAiConfig(appDir);
  const p = cfg.providers[providerName];
  if (!p) throw new Error(`unknown provider "${providerName}"`);
  const prompt = "Reply with exactly: chip-chop-ok";
  const inv = buildInvocation({ ...p, allowedTools: [], allowTools: [], denyTools: ["shell", "write"] }, { provider: providerName, ...(model ? { model } : {}) }, prompt);
  const found = await resolveCommand(inv.command);
  const base = { command: inv.command, args: inv.args.map((a) => (a === prompt ? "<prompt>" : a)), prompt, model: model ?? "", foundAt: found?.path ?? null };
  const t0 = Date.now();
  try {
    const r = await execInvocation(inv, appDir, () => {});
    const good = r.code === 0 && r.stdout.includes("chip-chop-ok");
    if (!good && model) {
      // ¿falla la herramienta (sesión, red…) o solo ese modelo? Se prueba otra vez con el modelo por defecto.
      const inv2 = buildInvocation({ ...p, allowedTools: [], allowTools: [], denyTools: ["shell", "write"] }, { provider: providerName }, prompt);
      const r2 = await execInvocation(inv2, appDir, () => {}).catch(() => null);
      if (r2 && r2.code === 0 && r2.stdout.includes("chip-chop-ok")) return { ...base, ok: false, modelRejected: true, output: r.stdout.trim().slice(0, 800), stderr: r.stderr.trim().slice(-1200), ms: Date.now() - t0, exitCode: r.code, usage: r.usage };
    }
    return { ...base, ok: good, usage: r.usage, output: r.stdout.trim().slice(0, 800), stderr: r.stderr.trim().slice(-1200), ms: Date.now() - t0, exitCode: r.code };
  } catch (e) {
    return { ...base, ok: false, output: (e as Error).message, stderr: "", ms: Date.now() - t0, exitCode: null };
  }
}

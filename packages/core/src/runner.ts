import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { hasCatalog, loadCatalog, resolveConfig, type Catalog, type ResolvedConfig } from "./catalog.js";
import type { Config } from "./types.js";
import { readStructured } from "./fsutil.js";
import { findFirst } from "./catalog.js";
import { chipDir } from "./paths.js";
import { setTimeout as delay } from "node:timers/promises";
import { installedByModernNpm, installScripts, markForOldNpm, modulesMismatches, nativePackages } from "./installed-modules.js";
import { stopChildTree } from "./process-tree.js";
import { inspectStaticEntries, legacyStaticDir, resolveLegacyRoot, serveStatic, StaticEntryError } from "./static-server.js";
import { installedNodeVersion, matchesNodeVersion, resolveCommand, versionOf } from "./tools.js";
import { angularJsEntry, chooseRuntimeEntry, entryLocation, projectRuntime } from "./runtime.js";

export interface Target {
  label: string;
  ref?: string;
  commit?: string;
  url?: string;
}

export interface PrepareOptions {
  hostAppDir: string;
  target: Target;
  catalog: "auto" | "cwd" | "ref";
  install: boolean;
  keepWorktree: boolean;
  allowAiRuntime?: boolean;
  signal?: AbortSignal;
  log: (line: string) => void;
}

export interface PreparedTarget {
  label: string;
  ref?: string;
  commit?: string;
  baseUrl: string;
  catalogSource: "cwd" | "ref";
  catalog: Catalog;
  cleanup(): Promise<void>;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
export function resolveCommit(appDir: string, ref: string): string {
  return git(appDir, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
}

export function listRefs(appDir: string): { branches: string[]; tags: string[]; current?: string } {
  const lines = (a: string[]): string[] => {
    try {
      return git(appDir, a).split("\n").map((s) => s.trim()).filter(Boolean);
    } catch {
      return [];
    }
  };
  let current: string | undefined;
  try {
    current = git(appDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  } catch {
    current = undefined;
  }
  return {
    branches: lines(["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"]).filter((b) => !b.endsWith("/HEAD")),
    tags: lines(["tag", "--list"]),
    ...(current ? { current } : {}),
  };
}

const usedPorts = new Set<number>();

/** A free port that this process has not handed out before (a just-killed server may still hold the old one). */
export async function freePort(): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const p = await probePort();
    if (!usedPorts.has(p)) {
      usedPorts.add(p);
      return p;
    }
  }
  throw new Error("could not find an unused port");
}

function probePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function nodePin(directory: string): string | undefined {
  const file = join(directory, ".nvmrc");
  return lstatSync(file, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(file, "utf8").split("#")[0]?.trim() || undefined
    : undefined;
}

export async function projectEnv(nodeVersion: string | undefined, toolName: "npm" | "node" | undefined, log: (l: string) => void, signal?: AbortSignal): Promise<NodeJS.ProcessEnv> {
  if (!nodeVersion && !toolName) return process.env;
  const needsNpm = toolName === "npm";
  const nvm = join(process.env.NVM_DIR || join(homedir(), ".nvm"), "nvm.sh");
  const found = !nodeVersion && toolName ? await resolveCommand(toolName) : undefined;
  if (found?.via === "path" && (!needsNpm || (await resolveCommand("node"))?.via === "path")) return process.env;

  if (nodeVersion && !/^(?:v?\d+(?:\.\d+){0,2}|lts\/(?:[a-z][a-z0-9-]*|\*)|node|stable|default|system)$/i.test(nodeVersion)) {
    throw new Error("La versión de Node debe ser un número de versión o un alias de nvm, por ejemplo 14, 22.14.0 o lts/*.");
  }
  if (process.platform !== "win32" && existsSync(nvm)) {
    const node = await new Promise<string>((resolve) => {
      execFile("bash", ["-c", '. "$1" --no-use && nvm which "$2"', "chip-chop", nvm, nodeVersion ?? "default"], { timeout: 5000, signal }, (error, stdout) => {
        resolve(error ? "" : stdout.trim());
      });
    });
    signal?.throwIfAborted();
    if (isAbsolute(node) && existsSync(node) && (!needsNpm || existsSync(join(dirname(node), "npm")))) {
      log(`Entorno del proyecto: Node ${nodeVersion ?? "predeterminado de nvm"} en ${dirname(node)}.`);
      return { ...process.env, PATH: [dirname(node), process.env.PATH].filter(Boolean).join(delimiter) };
    }
  }
  if (nodeVersion && /^v?\d+(?:\.\d+){0,2}$/i.test(nodeVersion)) {
    const bin = await installedNodeVersion(nodeVersion, needsNpm, signal);
    if (bin) {
      log(`Entorno del proyecto: Node ${nodeVersion} en ${bin}.`);
      return { ...process.env, PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter) };
    }
  }
  const tool = found ?? await resolveCommand(toolName ?? "node");
  if (!tool && needsNpm) throw new Error(nodeVersion
    ? `No se encontró npm para Node ${nodeVersion}. Instala esa versión con npm y vuelve a validar.`
    : "No se encontró npm. Instala Node.js con npm o abre Chip Chop desde una terminal donde npm funcione.");
  const node = (tool && await resolveCommand(join(dirname(tool.path), "node"))) ?? await resolveCommand("node");
  if (needsNpm && !node) throw new Error("Se encontró npm, pero falta el ejecutable de Node.js. Comprueba tu instalación de Node.js.");
  if (!nodeVersion && toolName === "node" && !node) throw new Error("No se encontró Node.js. Instálalo o abre Chip Chop desde una terminal donde node funcione.");
  if (nodeVersion) {
    const installed = node && await versionOf(node.path, ["--version"], signal);
    signal?.throwIfAborted();
    if (!matchesNodeVersion(nodeVersion, installed)) {
      throw new Error(`El proyecto requiere Node ${nodeVersion}${installed ? ` y la versión encontrada es ${installed}` : ""}. Instala la versión requerida con tu gestor de Node y vuelve a validar.`);
    }
    if (node && needsNpm && !(await resolveCommand(join(dirname(node.path), "npm")))) {
      throw new Error(`Se encontró Node ${nodeVersion}, pero su instalación no incluye npm. Instala esa versión con npm y vuelve a validar.`);
    }
  }
  signal?.throwIfAborted();
  if (!tool || !node) return process.env;
  const dirs = [...new Set([dirname(node.path), dirname(tool.path)])];
  if (nodeVersion || tool.via !== "path") log(`Entorno del proyecto: Node${nodeVersion ? " " + nodeVersion : ""} en ${dirs.join(", ")}.`);
  return { ...process.env, PATH: [...dirs, process.env.PATH].filter(Boolean).join(delimiter) };
}

class ShellError extends Error {
  constructor(command: string, readonly code: number | null) {
    super(`command failed (${code}): ${command}`);
  }
}

export function runShell(command: string, cwd: string, log: (l: string) => void, signal?: AbortSignal, env = process.env): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    log(`$ ${command}`);
    signal?.throwIfAborted();
    const child = spawn(command, { cwd, shell: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env });
    const pipe = (chunk: Buffer): void => {
      for (const line of chunk.toString().split(/\r?\n/)) if (line.trim()) log(`  ${line}`);
    };
    let killing: Promise<void> | undefined;
    const abort = () => { killing = stopChildTree(child); };
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", pipe);
    child.stderr.on("data", pipe);
    child.once("error", reject);
    child.once("close", async (code) => {
      signal?.removeEventListener("abort", abort);
      await killing;
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(new ShellError(command, code));
    });
  });
}

/**
 * An untracked `.npmrc` (private registries, tokens) is not in the worktree, so the install would run without it.
 * Copies it where the branch has none. The caller removes the copies, so neither the build nor the server sees them.
 */
function lendNpmrc(folders: { from: string; to: string }[]): { paths: string[]; remove(): void } {
  const paths: string[] = [];
  const remove = (): void => { for (const path of paths) rmSync(path, { force: true }); };
  try {
    for (const { from, to } of folders) {
      const source = join(from, ".npmrc");
      const copy = join(to, ".npmrc");
      if (!existsSync(source) || !existsSync(to) || lstatSync(copy, { throwIfNoEntry: false })) continue;
      copyFileSync(source, copy, constants.COPYFILE_EXCL);
      paths.push(copy);
      chmodSync(copy, 0o600);
    }
  } catch (e) {
    remove();
    throw e;
  }
  return { paths, remove };
}

/** Copies the dependencies already installed in the project. A copy, because builds write inside node_modules. */
async function lendModules(from: string, to: string, log: (l: string) => void): Promise<boolean> {
  const copy = join(to, "node_modules");
  try {
    rmSync(copy, { recursive: true, force: true });
    await cp(realpathSync(join(from, "node_modules")), copy, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    markForOldNpm(to);
    return true;
  } catch (e) {
    rmSync(copy, { recursive: true, force: true });
    log(`No se pudo copiar node_modules: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

const nodeMajor = (pin: string | undefined): string | undefined => /^v?(\d+)/.exec(pin ?? "")?.[1] ?? pin;

/** Private packages are nearly always scoped: they go first, because they are the ones a registry can refuse. */
function listed(reasons: string[], limit = 5): string {
  const sorted = [...reasons.filter((reason) => reason.includes("@")), ...reasons.filter((reason) => !reason.includes("@"))];
  return sorted.slice(0, limit).join("; ") + (reasons.length > limit ? `; y ${reasons.length - limit} más` : "");
}

/** Explains an install that a registry refused for lack of valid credentials; undefined for any other failure. */
export function registryAuthHint(output: string): string | undefined {
  if (!/\bE401\b|\bENEEDAUTH\b|_FETCH_401\b|\b401 Unauthorized\b|Unable to authenticate/i.test(output)) return undefined;
  const host = /(?:realm="|401 Unauthorized[^\n]*?)https?:\/\/(?:[^\s"/@]*@)?([^\s"/]+)/i.exec(output)?.[1];
  return `El registro ${host ? `privado ${host}` : "de paquetes"} pide autenticación: falta el token o ya no es válido. `
    + "Tiene que estar en tu ~/.npmrc o en el .npmrc del proyecto. Para comprobarlo, copia la carpeta del proyecto entera, borra node_modules en la copia y ejecuta ahí la misma instalación con la misma versión de Node.";
}

async function waitForUrl(url: string, timeoutMs: number, failure: () => string | undefined, successOnly = false, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const error = failure();
    if (error) throw new Error(error);
    // On Windows "localhost" can resolve to ::1 while the dev server listens on IPv4 only (or the reverse).
    for (const candidate of new Set([url, url.replace("//localhost", "//127.0.0.1")])) {
      let status: number;
      try {
        const timeout = AbortSignal.timeout(3000);
        const res = await fetch(candidate, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        status = res.status;
        await res.body?.cancel();
      } catch {
        continue;
      }
      if (successOnly && (status < 200 || status >= 300)) {
        throw new Error(`La ruta de comprobación ${url} devolvió HTTP ${status}. Revisa la carpeta del build y serve.readyPath.`);
      }
      if (status < 500) return;
    }
    await delay(400, undefined, { signal });
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${url}`);
}

function readConfigOnly(appDir: string): ResolvedConfig | undefined {
  const f = findFirst(chipDir(appDir), "config");
  return f ? resolveConfig(readStructured<Config>(f)) : undefined;
}

export async function prepareTarget(opts: PrepareOptions): Promise<PreparedTarget> {
  const { hostAppDir, target, log, signal } = opts;
  signal?.throwIfAborted();

  // An app that is already running: nothing to build or serve.
  if (target.url) {
    return {
      label: target.label,
      baseUrl: target.url.replace(/\/+$/, ""),
      catalogSource: "cwd",
      catalog: loadCatalog(hostAppDir),
      cleanup: async () => {},
    };
  }

  const ref = target.ref;
  if (!ref) throw new Error(`target "${target.label}" needs a ref or a url`);

  // Windows may mix 8.3 short names (RUNNER~1) and long names; resolve both sides to the same form.
  const gitRoot = realpathSync.native(git(hostAppDir, ["rev-parse", "--show-toplevel"]));
  const rel = relative(gitRoot, realpathSync.native(hostAppDir));
  const revision = resolveCommit(hostAppDir, target.commit ?? ref);
  const commit = revision;
  const worktree = mkdtempSync(join(tmpdir(), "chip-chop-wt-"));
  log(`checking out ${ref} (${commit.slice(0, 7)})`);
  git(gitRoot, ["worktree", "add", "--detach", "--force", worktree, revision]);
  const appDir = join(worktree, rel);

  let server: ChildProcess | undefined;
  let stopStatic: (() => Promise<void>) | undefined;
  const cleanup = async (): Promise<void> => {
    if (stopStatic) await stopStatic();
    if (server) await stopChildTree(server);
    if (!opts.keepWorktree) {
      try {
        git(gitRoot, ["worktree", "remove", "--force", worktree]);
      } catch {
        rmSync(worktree, { recursive: true, force: true });
      }
    } else {
      log(`worktree kept at ${worktree}`);
    }
  };

  let phase = "leer el catálogo";
  try {
    const useRef = opts.catalog === "ref" || (opts.catalog === "auto" && hasCatalog(appDir));
    const catalogSource: "cwd" | "ref" = useRef ? "ref" : "cwd";
    const catalog = useRef ? loadCatalog(appDir) : loadCatalog(hostAppDir);
    const shared = catalog.config;
    // When the catalog comes from a branch, explicit workspace recipes still apply to that ref.
    const workspaceOverrides = useRef ? readConfigOnly(hostAppDir)?.branchOverrides : undefined;
    const override = workspaceOverrides && Object.hasOwn(workspaceOverrides, ref) ? workspaceOverrides[ref]
      : shared.branchOverrides && Object.hasOwn(shared.branchOverrides, ref) ? shared.branchOverrides[ref] : undefined;
    const effective = override ? { ...shared, build: { ...shared.build, ...override.build }, serve: override.serve ?? shared.serve } : shared;
    phase = "detectar cómo ejecutar la rama";
    const runtime = projectRuntime(appDir, effective, override);
    const config = runtime.config;
    log(`catalog taken from ${catalogSource === "ref" ? "the ref" : "the working directory"}`);
    if (runtime.autoRoot || config.executionMode === "auto") log(`Configuración de ${ref}: ${config.build?.command || "sin compilación"} · ${config.serve.command || "servidor estático"}.`);

    const buildCwd = join(appDir, config.build?.cwd ?? ".");
    const legacyDir = legacyStaticDir(config.serve.command, config.serve.url);
    const commands = [opts.install && config.build?.install, config.build?.command, config.serve.staticDir === undefined && legacyDir === undefined && config.serve.command]
      .filter((command): command is string => typeof command === "string" && !!command);
    const nodeTool = commands.some((command) => /(?:^|[;&|])\s*(?:npm|npx)\b/.test(command)) ? "npm"
      : commands.some((command) => /(?:^|[;&|])\s*node\b/.test(command)) ? "node" : undefined;
    phase = "preparar Node.js";
    const pin = commands.length ? config.build?.nodeVersion || nodePin(buildCwd) || (buildCwd !== appDir ? nodePin(appDir) : undefined) : undefined;
    const ownPin = nodePin(buildCwd) ?? nodePin(appDir);
    if (config.build?.nodeVersion && ownPin && nodeMajor(ownPin) !== nodeMajor(pin)) log(`La configuración de ${ref} usa Node ${pin}, aunque el .nvmrc de la rama pide ${ownPin}.`);
    const env = await projectEnv(pin, nodeTool, log, signal).catch((e: unknown) => {
      signal?.throwIfAborted();
      if (!pin || config.build?.nodeVersion) throw e;
      // The saved configuration is per ref: the one of the local branch does not reach its remote.
      const local = ref.replace(/^origin\//, "");
      const saved = local !== ref ? (workspaceOverrides ?? shared.branchOverrides)?.[local]?.build?.nodeVersion : undefined;
      throw new Error(`${e instanceof Error ? e.message : String(e)} Esa versión la pide el .nvmrc de la rama. Puedes elegir otra para ${ref} en «Configuración de ejecución»${saved ? `, como el Node ${saved} que ya tiene ${local}` : ""}.`, { cause: e });
    });
    let reused = false;
    if (opts.install && config.build?.install) {
      phase = "instalar las dependencias";
      const inst = config.build.install;
      const hostBuildCwd = join(hostAppDir, config.build.cwd ?? ".");
      const ownModules = existsSync(join(buildCwd, "node_modules"));
      const hasModules = existsSync(join(hostBuildCwd, "node_modules"));
      const mismatches = !ownModules && hasModules ? modulesMismatches(hostBuildCwd, buildCwd) : [];
      if (!ownModules && hasModules && /^\s*npm\s+(?:ci|install|i)(?:\s+--?[\w-]+(?:=\S+)?)*\s*$/.test(inst)) {
        if (mismatches.length) log(`No se reutiliza el node_modules de tu carpeta: ${listed(mismatches)}.`);
        else {
          log("Las dependencias de la rama ya están instaladas en tu carpeta: se copia su node_modules en vez de descargarlas.");
          reused = await lendModules(hostBuildCwd, buildCwd, log);
          signal?.throwIfAborted();
        }
      }
      if (reused) {
        const hostPin = nodePin(hostBuildCwd) ?? nodePin(hostAppDir) ?? shared.build?.nodeVersion;
        const otherNode = nodeMajor(pin) !== nodeMajor(hostPin) || (installedByModernNpm(buildCwd) && Number(nodeMajor(pin)) < 15);
        const native = otherNode ? nativePackages(buildCwd) : [];
        if (native.length) {
          log(`Se instalaron con otra versión de Node: se recompila ${native.join(", ")}.`);
          await runShell(`npm rebuild ${native.join(" ")}`, buildCwd, log, signal, env).catch((e: unknown) => {
            signal?.throwIfAborted();
            log(`No se pudo recompilar: ${e instanceof Error ? e.message : String(e)}. Se intenta compilar igualmente.`);
          });
        }
        for (const script of installScripts(buildCwd)) await runShell(`npm run ${script}`, buildCwd, log, signal, env);
      }
      const npmrc = reused ? { paths: [], remove: () => {} } : lendNpmrc([{ from: hostBuildCwd, to: buildCwd }, { from: hostAppDir, to: appDir }, { from: gitRoot, to: worktree }]);
      if (npmrc.paths.length) log("Se usa el .npmrc de tu carpeta, que no está en la rama, solo para instalar las dependencias.");
      // `npm ci` borra node_modules y exige un package-lock.json al día con package.json; `npm install`, no.
      const npmInstall = inst.replace(/\bnpm\s+ci\b/, "npm install");
      let output = "";
      const install = (command: string): Promise<void> => {
        output = "";
        return runShell(command, buildCwd, (line) => {
          output = (output + line + "\n").slice(-20_000);
          log(line);
        }, signal, env);
      };
      const refused = (e: unknown): boolean => e instanceof ShellError && !!registryAuthHint(output);
      try {
        try {
          if (!reused) await install(inst);
        } catch (e) {
          signal?.throwIfAborted();
          if (!(e instanceof ShellError) || e.code === 127 || e.code === 126 || npmInstall === inst || refused(e)) throw e;
          log("npm ci ha fallado (suele ser un package-lock.json ausente o desincronizado en esta rama); reintento con npm install");
          await install(npmInstall);
        }
      } catch (e) {
        signal?.throwIfAborted();
        if (!refused(e)) throw e;
        const explain = (error: unknown): unknown => refused(error) ? new Error(`${(error as Error).message}. ${registryAuthHint(output)}`, { cause: error }) : error;
        let lent = false;
        if (!reused && !ownModules && /\bnpm\s+(?:install|i)\b/.test(npmInstall)) {
          if (hasModules) {
            log("El registro ha rechazado el acceso. Se copia el node_modules de tu carpeta y se repite la instalación; tu carpeta no cambia.");
            lent = await lendModules(hostBuildCwd, buildCwd, log);
          } else log("El registro ha rechazado el acceso y tu carpeta no tiene node_modules que reutilizar.");
        }
        signal?.throwIfAborted();
        if (!lent) throw explain(e);
        try {
          await install(npmInstall);
        } catch (again) {
          signal?.throwIfAborted();
          const error = explain(again);
          throw refused(again) && mismatches.length ? new Error(`${(error as Error).message} En tu node_modules, respecto a la rama: ${listed(mismatches)}.`, { cause: again }) : error;
        }
      } finally {
        npmrc.remove();
      }
    }
    const findStaticRoot = runtime.autoRoot || (config.serve.staticDir === undefined && legacyDir === "." && (!config.serve.readyPath || config.serve.readyPath === "/"));
    const beforeBuild = findStaticRoot && config.build?.command ? await inspectStaticEntries(appDir, signal) : undefined;
    if (config.build?.command) {
      phase = "compilar";
      try {
        await runShell(config.build.command, buildCwd, log, signal, env);
      } catch (e) {
        signal?.throwIfAborted();
        if (!reused || !(e instanceof ShellError)) throw e;
        throw new Error(`${e.message}. Se ha usado una copia del node_modules de tu carpeta. Si ahí tampoco compila, reinstala las dependencias; si borras node_modules, Chip Chop las instala desde cero.`, { cause: e });
      }
    }

    phase = "arrancar el servidor";
    signal?.throwIfAborted();
    const port = await freePort();
    signal?.throwIfAborted();
    const baseUrl = config.serve.url.replace(/\{port\}/g, String(port)).replace(/\/+$/, "");
    const readyUrl = baseUrl + (config.serve.readyPath ?? "/");
    let staticDir = config.serve.staticDir ?? legacyDir;
    let entryFile: string | undefined, fallbackCommand: string | undefined;
    if (findStaticRoot) {
      try {
        staticDir = await resolveLegacyRoot(appDir, beforeBuild, signal, runtime.autoRoot && !!config.build?.command);
        if (staticDir !== ".") log(`Se encontró index.html en «${staticDir}» tras compilar ${ref}.`);
      } catch (e) {
        if (!(e instanceof StaticEntryError)) throw e;
        const generated = e.changed.length === 1 && e.entries.includes(e.changed[0]!) ? e.changed[0] : undefined;
        const shell = runtime.autoRoot && config.framework === "angularjs" ? angularJsEntry(appDir, e.entries) : undefined;
        const pick = generated ?? shell ?? (opts.allowAiRuntime && runtime.autoRoot
          ? await chooseRuntimeEntry(hostAppDir, appDir, buildCwd, e.entries, log, signal) : undefined);
        if (pick) {
          const entry = entryLocation(pick);
          staticDir = entry.directory;
          entryFile = entry.file;
          log(`Página de inicio de ${ref}: ${pick}.`);
        } else if (runtime.fallback) {
          log("La compilación no dejó una página estática inequívoca. Se probará el servidor de desarrollo definido en package.json.");
          staticDir = undefined;
          fallbackCommand = runtime.fallback;
        } else throw e;
      }
    }
    signal?.throwIfAborted();
    if (staticDir !== undefined) {
      if (!/^http:\/\/(?:localhost|127\.0\.0\.1):\{port\}\/?$/.test(config.serve.url)) {
        throw new Error("serve.staticDir necesita serve.url: http://localhost:{port}");
      }
      log(`Sirviendo «${staticDir}» con el servidor local de Chip Chop`);
      stopStatic = await serveStatic(appDir, staticDir, port, entryFile, runtime.historyFallback, log);
      await waitForUrl(readyUrl, Math.min(config.serve.timeoutMs ?? 120000, 5000), () => undefined, true, signal);
    } else {
      const serveCmd = (fallbackCommand ?? config.serve.command)?.replace(/\{port\}/g, String(port));
      if (!serveCmd) throw new Error("Falta configurar serve.command o serve.staticDir.");
      log(`serving: ${serveCmd}`);
      const child = server = spawn(serveCmd, {
        cwd: config.executionMode === "auto" || fallbackCommand ? buildCwd : appDir,
        shell: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...env, PORT: String(port) },
      });
      let stderr = "";
      let error: Error | undefined;
      child.stdout?.resume();
      child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
      child.on("error", (e) => { error = e; });
      await waitForUrl(readyUrl, config.serve.timeoutMs ?? 120000, () => {
        const code = child.exitCode ?? child.signalCode;
        if (error) return `No se pudo ejecutar «${serveCmd}»: ${error.message}`;
        if (code !== null) return `El servidor se cerró antes de responder (código ${code}). Comando: ${serveCmd}${stderr.trim() ? `\n${stderr.trim()}` : ""}`;
      }, false, signal);
    }
    signal?.throwIfAborted();
    log(`ready at ${baseUrl}`);

    return { label: target.label, ref, commit, baseUrl, catalogSource, catalog, cleanup };
  } catch (e) {
    await cleanup();
    signal?.throwIfAborted();
    throw new Error(`${ref}: fallo al ${phase}. ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
}

export { readConfigOnly };

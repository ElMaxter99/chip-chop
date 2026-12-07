import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { hasCatalog, loadCatalog, resolveConfig, type Catalog, type ResolvedConfig } from "./catalog.js";
import type { Config } from "./types.js";
import { readStructured } from "./fsutil.js";
import { findFirst } from "./catalog.js";
import { chipDir } from "./paths.js";
import { setTimeout as delay } from "node:timers/promises";
import { stopChildTree } from "./process-tree.js";
import { legacyStaticDir, resolveLegacyRoot, serveStatic } from "./static-server.js";

export interface Target {
  label: string;
  ref?: string;
  url?: string;
}

export interface PrepareOptions {
  hostAppDir: string;
  target: Target;
  catalog: "auto" | "cwd" | "ref";
  install: boolean;
  keepWorktree: boolean;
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

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Wraps a command so it runs under another Node version through nvm (POSIX only). */
function withNode(command: string, nodeVersion: string | undefined, log: (l: string) => void): string {
  if (!nodeVersion) return command;
  const major = process.version.replace(/^v/, "").split(".")[0];
  if (major === nodeVersion.split(".")[0]) return command;
  if (process.platform === "win32") {
    log(`warning: build.nodeVersion=${nodeVersion} is ignored on Windows; run chip-chop under that Node version instead`);
    return command;
  }
  const script = `. "\${NVM_DIR:-$HOME/.nvm}/nvm.sh" >/dev/null 2>&1 && nvm use ${nodeVersion} >/dev/null && ${command}`;
  return `bash -c ${shq(script)}`;
}

export function runShell(command: string, cwd: string, log: (l: string) => void, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    log(`$ ${command}`);
    signal?.throwIfAborted();
    const child = spawn(command, { cwd, shell: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: process.env });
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
      else reject(new Error(`command failed (${code}): ${command}`));
    });
  });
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
  const revision = git(hostAppDir, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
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
    const config = catalog.config;
    log(`catalog taken from ${catalogSource === "ref" ? "the ref" : "the working directory"}`);

    const buildCwd = join(appDir, config.build?.cwd ?? ".");
    if (opts.install && config.build?.install) {
      phase = "instalar las dependencias";
      const inst = config.build.install;
      try {
        await runShell(withNode(inst, config.build.nodeVersion, log), buildCwd, log, signal);
      } catch (e) {
        signal?.throwIfAborted();
        // `npm ci` exige un package-lock.json al día con package.json; si la rama no lo cumple, `npm install` sí funciona.
        if (!/\bnpm\s+ci\b/.test(inst)) throw e;
        log("npm ci ha fallado (suele ser un package-lock.json ausente o desincronizado en esta rama); reintento con npm install");
        await runShell(withNode(inst.replace(/\bnpm\s+ci\b/, "npm install"), config.build.nodeVersion, log), buildCwd, log, signal);
      }
    }
    if (config.build?.command) {
      phase = "compilar";
      await runShell(withNode(config.build.command, config.build.nodeVersion, log), buildCwd, log, signal);
    }

    phase = "arrancar el servidor";
    signal?.throwIfAborted();
    const port = await freePort();
    signal?.throwIfAborted();
    const baseUrl = config.serve.url.replace(/\{port\}/g, String(port)).replace(/\/+$/, "");
    const readyUrl = baseUrl + (config.serve.readyPath ?? "/");
    const legacyDir = legacyStaticDir(config.serve.command, config.serve.url);
    let staticDir = config.serve.staticDir ?? legacyDir;
    if (staticDir !== undefined) {
      if (!/^http:\/\/(?:localhost|127\.0\.0\.1):\{port\}\/?$/.test(config.serve.url)) {
        throw new Error("serve.staticDir necesita serve.url: http://localhost:{port}");
      }
      if (config.serve.staticDir === undefined && legacyDir === "." && (!config.serve.readyPath || config.serve.readyPath === "/")) {
        staticDir = await resolveLegacyRoot(appDir);
        if (staticDir !== ".") log(`Se encontró index.html en «${staticDir}» tras compilar ${ref}.`);
      }
      signal?.throwIfAborted();
      log(`Sirviendo «${staticDir}» con el servidor local de Chip Chop`);
      stopStatic = await serveStatic(appDir, staticDir, port);
      await waitForUrl(readyUrl, Math.min(config.serve.timeoutMs ?? 120000, 5000), () => undefined, true, signal);
    } else {
      const serveCmd = config.serve.command?.replace(/\{port\}/g, String(port));
      if (!serveCmd) throw new Error("Falta configurar serve.command o serve.staticDir.");
      log(`serving: ${serveCmd}`);
      const child = server = spawn(serveCmd, {
        cwd: appDir,
        shell: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PORT: String(port) },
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

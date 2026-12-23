import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildFingerprint, contentHash, recipeHash, type BuildRecipe, type ContentHash, type PhaseName, type RuntimeFailure, type RuntimeFailureCode,
  type RuntimeIsolation, type RuntimeLifecycle, type RuntimeProvider, type RuntimeRequest, type RuntimeSession, type RuntimeSessionInfo, type SourceTree,
} from "../contracts/index.js";
import { createMetricsRecorder } from "../metrics/recorder.js";
import { freePort } from "../runner.js";
import { listStaticFiles, serveStatic } from "../static-server.js";
import { copyTree, findBuild, publishBuild, sweepBuilds } from "./build-cache.js";
import { runCommand, startCommand, type RunningCommand } from "./command.js";
import { commandEnv, recipeCommands, resolveTools, type ProjectTools } from "./environment.js";
import { addWorktree, git, isFullSha, openRepository, prepareCacheDir, removeDir, removeWorktree, sweepWorktrees, type Repository } from "./git.js";
import { gitSourceTree } from "./git-tree.js";
import { createRedactor } from "./redact.js";
import { exposePort, openSandbox, type Sandbox } from "./sandbox.js";
import { confirmStaticFiles } from "./static-resources.js";
import { openWindowsJob, type WindowsJob } from "./windows-job.js";

export interface GitRuntimeOptions {
  /** Names of extra host variables for the install command only, e.g. a private registry token. */
  passEnv?: readonly string[];
  /** Limit for install and for build, each. Default: 20 minutes. */
  commandTimeoutMs?: number;
  /** How long the app may take to answer. Default: 2 minutes. */
  readyTimeoutMs?: number;
}

/** What `whenReady` rejects with: an Error that also has the fields of RuntimeFailure. */
export class RuntimeFailureError extends Error implements RuntimeFailure {
  readonly phase: RuntimeLifecycle;
  readonly code: RuntimeFailureCode;
  readonly logTail: string[];
  readonly hint?: string;
  constructor(readonly failure: RuntimeFailure) {
    super(failure.message);
    this.name = "RuntimeFailureError";
    this.phase = failure.phase;
    this.code = failure.code;
    this.logTail = failure.logTail;
    if (failure.hint !== undefined) this.hint = failure.hint;
  }
}

/** An expected failure, before it is redacted and joined to the log. */
class Failure extends Error {
  constructor(readonly code: RuntimeFailureCode, message: string, readonly hint?: string) {
    super(message);
  }
}

const tailLines = 40;
const lockfiles = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "bower.json"];
const localUrl = /^http:\/\/(?:localhost|127\.0\.0\.1):\{port\}(?:\/[^?#]*)?$/;
const networkError = /\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENOTCACHED|getaddrinfo)\b|(?:connect ECONNREFUSED|proxy).*127\.0\.0\.1:9\b/;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function isRelPath(path: string): boolean {
  return !!path && !isAbsolute(path) && !/^[a-z]:|\\/i.test(path) && !path.split("/").includes("..");
}

function checkConsent({ consent, recipe, revision }: RuntimeRequest): void {
  const hint = "Muestra los comandos de la receta, pide permiso para ejecutarlos y vuelve a arrancar.";
  if (consent?.scope !== "execute") throw new Failure("consent-missing", "Falta el permiso para ejecutar los comandos del proyecto.", hint);
  const hash = recipeHash(recipe);
  if (consent.recipeHash !== hash) throw new Failure("consent-missing", "El permiso se dio para otra receta de arranque.", hint);
  if (revision.buildRecipeHash !== hash) throw new Failure("consent-missing", "La receta no es la que tiene asociada esta revisión.", "Vuelve a calcular la revisión con la receta actual.");
  const missing = recipeCommands(recipe).filter((command) => !consent.commands.includes(command));
  if (missing.length) throw new Failure("consent-missing", `Comandos sin permiso: ${missing.join(" · ")}`, hint);
}

function checkRecipe(recipe: BuildRecipe): void {
  if (recipe.cwd !== undefined && !isRelPath(recipe.cwd)) throw new Failure("checkout-failed", "recipe.cwd debe ser una carpeta dentro del repositorio.");
  const { serve } = recipe;
  if (serve.kind === "static") {
    if (!isRelPath(serve.dir) || (serve.entry !== undefined && !isRelPath(serve.entry))) throw new Failure("boot-failed", "serve.dir y serve.entry deben estar dentro del repositorio.");
    return;
  }
  const hint = "Usa una dirección como http://localhost:{port} y pasa {port} (o la variable PORT) al servidor.";
  if (!localUrl.test(serve.url)) throw new Failure("boot-failed", "serve.url debe ser una dirección local con {port}.", hint);
  if (serve.readyPath !== undefined && !serve.readyPath.startsWith("/")) throw new Failure("boot-failed", "serve.readyPath debe empezar por «/».", hint);
}

export class GitRuntimeSession implements RuntimeSession {
  private readonly id = `rs-${randomUUID()}`;
  private lifecycle: RuntimeLifecycle = "pending";
  private readonly recorder: ReturnType<typeof createMetricsRecorder>;
  private readonly controller = new AbortController();
  private readonly redact = createRedactor();
  private readonly tail: string[] = [];
  private readonly recipeHash: string;
  private fingerprint: string;
  private reusedBuild = false;
  private isolationLevel: RuntimeIsolation = "pending";
  private served: { root: string; files?: Promise<string[]> } | undefined;
  private baseUrl: string | undefined;
  private failure: RuntimeFailure | undefined;
  private tools: ProjectTools = { path: process.env.PATH ?? process.env.Path ?? "" };
  private repo: Repository | undefined;
  private worktree: string | undefined;
  private home: string | undefined;
  private sandbox: Sandbox | undefined;
  private oldWebpack: string | undefined;
  private createReactApp = false;
  private job?: WindowsJob;
  private server: RunningCommand | undefined;
  private cancelReason = "Arranque cancelado.";
  private readonly closers: (() => Promise<void>)[] = [];
  private ending: Promise<void> | undefined;
  private readonly settled: Promise<void>;
  private readonly onAbort = (): void => { void this.cancel(); };

  constructor(private readonly request: RuntimeRequest, private readonly options: GitRuntimeOptions) {
    const { revision, recipe } = request;
    this.recipeHash = recipeHash(recipe);
    // Provisional until the commit is read: tool versions and lockfile are not known yet.
    this.fingerprint = buildFingerprint({ commit: revision.commit, recipeHash: this.recipeHash });
    this.recorder = createMetricsRecorder({ runId: this.id, engine: "v2", command: "runtime", repoId: revision.repoId, commits: [revision.commit], chipchop: "" });
    if (request.signal?.aborted) this.controller.abort(new DOMException("cancelled", "AbortError"));
    else request.signal?.addEventListener("abort", this.onAbort, { once: true });
    this.settled = this.run();
  }

  info(): RuntimeSessionInfo {
    const { node, packageManager } = this.tools;
    return structuredClone({
      id: this.id,
      repoId: this.request.revision.repoId,
      commit: this.request.revision.commit,
      recipeHash: this.recipeHash,
      buildFingerprint: this.fingerprint,
      reusedBuild: this.reusedBuild,
      lifecycle: this.lifecycle,
      ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}),
      phases: this.recorder.finish("partial").phases,
      isolation: this.isolationLevel,
      ...(this.failure ? { failure: this.failure } : {}),
      tools: { ...(node ? { node } : {}), ...(packageManager ? { packageManager } : {}) },
    });
  }

  /**
   * Exact URL paths of static files this session answers, for the browser network policy (W3).
   *  - `serve.kind: "static"`: the whole list; `candidates` is not needed.
   *  - `serve.kind: "command"`: the project's server cannot be listed. Pass explicit `candidates`
   *    (templates of W1's inventory, paths a person configured) and get back only those confirmed as
   *    files of this revision. Without candidates: undefined, and nothing should be allowed.
   */
  async staticFiles(candidates?: readonly string[]): Promise<string[] | undefined> {
    const { serve } = this.request.recipe;
    if (this.lifecycle !== "ready" || !this.served || !this.baseUrl) throw new Error("La sesión no está lista.");
    if (serve.kind === "static") return [...await (this.served.files ??= listStaticFiles(this.served.root, serve.dir, serve.entry))];
    if (!candidates) return undefined;
    const confirmed = await confirmStaticFiles(this.served.root, this.baseUrl, candidates, this.signal);
    const unknown = candidates.length - confirmed.length;
    if (unknown > 0) this.log(`${unknown} de ${candidates.length} recursos no se han podido confirmar como archivos de esta revisión y siguen bloqueados.`);
    return confirmed;
  }

  async whenReady(): Promise<RuntimeSessionInfo> {
    await this.settled;
    if (this.lifecycle === "ready") return this.info();
    throw new RuntimeFailureError(this.failure ?? { phase: this.lifecycle, code: "cancelled", message: "La sesión ya está cerrada.", logTail: [] });
  }

  async cancel(reason?: string): Promise<void> {
    if (this.lifecycle === "failed" || this.lifecycle === "cancelled" || this.lifecycle === "disposed") return;
    if (reason && !this.signal.aborted) this.cancelReason = this.redact(reason);
    this.controller.abort(new DOMException("cancelled", "AbortError"));
    await this.settled;
    await this.end("cancelled", { phase: this.lifecycle, code: "cancelled", message: this.cancelReason, logTail: [...this.tail] });
  }

  async dispose(): Promise<void> {
    if (this.lifecycle !== "ready") await this.cancel();
    await this.end("disposed");
    this.lifecycle = "disposed";
  }

  // ---------- Lifecycle ----------

  private async run(): Promise<void> {
    try {
      // Let start() return first, so the caller can follow every step through info().
      await Promise.resolve();
      checkConsent(this.request);
      checkRecipe(this.request.recipe);
      this.signal.throwIfAborted();
      await this.boot(await this.prepare());
      this.signal.throwIfAborted();
      this.lifecycle = "ready";
      this.log(`Listo en ${this.baseUrl}`);
      void this.server?.closed.then((result) => {
        if (this.lifecycle !== "ready" || this.ending) return;
        void this.end("failed", this.describe("ready", new Failure("boot-failed", `El servidor del proyecto se cerró (código ${result.code ?? result.signal}).`)));
      });
    } catch (error) {
      const phase = this.lifecycle;
      if (this.signal.aborted) await this.end("cancelled", { phase, code: "cancelled", message: this.cancelReason, logTail: [...this.tail] });
      else await this.end("failed", this.describe(phase, error));
    }
  }

  private describe(phase: RuntimeLifecycle, error: unknown): RuntimeFailure {
    const byPhase: Partial<Record<RuntimeLifecycle, RuntimeFailureCode>> = { installing: "install-failed", building: "build-failed", booting: "boot-failed" };
    const known = error instanceof Failure ? error : undefined;
    return {
      phase,
      code: known?.code ?? byPhase[phase] ?? "checkout-failed",
      message: this.redact(message(error)),
      logTail: [...this.tail],
      ...(known?.hint ? { hint: known.hint } : {}),
    };
  }

  /** Stops everything once; the final state is visible only when nothing is left running. */
  private end(lifecycle: "failed" | "cancelled" | "disposed", failure?: RuntimeFailure): Promise<void> {
    return this.ending ??= (async () => {
      this.request.signal?.removeEventListener("abort", this.onAbort);
      const attempt = async (step: () => Promise<void>): Promise<void> => {
        try { await step(); } catch (error) { this.log(`No se pudo limpiar del todo: ${message(error)}`); }
      };
      for (const close of this.closers.splice(0)) await attempt(close);
      if (this.server) await attempt(this.server.stop);
      const { repo, worktree, home } = this;
      if (repo && worktree) await attempt(() => removeWorktree(repo, worktree));
      if (home) await attempt(() => removeDir(home));
      this.baseUrl = undefined;
      if (failure) this.failure = failure;
      this.lifecycle = lifecycle;
    })();
  }

  private get signal(): AbortSignal { return this.controller.signal; }

  private readonly log = (line: string): void => {
    const clean = this.redact(line);
    this.tail.push(clean);
    if (this.tail.length > tailLines) this.tail.shift();
    this.request.log?.(clean);
  };

  private phase<T>(name: PhaseName, work: () => Promise<T>, options?: { reused?: boolean }): Promise<T> {
    return this.recorder.phase(name, async () => {
      this.signal.throwIfAborted();
      const value = await work();
      this.signal.throwIfAborted();
      return value;
    }, options);
  }

  // ---------- Commit → folder with the app ready to serve ----------

  private async prepare(): Promise<string> {
    const { projectDir, revision, recipe, reuseBuild } = this.request;
    const { commit } = revision;
    const commands = recipeCommands(recipe);
    this.lifecycle = "checking-out";
    const { repo, tree } = await this.phase("resolve-ref", async () => {
      try {
        if (!isFullSha(commit)) throw new Error("no es un SHA completo");
        const repo = await openRepository(projectDir, this.signal);
        await git(repo.root, ["cat-file", "-e", `${commit}^{commit}`], this.signal);
        return { repo, tree: await gitSourceTree(repo.root, commit, this.signal) };
      } catch (error) {
        this.signal.throwIfAborted();
        throw new Failure("ref-unresolved", `No se encontró el commit ${commit}: ${message(error)}`, "Comprueba que el commit existe en este clon (git fetch) y vuelve a elegir la rama.");
      }
    });
    this.repo = repo;
    if (commands.length) await this.findTools(tree);
    const lockfileHash = recipe.lockfileHash ?? await this.lockfileHash(tree);
    this.fingerprint = buildFingerprint({
      commit, recipeHash: this.recipeHash, ...(lockfileHash ? { lockfileHash } : {}),
      ...(this.tools.node ? { node: this.tools.node } : {}), ...(this.tools.packageManager ? { packageManager: this.tools.packageManager } : {}),
    });

    await prepareCacheDir(projectDir);
    await sweepWorktrees(repo, projectDir);
    await sweepBuilds(projectDir);

    const produces = !!(recipe.install?.trim() || recipe.build?.trim());
    if (!commands.length) this.isolationLevel = "not-needed";
    if (produces && reuseBuild) {
      for (const isolated of this.mayRunUnisolated() ? [true, false] : [true]) {
        const cached = await findBuild(projectDir, this.fingerprint, isolated);
        if (cached) return this.reuse(cached, isolated, repo);
      }
    }

    const worktree = await this.phase("checkout", async () => {
      this.log(`Preparando ${revision.ref ?? "revisión"} (${commit.slice(0, 7)}) en una carpeta aislada`);
      return this.checkout(repo, false);
    });
    if (commands.length) await this.isolate(repo, worktree);
    await this.command("install", recipe.install, worktree);
    await this.checkBundler(worktree);
    await this.command("build", recipe.build, worktree);
    if (produces) {
      try {
        await publishBuild(projectDir, this.fingerprint, { commit, worktree, isolated: this.isolationLevel === "isolated", ...(recipe.serve.kind === "static" ? { served: recipe.serve.dir } : {}) }, this.signal);
      } catch (error) {
        this.signal.throwIfAborted();
        this.log(`El build no se guardará para reutilizarlo: ${message(error)}`);
      }
    }
    return worktree;
  }

  private async reuse(cached: string, isolated: boolean, repo: Repository): Promise<string> {
    this.reusedBuild = true;
    this.log(`Se reutiliza el build de ${this.request.revision.commit.slice(0, 7)}`);
    this.recorder.skip("install");
    if (this.request.recipe.serve.kind === "static") {
      // The built-in server only reads, so the cached folder is served as it is.
      this.recorder.skip("checkout");
      this.isolationLevel = isolated ? "isolated" : "unisolated";
      return this.phase("build", async () => cached, { reused: true });
    }
    // The project's server may write: it gets its own copy, linked to the right commit for git.
    const worktree = await this.phase("checkout", () => this.checkout(repo, true));
    this.lifecycle = "building";
    await this.phase("build", () => copyTree(cached, worktree, this.signal), { reused: true });
    await this.isolate(repo, worktree);
    await this.checkBundler(worktree);
    if (!isolated) this.isolationLevel = "unisolated";
    return worktree;
  }

  private async checkout(repo: Repository, empty: boolean): Promise<string> {
    return this.worktree = await addWorktree(repo, this.request.projectDir, this.request.revision.commit, { empty, signal: this.signal });
  }

  private async findTools(tree: SourceTree): Promise<void> {
    const { recipe } = this.request;
    const files = new Set(await tree.list());
    const pinFile = [...new Set([this.inCwd(".nvmrc"), ".nvmrc"])].find((file) => files.has(file));
    const pin = pinFile ? (await tree.read(pinFile)).split("#")[0]!.trim() || undefined : undefined;
    try {
      this.tools = await resolveTools(recipe, pin, this.request.projectDir, this.log, this.signal);
    } catch (error) {
      this.signal.throwIfAborted();
      const code = recipe.install ? "install-failed" : recipe.build ? "build-failed" : "boot-failed";
      throw new Failure(code, message(error), "Instala la versión de Node que pide el proyecto o cambia nodeVersion en la receta.");
    }
  }

  private inCwd(file: string): string {
    const cwd = (this.request.recipe.cwd ?? "").split("/").filter((part) => part && part !== ".").join("/");
    return cwd ? `${cwd}/${file}` : file;
  }

  private async lockfileHash(tree: SourceTree): Promise<string | undefined> {
    const files = new Set(await tree.list());
    const found = [...new Set(lockfiles.flatMap((file) => [file, this.inCwd(file)]))].filter((file) => files.has(file)).sort();
    return found.length ? contentHash(await Promise.all(found.map(async (file) => [file, await tree.hash(file)]))) : undefined;
  }

  // ---------- Commands ----------

  private async isolate(repo: Repository, worktree: string): Promise<void> {
    this.home = await mkdtemp(join(await realpath(tmpdir()), "chip-chop-home-"));
    this.sandbox = await openSandbox({ ...repo, worktree, signal: this.signal });
    if (this.sandbox) {
      this.isolationLevel = "isolated";
      this.log("Protección: tu checkout y su .git en solo lectura; build y servidor sin red. La instalación sí tiene red.");
      return;
    }
    if (!this.mayRunUnisolated()) {
      throw new Failure("isolation-unavailable", "Este sistema no puede proteger tu checkout ni cortar la red a los comandos del proyecto. No se ha ejecutado ninguno.",
        "Usa Linux con espacios de nombres de usuario o, si aceptas el riesgo, autoriza aparte la ejecución sin aislamiento de esta receta.");
    }
    this.isolationLevel = "unisolated";
    this.log("Aviso: ejecución SIN aislamiento, autorizada para esta receta. Los comandos corren con tu usuario y podrían usar la red o escribir en tu checkout.");
    if (process.platform !== "win32") return;
    this.job = await openWindowsJob(this.signal);
    if (!this.job) this.log("Aviso: este Windows no permite agrupar los procesos de cada comando. Lo que dejen en segundo plano al terminar puede seguir en marcha.");
  }

  private mayRunUnisolated(): boolean {
    const consent = this.request.unisolatedConsent;
    return consent?.scope === "run-unisolated" && consent.recipeHash === this.recipeHash;
  }

  private async commandCwd(worktree: string): Promise<string> {
    const cwd = await realpath(join(worktree, this.request.recipe.cwd ?? ".")).catch(() => {
      throw new Failure("checkout-failed", `La carpeta «${this.request.recipe.cwd}» no existe en esta revisión.`, "Corrige recipe.cwd para esta rama.");
    });
    const inside = relative(worktree, cwd);
    if (inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) throw new Failure("checkout-failed", "recipe.cwd sale de la carpeta de la revisión.");
    return cwd;
  }

  private environment(phase: "install" | "build" | "serve", port?: number): NodeJS.ProcessEnv {
    return commandEnv({ phase, tools: this.tools, home: this.home!, denyByProxy: !this.sandbox, passEnv: this.options.passEnv ?? [], ...(this.oldWebpack && phase !== "install" ? { oldWebpack: this.oldWebpack } : {}), createReactApp: this.createReactApp && phase !== "install", ...(port === undefined ? {} : { port }) });
  }

  /**
   * webpack 4 and the first 5 sign their files with MD4, which Node no longer allows from version 17 unless it is asked to.
   * It is what builds Angular 6 to 12 and Create React App 2 to 5.
   */
  private async checkBundler(worktree: string): Promise<void> {
    this.createReactApp = [this.inCwd("node_modules"), "node_modules"].some((folder) => existsSync(join(worktree, folder, "react-scripts", "package.json")));
    if (Number(/^v?(\d+)/.exec(this.tools.node ?? "")?.[1] ?? 0) < 17) return;
    for (const folder of new Set([this.inCwd("node_modules"), "node_modules"])) {
      const manifest = await readFile(join(worktree, folder, "webpack", "package.json"), "utf8").catch(() => undefined);
      const [, major, minor] = /"version"\s*:\s*"(\d+)\.(\d+)/.exec(manifest ?? "") ?? [];
      if (!major) continue;
      if (Number(major) > 5 || (Number(major) === 5 && Number(minor) >= 61)) return;
      // Their source-map takes a Node with fetch, which it has since version 18, for a browser.
      this.oldWebpack = join(this.home!, "old-webpack.cjs");
      await writeFile(this.oldWebpack, "delete globalThis.fetch;\n");
      this.log(`webpack ${major}.${minor} necesita el OpenSSL antiguo de Node: se activa solo para estos comandos.`);
      return;
    }
  }

  private async command(phase: "install" | "build", command: string | undefined, worktree: string): Promise<void> {
    if (!command?.trim()) {
      this.recorder.skip(phase);
      return;
    }
    this.lifecycle = phase === "install" ? "installing" : "building";
    const code = phase === "install" ? "install-failed" : "build-failed";
    const timeoutMs = this.options.commandTimeoutMs ?? 20 * 60_000;
    await this.phase(phase, async () => {
      const cwd = await this.commandCwd(worktree);
      this.log(`$ ${command}`);
      const result = await runCommand(this.sandbox?.launch(command, cwd, { network: phase === "install" }) ?? this.job?.launch(command) ?? command, {
        cwd, env: this.environment(phase), redact: this.redact, log: this.log, signal: this.signal, timeoutMs,
      });
      if (result === "timeout") throw new Failure(code, `«${command}» no terminó en ${Math.round(timeoutMs / 1000)} s.`, "Comprueba que el comando termina solo y no deja un servidor en marcha.");
      if (result.error) throw new Failure(code, `No se pudo ejecutar «${command}»: ${result.error.message}`);
      if (result.code !== 0) throw new Failure(code, `«${command}» terminó con código ${result.code ?? result.signal}.`, this.commandHint(phase, command));
    });
  }

  private commandHint(phase: "install" | "build", command: string): string {
    if (phase === "build" && this.tail.some((line) => networkError.test(line))) {
      return "El build intentó usar la red, que solo se permite al instalar. Mueve esa descarga al comando de instalación.";
    }
    const missing = /(?:^|[\s'"«:])(bun|yarn|pnpm)['"»]?(?::)? (?:command )?(?:not found|no se reconoce|is not recognized)/i.exec(this.tail.join("\n"))?.[1];
    if (missing) return `Este proyecto se instala con ${missing}, que no está en este equipo. Instálalo y vuelve a intentarlo.`;
    if (/\bnpm\s+ci\b/.test(command)) return "npm ci necesita un package-lock.json al día. Si esta rama no lo tiene, cambia la instalación a npm install y autorízala.";
    return "Revisa las últimas líneas del registro y corrige el comando en la receta de esta rama.";
  }

  // ---------- Server ----------

  private async boot(root: string): Promise<void> {
    this.lifecycle = "booting";
    const { serve } = this.request.recipe;
    this.served = { root };
    await this.phase("boot", async () => {
      const port = await freePort();
      if (serve.kind === "static") {
        const entry = serve.entry ?? "index.html";
        this.closers.push(await serveStatic(root, serve.dir, port, entry, serve.historyFallback ?? false, this.log));
        // The page of a subfolder is opened there: its relative scripts and templates hang from that folder.
        const folder = posix.basename(entry) === "index.html" ? posix.dirname(posix.normalize(entry)) : ".";
        this.baseUrl = new URL(folder === "." ? "/" : `/${folder.split("/").map(encodeURIComponent).join("/")}`, `http://127.0.0.1:${port}`).href.replace(/\/$/, "");
        const response = await fetch(this.baseUrl + "/", { method: "HEAD", redirect: "manual", signal: this.signal });
        if (response.status !== 200) throw new Failure("boot-failed", `No se encontró la página de entrada «${entry}» en «${serve.dir}».`, "Corrige serve.dir y serve.entry: deben apuntar a la salida del build de esta rama.");
        return;
      }
      const command = serve.command.replaceAll("{port}", String(port));
      const baseUrl = serve.url.replace("{port}", String(port)).replace(/\/+$/, "");
      const cwd = await this.commandCwd(root);
      let launch: Parameters<typeof startCommand>[0] = this.job?.launch(command) ?? command;
      if (this.sandbox) {
        const socket = join(this.home!, "app.sock");
        launch = this.sandbox.launch(command, cwd, { network: false, expose: { socket, port } });
        this.closers.push(await exposePort(socket, port));
      }
      this.log(`$ ${command}`);
      this.server = startCommand(launch, { cwd, env: this.environment("serve", port), redact: this.redact, log: this.log });
      await this.waitUntilReady(baseUrl + (serve.readyPath ?? "/"), this.server);
      this.baseUrl = baseUrl;
    });
  }

  /**
   * Ready = the expected page answers 2xx, directly or after redirects inside the app. A process that
   * listens but answers 4xx, or sends to another origin, is not a ready app.
   */
  private async waitUntilReady(url: string, server: RunningCommand): Promise<void> {
    const timeoutMs = this.options.readyTimeoutMs ?? 120_000;
    const deadline = Date.now() + timeoutMs;
    // "localhost" may resolve to ::1 while the server listens on IPv4 only, or the reverse.
    const candidates = new Set([url, url.replace("//localhost", "//127.0.0.1")]);
    let answer: Answer | undefined;
    let refusedSince: number | undefined;
    while (Date.now() < deadline && !(refusedSince && Date.now() - refusedSince > refusalGraceMs)) {
      const result = server.result();
      if (result) {
        await server.closed;
        const why = result.error ? result.error.message : `código ${result.code ?? result.signal}`;
        throw new Failure("boot-failed", `El servidor se cerró antes de responder (${why}).`, "Revisa el registro: suele faltar una dependencia o el comando de serve no es el de esta rama.");
      }
      for (const candidate of candidates) {
        try {
          answer = await probe(candidate, this.signal);
          if (answer.ready) return;
        } catch {
          this.signal.throwIfAborted();
        }
      }
      // A 5xx may be a dev server still compiling; other answers get a short time to change.
      if (!answer || answer.starting) refusedSince = undefined;
      else refusedSince ??= Date.now();
      await delay(150, undefined, { signal: this.signal });
    }
    if (answer) throw new Failure("boot-failed", `El servidor funciona, pero ${url} ${answer.detail}.`, "Indica en serve.readyPath una página de la app que responda 2xx sin iniciar sesión, y revisa que la ruta exista en esta rama.");
    throw new Failure("boot-timeout", `La app no respondió en ${Math.round(timeoutMs / 1000)} s en ${url}.`, "Comprueba que el servidor escucha en {port} y que serve.url y readyPath son correctos.");
  }
}

const refusalGraceMs = 10_000;

interface Answer {
  ready: boolean;
  starting: boolean;
  detail: string;
}

/** One request to the app. Follows redirects only inside it: another origin could be a real service. */
async function probe(start: string, signal: AbortSignal): Promise<Answer> {
  let url = new URL(start);
  for (let hop = 0; hop < 5; hop++) {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) {
      return { ready: response.ok, starting: response.status >= 500, detail: `respondió HTTP ${response.status}` };
    }
    const next = URL.parse(location, url);
    const local = next?.protocol === "http:" && ["localhost", "127.0.0.1"].includes(next.hostname) && next.port === url.port;
    if (!next || !local) return { ready: false, starting: false, detail: `redirige fuera de la app (${next?.origin ?? "dirección no válida"}), y no se ha seguido` };
    next.hostname = url.hostname;
    url = next;
  }
  return { ready: false, starting: false, detail: "redirige en bucle" };
}

/** W2: runs one commit in its own worktree and returns a local URL. See docs/reorientation/RUNTIME.md. */
export class GitRuntimeProvider implements RuntimeProvider {
  readonly id = "git-worktree";
  constructor(private readonly options: GitRuntimeOptions = {}) {}

  async start(request: RuntimeRequest): Promise<GitRuntimeSession> {
    return new GitRuntimeSession(request, this.options);
  }
}

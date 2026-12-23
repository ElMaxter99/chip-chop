import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { BuildRecipe } from "../contracts/index.js";
import { projectEnv } from "../runner.js";
import { downloadNode } from "./node-download.js";

const win = process.platform === "win32";

/** Host variables a project command may see. Everything else (tokens, cloud keys...) stays out. */
const basic = [
  "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP", "LD_LIBRARY_PATH",
  "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramData",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
];
/** Only while installing, the one phase with network. A proxy URL may contain credentials. */
const network = [
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "npm_config_registry", "NPM_CONFIG_REGISTRY",
];

export interface ProjectTools {
  path: string;
  node?: string;
  packageManager?: string;
}

export const recipeCommands = (recipe: BuildRecipe): string[] =>
  [recipe.install, recipe.build, recipe.serve.kind === "command" ? recipe.serve.command : undefined].filter((c): c is string => !!c?.trim());

function capture(command: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string | undefined> {
  return new Promise((done, reject) => {
    execFile(command, args, { env, shell: win, timeout: 20_000, windowsHide: true, signal }, (error, stdout) => {
      if (signal.aborted) reject(signal.reason);
      else done(error ? undefined : stdout.toString().trim() || undefined);
    });
  });
}

/** Finds the Node and package manager this revision needs, with the same rules as the legacy runner. */
export async function resolveTools(recipe: BuildRecipe, pin: string | undefined, projectDir: string, log: (line: string) => void, signal: AbortSignal): Promise<ProjectTools> {
  const commands = recipeCommands(recipe);
  const uses = (tool: RegExp): boolean => commands.some((command) => tool.test(command));
  const tool = uses(/(?:^|[;&|(])\s*(?:npm|npx)\b/) ? "npm" : uses(/(?:^|[;&|(])\s*node\b/) ? "node" : undefined;
  const wanted = recipe.nodeVersion ?? pin;
  const host: NodeJS.ProcessEnv = await projectEnv(wanted, tool, log, signal).catch(async (error: unknown) => {
    signal.throwIfAborted();
    const bin = wanted ? await downloadNode(projectDir, wanted, log, signal).catch((failed: unknown) => {
      signal.throwIfAborted();
      log(`No se pudo descargar Node ${wanted}: ${failed instanceof Error ? failed.message : String(failed)}`);
      return undefined;
    }) : undefined;
    if (!bin) throw error;
    return { ...process.env, PATH: [bin, process.env.PATH ?? process.env.Path].filter(Boolean).join(delimiter) };
  });
  const hostPath = host.PATH ?? host.Path ?? "";
  const env = { ...process.env, PATH: hostPath, COREPACK_ENABLE_NETWORK: "0" };
  // Asking node itself also sees through version-manager shims, which need the real HOME to work.
  const [version, executable] = (await capture("node", ["-p", "process.version+String.fromCharCode(10)+process.execPath"], env, signal))?.split(/\r?\n/) ?? [];
  const path = executable ? [dirname(executable), hostPath].join(delimiter) : hostPath;
  const packageManager = recipe.packageManager === "none" ? undefined
    : (await capture(recipe.packageManager, ["--version"], { ...env, PATH: path }, signal))?.split(/\r?\n/)[0];
  return { path, ...(version ? { node: version } : {}), ...(packageManager ? { packageManager: `${recipe.packageManager} ${packageManager}` } : {}) };
}

function npmCache(): string {
  const configured = process.env.npm_config_cache ?? process.env.NPM_CONFIG_CACHE;
  return configured ?? (win ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "npm-cache") : join(homedir(), ".npm"));
}

/**
 * Environment of a project command: an allowlist plus an empty HOME, so ~/.npmrc, ~/.netrc or
 * cloud credentials are not found by default.
 */
export function commandEnv(options: { phase: "install" | "build" | "serve"; tools: ProjectTools; home: string; denyByProxy: boolean; passEnv: readonly string[]; port?: number; oldWebpack?: string; createReactApp?: boolean }): NodeJS.ProcessEnv {
  const { phase, tools, home } = options;
  const env: NodeJS.ProcessEnv = {};
  const copy = (names: readonly string[]): void => {
    for (const name of names) if (process.env[name] !== undefined) env[name] = process.env[name];
  };
  copy(basic);
  Object.assign(env, {
    PATH: tools.path, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
    npm_config_cache: npmCache(), npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false",
    COREPACK_HOME: process.env.COREPACK_HOME ?? join(win ? process.env.LOCALAPPDATA ?? home : process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "node", "corepack"),
    // Yarn PnP keeps its packages inside the worktree, so a cached build stays complete.
    YARN_ENABLE_GLOBAL_CACHE: "false",
    BROWSER: "none", NG_CLI_ANALYTICS: "false", NX_DAEMON: "false", NX_NO_CLOUD: "true",
  });
  // Isolation makes us root of our own files, and npm 6 and older then run the scripts of the packages as a user who owns none.
  if (Number(/\d+/.exec(tools.node ?? "")?.[0] ?? 99) < 16) env.npm_config_unsafe_perm = "true";
  if (phase === "install") {
    copy(network);
    copy(options.passEnv);
  } else {
    env.npm_config_offline = "true";
    env.COREPACK_ENABLE_NETWORK = "0";
    if (options.denyByProxy) {
      // Without kernel isolation this only stops tools that honour proxy variables.
      for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) env[name] = "http://127.0.0.1:9";
      env.NO_PROXY = env.no_proxy = "localhost,127.0.0.1,::1";
    }
  }
  // `homepage` puts the app of the package.json below a folder; every revision is served from the root.
  if (options.createReactApp) env.PUBLIC_URL = "/";
  if (options.oldWebpack) env.NODE_OPTIONS = `--openssl-legacy-provider --require="${options.oldWebpack.replaceAll("\\", "/")}"`;
  if (options.port !== undefined) env.PORT = String(options.port);
  return env;
}

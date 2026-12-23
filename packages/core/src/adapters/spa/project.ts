import { evidenceId, type BuildRecipe, type Confidence, type Evidence, type PackageManager, type RelPath, type SourceTree } from "../../contracts/index.js";
import type { Reader } from "../angularjs/sources.js";
import { serveCommand } from "../angularjs/serve-command.js";
import type { Manifest } from "../angularjs/project.js";
import { parseJsonc } from "./modules.js";

export const folderOf = (path: string): string => path.split("/").slice(0, -1).join("/");
export const under = (dir: string, name: string): string => (dir && dir !== "." ? `${dir}/${name}` : name).replace(/\/\.\//g, "/").replace(/^\.\//, "");

export function configEvidence(tree: SourceTree, file: RelPath, symbol: string, confidence: Confidence = "high"): Evidence {
  const base = { origin: "static" as const, kind: "config" as const, commit: tree.commit, file, symbol };
  return { id: evidenceId(base), ...base, confidence, verification: "unverified" };
}

/** Every package.json that is part of the app and not of an example, a template or an installed package. */
export async function manifestsOf(reader: Reader, paths: RelPath[]): Promise<Manifest[]> {
  const found = paths.filter((p) => /(^|\/)package\.json$/.test(p) && !p.split("/").some((d) => ["node_modules", "bower_components", "dist"].includes(d) || (d.startsWith(".") && d.length > 1)))
    .sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  const out: Manifest[] = [];
  for (const path of found) {
    const data = parseJsonc(await reader.read(path)) as Record<string, unknown> | undefined;
    if (!data || typeof data !== "object") {
      reader.diagnostics.push({ level: "warning", code: "manifest-invalid", message: "The manifest is not valid JSON", file: path });
      continue;
    }
    const table = (key: string): Record<string, string> => Object.fromEntries(Object.entries((data[key] ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"));
    const node = table("engines")["node"];
    out.push({ path, dependencies: { ...table("peerDependencies"), ...table("devDependencies"), ...table("dependencies") }, scripts: table("scripts"), ...(node ? { engines: node } : {}) });
  }
  return out;
}

const LOCKFILES: [string, PackageManager, string][] = [
  ["package-lock.json", "npm", "npm ci"], ["npm-shrinkwrap.json", "npm", "npm ci"], ["yarn.lock", "yarn", "yarn install --frozen-lockfile"], ["pnpm-lock.yaml", "pnpm", "pnpm install --frozen-lockfile"],
  // Bun only installs: the scripts are run with npm, which every Node brings.
  ["bun.lock", "npm", "bun install --frozen-lockfile"], ["bun.lockb", "npm", "bun install --frozen-lockfile"],
];

/** npm 7 stops at conflicts between peer dependencies that npm 6 and older, which wrote these lockfiles, only warned about. */
async function writtenByOldNpm(tree: SourceTree, path: RelPath): Promise<boolean> {
  const head = (await tree.read(path).catch(() => "")).slice(0, 2_000);
  return /"lockfileVersion"\s*:\s*1\b/.test(head);
}

/** Newest Node each node-sass has a compiled binary for. Without it, it needs a compiler of C++ and often fails anyway. */
const SASS_NODE: [major: number, minor: number, node: string][] = [[9, 0, "20"], [8, 0, "18"], [7, 0, "16"], [6, 0, "16"], [5, 0, "14"], [4, 14, "14"], [4, 13, "12"], [4, 12, "12"], [4, 9, "10"], [4, 0, "8"]];

async function nodeOfSass(reader: Reader, manifest: Manifest, lockPath: RelPath | undefined): Promise<string | undefined> {
  const range = manifest.dependencies["node-sass"];
  // Angular CLI 1 always installs it.
  const cli = range === undefined && majorOf(manifest.dependencies["@angular/cli"]) === 1;
  if (range === undefined && !cli) return undefined;
  const lock = lockPath ? (await reader.read(lockPath)) ?? "" : "";
  const locked = /node_modules\/node-sass"\s*:\s*\{\s*"version"\s*:\s*"(\d+)\.(\d+)|"node-sass"\s*:\s*\{\s*"version"\s*:\s*"(\d+)\.(\d+)|^"?node-sass@[^\n]*:\n\s+version:?\s+"?(\d+)\.(\d+)|\/node-sass[@/](\d+)\.(\d+)|\["node-sass@(\d+)\.(\d+)/m.exec(lock)?.slice(1).filter((v) => v !== undefined);
  const free = /^\^/.test(range ?? "^4") ? 99 : undefined;
  const [major, minor] = (locked ?? /(\d+)(?:\.(\d+))?/.exec(range ?? "4")?.slice(1) ?? []).map((v) => Number(v ?? 0));
  if (major === undefined) return undefined;
  return SASS_NODE.find(([a, b]) => major > a || (major === a && (locked ? minor! : free ?? minor!) >= b))?.[2];
}

/** The newest Node before 17 that a range such as `^12.0.0`, `>=8 <15` or `10.x || 12.x` allows; newer ones are what a computer has. */
export function oldNodeOf(range: string, limit = Infinity): string | undefined {
  let newest = 0;
  for (const part of range.split("||")) {
    const upper = /<(=?)\s*v?(\d+)(?:\.(\d+))?/.exec(part);
    const fixed = /^\s*[\^~=]?\s*v?(\d+)(?:\.[\dx*]+){0,2}\s*$/i.exec(part)?.[1];
    if (upper) newest = Math.max(newest, Number(upper[2]) - (upper[1] || Number(upper[3] ?? 0) > 0 ? 0 : 1));
    else if (fixed) newest = Math.max(newest, Number(fixed) <= limit ? Number(fixed) : 0);
    else return undefined;
  }
  return newest > 0 && newest < 17 ? String(newest) : undefined;
}

const SAFE_URL = /^https:\/\/[\w.-]+(?::\d+)?\/[\w./~-]+$/;
const SAFE_PATH = /^\w[\w./-]*$/;

/**
 * Commands that bring the submodules the app is built with. The checkout leaves their folders empty, and `git submodule`
 * would write in the repository of the person. Only those that the configuration or the sources of the app name.
 */
async function submoduleCommands(reader: Reader, paths: RelPath[], cwd: string): Promise<string[]> {
  const links = (await reader.tree.submodules?.()) ?? [];
  if (!links.length || !paths.includes(".gitmodules")) return [];
  const modules = ((await reader.read(".gitmodules")) ?? "").split(/^\s*\[submodule\b.*$/m).slice(1).map((block) => ({
    path: /^\s*path\s*=\s*(.+?)\s*$/m.exec(block)?.[1], url: /^\s*url\s*=\s*(.+?)\s*$/m.exec(block)?.[1],
  }));
  const config = paths.filter((p) => /(^|\/)(package|angular|\.angular-cli|workspace|project|tsconfig[\w.-]*)\.json$|(^|\/)(vite|webpack|craco|config-overrides)[\w.-]*\.[cm]?[jt]s$/.test(p) && !p.includes("node_modules/"));
  const texts = await Promise.all(config.map((p) => reader.read(p)));
  const commands: string[] = [];
  for (const { path, commit } of links) {
    const url = modules.find((m) => m.path === path)?.url;
    const local = cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
    const used = /(^|\/)src\//.test(path) || texts.some((t) => t?.includes(`${local}/`) || t?.includes(`"${local}"`));
    if (!used) continue;
    const target = `${"../".repeat(cwd && local === path ? cwd.split("/").length : 0)}${local}`;
    if (!url || !SAFE_URL.test(url) || !SAFE_PATH.test(local)) {
      reader.diagnostics.push({ level: "warning", code: "submodule-not-fetched", message: `The app uses the submodule ${path}, whose address cannot be fetched by itself: describe build.install in .chipchop/config.yaml`, file: ".gitmodules" });
      continue;
    }
    commands.push(`git init -q ${target}`, `git -C ${target} fetch -q --depth 1 ${url} ${commit}`, `git -C ${target} checkout -q FETCH_HEAD`);
  }
  return commands;
}

/** Installation shared by every recipe. In a workspace the lockfile is in a folder above the app. */
export async function installRecipe(reader: Reader, paths: RelPath[], manifest: Manifest): Promise<Omit<BuildRecipe, "serve">> {
  const all = new Set(paths);
  const cwd = folderOf(manifest.path);
  const lock = LOCKFILES.find(([name]) => all.has(under(cwd, name)));
  // The lockfile above belongs to the whole workspace: its tool installs from any of its folders.
  let shared: (typeof LOCKFILES)[number] | undefined;
  let sharedAt = "";
  for (let dir = cwd; !lock && !shared && dir; ) {
    dir = folderOf(dir);
    shared = LOCKFILES.find(([name]) => all.has(under(dir, name)));
    sharedAt = dir;
  }
  const packageManager = (lock ?? shared)?.[1] ?? "npm";
  let nodeVersion: string | undefined;
  for (const dir of new Set([cwd, ""])) for (const name of [".nvmrc", ".node-version"]) {
    const text = all.has(under(dir, name)) ? (await reader.read(under(dir, name)))?.trim().replace(/^v/, "") : undefined;
    if (text && /^\d+(\.\d+){0,2}$/.test(text)) nodeVersion ??= text;
  }
  if (!nodeVersion && manifest.engines && /^v?\d+(\.(\d+|x)){0,2}$/.test(manifest.engines.trim())) nodeVersion = manifest.engines.trim().replace(/^v/, "").replace(/\.x.*$/, "");
  const lockPath = lock ? under(cwd, lock[0]) : shared ? under(sharedAt, shared[0]) : undefined;
  if (!nodeVersion) {
    const sass = await nodeOfSass(reader, manifest, lockPath);
    // `10.x || 16.x` with a node-sass that stops at 14 is a 10.
    const ranged = manifest.engines ? (sass && oldNodeOf(manifest.engines, Number(sass))) || oldNodeOf(manifest.engines) : undefined;
    nodeVersion = ranged && sass ? String(Math.min(Number(ranged), Number(sass))) : ranged ?? sass;
  }
  const lockfileHash = lockPath ? await reader.hash(lockPath) : undefined;
  let install = (lock ?? shared)?.[2] ?? "npm install";
  if (install === "npm ci" && lockPath && await writtenByOldNpm(reader.tree, lockPath)) install += " --legacy-peer-deps";
  const submodules = await submoduleCommands(reader, paths, cwd);
  // Without a lockfile the versions are those of today: an old app asks for peers that its own dependencies left behind.
  if (install === "npm install") install = submodules.length ? "(npm install || npm install --legacy-peer-deps)" : "npm install || npm install --legacy-peer-deps";
  install = [...submodules, install].join(" && ");
  return {
    packageManager, ...(nodeVersion ? { nodeVersion } : {}), ...(cwd ? { cwd } : {}), install,
    ...(lockfileHash ? { lockfileHash } : {}), origin: "static", evidence: [configEvidence(reader.tree, manifest.path, "scripts").id],
  };
}

/** A build whose output is a folder of files, served with the page for every address of the router. */
export const staticApp = (dir: string, historyFallback = true): BuildRecipe["serve"] => ({ kind: "static", dir, entry: "index.html", historyFallback });

/** The project's own server, when it can be told which port to use. */
export async function commandServe(reader: Reader, paths: RelPath[], manifest: Manifest, packageManager: PackageManager): Promise<BuildRecipe["serve"] | undefined> {
  const all = new Set(paths);
  const serve = await serveCommand(manifest, packageManager, (path) => (all.has(path) ? reader.read(path) : Promise.resolve(undefined)));
  return serve && "command" in serve ? { kind: "command", command: serve.command, url: "http://localhost:{port}" } : undefined;
}

export const majorOf = (range: string | undefined): number | undefined => {
  const found = /\d+/.exec(range ?? "")?.[0];
  return found ? Number(found) : undefined;
};

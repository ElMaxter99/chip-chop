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
];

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
  const lockfileHash = lockPath ? await reader.hash(lockPath) : undefined;
  return {
    packageManager, ...(nodeVersion ? { nodeVersion } : {}), ...(cwd ? { cwd } : {}), install: (lock ?? shared)?.[2] ?? "npm install",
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

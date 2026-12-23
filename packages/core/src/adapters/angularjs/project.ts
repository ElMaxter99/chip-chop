import {
  evidenceId, type AdapterDetection, type BuildRecipe, type Confidence, type Diagnostic, type Evidence, type PackageManager, type RelPath, type SourceTree,
} from "../../contracts/index.js";
import type { HtmlFacts } from "./facts.js";
import { extractHtml } from "./html.js";
import { LOCKFILE_NAMES, versionOfLockfile, versionOfRange } from "./installed-version.js";
import { serveCommand } from "./serve-command.js";
import { classify, Reader, type FileList } from "./sources.js";

const ANGULARJS_PACKAGES = ["angular", "angularjs", "angular-route", "angular-ui-router", "@uirouter/angularjs"];

export interface Manifest {
  path: RelPath;
  dependencies: Record<string, string>;
  scripts: Record<string, string>;
  engines?: string;
}

export async function readManifests(reader: Reader, files: FileList): Promise<Manifest[]> {
  const out: Manifest[] = [];
  for (const path of files.config.filter((p) => /(^|\/)(package|bower)\.json$/.test(p))) {
    const text = await reader.read(path);
    if (text === undefined) continue;
    try {
      const data = JSON.parse(text) as Record<string, unknown>;
      const table = (key: string): Record<string, string> => Object.fromEntries(Object.entries((data[key] ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"));
      const node = table("engines")["node"];
      out.push({ path, dependencies: { ...table("peerDependencies"), ...table("devDependencies"), ...table("dependencies") }, scripts: table("scripts"), ...(node ? { engines: node } : {}) });
    } catch {
      reader.diagnostics.push({ level: "warning", code: "manifest-invalid", message: "The manifest is not valid JSON", file: path });
    }
  }
  return out;
}

const angularScript = (src: string): boolean => /(^|[/@])angular(js)?([@/.-][\w.-]*)*\/?angular(\.min)?\.js|(^|\/)angular([.-]\d[\w.-]*)?(\.min)?\.js/i.test(src);

/** AngularJS version that the app runs: the lockfile, the range of the manifest or the script tags (`angular@1.5.8`, `angularjs/1.5.8/`). */
export async function angularVersion(reader: Reader, files: FileList, manifests: Manifest[], pages: Iterable<HtmlFacts>): Promise<string | undefined> {
  for (const m of manifests) {
    const name = ["angular", "angularjs"].find((n) => Object.hasOwn(m.dependencies, n));
    if (!name) continue;
    const range = m.dependencies[name]!;
    const version = (await lockedVersion(reader, files, m, name, range)) ?? versionOfRange(range);
    if (version) return version;
  }
  for (const page of pages) {
    for (const src of page.scripts) {
      const version = angularScript(src) ? /\b(1\.\d+(?:\.\d+)?)/.exec(src)?.[1] : undefined;
      if (version) return version;
    }
  }
  return undefined;
}

/** The closest lockfile wins: in a workspace it is at the root. */
async function lockedVersion(reader: Reader, files: FileList, manifest: Manifest, name: string, range: string): Promise<string | undefined> {
  if (!manifest.path.endsWith("package.json")) return undefined;
  const folders = manifest.path.split("/").slice(0, -1);
  for (let depth = folders.length; depth >= 0; depth--) {
    const at = folders.slice(0, depth);
    const path = LOCKFILE_NAMES.map((lock) => [...at, lock].join("/")).find((p) => files.config.includes(p));
    if (!path) continue;
    // Read without the size limit of the sources: a lockfile is easily larger and only one entry is used.
    const text = (await reader.hash(path)) ? await reader.tree.read(path).catch(() => undefined) : undefined;
    return text === undefined ? undefined : versionOfLockfile(path, text, name, range, folders.slice(depth).join("/"));
  }
  return undefined;
}

function configEvidence(tree: SourceTree, file: RelPath, symbol: string, confidence: Confidence = "high"): Evidence {
  const base = { origin: "static" as const, kind: "config" as const, commit: tree.commit, file, symbol };
  return { id: evidenceId(base), ...base, confidence, verification: "unverified" };
}

async function readPages(reader: Reader, files: FileList): Promise<Map<RelPath, HtmlFacts>> {
  const out = new Map<RelPath, HtmlFacts>();
  for (const path of files.pages) {
    const text = await reader.read(path);
    if (text !== undefined) out.set(path, extractHtml(text));
  }
  return out;
}

export async function detectAngularJs(tree: SourceTree): Promise<AdapterDetection | null> {
  const reader = new Reader(tree);
  const files = classify(await tree.list());
  const manifests = await readManifests(reader, files);
  const pages = await readPages(reader, files);
  const evidence: Evidence[] = [];
  const router = new Set<string>();
  let modern = false;
  for (const m of manifests) {
    for (const name of ANGULARJS_PACKAGES) {
      // AngularJS never left 1.x.
      if (Object.hasOwn(m.dependencies, name) && !(name.startsWith("angular") && !name.includes("-") && /^\D*([2-9]|\d\d)/.test(m.dependencies[name]!))) evidence.push(configEvidence(tree, m.path, name));
    }
    if (m.dependencies["angular-route"]) router.add("ngRoute");
    if (m.dependencies["angular-ui-router"] || m.dependencies["@uirouter/angularjs"]) router.add("ui-router");
    if (m.dependencies["@angular/core"]) modern = true;
  }
  let inPages = false;
  for (const [path, page] of pages) {
    const loads = page.scripts.some(angularScript);
    if (page.ngApp || loads) {
      inPages = true;
      evidence.push(configEvidence(tree, path, page.ngApp ? "ng-app" : "angular.js", page.ngApp && loads ? "high" : "medium"));
    }
    for (const s of page.scripts) {
      if (/angular-route/i.test(s)) router.add("ngRoute");
      if (/ui-router/i.test(s)) router.add("ui-router");
    }
  }
  let confidence: Confidence = evidence.some((e) => e.confidence === "high") ? "high" : "medium";
  if (!evidence.length) {
    // No manifest and no page: only the code can say it.
    for (const path of files.scripts) {
      const text = await reader.read(path);
      if (text?.includes("angular.module(")) {
        evidence.push(configEvidence(tree, path, "angular.module", "medium"));
        break;
      }
    }
    if (!evidence.length) return null;
  }
  if (modern) confidence = inPages ? "medium" : "low";
  const version = await angularVersion(reader, files, manifests, pages.values());
  const name = ["AngularJS", version, router.size ? `+ ${[...router].sort().join(" + ")}` : undefined, modern ? "(with Angular in the same repository)" : undefined].filter(Boolean).join(" ");
  return { framework: "angularjs", name, confidence, evidence: [...new Map(evidence.map((e) => [e.id, e])).values()] };
}

const LOCKFILES: [string, PackageManager, string][] = [
  ["package-lock.json", "npm", "npm ci"], ["npm-shrinkwrap.json", "npm", "npm ci"], ["yarn.lock", "yarn", "yarn install --frozen-lockfile"], ["pnpm-lock.yaml", "pnpm", "pnpm install --frozen-lockfile"],
];

/**
 * How to run the app, only when the repository leaves no doubt: a page whose scripts are all in the
 * repository (served as files), or a start script that can be given a port. Otherwise null: a person decides.
 */
export async function detectAngularJsRecipe(tree: SourceTree): Promise<BuildRecipe | null> {
  const reader = new Reader(tree);
  const paths = await tree.list();
  const files = classify(paths);
  return (await findRecipe(reader, paths, await readManifests(reader, files), await readPages(reader, files))).recipe ?? null;
}

/** The recipe or, when a start script had to be ruled out, the diagnostic that says why. */
export async function findRecipe(reader: Reader, paths: RelPath[], manifests: Manifest[], pages: Map<RelPath, HtmlFacts>): Promise<{ recipe?: BuildRecipe; diagnostic?: Diagnostic }> {
  const { tree } = reader;
  const all = new Set(paths);
  const folder = (path: string): string => path.split("/").slice(0, -1).join("/");
  const join = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

  const manifest = manifests.find((m) => m.path.endsWith("package.json") && ANGULARJS_PACKAGES.some((p) => m.dependencies[p])) ?? manifests.find((m) => m.path.endsWith("package.json"));
  const bower = manifests.find((m) => m.path.endsWith("bower.json"));
  const cwd = manifest ? folder(manifest.path) : bower ? folder(bower.path) : "";
  const lock = manifest ? LOCKFILES.find(([name]) => all.has(join(cwd, name))) : undefined;
  const packageManager: PackageManager = manifest ? (lock?.[1] ?? "npm") : bower ? "bower" : "none";
  const install = manifest ? (Object.keys(manifest.dependencies).length ? (lock?.[2] ?? "npm install") : undefined) : bower ? "bower install" : undefined;
  let nodeVersion: string | undefined;
  for (const name of [".nvmrc", ".node-version"]) {
    const text = all.has(join(cwd, name)) ? (await reader.read(join(cwd, name)))?.trim().replace(/^v/, "") : undefined;
    if (text && /^\d+(\.\d+){0,2}$/.test(text)) nodeVersion ??= text;
  }
  // A range (`>=8`) does not say which version to use.
  if (!nodeVersion && manifest?.engines && /^v?\d+(\.(\d+|x)){0,2}$/.test(manifest.engines.trim())) nodeVersion = manifest.engines.trim().replace(/^v/, "").replace(/\.x.*$/, "");
  const lockPath = lock ? join(cwd, lock[0]) : undefined;
  const lockfileHash = lockPath ? await reader.hash(lockPath) : undefined;
  const common = {
    packageManager, ...(nodeVersion ? { nodeVersion } : {}), ...(cwd ? { cwd } : {}), ...(install ? { install } : {}),
    ...(lockfileHash ? { lockfileHash } : {}), origin: "static" as const,
  };
  const manifestEvidence = [...(manifest ? [configEvidence(tree, manifest.path, "scripts").id] : bower ? [configEvidence(tree, bower.path, "dependencies").id] : [])];

  // 1. Files served as they are.
  const installed = new Set([...(manifest && install ? ["node_modules"] : []), ...(bower ? ["bower_components"] : [])]);
  const candidates: { page: string; dir: string }[] = [];
  for (const [path, page] of pages) {
    if (!page.document || !(page.ngApp || page.scripts.some(angularScript))) continue;
    const local = page.scripts.filter((s) => !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(s)).map((s) => s.split(/[?#]/)[0]!);
    if (!local.length || local.some((s) => s.includes("{{") || s.includes("<%"))) continue;
    // Served root: the folder of the page, or above it when its scripts are outside (`../bower_components`).
    let dir = folder(path);
    let own = 0;
    const ok = local.every((src) => {
      const segments = src.startsWith("/") ? [] : folder(path).split("/").filter(Boolean);
      for (const s of src.split("/")) {
        if (s === "..") {
          if (!segments.length) return false;
          segments.pop();
        } else if (s && s !== ".") segments.push(s);
      }
      const target = src.startsWith("/") ? join(folder(path), segments.join("/")) : segments.join("/");
      const inInstalled = target.split("/").some((s) => installed.has(s));
      if (!inInstalled && !all.has(target)) return false;
      if (!inInstalled) own++;
      while (dir && !target.startsWith(`${dir}/`)) dir = folder(dir);
      return true;
    });
    if (ok && own) candidates.push({ page: path, dir });
  }
  if (candidates.length === 1 && !manifest?.scripts["build"]) {
    const { page, dir } = candidates[0]!;
    return {
      recipe: {
        ...common,
        serve: { kind: "static", dir: dir || ".", entry: dir ? page.slice(dir.length + 1) : page, historyFallback: false },
        evidence: [...new Set([...manifestEvidence, configEvidence(tree, page, "scripts").id])].sort(),
      },
    };
  }

  // 2. A script that listens where it is told.
  const serve = manifest ? await serveCommand(manifest, packageManager, (path) => (all.has(path) ? reader.read(path) : Promise.resolve(undefined))) : undefined;
  if (serve && "command" in serve) {
    return {
      recipe: {
        ...common,
        ...(manifest!.scripts["build"] ? { build: `${packageManager} run build` } : {}),
        serve: { kind: "command", command: serve.command, url: "http://localhost:{port}" },
        evidence: manifestEvidence,
      },
    };
  }
  if (!manifest || !serve || "command" in serve) return {};
  return {
    diagnostic: { level: "info", code: "serve-port-not-configurable", message: `The script ${serve.script} cannot be started on a free port (${serve.reason}): the start command has to be written by a person`, file: manifest.path },
  };
}

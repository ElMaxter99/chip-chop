import type { AdapterDetection, BuildRecipe, Confidence, Evidence, RelPath, SourceTree } from "../../contracts/index.js";
import { Reader } from "../angularjs/sources.js";
import type { Manifest } from "../angularjs/project.js";
import { commandServe, configEvidence, folderOf, installRecipe, manifestsOf, staticApp, under } from "../spa/project.js";
import { classifySpa } from "../spa/sources.js";

/** They decide their routes by folders and draw on a server: this adapter would see an app without pages. */
const SERVER_FRAMEWORKS = ["next", "gatsby", "@remix-run/react", "@remix-run/dev", "@react-router/dev", "expo", "react-native", "@docusaurus/core", "astro"];

export interface ReactProject {
  root: string;
  manifest?: Manifest;
  entries: RelPath[];
  /** Other React apps of the repository that are not analyzed. */
  others: string[];
}

const isReact = (m: Manifest): boolean => (Object.hasOwn(m.dependencies, "react-dom") || Object.hasOwn(m.dependencies, "react-scripts")) && !SERVER_FRAMEWORKS.some((f) => Object.hasOwn(m.dependencies, f));

/** The app: a package that depends on react-dom and has a file that mounts it. In a repository with several, the one closest to the root. */
export async function findReactProject(reader: Reader, paths: RelPath[]): Promise<ReactProject | undefined> {
  const files = classifySpa(paths);
  const manifests = await manifestsOf(reader, paths);
  const apps: ReactProject[] = [];
  for (const manifest of manifests.filter(isReact)) {
    const root = folderOf(manifest.path);
    const nested = manifests.map((m) => folderOf(m.path)).filter((f) => f !== root && f.startsWith(root ? `${root}/` : ""));
    const entries = await entriesOf(reader, root, files.scripts, files.templates, nested);
    if (entries.length) apps.push({ root, manifest, entries, others: [] });
  }
  const app = apps[0];
  return app && { ...app, others: apps.slice(1).map((a) => a.root) };
}

async function entriesOf(reader: Reader, root: string, scripts: Set<RelPath>, pages: Set<RelPath>, nested: string[]): Promise<RelPath[]> {
  const inside = (path: string): boolean => (!root || path.startsWith(`${root}/`)) && !nested.some((n) => path.startsWith(`${n}/`));
  const page = under(root, "index.html");
  if (pages.has(page)) {
    const html = (await reader.read(page)) ?? "";
    const found = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => under(root, m[1]!.replace(/^\.?\//, ""))).filter((p) => scripts.has(p));
    if (found.length) return found;
  }
  for (const dir of ["src/", "app/", "client/", "client/src/", "src/client/", "src/app/", ""]) for (const name of ["main", "index", "app", "App", "bootstrap", "client"]) for (const ext of ["tsx", "jsx", "ts", "js"]) {
    const path = under(root, `${dir}${name}.${ext}`);
    if (scripts.has(path) && MOUNT.test((await reader.read(path)) ?? "")) return [path];
  }
  for (const path of [...scripts].filter(inside)) if (MOUNT.test((await reader.read(path)) ?? "")) return [path];
  return [];
}

const MOUNT = /\b(createRoot|hydrateRoot)\s*\(|\bReactDOM\s*\.\s*(render|hydrate)\s*\(|\brender\s*\(\s*</;

export async function detectReact(tree: SourceTree): Promise<AdapterDetection | null> {
  const reader = new Reader(tree);
  const paths = await tree.list();
  const project = await findReactProject(reader, paths);
  if (!project?.manifest) return null;
  const { dependencies } = project.manifest;
  const evidence: Evidence[] = [configEvidence(tree, project.manifest.path, "react-dom"), configEvidence(tree, project.entries[0]!, "createRoot")];
  const version = /\d+(\.\d+)?/.exec(dependencies["react"] ?? "")?.[0];
  const router = ["react-router-dom", "react-router"].find((n) => Object.hasOwn(dependencies, n));
  const routerVersion = router && /\d+/.exec(dependencies[router]!)?.[0];
  // React inside an app of another framework: the other one owns the addresses.
  const confidence: Confidence = ["@angular/core", "angular", "vue"].some((n) => Object.hasOwn(dependencies, n)) ? "medium" : "high";
  return { framework: "react", name: ["React", version, router && `+ React Router${routerVersion ? ` ${routerVersion}` : ""}`].filter(Boolean).join(" "), confidence, evidence };
}

export async function detectReactRecipe(tree: SourceTree): Promise<BuildRecipe | null> {
  const reader = new Reader(tree);
  const paths = await tree.list();
  const project = await findReactProject(reader, paths);
  const manifest = project?.manifest;
  if (!manifest) return null;
  const common = await installRecipe(reader, paths, manifest);
  const { scripts, dependencies } = manifest;
  const run = `${common.packageManager} run build`;
  const all = new Set(paths);
  const config = ["ts", "js", "mts", "mjs"].map((e) => under(project.root, `vite.config.${e}`)).find((p) => all.has(p));
  if (Object.hasOwn(dependencies, "vite") || config) {
    const text = config ? ((await reader.read(config)) ?? "") : "";
    const outDir = /\boutDir\s*:\s*["'`]([^"'`$]+)["'`]/.exec(text)?.[1];
    // The folder is decided by code, or the app is in a folder that Vite calls root.
    if ((/\boutDir\s*:/.test(text) && !outDir) || /(^|[{,])\s*root\s*:/m.test(text)) return null;
    const dir = under(project.root, (outDir ?? "dist").replace(/^\.\//, "").replace(/\/$/, ""));
    if (dir.includes("..")) return null;
    const script = scripts["build"];
    let build = script ? run : "npx --no-install vite build";
    // `base: "/app/"` only works below that folder, and `"./"` only on the first page; every revision is served from the root.
    if (/(^|[{,])\s*base\s*:/m.test(text) || /--base\b/.test(script ?? "")) {
      // What follows `--` goes to the last command of the script. Bun and Yarn 1 take it the same way.
      if (script && !/\bvite\s+build(\s+--?[\w-]+(=\S+)?)*\s*$/.test(script)) return null;
      if (/--base\b/.test(script ?? "")) return null;
      build += script ? " -- --base=/" : " --base=/";
    }
    return { ...common, build, serve: staticApp(dir) };
  }
  if (Object.hasOwn(dependencies, "react-scripts") && scripts["build"]) return { ...common, build: run, serve: staticApp(under(project.root, "build")) };
  const serve = await commandServe(reader, paths, manifest, common.packageManager);
  return serve ? { ...common, ...(scripts["build"] ? { build: run } : {}), serve } : null;
}

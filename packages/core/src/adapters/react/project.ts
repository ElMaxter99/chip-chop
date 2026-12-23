import { posix } from "node:path";
import type { AdapterDetection, BuildRecipe, Confidence, Evidence, RelPath, SourceTree } from "../../contracts/index.js";
import { Reader } from "../angularjs/sources.js";
import type { Manifest } from "../angularjs/project.js";
import { commandServe, configEvidence, folderOf, installRecipe, majorOf, manifestsOf, staticApp, under } from "../spa/project.js";
import { classifySpa } from "../spa/sources.js";

/** They decide their routes by folders and draw on a server: this adapter would see an app without pages. */
const SERVER_FRAMEWORKS = ["next", "gatsby", "@remix-run/react", "@remix-run/dev", "@react-router/dev", "expo", "react-native", "@docusaurus/core", "astro"];

export interface ReactProject {
  root: string;
  manifest?: Manifest;
  entries: RelPath[];
  /** Major version of React Router: up to 3, the routes are a table inside `<Router>`. */
  router?: number;
  /** Other React apps of the repository that are not analyzed. */
  others: string[];
}

/** Until 0.13, React itself drew in the page. */
const isReact = (m: Manifest): boolean => (["react-dom", "react-scripts"].some((d) => Object.hasOwn(m.dependencies, d)) || /^[\^~]?0\.\d/.test(m.dependencies["react"] ?? "")) && !SERVER_FRAMEWORKS.some((f) => Object.hasOwn(m.dependencies, f));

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
  const router = majorOf(app?.manifest?.dependencies["react-router-dom"] ?? app?.manifest?.dependencies["react-router"]);
  return app && { ...app, ...(router === undefined ? {} : { router }), others: apps.slice(1).map((a) => a.root) };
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
    // What the command says wins over the configuration.
    const based = /--base(?:\s+|=)(["']?)([^\s"']+)\1/.exec(script ?? "")?.[2];
    if (based !== "/" && (/(^|[{,])\s*base\s*:/m.test(text) || /--base\b/.test(script ?? ""))) {
      // What follows `--` goes to the last command of the script. Bun and Yarn 1 take it the same way.
      if (script && !/\bvite\s+build(\s+--?[\w-]+(=\S+)?)*\s*$/.test(script)) return null;
      if (/--base\b/.test(script ?? "")) return null;
      build += script ? " -- --base=/" : " --base=/";
    }
    return { ...common, build, serve: staticApp(dir) };
  }
  if (Object.hasOwn(dependencies, "react-scripts") && scripts["build"]) return { ...common, build: run, serve: staticApp(under(project.root, "build")) };
  const bundled = await bundlerRecipe(reader, all, project.root, manifest, common);
  if (bundled) return bundled;
  const serve = await commandServe(reader, paths, manifest, common.packageManager);
  return serve ? { ...common, ...(scripts["build"] ? { build: run } : {}), serve } : null;
}

const PAGE_PLUGIN = /\bnew\s+(?:[\w$]+\.)?(?:HtmlWebpackPlugin|HtmlRspackPlugin|HtmlPlugin|HTMLWebpackPlugin|Html\w*)\s*\(/;

/** webpack, Rspack, Rsbuild and Parcel, when their configuration says plainly where they leave the page. */
async function bundlerRecipe(reader: Reader, all: Set<RelPath>, root: string, manifest: Manifest, common: Omit<BuildRecipe, "serve">): Promise<BuildRecipe | undefined> {
  const { scripts, dependencies } = manifest;
  // The command may be in another script: `"build": "npm run clean && webpack --mode production"`.
  const name = ["build", "build:prod", "build:production", "dist", "bundle"].find((n) => scripts[n]);
  const script = name ? scripts[name]! : "";
  const run = name && `${common.packageManager} run ${name}`;
  const has = (pkg: string): boolean => Object.hasOwn(dependencies, pkg);
  const clean = (path: string): string => path.replace(/^(\.?\/)+/, "").replace(/\/$/, "");
  const inside = (dir: string): RelPath | undefined => (dir.split("/").includes("..") ? undefined : under(root, dir) || ".");

  if (has("@rsbuild/core")) {
    const config = ["ts", "js", "mts", "mjs", "cjs"].map((e) => under(root, `rsbuild.config.${e}`)).find((p) => all.has(p));
    const text = (config && (await reader.read(config))) || "";
    const dir = /\bdistPath\s*:\s*\{[^}]*\broot\s*:\s*["'`]([^"'`$]+)["'`]/.exec(text)?.[1];
    if (/\bdistPath\s*:/.test(text) && !dir) return undefined;
    const at = inside(clean(dir ?? "dist"));
    return at ? { ...common, build: run ?? "npx --no-install rsbuild build", serve: staticApp(at) } : undefined;
  }

  const parcel = /(?:^|&&\s*|\s)parcel\s+build\s+(\S+\.html)\b([^&|;]*)/.exec(script);
  if (parcel && (has("parcel") || has("parcel-bundler"))) {
    const [, page, options] = parcel;
    const dir = /(?:--dist-dir|--out-dir|-d)(?:\s+|=)(\S+)/.exec(options!)?.[1];
    const base = /--public-url(?:\s+|=)(\S+)/.exec(options!)?.[1];
    const at = inside(clean(dir ?? "dist"));
    if (!at || (base && base !== "/")) return undefined;
    return { ...common, build: run!, serve: { ...staticApp(at), entry: page!.split("/").at(-1)! } as BuildRecipe["serve"] };
  }

  const tool = has("@rspack/core") ? "rspack" : has("webpack") ? "webpack" : undefined;
  if (!tool) return undefined;
  const command = new RegExp(`(?:^|\\s|/)${tool}(?:\\.js)?(?=\\s|$)([^&|;]*)`).exec(script)?.[1];
  if (name && command === undefined) return undefined;
  const named = /(?:--config|-c)(?:\s+|=)(\S+)/.exec(command ?? "")?.[1];
  const candidates = named ? [clean(named)] : ["js", "cjs", "mjs", "ts", "babel.js"].map((e) => `${tool}.config.${e}`);
  const config = candidates.map((c) => under(root, c)).find((p) => all.has(p));
  if (!config) return undefined;
  const texts = [(await reader.read(config)) ?? ""];
  // `merge(common, { mode: "production" })`: the rest is in another file of the same folder.
  for (const m of texts[0]!.matchAll(/(?:require\s*\(\s*|from\s+)["'](\.\.?\/[\w./-]+)["']/g)) {
    const path = [m[1]!, `${m[1]}.js`].map((p) => posix.join(folderOf(config), p)).find((p) => all.has(p));
    if (path) texts.push((await reader.read(path)) ?? "");
  }
  const text = texts.join("\n");
  const output = texts.map((t) => outputFolder(t, folderOf(config), root)).find((o) => o !== undefined);
  if (output === null) return undefined;
  const folder = output ?? "dist";
  if (folder.split("/").includes("..")) return undefined;
  let page: RelPath | undefined;
  if (PAGE_PLUGIN.test(text)) {
    const file = /\bfilename\s*:\s*["'`]([^"'`$]*\.html)["'`]/.exec(text)?.[1] ?? "index.html";
    page = posix.join(folder, file);
  } else {
    // A page written by hand loads the bundle: it is in that folder or in one above it.
    for (let dir = folder === "." ? "" : folder; !page; dir = folderOf(dir)) {
      if (all.has(under(root, under(dir, "index.html")))) page = under(dir, "index.html");
      if (!dir) break;
    }
  }
  if (!page || page.startsWith("..")) return undefined;
  const publicPath = /\bpublicPath\s*:\s*["'`]([^"'`$]*)["'`]/.exec(text)?.[1];
  let build = run ?? `npx --no-install ${tool}`;
  // Without an absolute address, only the first page finds its files.
  if (PAGE_PLUGIN.test(text) && publicPath !== "/") {
    const plain = !script || new RegExp(`^\\s*(?:(?:cross-env\\s+)?(?:\\w+=\\S+\\s+)*)${tool}[^&|;]*$`).test(script);
    if (!plain) return undefined;
    // What follows `--` goes to the last command of the script.
    build = run ? `${run} -- --output-public-path=/` : `${build} --output-public-path=/`;
  }
  return { ...common, build, serve: { ...staticApp(under(root, folderOf(page)) || "."), entry: page.split("/").at(-1)! } as BuildRecipe["serve"] };
}

/** `output: { path: path.resolve(__dirname, "dist") }`, from the root of the app. undefined = the default; null = decided by code. */
function outputFolder(text: string, at: string, root: string): string | undefined | null {
  const [, value] = /\boutput\s*:\s*\{(?:[^{}]|\{[^{}]*\})*?\bpath\s*:\s*((?:[^,(){}]|\([^()]*\))+)/.exec(text) ?? [];
  if (value === undefined) return undefined;
  // `path.resolve(__dirname, "/srv/out")` leaves the project; `join` and `+` only see one more folder.
  const resolves = /^\s*(?:path\.)?resolve\s*\(/.test(value);
  const parts = /^\s*(?:path\.)?(?:resolve|join)\s*\((.*)\)\s*$/s.exec(value)?.[1]?.split(",") ?? value.split("+");
  let folder = at;
  for (const part of parts.map((p) => p.trim()).filter(Boolean)) {
    const literal = /^["'`]([^"'`$]*)["'`]$/.exec(part)?.[1];
    if (literal !== undefined && /^([\\/]|[a-z]:)/i.test(literal) && (resolves || parts.length === 1)) return null;
    if (literal !== undefined) folder = posix.join(folder || ".", literal.replace(/^\/+/, ""));
    else if (/^process\.cwd\(\)$/.test(part)) folder = root;
    else if (part !== "__dirname" && part !== "import.meta.dirname") return null;
  }
  return posix.relative(root || ".", folder || ".") || ".";
}

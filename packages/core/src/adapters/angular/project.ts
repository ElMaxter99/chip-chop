import type { AdapterDetection, BuildRecipe, Confidence, RelPath, SourceTree } from "../../contracts/index.js";
import { Reader } from "../angularjs/sources.js";
import type { Manifest } from "../angularjs/project.js";
import { join, parseJsonc } from "../spa/modules.js";
import { commandServe, configEvidence, folderOf, installRecipe, majorOf, manifestsOf, staticApp, under } from "../spa/project.js";
import { classifySpa } from "../spa/sources.js";

interface Target { builder?: string; executor?: string; options?: Record<string, unknown>; configurations?: Record<string, Record<string, unknown>>; defaultConfiguration?: string }

export interface AngularProject {
  /** Folder of the package.json the app is installed from. */
  root: string;
  manifest?: Manifest;
  entry: RelPath;
  name?: string;
  /** Folder of the page, from the root of the repository. undefined = it could not be told. */
  output?: string;
  /** The page says that the app lives below this folder. */
  baseHref?: string;
  replacements: [RelPath, RelPath][];
  others: string[];
  /** Folder and kind of the file that describes the build. */
  config?: { path: RelPath; key: "architect" | "targets" | "nx" | "cli1" };
  /** Configurations that the build uses. */
  configurations: string[];
  /** The build copies the online fonts of the page into it, and it has no network. `at`: where the option is an object. */
  fonts?: { at?: string };
  /** The build also makes a server, and the page of the browser gets another name. */
  server?: boolean;
  /** Where `outputMode` is: with it, the builder does not let go of the server. */
  outputMode?: string[];
}

/** `ng build --configuration=staging,eu`, `ng build -c staging`, `ng build --prod`: undefined when the script does not say. */
function configurationsOf(script: string | undefined): string[] | undefined {
  const last = [...(script ?? "").matchAll(/\s(?:--configuration|-c)(?:\s+|=)([\w.,:-]+)/g)].at(-1)?.[1];
  return last ? last.split(",") : /\s--?prod(?:=true)?(?=\s|$)/.test(script ?? "") ? ["production"] : undefined;
}
const ONLINE_FONTS = /<link\b[^>]*\bhref\s*=\s*["'](?:https?:)?\/\/(?:fonts\.googleapis\.com|use\.typekit\.net)\//i;

const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export async function findAngularProject(reader: Reader, paths: RelPath[]): Promise<AngularProject | undefined> {
  const files = classifySpa(paths);
  const manifests = (await manifestsOf(reader, paths)).filter((m) => Object.hasOwn(m.dependencies, "@angular/core"));
  const found: AngularProject[] = [];
  const above = (dir: string): Manifest | undefined => {
    for (let at = dir; ; at = folderOf(at)) {
      const m = manifests.find((x) => folderOf(x.path) === at);
      if (m || !at) return m;
    }
  };

  const add = async (config: RelPath, workspace: string, name: string, target: Target | undefined, key: "architect" | "targets" | "nx"): Promise<void> => {
    const at = (p: string): string | undefined => join(workspace, p);
    const manifest = above(folderOf(config));
    const chosen = configurationsOf(manifest?.scripts["build"]) ?? target?.defaultConfiguration?.split(",") ?? [];
    const options = Object.assign({}, target?.options, ...chosen.map((c) => target?.configurations?.[c] ?? {})) as Record<string, unknown>;
    const entry = at(text(options["browser"]) ?? text(options["main"]) ?? "");
    if (!entry || !files.scripts.has(entry)) return;
    const builder = target?.builder ?? target?.executor ?? "";
    const given = options["outputPath"];
    const base = typeof given === "object" && given ? text((given as Record<string, unknown>)["base"]) : text(given) ?? `dist/${name}`;
    // The builder made with esbuild leaves the page in a folder of its own.
    const folder = typeof given === "object" && given ? text((given as Record<string, unknown>)["browser"]) ?? "browser" : /:application$/.test(builder) ? "browser" : "";
    const output = base === undefined ? undefined : at(folder ? `${base}/${folder}` : base);
    const index = options["index"];
    const page = at(text(index) ?? text((index as Record<string, unknown> | undefined)?.["input"]) ?? `${folderOf(entry).slice(workspace ? workspace.length + 1 : 0)}/index.html`);
    const html = page && files.all.has(page) ? await reader.read(page) : undefined;
    const baseHref = text(options["baseHref"]) ?? /<base\b[^>]*\bhref\s*=\s*["']([^"']*)["']/i.exec(html ?? "")?.[1];
    const replacements = (Array.isArray(options["fileReplacements"]) ? (options["fileReplacements"] as Record<string, unknown>[]) : []).flatMap((r): [RelPath, RelPath][] => {
      const [from, to] = [at(text(r["replace"]) ?? text(r["src"]) ?? ""), at(text(r["with"]) ?? text(r["replaceWith"]) ?? "")];
      return from && to && files.scripts.has(to) ? [[from, to]] : [];
    });
    const major = majorOf(manifest?.dependencies["@angular/core"]) ?? 0;
    const optimization = options["optimization"] ?? major >= 12;
    const detailed = typeof optimization === "object" && !!optimization;
    const inlined = major >= 11 && ONLINE_FONTS.test(html ?? "") && (detailed ? (optimization as Record<string, unknown>)["fonts"] !== false : optimization === true);
    const from = [...chosen].reverse().find((c) => target?.configurations?.[c]?.["optimization"] !== undefined);
    const server = /:application$/.test(builder) && !!(options["ssr"] || options["prerender"] || options["outputMode"] || options["server"]);
    found.push({
      root: manifest ? folderOf(manifest.path) : workspace, ...(manifest ? { manifest } : {}), entry, name, ...(output !== undefined ? { output } : {}), ...(baseHref ? { baseHref } : {}), replacements, others: [],
      config: { path: config, key }, configurations: chosen, ...(inlined ? { fonts: detailed ? { at: from ? `configurations.${from}.optimization` : "options.optimization" } : {} } : {}), ...(server ? { server } : {}),
      ...(options["outputMode"] ? { outputMode: [...(target?.options?.["outputMode"] ? ["options"] : []), ...chosen.filter((c) => target?.configurations?.[c]?.["outputMode"]).map((c) => `configurations.${c}`)] } : {}),
    });
  };

  /** Angular CLI 1, for Angular 2 to 5. */
  const addCli1 = async (config: RelPath): Promise<void> => {
    const data = parseJsonc(await reader.read(config)) as { project?: { name?: string }; apps?: Record<string, unknown>[] } | undefined;
    const workspace = folderOf(config);
    const manifest = above(workspace);
    for (const [i, a] of (data?.apps ?? []).entries()) {
      const at = (p: string): string | undefined => join(workspace, under(text(a["root"]) ?? "src", p));
      const entry = at(text(a["main"]) ?? "main.ts");
      if (!entry || !files.scripts.has(entry) || a["platform"] === "server") continue;
      const page = at(text(a["index"]) ?? "index.html");
      const html = page && files.all.has(page) ? await reader.read(page) : undefined;
      const baseHref = text(a["baseHref"]) ?? /<base\b[^>]*\bhref\s*=\s*["']([^"']*)["']/i.exec(html ?? "")?.[1];
      const script = manifest?.scripts["build"] ?? "";
      const environments = (a["environments"] ?? {}) as Record<string, unknown>;
      const chosen = /\s--?(?:env|e|environment)(?:\s+|=)(\w+)/.exec(script)?.[1] ?? (/\s--?prod(?:uction)?\b/.test(script) ? "prod" : "dev");
      const [source, wanted] = [at(text(a["environmentSource"]) ?? ""), at(text(environments[chosen]) ?? "")];
      const output = join(workspace, text(a["outDir"]) ?? "dist");
      found.push({
        root: manifest ? folderOf(manifest.path) : workspace, ...(manifest ? { manifest } : {}), entry, name: text(a["name"]) ?? (i ? String(i) : data?.project?.name ?? "app"), ...(output !== undefined ? { output } : {}), ...(baseHref ? { baseHref } : {}),
        replacements: source && wanted && source !== wanted && files.scripts.has(wanted) ? [[source, wanted]] : [], others: [], config: { path: config, key: "cli1" }, configurations: [],
      });
    }
  };

  for (const config of paths.filter((p) => /(^|\/)(angular|workspace|\.?angular-cli)\.json$/.test(p) && !p.includes("node_modules/")).sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1))) {
    if (/angular-cli\.json$/.test(config)) {
      await addCli1(config);
      continue;
    }
    const data = parseJsonc(await reader.read(config)) as { defaultProject?: string; projects?: Record<string, { projectType?: string; architect?: Record<string, Target>; targets?: Record<string, Target> } | string> } | undefined;
    const projects = Object.entries(data?.projects ?? {});
    const first = data?.defaultProject;
    for (const [name, p] of [...projects.filter(([n]) => n === first), ...projects.filter(([n]) => n !== first)]) {
      if (typeof p !== "object" || !p || p.projectType === "library" || /-e2e$/.test(name)) continue;
      await add(config, folderOf(config), name, (p.architect ?? p.targets)?.["build"], p.architect ? "architect" : "targets");
    }
  }
  // Nx keeps the configuration of each app in its own folder.
  for (const config of paths.filter((p) => /(^|\/)project\.json$/.test(p) && !p.includes("node_modules/")).sort()) {
    const data = parseJsonc(await reader.read(config)) as { name?: string; projectType?: string; targets?: Record<string, Target> } | undefined;
    if (data?.projectType === "library" || !data?.targets?.["build"]) continue;
    await add(config, "", data.name ?? folderOf(config).split("/").pop()!, data.targets["build"], "nx");
  }
  if (!found.length) {
    for (const manifest of manifests) {
      const root = folderOf(manifest.path);
      const entry = ["src/main.ts", "main.ts", "app/main.ts"].map((p) => under(root, p)).find((p) => files.scripts.has(p));
      if (entry) found.push({ root, manifest, entry, replacements: [], others: [], configurations: [] });
    }
  }
  const usable = found.filter((f) => f.manifest);
  const app = usable[0];
  return app && { ...app, others: usable.slice(1).map((f) => f.name ?? f.entry).filter((n) => n !== app.name) };
}

export async function detectAngular(tree: SourceTree): Promise<AdapterDetection | null> {
  const reader = new Reader(tree);
  const project = await findAngularProject(reader, await tree.list());
  if (!project?.manifest) return null;
  const { dependencies } = project.manifest;
  const version = /\d+(\.\d+)?/.exec(dependencies["@angular/core"] ?? "")?.[0];
  // An app that is moving from AngularJS has both. The old one owns the addresses until it is gone.
  const confidence: Confidence = Object.hasOwn(dependencies, "angular") ? "medium" : "high";
  return { framework: "angular", name: ["Angular", version].filter(Boolean).join(" "), confidence, evidence: [configEvidence(tree, project.manifest.path, "@angular/core"), configEvidence(tree, project.entry, "main")] };
}

/** Double quotes are the only ones that both sh and cmd understand. The path has its own inside. */
const quoted = (path: string): string => `"${path.replace(/"/g, "'")}"`;

export async function detectAngularRecipe(tree: SourceTree): Promise<BuildRecipe | null> {
  const reader = new Reader(tree);
  const paths = await tree.list();
  const project = await findAngularProject(reader, paths);
  const manifest = project?.manifest;
  if (!project || !manifest) return null;
  const common = await installRecipe(reader, paths, manifest);
  const script = manifest.scripts["build"];
  if (project.output && !project.output.startsWith("..")) {
    const several = project.others.length > 0 && project.name;
    // `"build": "ng build"` is the build of the app; anything else may do more than that.
    const given = script === undefined ? "" : /^\s*(?:npx\s+(?:--no-install\s+)?)?(?:ng|node(?:\s+--[\w-]+=\d+)?\s+(?:\.\/)?node_modules\/@angular\/cli\/bin\/ng(?:\.js)?)\s+build((?:\s+--?[\w-]+(?:=[\w./:,-]+|\s+(?!-)[\w./:,-]+)?)*)\s*$/.exec(script)?.[1]?.trim();
    const rebased = project.baseHref !== undefined && project.baseHref !== "/";
    const { config, fonts } = project;
    const named = project.name!;
    const cli = config?.key === "architect" || config?.key === "targets" ? `projects["${named}"].${config.key}.build` : undefined;
    // `ng config` changes the angular.json of the copy that is built, never the one of the person.
    const editable = !!cli && /^[\w@/-]+$/.test(named) && folderOf(config!.path) === project.root;
    const setup: string[] = [];
    const flags: string[] = [];
    if (fonts && editable) {
      if (fonts.at) setup.push(`npx --no-install ng config ${quoted(`${cli}.${fonts.at}.fonts`)} false`);
      else if (given !== undefined) {
        setup.push(`npx --no-install ng config ${quoted(`${cli}.configurations.chipchop.optimization.fonts`)} false`);
        flags.push(`--configuration=${[...project.configurations, "chipchop"].join(",")}`);
      }
    }
    if (project.server) flags.push("--ssr=false", "--prerender=false");
    if (project.outputMode && !editable) return null;
    for (const at of project.outputMode ?? []) setup.push(`npx --no-install ng config ${quoted(`${cli}.${at}.outputMode`)} undefined`);
    if (rebased) flags.push("--base-href=/");
    const pick = several ? (config?.key === "cli1" ? `--app=${named}` : named) : "";
    if (given === undefined && (several || rebased || project.server)) return null;
    let build: string;
    if (config?.key === "nx") build = `npx --no-install nx build ${named}${rebased ? " --baseHref=/" : ""}`;
    else if (script && !flags.length && !pick) build = `${common.packageManager} run build`;
    else {
      const kept = (given ?? "").replace(flags.some((f) => f.startsWith("--configuration=")) ? /(?:^|\s)(?:(?:--configuration|-c)(?:\s+|=)[\w.,:-]+|--?prod(?:=true)?(?=\s|$))/g : /$^/, "").trim();
      build = ["npx --no-install ng build", pick, kept, ...flags].filter(Boolean).join(" ");
    }
    build = [...setup, build].join(" && ");
    return { ...common, build, serve: staticApp(project.output) };
  }
  const serve = await commandServe(reader, paths, manifest, common.packageManager);
  return serve ? { ...common, ...(script ? { build: `${common.packageManager} run build` } : {}), serve } : null;
}

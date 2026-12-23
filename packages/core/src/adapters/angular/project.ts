import type { AdapterDetection, BuildRecipe, Confidence, RelPath, SourceTree } from "../../contracts/index.js";
import { Reader } from "../angularjs/sources.js";
import type { Manifest } from "../angularjs/project.js";
import { join, parseJsonc } from "../spa/modules.js";
import { commandServe, configEvidence, folderOf, installRecipe, manifestsOf, staticApp, under } from "../spa/project.js";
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
}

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

  const add = async (config: RelPath, workspace: string, name: string, target: Target | undefined): Promise<void> => {
    const at = (p: string): string | undefined => join(workspace, p);
    const chosen = target?.defaultConfiguration?.split(",") ?? ["production"];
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
    const manifest = above(folderOf(config));
    found.push({ root: manifest ? folderOf(manifest.path) : workspace, ...(manifest ? { manifest } : {}), entry, name, ...(output !== undefined ? { output } : {}), ...(baseHref ? { baseHref } : {}), replacements, others: [] });
  };

  for (const config of paths.filter((p) => /(^|\/)(angular|workspace|\.angular-cli)\.json$/.test(p) && !p.includes("node_modules/")).sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1))) {
    const data = parseJsonc(await reader.read(config)) as { defaultProject?: string; projects?: Record<string, { projectType?: string; architect?: Record<string, Target>; targets?: Record<string, Target> } | string> } | undefined;
    const projects = Object.entries(data?.projects ?? {});
    const first = data?.defaultProject;
    for (const [name, p] of [...projects.filter(([n]) => n === first), ...projects.filter(([n]) => n !== first)]) {
      if (typeof p !== "object" || !p || p.projectType === "library" || /-e2e$/.test(name)) continue;
      await add(config, folderOf(config), name, (p.architect ?? p.targets)?.["build"]);
    }
  }
  // Nx keeps the configuration of each app in its own folder.
  for (const config of paths.filter((p) => /(^|\/)project\.json$/.test(p) && !p.includes("node_modules/")).sort()) {
    const data = parseJsonc(await reader.read(config)) as { name?: string; projectType?: string; targets?: Record<string, Target> } | undefined;
    if (data?.projectType === "library" || !data?.targets?.["build"]) continue;
    await add(config, "", data.name ?? folderOf(config).split("/").pop()!, data.targets["build"]);
  }
  if (!found.length) {
    for (const manifest of manifests) {
      const root = folderOf(manifest.path);
      const entry = ["src/main.ts", "main.ts", "app/main.ts"].map((p) => under(root, p)).find((p) => files.scripts.has(p));
      if (entry) found.push({ root, manifest, entry, replacements: [], others: [] });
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
    const plain = !script || /^\s*(npx\s+)?ng\s+build(\s+(--(configuration|c)[= ]production|--prod|--aot|-c production))*\s*$/.test(script);
    const rebased = project.baseHref !== undefined && project.baseHref !== "/";
    if ((several || rebased) && !plain) return null;
    const flags = [several ? project.name! : "", rebased ? "--base-href=/" : ""].filter(Boolean).join(" ");
    const build = script && !flags ? `${common.packageManager} run build` : `npx --no-install ng build${flags ? ` ${flags}` : ""}`;
    return { ...common, build, serve: staticApp(project.output) };
  }
  const serve = await commandServe(reader, paths, manifest, common.packageManager);
  return serve ? { ...common, ...(script ? { build: `${common.packageManager} run build` } : {}), serve } : null;
}

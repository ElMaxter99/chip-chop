import type { AdapterDetection, AnalyzeInput, AnalyzeOutput, BuildRecipe, FrameworkAdapter, FrameworkId, RelPath, SourceTree } from "../../contracts/index.js";
import { children, isClass, isFunction, type Node } from "../angularjs/parse.js";
import { Reader } from "../angularjs/sources.js";
import { EffectWalker } from "../spa/effects.js";
import { InventoryBuilder } from "../spa/inventory.js";
import { reportModules, unreachedFunctions } from "../spa/leftovers.js";
import { join, ModuleGraph, ParseStore } from "../spa/modules.js";
import { classifySpa } from "../spa/sources.js";
import { Interpreter, type ClassValue, type Value } from "../spa/values.js";
import { angularEffects, angularKnowledge, Injector, ngrxEffects, type AngularContext } from "./knowledge.js";
import { detectAngular, detectAngularRecipe, findAngularProject } from "./project.js";
import { AngularRenderer } from "./renderer.js";

export const ANGULAR_ADAPTER_ID = "angular";
/** Change it whenever the output for the same code changes: cached inventories depend on it. */
export const ANGULAR_ADAPTER_VERSION = "1.1.0";

/**
 * Static analysis of Angular apps (2 and later). It starts at the file that boots the app, reads its
 * routes and dependency injection, and links each template with what its component does.
 */
export class AngularAdapter implements FrameworkAdapter {
  readonly id = ANGULAR_ADAPTER_ID;
  readonly version = ANGULAR_ADAPTER_VERSION;
  readonly frameworks: FrameworkId[] = ["angular"];
  private readonly store: ParseStore;

  constructor(options: { store?: ParseStore } = {}) {
    this.store = options.store ?? new ParseStore();
  }

  detect(tree: SourceTree): Promise<AdapterDetection | null> { return detectAngular(tree); }
  detectRecipe(tree: SourceTree): Promise<BuildRecipe | null> { return detectAngularRecipe(tree); }

  async analyze(input: AnalyzeInput): Promise<AnalyzeOutput> {
    const { tree, revision, signal } = input;
    signal?.throwIfAborted();
    const reader = new Reader(tree);
    const paths = await tree.list();
    const files = classifySpa(paths);
    const known = input.previous?.inventory.adapter.id === this.id && input.previous.inventory.adapter.version === this.version ? input.previous.fileHashes : undefined;
    const graph = new ModuleGraph(reader, files, this.store, (path, hash) => !!known && Object.hasOwn(known, path) && known[path] === hash);
    const project = await findAngularProject(reader, paths);
    for (const [from, to] of project?.replacements ?? []) graph.replacements.set(from, to);
    await graph.readAliases(project?.root ?? "");
    // Without an entry point, everything that could be part of the app is read.
    await graph.load(project ? [project.entry, ...legacyModules(files.scripts, project.entry)] : [...files.scripts], signal);
    signal?.throwIfAborted();

    let js: Interpreter;
    const injector = new Injector(() => js);
    js = new Interpreter(graph, angularKnowledge(() => js, injector));
    const context: AngularContext = { listeners: new Map(), effects: new Map() };
    const walker = new EffectWalker(js, angularEffects(() => js, injector, context));
    let renderer: AngularRenderer;
    const inventory = new InventoryBuilder({ commit: tree.commit, repoId: revision.repoId, adapter: { id: this.id, version: this.version }, producer: "w9:angular" }, (e) => renderer.idOf(e.component));

    const classes = classesOf(js, graph);
    const templates = new Map<RelPath, string>();
    for (const path of templatesOf(graph)) {
      const text = files.all.has(path) ? await reader.read(path) : undefined;
      if (text !== undefined) {
        templates.set(path, text);
        await reader.hash(path);
      }
    }
    signal?.throwIfAborted();
    renderer = new AngularRenderer(js, walker, injector, context, inventory, graph, (path) => templates.get(path));
    reportModules(graph, inventory);

    const boot = bootstrapped(js, graph);
    const first = (project && graph.modules.get(project.entry)) ?? [...graph.modules.values()][0];
    const start = first && { file: first.path, loc: first.locator.at(0, 0) };
    const lists: Value[] = [];
    const seen = new Set<Node>();
    for (const value of boot.flatMap((b) => b.config)) renderer.provide(value, lists, seen);
    // The root module says which component is the page; the routes hang from it.
    renderer.collect(classes);
    context.effects = ngrxEffects(js, graph, injector);
    renderer.listen();
    for (const module of graph.modules.values()) if (/\b(path|matcher)\b/.test(module.text)) renderer.locate(module.parsed.program, js.envOf(module));

    const roots = boot.flatMap((b) => b.roots).flatMap((v) => renderer.drawClass(v, "/") ?? []);
    if (!boot.length && first) inventory.diagnose("warning", "no-entry-point", "The file that boots the app was not found: only the components and the requests are listed", start);
    if (start) {
      for (const list of lists) renderer.emit(list, "/", undefined, [], start);
      if (!lists.length && roots.length) {
        inventory.diagnose("info", "no-router", "The app has no router: it is a single page", start);
        inventory.route({ path: "/", params: [], at: start, componentIds: roots });
      }
    }
    renderer.drawDialogs();
    for (const effects of unreachedFunctions(js, graph, walker, injector)) inventory.unreached(effects);
    if (renderer.exhausted || walker.exhausted || js.exhausted) inventory.diagnose("warning", "analysis-limit", "The app is larger than what one analysis follows: some actions may lack their destinations", start);
    for (const other of project?.others ?? []) inventory.diagnose("info", "other-app-ignored", `The repository has another Angular app, ${other}: only ${project!.name ?? "the first one"} is analyzed`);

    signal?.throwIfAborted();
    const output = inventory.output(renderer.routePrefix, reader.diagnostics);
    input.log?.(`Angular: ${output.inventory.routes.length} routes, ${output.inventory.components.length} components, ${output.unknowns.length} unknowns (${graph.filesParsed} files read, ${graph.filesReused} reused)`);
    const fileHashes = Object.fromEntries(Object.entries(reader.hashes).sort(([a], [b]) => (a < b ? -1 : 1)));
    return { ...output, fileHashes, stats: { filesParsed: graph.filesParsed, filesReused: graph.filesReused, aiCalls: 0 } };
  }
}

/** `loadChildren: "./users/users.module#UsersModule"` names a file that nobody imports. */
const legacyModules = (scripts: Set<RelPath>, entry: RelPath): RelPath[] => {
  const root = entry.split("/").slice(0, -1).join("/");
  return [...scripts].filter((p) => p.startsWith(root ? `${root}/` : "") && /\.module\.ts$/.test(p));
};

function classesOf(js: Interpreter, graph: ModuleGraph): ClassValue[] {
  const out: ClassValue[] = [];
  for (const module of [...graph.modules.values()].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const env = js.envOf(module);
    const visit = (n: Node): void => {
      if (isClass(n)) { out.push({ t: "class", node: n, env }); return; }
      if (!isFunction(n)) children(n).forEach(visit);
    };
    visit(module.parsed.program);
  }
  return out;
}

function templatesOf(graph: ModuleGraph): RelPath[] {
  const out: RelPath[] = [];
  for (const module of graph.modules.values()) {
    for (const m of module.text.matchAll(/\btemplateUrl\s*:\s*["'`]([^"'`]+)["'`]/g)) {
      const path = m[1]!.startsWith("/") ? m[1]!.slice(1) : join(module.path.split("/").slice(0, -1).join("/"), m[1]!);
      if (path) out.push(path);
    }
  }
  return [...new Set(out)].sort();
}

/** `bootstrapApplication(App, config)` and `platformBrowserDynamic().bootstrapModule(AppModule)`. */
function bootstrapped(js: Interpreter, graph: ModuleGraph): { roots: Value[]; config: Value[] }[] {
  const out: { roots: Value[]; config: Value[] }[] = [];
  for (const module of graph.modules.values()) {
    if (!/\bbootstrap(Application|Module)\b/.test(module.text)) continue;
    const env = js.envOf(module);
    const visit = (n: Node): void => {
      const name = n.type === "CallExpression" ? (n.callee.type === "MemberExpression" ? n.callee.property?.name : n.callee.name) : undefined;
      if (name === "bootstrapApplication" || name === "bootstrapModule") {
        const [first, second] = js.arguments(n, env);
        if (first?.t === "class") out.push(name === "bootstrapModule" ? { roots: rootsOf(js, first), config: [first] } : { roots: [first], config: second ? [second] : [] });
      }
      children(n).forEach(visit);
    };
    visit(module.parsed.program);
  }
  return out;
}

function rootsOf(js: Interpreter, cls: ClassValue): Value[] {
  for (const d of (cls.node.decorators ?? []) as Node[]) {
    const meta = js.evaluate((d.expression?.arguments as Node[] | undefined)?.[0], cls.env);
    const list = meta.t === "obj" ? meta.props.get("bootstrap")?.() : undefined;
    if (list?.t === "arr") return list.items;
  }
  return [];
}

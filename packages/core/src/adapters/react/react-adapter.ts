import type { AdapterDetection, AnalyzeInput, AnalyzeOutput, BuildRecipe, FrameworkAdapter, FrameworkId, RelPath, SourceTree } from "../../contracts/index.js";
import type { Node } from "../angularjs/parse.js";
import { Reader } from "../angularjs/sources.js";
import { literal } from "../angularjs/symbols.js";
import { EffectWalker } from "../spa/effects.js";
import { readEnvironment } from "../spa/environment.js";
import { InventoryBuilder } from "../spa/inventory.js";
import { reportModules, unreachedFunctions } from "../spa/leftovers.js";
import { ModuleGraph, ParseStore } from "../spa/modules.js";
import { classifySpa } from "../spa/sources.js";
import { Interpreter, type Value } from "../spa/values.js";
import { reactEffects, reactKnowledge, type EffectContext } from "./knowledge.js";
import { detectReact, detectReactRecipe, findReactProject } from "./project.js";
import { ReactRenderer } from "./renderer.js";

export const REACT_ADAPTER_ID = "react";
/** Change it whenever the output for the same code changes: cached inventories depend on it. */
export const REACT_ADAPTER_VERSION = "1.1.0";

/** Routers whose routes are not read yet. */
const OTHER_ROUTERS = ["@tanstack/react-router", "wouter", "@reach/router", "react-location", "raviger", "@generouted/react-router"];

/**
 * Static analysis of React apps with React Router. It starts at the file that mounts the app and
 * follows what each component would draw, without running anything: routes, pages, handlers and requests.
 */
export class ReactAdapter implements FrameworkAdapter {
  readonly id = REACT_ADAPTER_ID;
  readonly version = REACT_ADAPTER_VERSION;
  readonly frameworks: FrameworkId[] = ["react"];
  private readonly store: ParseStore;

  constructor(options: { store?: ParseStore } = {}) {
    this.store = options.store ?? new ParseStore();
  }

  detect(tree: SourceTree): Promise<AdapterDetection | null> { return detectReact(tree); }
  detectRecipe(tree: SourceTree): Promise<BuildRecipe | null> { return detectReactRecipe(tree); }

  async analyze(input: AnalyzeInput): Promise<AnalyzeOutput> {
    const { tree, revision, signal } = input;
    signal?.throwIfAborted();
    const reader = new Reader(tree);
    const paths = await tree.list();
    const files = classifySpa(paths);
    const known = input.previous?.inventory.adapter.id === this.id && input.previous.inventory.adapter.version === this.version ? input.previous.fileHashes : undefined;
    const graph = new ModuleGraph(reader, files, this.store, (path, hash) => !!known && Object.hasOwn(known, path) && known[path] === hash);
    const project = await findReactProject(reader, paths);
    const root = project?.root ?? "";
    await graph.readAliases(root);
    // Without an entry point, everything that could be part of the app is read.
    const entries: RelPath[] = project?.entries ?? [...files.scripts];
    await graph.load(entries, signal);
    signal?.throwIfAborted();

    const environment = await readEnvironment(reader, paths, root, /^(VITE|REACT_APP|PUBLIC)_/);
    const context: EffectContext = {};
    let js: Interpreter;
    let renderer: ReactRenderer;
    js = new Interpreter(graph, reactKnowledge(() => js, {
      path: () => {
        renderer.pathUses++;
        return renderer.path.at(-1)!;
      },
      provided: (value) => (value.t === "res" ? renderer.contexts.get(value.node) ?? value.args[0] : undefined),
      environment: (name) => {
        const value = environment.get(name);
        return value === undefined ? undefined : typeof value === "string" ? { t: "sym", sym: literal(value) } : { t: "const", v: value };
      },
    }));
    const knowledge = reactEffects(() => js, context);
    const walker = new EffectWalker(js, knowledge);
    const inventory = new InventoryBuilder({ commit: tree.commit, repoId: revision.repoId, adapter: { id: this.id, version: this.version }, producer: "w9:react" }, () => undefined);
    renderer = new ReactRenderer(js, walker, knowledge, inventory, project?.router);
    reportModules(graph, inventory);

    context.axiosBase = axiosDefault(js, graph);
    const roots = mounted(js, graph, entries);
    for (const value of roots) renderer.draw(value, { path: "/" });
    if (!roots.length && graph.modules.size) inventory.diagnose("warning", "no-entry-point", "No file that mounts the app was found: only the requests are listed");

    const first = [...graph.modules.values()][0];
    const start = first && { file: first.path, loc: first.locator.at(0, 0) };
    if (!renderer.routed && start && roots.length) {
      const other = [...graph.modules.values()].flatMap((m) => m.specifiers.filter((s) => OTHER_ROUTERS.includes(s.from)).map((s) => ({ m, s })))[0];
      if (other) inventory.raise("dynamic-route", "unsupported-router", `The routes of ${other.s.from} are not read: only the first page is known`, { file: other.m.path, loc: other.m.locator.at(other.s.node.start, other.s.node.end) });
      else inventory.diagnose("info", "no-router", "The app has no router: it is a single page", start);
      const top: string[] = [];
      for (const value of roots) renderer.draw(value, { path: "/", top });
      inventory.route({ path: "/", params: [], at: start, componentIds: top });
    }
    for (const effects of unreachedFunctions(js, graph, walker)) inventory.unreached(effects);
    if (renderer.exhausted || walker.exhausted || js.exhausted) inventory.diagnose("warning", "analysis-limit", "The app is larger than what one analysis follows: some actions may lack their destinations", start);
    for (const other of project?.others ?? []) inventory.diagnose("info", "other-app-ignored", `The repository has another React app in ${other || "."}: only ${root || "the one at the root"} is analyzed`);

    signal?.throwIfAborted();
    const output = inventory.output(renderer.routePrefix, reader.diagnostics);
    input.log?.(`React: ${output.inventory.routes.length} routes, ${output.inventory.components.length} components, ${output.unknowns.length} unknowns (${graph.filesParsed} files read, ${graph.filesReused} reused)`);
    const fileHashes = Object.fromEntries(Object.entries(reader.hashes).sort(([a], [b]) => (a < b ? -1 : 1)));
    return { ...output, fileHashes, stats: { filesParsed: graph.filesParsed, filesReused: graph.filesReused, aiCalls: 0 } };
  }
}

/** What `createRoot(...).render(<App />)` or `ReactDOM.render(<App />, node)` puts on the page. */
function mounted(js: Interpreter, graph: ModuleGraph, entries: RelPath[]): Value[] {
  const out: Value[] = [];
  for (const path of [...entries, ...graph.modules.keys()]) {
    const module = graph.modules.get(path);
    if (!module || out.length) continue;
    const env = js.envOf(module);
    const visit = (node: Node, scope: typeof env): void => {
      if (node.type === "CallExpression") {
        const callee = node.callee as Node;
        const name = callee.type === "MemberExpression" ? callee.property?.name : callee.name;
        if (/^(render|hydrate|hydrateRoot)$/.test(name ?? "")) {
          for (const a of node.arguments as Node[]) {
            const value = js.evaluate(a, scope);
            if (value.t === "jsx") { out.push(value); return; }
          }
        }
      }
      // `function start() { root.render(<App />) }`
      const inner = /Function/.test(node.type) && node.body ? js.callEnv({ t: "fn", node, env: scope }, []) : scope;
      for (const key of Object.keys(node)) {
        const value = node[key] as unknown;
        for (const c of Array.isArray(value) ? value : [value]) if (c && typeof c === "object" && typeof (c as Node).type === "string") visit(c as Node, inner);
      }
    };
    visit(module.parsed.program, env);
  }
  return out;
}

/** `axios.defaults.baseURL = "/api"` */
function axiosDefault(js: Interpreter, graph: ModuleGraph): Value | undefined {
  for (const module of graph.modules.values()) {
    if (!module.text.includes("defaults.baseURL")) continue;
    for (const s of module.parsed.program.body as Node[]) {
      const e = s.type === "ExpressionStatement" ? (s.expression as Node) : undefined;
      if (e?.type !== "AssignmentExpression" || e.left.type !== "MemberExpression") continue;
      const target = js.evaluate(e.left as Node, js.envOf(module));
      if (target.t === "ext" && target.pkg === "axios" && target.path.slice(-2).join(".") === "defaults.baseURL") return js.evaluate(e.right as Node, js.envOf(module));
    }
  }
  return undefined;
}

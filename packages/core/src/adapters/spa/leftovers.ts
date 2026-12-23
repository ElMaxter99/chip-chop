import { children, isClass, isFunction, keyName, type Node } from "../angularjs/parse.js";
import type { Effect, EffectWalker } from "./effects.js";
import type { InventoryBuilder } from "./inventory.js";
import { locOf, type ModuleGraph, type ParsedModule } from "./modules.js";
import { Env, type ClassValue, type FnValue, type InstanceValue, type Interpreter } from "./values.js";

/** Files that could not be read whole, and imports that lead nowhere: part of the app may be missing. */
export function reportModules(graph: ModuleGraph, inventory: InventoryBuilder): void {
  for (const module of graph.modules.values()) {
    const { error, quality } = module.parsed;
    if (!error) continue;
    const at = { file: module.path, loc: module.locator.at(error.offset, error.offset), loose: quality === "loose" };
    if (quality === "loose") {
      inventory.diagnose("error", "parser-syntax-error", `${error.message}. The file was read as far as possible`, at);
      inventory.raise("unsupported-pattern", "partial-file", `${module.path} has a syntax error: part of it may be missing from the inventory`, at);
    } else inventory.diagnose("warning", "parser-recovered", error.message, at);
  }
  for (const { module, from, node } of graph.missing) {
    inventory.raise("unsupported-pattern", "import-not-found", `${from} is not in the repository: what it contains is unknown`, { file: module.path, loc: locOf(module, node) }, "info");
  }
}

const TOTAL = 3_000_000;
const CLIENT = /\bfetch\b|\baxios\b|\bky\b|\bsuperagent\b|\bgot\b|\bwretch\b|\bHttpClient\b|\bhttpResource\b|createApi\b/;

/** Files that may end up making a request: the ones that name a client, then the ones that import them, and so on. */
function closestToTheNetwork(graph: ModuleGraph): ParsedModule[] {
  const importers = new Map<string, ParsedModule[]>();
  for (const module of graph.modules.values()) {
    for (const { from } of module.specifiers) {
      const file = graph.resolve(module.path, from);
      if (file) importers.set(file, [...(importers.get(file) ?? []), module]);
    }
  }
  const byPath = (a: ParsedModule, b: ParsedModule): number => (a.path < b.path ? -1 : 1);
  const out = new Set<ParsedModule>();
  let next = [...graph.modules.values()].filter((m) => CLIENT.test(m.text));
  while (next.length) {
    for (const m of next.sort(byPath)) out.add(m);
    next = [...new Set(next.flatMap((m) => importers.get(m.path) ?? []))].filter((m) => !out.has(m));
  }
  return [...out];
}

/** Requests of the files themselves, and of functions that no component or handler was seen calling: they are listed, without saying who uses them. */
export function* unreachedFunctions(js: Interpreter, graph: ModuleGraph, walker: EffectWalker, instances: { instance(cls: ClassValue): InstanceValue } = js): Generator<Effect[]> {
  for (const module of closestToTheNetwork(graph)) {
    if (js.work > TOTAL) {
      js.exhausted = true;
      return;
    }
    const env = js.envOf(module);
    // `fetch("/config.json").then((config) => bootstrap(config))`: what the file does by itself when it loads.
    for (const statement of module.parsed.program.body as Node[]) yield js.within(20_000, () => walker.expression(statement, new Env(module, env))) ?? [];
    // The outermost functions, wherever they are written: `createMachine({ services: { load: async () => ... } })`.
    const outermost = (node: Node, env: Env): FnValue[] => {
      if (isClass(node)) {
        const inst = instances.instance({ t: "class", node, env });
        return (node.body.body as Node[]).flatMap((m) => {
          // `load$ = createEffect(() => ...)`
          if (m.type !== "MethodDefinition" && m.value && !m.static && !isFunction(m.value as Node)) return outermost(m.value as Node, inst.env);
          const name = m.kind === "constructor" || m.static ? undefined : keyName(m);
          const member = name ? js.instanceMember(inst, name) : undefined;
          return member?.t === "fn" ? [member] : [];
        });
      }
      return isFunction(node) ? [{ t: "fn", node, env }] : children(node).flatMap((c) => outermost(c, env));
    };
    for (const fn of outermost(module.parsed.program, env)) if (!walker.reached.has(fn.node)) yield js.within(20_000, () => walker.of(fn)) ?? [];
  }
}

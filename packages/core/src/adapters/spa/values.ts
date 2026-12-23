import { children, isClass, isFunction, keyName, literalString, unwrap, type Node } from "../angularjs/parse.js";
import type { Sym } from "../angularjs/facts.js";
import { either, flatten, literal, runtime, text, type Part } from "../angularjs/symbols.js";
import { ModuleGraph, type ParsedModule } from "./modules.js";
import { declarationsOf, returnsOf } from "./parse.js";

/**
 * What an expression can be without running it. `any` is a runtime value: it becomes a parameter or
 * an unknown, never a guess.
 */
export type Value =
  /** Text or number. `by`: the call that wrote the text, see `Env.level`. */
  | { t: "sym"; sym: Sym; by?: Writer }
  | { t: "const"; v: boolean | null | undefined }
  | { t: "arr"; items: Value[]; open: boolean }
  | { t: "obj"; props: Map<string, () => Value>; open: boolean }
  | FnValue
  | ClassValue
  | InstanceValue
  /** Something of a package or of the browser. `instance`: an object of that class, given by injection. */
  | { t: "ext"; pkg: string; path: string[]; instance?: boolean }
  /** Result of calling or building something external, and its members. */
  | ResultValue
  | { t: "mem"; base: Value; name: string }
  | JsxValue
  | { t: "ns"; module: ParsedModule }
  | { t: "alt"; options: Value[] }
  | { t: "any"; name: string; from?: Value };

/** `level`: position of the call in its stack. `node`: the text itself, inside the function `fn`. */
export interface Writer { level: number; node: Node; fn?: Node; module: ParsedModule }

export interface FnValue { t: "fn"; node: Node; env: Env; bound?: Value[] }
export interface ClassValue { t: "class"; node: Node; env: Env }
export interface InstanceValue { t: "inst"; cls: ClassValue; env: Env; args?: Value[]; extra: Map<string, () => Value> }
export interface ResultValue { t: "res"; callee: Value; args: Value[]; node: Node; env: Env }
export interface JsxValue { t: "jsx"; node: Node; env: Env }

const MAX_OPTIONS = 12;
const MAX_ITEMS = 300;
const MAX_DEPTH = 60;

export const any = (name: string, from?: Value): Value => ({ t: "any", name, ...(from ? { from } : {}) });
export const str = (value: string): Value => ({ t: "sym", sym: text(value) });
export const NOTHING: Value = { t: "const", v: undefined };
export const ext = (pkg: string, ...path: string[]): Value => ({ t: "ext", pkg, path });
export const record = (entries: Record<string, Value>, open = false): Value => ({ t: "obj", props: new Map(Object.entries(entries).map(([k, v]) => [k, () => v])), open });

export function alternatives(options: Value[]): Value {
  const seen = new Set<unknown>();
  const flat = options.flatMap((o) => (o.t === "alt" ? o.options : [o])).filter((o) => {
    const key = o.t === "sym" ? JSON.stringify(o.sym) : o.t === "const" ? `const ${o.v}` : o.t === "any" ? `any ${o.name}` : o.t === "ext" ? `ext ${o.pkg} ${o.path}` : o.t === "fn" || o.t === "class" || o.t === "jsx" ? o.node : o;
    return seen.has(key) ? false : !!seen.add(key);
  }).slice(0, MAX_OPTIONS);
  return flat.length === 1 ? flat[0]! : flat.length ? { t: "alt", options: flat } : NOTHING;
}

export const optionsOf = (v: Value): Value[] => (v.t === "alt" ? v.options : [v]);

interface Slot { get: () => Value; busy: boolean; value?: Value }

/** Names visible at one point of the code, with the values of one particular call. */
export class Env {
  private readonly slots = new Map<string, Slot>();
  self?: Value;
  /** Position in the call stack of the effects being followed; undefined at the top of a file. */
  level?: number;
  /** The function being called. */
  fn?: Node;
  private readonly memo = new Map<Node, Value>();

  constructor(readonly module: ParsedModule, readonly parent?: Env) {
    if (parent?.self) this.self = parent.self;
    if (parent?.level !== undefined) this.level = parent.level;
    if (parent?.fn) this.fn = parent.fn;
  }

  define(name: string, get: () => Value): void {
    this.slots.set(name, { get, busy: false });
  }

  has(name: string): boolean {
    return this.slots.has(name) || !!this.parent?.has(name);
  }

  lookup(name: string): Value | undefined {
    const slot = this.slots.get(name);
    if (!slot) return this.parent?.lookup(name);
    if (slot.value) return slot.value;
    if (slot.busy) return any(name);
    slot.busy = true;
    try {
      return (slot.value = slot.get());
    } finally {
      slot.busy = false;
    }
  }

  private readonly results = new Map<Node, Map<string, Value>>();
  /** A function called without arguments always gives the same, wherever it is called from. */
  answers(node: Node, key: string, make: () => Value): Value {
    const known = this.results.get(node)?.get(key);
    if (known) return known;
    const value = make();
    this.results.set(node, (this.results.get(node) ?? new Map<string, Value>()).set(key, value));
    return value;
  }

  remember(node: Node, make: () => Value): Value {
    const known = this.memo.get(node);
    if (known) return known;
    const value = make();
    this.memo.set(node, value);
    return value;
  }
}

/** What each framework knows about its own packages. */
export interface Knowledge {
  /** Value of a call to something external. undefined = only that it is its result. */
  call?(callee: Value, args: Value[], node: Node, env: Env): Value | undefined;
  /** Value of a call to a function of the app, when following it would lose something. */
  own?(callee: FnValue, args: Value[], node: Node, env: Env): Value | undefined;
  /** Value of a parameter or property that only has a type. */
  typed?(annotation: Node | undefined, env: Env, decorators: Node[]): Value | undefined;
  /** Fixed value of `import.meta.env.X` or `process.env.X`. */
  environment?(name: string): Value | undefined;
}

const GLOBALS = new Set([
  "window", "globalThis", "self", "document", "location", "history", "fetch", "console", "Object", "Array", "String", "Number", "Boolean", "Promise", "JSON", "Math", "Date", "URL",
  "URLSearchParams", "Request", "Headers", "encodeURIComponent", "encodeURI", "decodeURIComponent", "parseInt", "parseFloat", "setTimeout", "setInterval", "clearTimeout", "clearInterval", "queueMicrotask",
  "requestAnimationFrame", "localStorage", "sessionStorage", "navigator", "process", "axios", "alert", "confirm", "prompt", "structuredClone", "Symbol", "Error", "Map", "Set", "FormData", "XMLHttpRequest", "$", "jQuery",
]);
const WINDOW = new Set(["window", "globalThis", "self"]);

export class Interpreter {
  private readonly moduleEnvs = new Map<ParsedModule, Env>();
  private readonly active: Node[] = [];
  private depth = 0;
  private left = Infinity;
  /** Expressions evaluated so far. */
  work = 0;
  /** Some piece of the app was larger than its share of the work. */
  exhausted = false;

  constructor(readonly graph: ModuleGraph, readonly knowledge: Knowledge) {}

  /** Runs a piece of the analysis with a share of work of its own, so that a huge piece does not stop the others. */
  within<T>(share: number, run: () => T): T | undefined {
    const [before, depth, active] = [this.left, this.depth, this.active.length];
    this.left = share;
    try {
      return run();
    } catch (e) {
      // Code nested beyond what the call stack holds is one more thing that is too large.
      if (!(e instanceof RangeError)) throw e;
      this.exhausted = true;
      this.depth = depth;
      this.active.length = active;
      return undefined;
    } finally {
      this.left = before;
    }
  }

  // ---------- names ----------

  envOf(module: ParsedModule): Env {
    let env = this.moduleEnvs.get(module);
    if (!env) {
      env = new Env(module);
      this.moduleEnvs.set(module, env);
      for (const [local, { from, name }] of module.imports) env.define(local, () => this.imported(module, from, name));
      this.declare(module.parsed.program, env);
    }
    return env;
  }

  imported(module: ParsedModule, from: string, name: string): Value {
    const file = this.graph.resolve(module.path, from);
    const target = file ? this.graph.modules.get(file) : undefined;
    if (target) return name === "*" ? { t: "ns", module: target } : this.exported(target, name) ?? any(name);
    // A file of the app that could not be read says nothing.
    if (file || from.startsWith(".")) return any(name);
    return { t: "ext", pkg: from, path: name === "*" ? [] : [name] };
  }

  exported(module: ParsedModule, name: string, depth = 0): Value | undefined {
    if (depth > 20) return undefined;
    const entry = module.exports.get(name);
    if (entry?.kind === "local") return this.envOf(module).lookup(entry.name) ?? any(name);
    if (entry?.kind === "node") return this.evaluate(entry.node, this.envOf(module));
    if (entry?.kind === "from") {
      const file = this.graph.resolve(module.path, entry.from);
      const target = file ? this.graph.modules.get(file) : undefined;
      if (!target) return this.imported(module, entry.from, entry.name);
      return entry.name === "*" ? { t: "ns", module: target } : this.exported(target, entry.name, depth + 1);
    }
    for (const from of module.stars) {
      const file = this.graph.resolve(module.path, from);
      const target = file ? this.graph.modules.get(file) : undefined;
      const found = target ? this.exported(target, name, depth + 1) : undefined;
      if (found) return found;
    }
    // `module.exports = { a }` imported by name.
    const fallback = name !== "default" && module.exports.get("default");
    if (fallback && fallback.kind === "node" && fallback.node.type === "ObjectExpression") return this.member(this.evaluate(fallback.node, this.envOf(module)), name);
    return undefined;
  }

  private declare(body: Node, env: Env): void {
    const values = new Map<string, (() => Value)[]>();
    const add = (name: string, get: () => Value): void => void values.set(name, [...(values.get(name) ?? []), get]);
    for (const d of declarationsOf(body)) {
      if (d.kind === "value") {
        const { init } = d;
        if (init) this.bind(d.pattern, () => this.evaluate(init, env), env, add);
        else this.bind(d.pattern, undefined, env, add);
      } else if (d.kind === "definition") add(d.name, () => this.definition(d.node, env));
      else if (values.has(d.name)) add(d.name, () => (d.kind === "assignment" && d.init ? this.evaluate(d.init, env) : any(d.name)));
    }
    for (const [name, gets] of values) env.define(name, () => alternatives(gets.map((get) => get())));
  }

  private definition(node: Node, env: Env): Value {
    if (node.type === "TSEnumDeclaration") {
      const members = ((node.members ?? node.body?.members ?? []) as Node[]).flatMap((m) => {
        const key = (m.id?.name ?? m.id?.value) as string | undefined;
        return key ? [[key, m.initializer ? this.evaluate(m.initializer as Node, env) : any(key)] as const] : [];
      });
      return record(Object.fromEntries(members), true);
    }
    return isClass(node) ? { t: "class", node, env } : { t: "fn", node, env };
  }

  /** Gives names to the parts of a value. `add` collects them; `get` missing = nothing is known. */
  private bind(pattern: Node, get: (() => Value) | undefined, env: Env, add: (name: string, get: () => Value) => void): void {
    switch (pattern.type) {
      case "Identifier": {
        const name = pattern.name as string;
        // `let url;` has no value of its own: the ones assigned later are.
        if (get) add(name, get);
        else add(name, () => this.typedValue(pattern, env) ?? any(name));
        return;
      }
      case "AssignmentPattern": {
        const fallback = (): Value => this.evaluate(pattern.right as Node, env);
        this.bind(pattern.left as Node, get ? () => { const v = get(); return v.t === "const" && v.v === undefined ? fallback() : v.t === "any" ? alternatives([v, fallback()]) : v; } : fallback, env, add);
        return;
      }
      case "ObjectPattern": {
        const taken: string[] = [];
        for (const p of pattern.properties as Node[]) {
          if (p.type === "RestElement" || p.type === "ExperimentalRestProperty") {
            this.bind(p.argument as Node, get && (() => { const v = get(); return v.t === "obj" ? { ...v, props: new Map([...v.props].filter(([k]) => !taken.includes(k))) } : v; }), env, add);
            continue;
          }
          const key = keyName(p);
          if (key) taken.push(key);
          this.bind(p.value as Node, key === undefined ? undefined : get ? () => this.member(get(), key) : undefined, env, add);
        }
        return;
      }
      case "ArrayPattern":
        (pattern.elements as (Node | null)[]).forEach((e, i) => {
          if (e) this.bind(e.type === "RestElement" ? (e.argument as Node) : e, get && e.type !== "RestElement" ? () => this.member(get(), String(i)) : undefined, env, add);
        });
        return;
      case "TSParameterProperty":
        this.bind(pattern.parameter as Node, get, env, add);
        return;
      case "RestElement":
        this.bind(pattern.argument as Node, get, env, add);
        return;
    }
  }

  /** `constructor(@Inject(TOKEN) private url: string)`: they are written outside the name. */
  private readonly decorators = new WeakMap<Node, Node[]>();

  private typedValue(pattern: Node, env: Env): Value | undefined {
    const annotation = pattern.typeAnnotation?.typeAnnotation as Node | undefined;
    const decorators = this.decorators.get(pattern) ?? (pattern.decorators as Node[] | undefined) ?? [];
    return annotation || decorators.length ? this.knowledge.typed?.(annotation, env, decorators) : undefined;
  }

  /** Scope of one call. Arguments that are not given are runtime values unless they have a default. */
  callEnv(fn: FnValue, args: (Value | undefined)[], options: { level?: number; called?: boolean } = {}): Env {
    const env = new Env(fn.env.module, fn.env);
    if (options.level !== undefined) env.level = options.level;
    env.fn = fn.node;
    const given = [...(fn.bound ?? []), ...args];
    const add = (name: string, get: () => Value): void => env.define(name, get);
    (fn.node.params as Node[] | undefined ?? []).forEach((p, i) => {
      const pattern = p.type === "TSParameterProperty" ? (p.parameter as Node) : p;
      if (p.decorators && p !== pattern) this.decorators.set(pattern, p.decorators as Node[]);
      if (pattern.type === "RestElement") {
        const rest = given.slice(i).map((v) => v ?? any("value"));
        this.bind(pattern, () => ({ t: "arr", items: rest, open: !options.called }), env, add);
        return;
      }
      const arg = given[i] ?? (options.called ? NOTHING : undefined);
      this.bind(pattern, arg && (() => arg), env, add);
    });
    if (fn.node.type !== "ArrowFunctionExpression" && !env.has("arguments")) env.define("arguments", () => ({ t: "arr", items: given.map((v) => v ?? any("value")), open: false }));
    if (fn.node.body?.type === "BlockStatement") this.declare(fn.node.body as Node, env);
    return env;
  }

  /** What a function gives back when it is called with these values. */
  returned(fn: FnValue, args: (Value | undefined)[], level?: number, called = true): Value {
    if (this.active.filter((n) => n === fn.node).length > 1 || this.active.length > MAX_DEPTH) return any("value");
    if (!args.length && !fn.bound) return fn.env.answers(fn.node, `${level}|${called}`, () => this.answer(fn, args, level, called));
    return this.answer(fn, args, level, called);
  }

  private answer(fn: FnValue, args: (Value | undefined)[], level: number | undefined, called: boolean): Value {
    this.active.push(fn.node);
    try {
      const env = this.callEnv(fn, args, { called, ...(level !== undefined ? { level } : {}) });
      const values = returnsOf(fn.node).map((r) => this.evaluate(r, env));
      return values.length ? alternatives(values) : NOTHING;
    } finally {
      this.active.pop();
    }
  }

  // ---------- expressions ----------

  evaluate(node: Node | null | undefined, env: Env): Value {
    const n = unwrap(node);
    if (!n) return NOTHING;
    if (this.depth > 250) return any("value");
    if (this.left <= 0) {
      this.exhausted = true;
      return any("value");
    }
    this.depth++;
    try {
      return env.remember(n, () => {
        this.left--;
        this.work++;
        return this.compute(n, env);
      });
    } finally {
      this.depth--;
    }
  }

  private compute(node: Node, env: Env): Value {
    switch (node.type) {
      case "Identifier": {
        const name = node.name as string;
        const value = env.lookup(name);
        if (value) return value;
        if (name === "undefined") return NOTHING;
        return GLOBALS.has(name) ? ext("global", ...(WINDOW.has(name) ? [] : [name])) : any(name);
      }
      case "Literal":
        if (typeof node.value === "string") return this.text(node.value, env, node);
        if (typeof node.value === "number") return this.text(String(node.value), env, node);
        return typeof node.value === "boolean" || (node.value === null && !node.regex) ? { t: "const", v: node.value as boolean | null } : any("value");
      case "TemplateLiteral": {
        const parts: Value[] = [];
        (node.quasis as Node[]).forEach((q, i) => {
          const cooked = (q.value?.cooked ?? "") as string;
          if (cooked) parts.push(this.text(cooked, env, node));
          if (i < node.expressions.length) parts.push(this.evaluate(node.expressions[i] as Node, env));
        });
        return this.concat(parts);
      }
      case "BinaryExpression":
        return node.operator === "+" ? this.concat([this.evaluate(node.left as Node, env), this.evaluate(node.right as Node, env)]) : any("value");
      case "LogicalExpression": {
        const left = this.evaluate(node.left as Node, env);
        if (node.operator === "&&") return left.t === "const" && !left.v ? left : this.evaluate(node.right as Node, env);
        if (left.t === "const") return (node.operator === "??" ? left.v === null || left.v === undefined : !left.v) ? this.evaluate(node.right as Node, env) : left;
        if (left.t !== "any" && left.t !== "mem" && left.t !== "alt") return left;
        const right = this.evaluate(node.right as Node, env);
        // `config.url || "http://localhost:3000"`: the text of the code is the only one that can be known.
        return right.t === "sym" && (left.t === "any" || left.t === "mem") ? right : alternatives([left, right]);
      }
      case "ConditionalExpression": {
        const test = this.evaluate(node.test as Node, env);
        if (test.t === "const") return this.evaluate((test.v ? node.consequent : node.alternate) as Node, env);
        return alternatives([this.evaluate(node.consequent as Node, env), this.evaluate(node.alternate as Node, env)]);
      }
      case "UnaryExpression": {
        if (node.operator === "void") return NOTHING;
        const value = node.operator === "!" ? this.evaluate(node.argument as Node, env) : undefined;
        return value?.t === "const" ? { t: "const", v: !value.v } : any("value");
      }
      case "ObjectExpression": return this.object(node, env);
      case "ArrayExpression": {
        const items: Value[] = [];
        let open = false;
        for (const e of node.elements as (Node | null)[]) {
          if (!e) continue;
          if (e.type !== "SpreadElement") items.push(this.evaluate(e, env));
          else {
            const spread = this.evaluate(e.argument as Node, env);
            for (const o of optionsOf(spread)) {
              if (o.t === "arr") { items.push(...o.items); open ||= o.open; }
              else if (o.t !== "const") open = true;
            }
          }
        }
        return { t: "arr", items: items.slice(0, MAX_ITEMS), open: open || items.length > MAX_ITEMS };
      }
      case "ArrowFunctionExpression":
      case "FunctionExpression":
      case "FunctionDeclaration": return { t: "fn", node, env };
      case "ClassExpression":
      case "ClassDeclaration": return { t: "class", node, env };
      case "ThisExpression": return env.self ?? any("this");
      case "Super": return any("super");
      case "MetaProperty": return ext("global", "import.meta");
      case "MemberExpression": {
        const key = keyName(node) ?? (node.computed ? this.fixed(this.evaluate(node.property as Node, env)) : undefined);
        const base = this.evaluate(node.object as Node, env);
        if (key !== undefined) return this.member(base, key);
        // `routes[role]`: any of them.
        if (base.t === "obj" && !base.open && base.props.size <= MAX_OPTIONS) return alternatives([...base.props.values()].map((get) => get()));
        return base.t === "arr" && base.items.length ? alternatives(base.items) : any("value");
      }
      case "AwaitExpression": return this.settled(this.evaluate(node.argument as Node, env));
      case "YieldExpression": return node.argument ? this.evaluate(node.argument as Node, env) : NOTHING;
      case "SequenceExpression": return this.evaluate((node.expressions as Node[]).at(-1), env);
      case "AssignmentExpression": return this.evaluate(node.right as Node, env);
      case "ImportExpression": {
        const from = literalString(node.source as Node);
        return from ? this.imported(env.module, from, "*") : any("module");
      }
      case "NewExpression": {
        const callee = this.evaluate(node.callee as Node, env);
        const args = this.arguments(node, env);
        if (callee.t === "class") return this.instance(callee, args);
        if (callee.t === "ext" && callee.pkg === "global" && callee.path[0] === "URL") return args[1] ? this.concat([this.withoutEnd(args[1]), args[0] ?? any("url")]) : args[0] ?? any("url");
        if (callee.t === "ext" && callee.pkg === "global" && callee.path[0] === "Promise") return any("value");
        return { t: "res", callee, args, node, env };
      }
      case "CallExpression": return this.call(node, env);
      case "TaggedTemplateExpression": return { t: "res", callee: this.evaluate(node.tag as Node, env), args: [], node, env };
      case "JSXElement":
      case "JSXFragment": return { t: "jsx", node, env };
      case "JSXText": return this.text(String(node.value), env, node);
      case "JSXExpressionContainer": return this.evaluate(node.expression as Node, env);
      case "JSXEmptyExpression": return NOTHING;
      case "JSXIdentifier": return env.lookup(node.name as string) ?? any(node.name as string);
      case "JSXMemberExpression": return this.member(this.evaluate(node.object as Node, env), node.property.name as string);
      default: return any("value");
    }
  }

  private text(value: string, env: Env, node: Node): Value {
    return { t: "sym", sym: literal(value), ...(env.level !== undefined && /\w/.test(value) ? { by: { level: env.level, node, module: env.module, ...(env.fn ? { fn: env.fn } : {}) } } : {}) };
  }

  concat(parts: Value[]): Value {
    const writers = parts.flatMap((p) => (p.t === "sym" && p.by ? [p.by] : []));
    const syms = parts.map((p) => this.sym(p));
    return { t: "sym", sym: syms.length === 1 ? syms[0]! : { k: "cat", parts: syms }, ...(writers.length ? { by: writers.reduce((a, b) => (b.level < a.level ? b : a)) } : {}) };
  }

  /** `https://x/api/` as a base for `/users` is the same without the last slash. */
  private withoutEnd(value: Value): Value {
    const fixed = this.fixed(value);
    return fixed?.endsWith("/") ? str(fixed.slice(0, -1)) : value;
  }

  private object(node: Node, env: Env): Value {
    const props = new Map<string, () => Value>();
    let open = false;
    for (const p of node.properties as Node[]) {
      if (p.type === "SpreadElement" || p.type === "ExperimentalSpreadProperty") {
        const options = optionsOf(this.evaluate(p.argument as Node, env));
        for (const o of options) {
          if (o.t === "obj") { for (const [k, get] of o.props) props.set(k, get); open ||= o.open; }
          else if (o.t === "ns") for (const k of o.module.exports.keys()) props.set(k, () => this.exported(o.module, k) ?? any(k));
          else if (o.t !== "const") open = true;
        }
        continue;
      }
      const key = keyName(p) ?? (p.computed ? this.fixed(this.evaluate(p.key as Node, env)) : undefined);
      if (key === undefined) { open = true; continue; }
      if (p.kind === "get") props.set(key, () => this.returned(this.evaluate(p.value as Node, env) as FnValue, []));
      else if (p.kind !== "set") props.set(key, () => this.evaluate(p.value as Node, env));
    }
    const value: Value = { t: "obj", props, open };
    return value;
  }

  member(base: Value, key: string): Value {
    switch (base.t) {
      case "obj": return base.props.get(key)?.() ?? (base.open ? any(key, base) : NOTHING);
      case "ns": return this.exported(base.module, key) ?? (key === "default" ? any("default") : any(key));
      case "arr": return /^\d+$/.test(key) ? base.items[Number(key)] ?? any("item") : any(key, base);
      case "alt": return alternatives(base.options.map((o) => this.member(o, key)));
      case "ext": return this.externalMember(base, key);
      case "inst": return this.instanceMember(base, key);
      case "class": return this.staticMember(base, key);
      case "res":
      case "mem": return { t: "mem", base, name: key };
      case "const": return base.v === undefined || base.v === null ? any(key) : any(key, base);
      default: return any(key, base);
    }
  }

  private externalMember(base: Value & { t: "ext" }, key: string): Value {
    const path = [...base.path, key];
    if (base.pkg === "global") {
      if (!base.path.length) return ext("global", ...(WINDOW.has(key) ? [] : [key]));
      const environment = (path[0] === "import.meta" || path[0] === "process") && path[1] === "env" && path.length === 3;
      if (environment) return this.knowledge.environment?.(key) ?? any(key);
    }
    return { ...base, path };
  }

  private staticMember(cls: ClassValue, key: string): Value {
    for (const m of cls.node.body.body as Node[]) {
      if (!m.static || keyName(m) !== key) continue;
      const env = new Env(cls.env.module, cls.env);
      env.self = cls;
      if (m.type === "MethodDefinition") return { t: "fn", node: m.value as Node, env };
      return m.value ? this.evaluate(m.value as Node, env) : any(key);
    }
    return any(key, cls);
  }

  instance(cls: ClassValue, args?: Value[]): InstanceValue {
    const env = new Env(cls.env.module, cls.env);
    const value: InstanceValue = { t: "inst", cls, env, ...(args ? { args } : {}), extra: new Map() };
    env.self = value;
    return value;
  }

  private constructorOf(cls: ClassValue): Node | undefined {
    return (cls.node.body.body as Node[]).find((m) => m.type === "MethodDefinition" && m.kind === "constructor")?.value as Node | undefined;
  }

  private readonly constructorEnvs = new WeakMap<InstanceValue, Env>();
  /** Scope of the constructor, where the injected parameters are. */
  constructorEnv(inst: InstanceValue): Env | undefined {
    const node = this.constructorOf(inst.cls);
    if (!node) return undefined;
    let env = this.constructorEnvs.get(inst);
    if (!env) this.constructorEnvs.set(inst, (env = this.callEnv({ t: "fn", node, env: inst.env }, inst.args ?? [], { called: !!inst.args })));
    return env;
  }

  parentClass(cls: ClassValue): ClassValue | undefined {
    const parent = cls.node.superClass ? this.evaluate(cls.node.superClass as Node, cls.env) : undefined;
    return parent?.t === "class" && parent.node !== cls.node ? parent : undefined;
  }

  private readonly busyMembers = new Set<string>();

  instanceMember(inst: InstanceValue, key: string): Value {
    const extra = inst.extra.get(key);
    if (extra) return extra();
    const token = `${inst.cls.env.module.path}:${inst.cls.node.start}:${key}`;
    if (this.busyMembers.has(token)) return any(key);
    this.busyMembers.add(token);
    try {
      let declared: Node | undefined;
      let owner = inst;
      for (let cls: ClassValue | undefined = inst.cls, i = 0; cls && i < 8; cls = this.parentClass(cls), i++) {
        // The methods of a parent run in its file, with this same object.
        if (cls !== inst.cls) {
          owner = { t: "inst", cls, env: new Env(cls.env.module, cls.env), extra: inst.extra };
          owner.env.self = inst;
        }
        for (const m of cls.node.body.body as Node[]) {
          if (m.static || keyName(m) !== key) continue;
          if (m.type === "MethodDefinition") {
            const fn: FnValue = { t: "fn", node: m.value as Node, env: owner.env };
            if (m.kind === "get") return this.returned(fn, []);
            if (m.kind !== "set" && m.value.body) return fn;
          } else if (m.value) {
            const value = this.evaluate(m.value as Node, owner.env);
            // `apiUrl = ''` that the constructor fills later.
            const later = this.assignedInConstructor(owner, key);
            return later ?? (m.readonly || !this.changed(cls, key) ? value : value.t === "obj" ? { ...value, open: true } : value.t === "sym" || value.t === "const" ? any(key, inst) : value);
          } else declared = m;
        }
        const constructor = this.constructorOf(cls);
        for (const p of (constructor?.params as Node[] | undefined) ?? []) {
          if (p.type !== "TSParameterProperty") continue;
          const target = p.parameter.type === "AssignmentPattern" ? p.parameter.left : p.parameter;
          if (target.name === key) return this.constructorEnv(owner)!.lookup(key) ?? any(key);
        }
        const assigned = this.assignedInConstructor(owner, key);
        if (assigned) return assigned;
        if (declared) return this.typedValue(declared, owner.env) ?? any(key, inst);
      }
      return any(key, inst);
    } finally {
      this.busyMembers.delete(token);
    }
  }

  private readonly changes = new WeakMap<Node, Set<string>>();
  /** Some method of the class gives the property another value: the first one is only where it starts. */
  private changed(cls: ClassValue, key: string): boolean {
    let names = this.changes.get(cls.node);
    if (!names) {
      const found = new Set<string>();
      const visit = (n: Node): void => {
        if (n.type === "AssignmentExpression" || n.type === "UpdateExpression") {
          let left = unwrap((n.left ?? n.argument) as Node);
          while (left?.type === "MemberExpression") {
            if (unwrap(left.object as Node)?.type === "ThisExpression") { const name = keyName(left); if (name) found.add(name); }
            left = unwrap(left.object as Node);
          }
        }
        children(n).forEach(visit);
      };
      for (const m of cls.node.body.body as Node[]) if (m.kind !== "constructor") visit(m);
      this.changes.set(cls.node, (names = found));
    }
    return names.has(key);
  }

  private assignedInConstructor(inst: InstanceValue, key: string): Value | undefined {
    const node = this.constructorOf(inst.cls);
    if (!node?.body) return undefined;
    let found: Node | undefined;
    for (const s of node.body.body as Node[]) {
      const e = s.type === "ExpressionStatement" ? (s.expression as Node) : undefined;
      if (e?.type === "AssignmentExpression" && e.left.type === "MemberExpression" && e.left.object.type === "ThisExpression" && keyName(e.left as Node) === key) found = e.right as Node;
    }
    return found ? this.evaluate(found, this.constructorEnv(inst)!) : undefined;
  }

  arguments(node: Node, env: Env): Value[] {
    return (node.arguments as Node[]).flatMap((a) => {
      if (a.type !== "SpreadElement") return [this.evaluate(a, env)];
      const spread = this.evaluate(a.argument as Node, env);
      return spread.t === "arr" ? spread.items : [any("value")];
    });
  }

  // ---------- calls ----------

  private call(node: Node, env: Env): Value {
    const calleeNode = unwrap(node.callee as Node)!;
    const args = this.arguments(node, env);
    if (calleeNode.type === "MemberExpression") {
      const method = keyName(calleeNode);
      const base = this.evaluate(calleeNode.object as Node, env);
      const known = method ? this.method(base, method, args, env, node) : undefined;
      if (known) return known;
    }
    if (calleeNode.type === "Identifier" && calleeNode.name === "require" && !env.has("require")) {
      const from = literalString((node.arguments as Node[])[0]);
      if (from) {
        const module = this.imported(env.module, from, "*");
        return module.t === "ns" && module.module.exports.has("default") && ![...module.module.exports.values()].some((e) => e.kind !== "node") ? this.exported(module.module, "default") ?? module : module;
      }
    }
    return this.apply(this.evaluate(calleeNode, env), args, node, env);
  }

  apply(callee: Value, args: Value[], node: Node, env: Env): Value {
    if (callee.t === "alt") return alternatives(callee.options.map((o) => this.apply(o, args, node, env)));
    if (callee.t === "fn") return this.knowledge.own?.(callee, args, node, env) ?? this.returned(callee, args, env.level);
    if (callee.t === "any" || callee.t === "const") return any("value", callee.t === "any" ? callee : undefined);
    const known = this.knowledge.call?.(callee, args, node, env);
    if (known) return known;
    if (callee.t === "ext" && callee.pkg === "global") return this.builtin(callee.path, args) ?? any("value", callee);
    return callee.t === "ext" || callee.t === "res" || callee.t === "mem" ? { t: "res", callee, args, node, env } : any("value");
  }

  private builtin(path: string[], args: Value[]): Value | undefined {
    const first = args[0] ?? NOTHING;
    switch (path.join(".")) {
      case "String": case "encodeURIComponent": case "encodeURI": case "decodeURIComponent": case "Number": case "parseInt": case "structuredClone":
      case "Object.freeze": case "Object.seal": case "Promise.resolve": case "Array.from": case "Number.parseInt": return first;
      case "Promise.all": case "Promise.allSettled": return first;
      case "Object.assign": {
        // `Object.assign(Component, { preload })`
        if (first.t === "fn" || first.t === "class") return first;
        const props = new Map<string, () => Value>();
        let open = false;
        for (const a of args) if (a.t === "obj") { a.props.forEach((get, k) => props.set(k, get)); open ||= a.open; } else open = true;
        return { t: "obj", props, open };
      }
      case "Object.values": return first.t === "obj" ? { t: "arr", items: [...first.props.values()].map((get) => get()), open: first.open } : { t: "arr", items: [], open: true };
      case "Object.keys": return first.t === "obj" ? { t: "arr", items: [...first.props.keys()].map(str), open: first.open } : { t: "arr", items: [], open: true };
      case "Object.entries": return first.t === "obj" ? { t: "arr", items: [...first.props].map(([k, get]) => ({ t: "arr", items: [str(k), get()], open: false })), open: first.open } : { t: "arr", items: [], open: true };
      default: return undefined;
    }
  }

  private settled(value: Value): Value {
    return value;
  }

  /** Methods of plain values: lists, text, promises and functions. */
  private method(base: Value, name: string, args: Value[], env: Env, node: Node): Value | undefined {
    const [first, second] = args;
    if (base.t === "alt" && base.options.every((o) => o.t !== "fn" && o.t !== "res" && o.t !== "mem" && o.t !== "ext" && o.t !== "obj" && o.t !== "inst")) return alternatives(base.options.map((o) => this.method(o, name, args, env, node) ?? any(name)));
    if (base.t === "fn") {
      if (name === "bind") return { ...base, bound: [...(base.bound ?? []), ...args.slice(1)] };
      if (name === "call") return this.returned(base, args.slice(1), env.level);
    }
    if (/^(then|catch|finally)$/.test(name) && base.t !== "obj" && base.t !== "inst") {
      const callback = first?.t === "fn" ? first : undefined;
      return name === "then" && callback ? this.returned(callback, [base], env.level) : base;
    }
    const list = base.t === "arr" ? base : undefined;
    if (first?.t === "fn" && (list || base.t === "any" || base.t === "mem" || base.t === "res") && /^(map|flatMap)$/.test(name)) {
      const items = (list?.items.length ? list.items : list && !list.open ? [] : [any("item")]).map((item) => this.returned(first, [item, any("index")], env.level));
      return { t: "arr", items: name === "flatMap" ? items.flatMap((i) => (i.t === "arr" ? i.items : [i])) : items, open: !list || list.open };
    }
    if (list) {
      if (name === "filter" || name === "slice" || name === "sort" || name === "reverse" || name === "toSorted" || name === "splice") return { ...list, open: list.open };
      if (name === "concat") return { t: "arr", items: [...list.items, ...args.flatMap((a) => (a.t === "arr" ? a.items : [a]))], open: list.open || args.some((a) => a.t === "arr" && a.open) };
      if (name === "flat") return { t: "arr", items: list.items.flatMap((i) => (i.t === "arr" ? i.items : [i])), open: list.open };
      if (name === "find" || name === "at" || name === "pop" || name === "shift") return list.items.length ? alternatives(list.items) : any("item");
      if (name === "join") {
        const separator = first ? this.fixed(first) : ",";
        if (list.open || separator === undefined) return any("value");
        return this.concat(list.items.flatMap((v, i) => (i && separator ? [str(separator), v] : [v])));
      }
    }
    if (base.t === "sym") {
      if (/^(toString|trim|trimEnd|trimStart|toLowerCase|normalize|valueOf)$/.test(name)) return base;
      if (name === "concat") return this.concat([base, ...args]);
      if (/^(replace|replaceAll)$/.test(name)) return this.replaced(base, first, second);
      return any("value");
    }
    if (base.t === "any" && /^(toString|trim|toLowerCase)$/.test(name)) return any(base.name);
    return undefined;
  }

  /** `path.replace(":id", id)` fills a parameter. */
  private replaced(base: Value & { t: "sym" }, from: Value | undefined, to: Value | undefined): Value {
    const whole = this.fixed(base);
    const wanted = from ? this.fixed(from) : undefined;
    if (whole === undefined || wanted === undefined || !to) return base;
    const at = whole.indexOf(wanted);
    if (at === -1 || !wanted) return base;
    const value = this.concat([str(whole.slice(0, at)), to, str(whole.slice(at + wanted.length))]);
    return base.by && value.t === "sym" ? { ...value, by: base.by } : value;
  }

  // ---------- text ----------

  sym(value: Value): Sym {
    switch (value.t) {
      case "sym": return value.sym;
      case "const": return value.v === undefined || value.v === null ? runtime("undefined") : text(String(value.v));
      case "alt": return either(value.options.map((o) => this.sym(o)));
      case "any": return runtime(value.name);
      case "mem": return runtime(value.name);
      case "ext": return runtime(value.path.at(-1) ?? "value");
      default: return runtime("value");
    }
  }

  fixed(value: Value | undefined): string | undefined {
    if (value?.t !== "sym") return undefined;
    const all = flatten(value.sym);
    const only = all.length === 1 ? all[0]! : undefined;
    if (!only) return undefined;
    return only.length === 0 ? "" : only.length === 1 && "text" in only[0]! ? only[0].text : undefined;
  }
}

export const partsText = (parts: Part[]): string => parts.map((p) => ("text" in p ? p.text : `{${p.hole}}`)).join("");

/** Two values that make the code do the same have the same digest. */
export function digest(value: Value, depth = 3): string {
  switch (value.t) {
    case "sym": return JSON.stringify(value.sym);
    case "const": return String(value.v);
    case "any": return `?${value.name}`;
    case "fn": case "class": case "jsx": return `${value.t}@${value.env.module.path}:${value.node.start}`;
    case "inst": return `inst@${value.cls.env.module.path}:${value.cls.node.start}`;
    case "ext": return `ext:${value.pkg}.${value.path.join(".")}`;
    case "ns": return `ns:${value.module.path}`;
    case "res": return `res@${value.env.module.path}:${value.node.start}`;
    case "mem": return `${digest(value.base, depth)}.${value.name}`;
    case "alt": return `(${value.options.map((o) => digest(o, depth)).join("|")})`;
    case "arr": return depth ? `[${value.items.map((i) => digest(i, depth - 1)).join()}${value.open ? "…" : ""}]` : `[${value.items.length}]`;
    case "obj": return depth ? `{${[...value.props].map(([k, get]) => `${k}:${digest(get(), depth - 1)}`).join()}${value.open ? "…" : ""}}` : `{${[...value.props.keys()].join()}}`;
  }
}

export { children, isClass, isFunction };

import { children, isClass, isFunction, unwrap, type Node } from "../angularjs/parse.js";
import type { Loc, Sym } from "../angularjs/facts.js";
import { flatten, runtime } from "../angularjs/symbols.js";
import { locOf, type ParsedModule } from "./modules.js";
import { any, NOTHING, optionsOf, type Env, type FnValue, type InstanceValue, type Interpreter, type Value } from "./values.js";

/** Who makes a request: a class, or a named piece of a file. */
export interface Owner { name: string; module: ParsedModule; loc: Loc }

export interface Place { module: ParsedModule; loc: Loc }

export type Effect =
  | { kind: "http"; method: Sym; url: Sym; op: Place; at: Place; owner: Owner; opOwner: Owner }
  | { kind: "nav"; target: Sym; relative?: string; at: Place }
  | { kind: "modal"; component: Value; at: Place };

export interface Request { method: Sym; url: Value }

/** What the packages of a framework do when they are called. */
export interface EffectKnowledge {
  requests(callee: Value, args: Value[]): Request[] | undefined;
  /** Navigation, dialogs. `true` when the call has nothing else to say, not even its callbacks. */
  effect?(callee: Value, args: Value[], at: Place, push: (e: Effect) => void): boolean | undefined;
  /** Functions that a call runs, besides the ones in its arguments. */
  runs?(callee: Value, args: Value[]): FnValue[] | undefined;
}

interface Frame { fn?: FnValue; node: Node; module: ParsedModule }

const MAX_FRAMES = 24;
/** Nodes visited from one starting point: enough for any handler, and a limit for code that calls itself in circles. */
const MAX_STEPS = 60_000;
const MAX_TOTAL = 3_000_000;

export class EffectWalker {
  /** Functions of the app that some component, handler or route reaches. */
  readonly reached = new Set<Node>();
  exhausted: Place | undefined;
  private steps = 0;
  /** Functions known to cause nothing when their arguments are plain data. Most of an app is like that. */
  private readonly barren = new Map<Node, Set<Env>>();
  /** What a function of a file causes when its arguments say nothing: the same from every caller. */
  private readonly known = new Map<Node, Map<Env, Effect[]>>();
  /** Highest position of the stack that a recursive call went back to. */
  private back = Infinity;
  /** Steps of the whole analysis. */
  total = 0;
  private visited: FnValue[] = [];
  private found = 0;
  private cut = false;

  constructor(private readonly js: Interpreter, private readonly knowledge: EffectKnowledge) {}

  /** Everything that calling this value may cause. */
  of(value: Value, args: Value[] = [], called = false): Effect[] {
    return this.follow((out) => { for (const v of optionsOf(value)) this.invoke(v, args, [], new Set(), out, called); });
  }

  /** The body of a function whose scope already exists (a component being rendered). */
  body(fn: FnValue, env: Env): Effect[] {
    this.reached.add(fn.node);
    env.level = 0;
    env.fn = fn.node;
    return this.follow((out) => this.walk(fn.node.body as Node, env, [{ fn, node: fn.node, module: env.module }], new Set([fn.node]), out));
  }

  /** An expression of a template, evaluated against its component. */
  expression(node: Node, env: Env): Effect[] {
    env.level = 0;
    return this.follow((out) => this.walk(node, env, [{ node, module: env.module }], new Set(), out));
  }

  private follow(run: (out: Map<string, Effect>) => void): Effect[] {
    const out = new Map<string, Effect>();
    this.steps = 0;
    this.visited = [];
    this.found = 0;
    this.cut = false;
    run(out);
    if (!this.found && !this.cut) for (const fn of this.visited) this.barren.set(fn.node, (this.barren.get(fn.node) ?? new Set<Env>()).add(fn.env));
    return [...out.values()];
  }

  private invoke(value: Value, args: Value[], stack: Frame[], active: Set<Node>, out: Map<string, Effect>, called = false): void {
    if (value.t === "alt") return value.options.forEach((o) => this.invoke(o, args, stack, active, out, called));
    if (value.t !== "fn" || !value.node.body) return;
    if (active.has(value.node)) {
      this.back = Math.min(this.back, stack.findIndex((f) => f.node === value.node));
      return;
    }
    this.reached.add(value.node);
    if (stack.length >= MAX_FRAMES) {
      this.cut = true;
      return;
    }
    if (args.every((a) => a.t === "sym" || a.t === "const" || a.t === "any")) {
      if (this.barren.get(value.node)?.has(value.env)) return;
      this.visited.push(value);
    }
    const alike = !value.bound && !value.env.fn && args.every((a) => a.t === "const" || a.t === "any");
    if (!alike) return this.enter(value, args, stack, active, out, called);
    let effects = this.known.get(value.node)?.get(value.env);
    if (!effects) {
      const own = new Map<string, Effect>();
      const [before, cut] = [this.back, this.cut];
      this.back = Infinity;
      this.cut = false;
      this.enter(value, args, stack, active, own, called);
      effects = [...own.values()];
      // A piece left out because a caller was already doing it is not the whole answer.
      if (this.back >= stack.length && !this.cut) this.known.set(value.node, (this.known.get(value.node) ?? new Map<Env, Effect[]>()).set(value.env, effects));
      this.back = Math.min(before, this.back);
      this.cut ||= cut;
    }
    for (const e of effects) this.add(out, e);
  }

  private enter(value: FnValue, args: Value[], stack: Frame[], active: Set<Node>, out: Map<string, Effect>, called: boolean): void {
    const env = this.js.callEnv(value, args, { level: stack.length, called });
    this.walk(value.node.body as Node, env, [...stack, { fn: value, node: value.node, module: value.env.module }], new Set(active).add(value.node), out);
  }

  private walk(node: Node, env: Env, stack: Frame[], active: Set<Node>, out: Map<string, Effect>): void {
    this.total++;
    if (++this.steps > MAX_STEPS || this.total > MAX_TOTAL) {
      this.cut = true;
      this.exhausted ??= { module: env.module, loc: locOf(env.module, stack[0]!.node) };
      return;
    }
    // The functions written here run when something calls them, and what is drawn is followed by the renderer.
    if (isFunction(node) || isClass(node) || node.type === "JSXElement" || node.type === "JSXFragment") return;
    if (node.type === "CallExpression" || node.type === "NewExpression") {
      const callee = unwrap(node.callee as Node)!;
      if (callee.type === "MemberExpression") this.walk(callee.object as Node, env, stack, active, out);
      else if (callee.type === "CallExpression") this.walk(callee, env, stack, active, out);
      for (const a of node.arguments as Node[]) this.walk(a, env, stack, active, out);
      this.perform(node, env, stack, active, out);
      return;
    }
    if (node.type === "AssignmentExpression" && node.left.type === "MemberExpression") {
      // `window.location.href = "/login"`
      const target = this.js.evaluate(node.left as Node, env);
      if (target.t === "ext" && target.pkg === "global" && /^location(\.href)?$/.test(target.path.join("."))) {
        this.add(out, { kind: "nav", target: this.js.sym(this.js.evaluate(node.right as Node, env)), at: { module: env.module, loc: locOf(env.module, node) } });
      }
    }
    for (const child of children(node)) this.walk(child, env, stack, active, out);
  }

  private perform(node: Node, env: Env, stack: Frame[], active: Set<Node>, out: Map<string, Effect>): void {
    const args = this.js.arguments(node, env);
    const at: Place = { module: env.module, loc: locOf(env.module, node) };
    const calleeNode = unwrap(node.callee as Node)!;
    const callees = optionsOf(this.js.evaluate(calleeNode, env));
    const loose = [any("event"), any("value")];
    for (const callee of callees) {
      if (callee.t === "fn") {
        this.invoke(callee, args, stack, active, out, true);
        // `list.forEach(save)` is a call to a function of the app only when it is one.
        continue;
      }
      if (callee.t === "class") {
        const env2 = this.js.constructorEnv(this.js.instance(callee, args));
        const body = env2 && (callee.node.body.body as Node[]).find((m) => m.type === "MethodDefinition" && m.kind === "constructor")?.value as Node | undefined;
        if (env2 && body?.body && !active.has(body)) this.walk(body.body as Node, env2, [...stack, { node: body, module: env2.module }], new Set(active).add(body), out);
        continue;
      }
      const requests = this.knowledge.requests(callee, args);
      if (requests) {
        for (const r of requests) this.request(r, at, stack, out);
        continue;
      }
      if (this.knowledge.effect?.(callee, args, at, (e) => this.add(out, e))) continue;
      for (const fn of this.knowledge.runs?.(callee, args) ?? []) this.invoke(fn, args, stack, active, out);
      if (callee.t === "ext" && callee.pkg === "global" && callee.path[0] === "location" && /^(assign|replace)$/.test(callee.path[1] ?? "")) {
        this.add(out, { kind: "nav", target: this.js.sym(args[0] ?? NOTHING), at });
      }
    }
    // Callbacks: whoever receives them will call them, sooner or later.
    if (callees.some((c) => c.t !== "fn" && c.t !== "class")) for (const a of args) for (const fn of functionsIn(a)) this.invoke(fn, loose, stack, active, out);
    // `save().then(() => navigate("/"))`: `then` is a method of what the app's function returns.
    if (calleeNode.type === "MemberExpression" && /^(then|catch|finally|subscribe|pipe|forEach|map|filter|call|apply)$/.test(calleeNode.property?.name ?? "") && callees.every((c) => c.t === "fn" || c.t === "class")) for (const a of args) for (const fn of functionsIn(a)) this.invoke(fn, loose, stack, active, out);
  }

  private request(r: Request, op: Place, stack: Frame[], out: Map<string, Effect>): void {
    const by = r.url.t === "sym" ? r.url.by : undefined;
    const last = stack.length - 1;
    // The text of the URL was written by one of the calls of the stack: that one is who asks for it.
    const written = by ? stack.findIndex((f) => f.node === by.fn) : -1;
    const opOwner = ownerOf(stack[last]!, op);
    // It was written by a function that is not in the stack: the one that prepared the call and handed it over.
    if (by?.fn && written === -1) {
      this.add(out, { kind: "http", method: r.method, url: this.js.sym(r.url), op, at: { module: by.module, loc: locOf(by.module, by.node) }, owner: ownerOf({ node: by.fn, module: by.module }, op), opOwner });
      return;
    }
    const index = written === -1 ? last : written;
    const frame = stack[index]!;
    const owner = index === last ? opOwner : ownerOf(frame, op);
    const at = index === last ? op : this.callIn(frame, stack[index + 1], op);
    this.add(out, { kind: "http", method: r.method, url: this.js.sym(r.url), op, at, owner, opOwner });
  }

  /** Line of `frame` that ends up in `next`, for the evidence. */
  private callIn(frame: Frame, next: Frame | undefined, fallback: Place): Place {
    if (!next) return fallback;
    let found: Node | undefined;
    const name = topName(next.module, next.node);
    const visit = (n: Node): void => {
      if (found) return;
      if (n === next.node) return;
      if (n.type === "CallExpression") {
        const callee = unwrap(n.callee as Node)!;
        const called = callee.type === "Identifier" ? callee.name : callee.type === "MemberExpression" ? callee.property?.name : undefined;
        const root = rootName(callee);
        const own = methodName(next);
        if (called !== undefined && (called === own || (called === name && !own) || root === name)) { found = n; return; }
      }
      children(n).forEach(visit);
    };
    visit(frame.node);
    return found ? { module: frame.module, loc: locOf(frame.module, found) } : { module: frame.module, loc: locOf(frame.module, frame.node) };
  }

  private add(out: Map<string, Effect>, e: Effect): void {
    const place = (p: Place): string => `${p.module.path}:${p.loc.line}:${p.loc.column}`;
    this.found++;
    const key = e.kind === "http" ? `http ${place(e.op)} ${place(e.at)} ${JSON.stringify([e.method, e.url])}` : e.kind === "nav" ? `nav ${place(e.at)} ${JSON.stringify(e.target)}` : `modal ${place(e.at)}`;
    if (!out.has(key)) out.set(key, e);
  }
}

const rootName = (node: Node): string | undefined => {
  let n: Node | undefined = unwrap(node);
  while (n?.type === "MemberExpression") n = unwrap(n.object as Node);
  return n?.type === "Identifier" ? (n.name as string) : undefined;
};

const methodName = (frame: Frame): string | undefined => {
  const self = frame.fn?.env.self as InstanceValue | undefined;
  const members = self?.t === "inst" || (self as Value | undefined)?.t === "class" ? ((self as InstanceValue).cls ?? self).node.body.body as Node[] : [];
  const own = members.find((m) => m.value === frame.node);
  if (own) return own.key?.name as string | undefined;
  return frame.node.id?.name as string | undefined ?? keyOf(frame);
};

/** `{ get: () => ... }`: the name of the property that holds the function. */
function keyOf(frame: Frame): string | undefined {
  let name: string | undefined;
  const visit = (n: Node): void => {
    if (name) return;
    if (n.type === "Property" && n.value === frame.node) { name = n.key?.name ?? n.key?.value; return; }
    if (n.type === "VariableDeclarator" && n.init === frame.node) { name = n.id?.name; return; }
    if (n.start <= frame.node.start && n.end >= frame.node.end) children(n).forEach(visit);
  };
  visit(frame.module.parsed.program);
  return name;
}

export function topName(module: ParsedModule, node: Node): string | undefined {
  return module.topLevel.find((t) => t.start <= node.start && t.end >= node.end)?.name;
}

export const fileName = (path: string): string => {
  const parts = path.split("/");
  const name = parts.pop()!.replace(/\.\w+$/, "");
  return name === "index" && parts.length ? parts.pop()! : name;
};

function ownerOf(frame: Frame, fallback: Place): Owner {
  const { module, node } = frame;
  const name = topName(module, node) ?? fileName(module.path);
  const top = module.topLevel.find((t) => t.start <= node.start && t.end >= node.end);
  return { name, module, loc: top ? module.locator.at(top.start, top.end) : locOf(module, node) ?? fallback.loc };
}

export function functionsIn(value: Value, depth = 2): FnValue[] {
  if (value.t === "fn") return [value];
  if (value.t === "alt") return value.options.flatMap((o) => functionsIn(o, depth));
  if (value.t === "obj" && depth && !value.open) return [...value.props.values()].flatMap((get) => functionsIn(get(), depth - 1));
  // A thunk or an action creator that was called: `dispatch(load(id))`.
  if (value.t === "arr" && depth) return value.items.flatMap((i) => functionsIn(i, depth - 1));
  return [];
}

// ---------- fetch, axios and the like ----------

const VERBS: Record<string, string> = { get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE", del: "DELETE", head: "HEAD", options: "OPTIONS" };
const verb = (v: string): Sym => ({ k: "str", v });

/** `base + url`, as the clients do it: an absolute URL ignores the base. */
export function joinUrl(js: Interpreter, base: Value | undefined, url: Value): Value {
  if (!base || (base.t === "const" && !base.v)) return url;
  const first = flatten(js.sym(url))[0]?.[0];
  if (first && "text" in first && /^([a-z][a-z0-9+.-]*:)?\/\//i.test(first.text)) return url;
  const fixed = js.fixed(base);
  if (fixed === "" || fixed === "/") return first && "text" in first && !first.text.startsWith("/") ? js.concat([{ t: "sym", sym: { k: "str", v: "/" } }, url]) : url;
  const trimmed: Value = { t: "sym", sym: trimEnd(js.sym(base)) };
  const joined = js.concat([trimmed, ...(first && "text" in first && /^\//.test(first.text) ? [] : [{ t: "sym", sym: { k: "str", v: "/" } } as Value]), url]);
  return joined;
}

function trimEnd(sym: Sym): Sym {
  if (sym.k === "str") return { k: "str", v: sym.v.replace(/\/+$/, "") };
  if (sym.k === "alt") return { k: "alt", options: sym.options.map(trimEnd) };
  if (sym.k === "cat") return { k: "cat", parts: [...sym.parts.slice(0, -1), trimEnd(sym.parts.at(-1)!)] };
  return sym;
}

const CLIENTS = new Set(["axios", "ky", "superagent", "got", "wretch", "ofetch", "global"]);
const clientOf = (v: Value): string | undefined => {
  const from = v.t === "res" ? v.callee : v;
  return from.t === "ext" && CLIENTS.has(from.pkg) && (from.pkg !== "global" || /^(fetch|axios)$/.test(from.path[0] ?? "")) ? from.pkg : undefined;
};
const FETCH_LIKE = new Set(["ofetch", "node-fetch", "cross-fetch", "isomorphic-fetch", "whatwg-fetch", "unfetch"]);

/** Request made by a call to a client that is not tied to a framework. */
export function clientRequests(js: Interpreter, callee: Value, args: Value[], defaults: { axiosBase?: Value }): Request[] | undefined {
  const path: string[] = [];
  let root = callee;
  while (root.t === "mem") {
    path.unshift(root.name);
    root = root.base;
  }
  const [first = NOTHING, second = NOTHING] = args;
  const prop = (v: Value, name: string): Value | undefined => {
    if (v.t !== "obj") return undefined;
    const found = v.props.get(name)?.();
    return found && !(found.t === "const" && found.v === undefined) ? found : undefined;
  };
  const methodOf = (options: Value | undefined): Sym => {
    if (!options || options.t === "const") return verb("GET");
    if (options.t !== "obj") return runtime("method");
    const method = prop(options, "method");
    if (!method) return verb("GET");
    return js.sym(method);
  };

  // `superagentPromise(superagent, Promise)`, `rateLimit(axios.create())`: still the same client.
  if (root.t === "res" && root.callee.t === "ext" && !CLIENTS.has(root.callee.pkg)) root = root.args.find((a) => clientOf(a) !== undefined) ?? root;
  if (root.t === "ext") {
    const inner = [...root.path, ...path];
    const isAxios = root.pkg === "axios" || (root.pkg === "global" && inner[0] === "axios");
    if ((root.pkg === "global" && inner.length === 1 && inner[0] === "fetch") || (FETCH_LIKE.has(root.pkg) && inner.length <= 1)) {
      const request = first.t === "res" && first.callee.t === "ext" && first.callee.path[0] === "Request" ? first : undefined;
      const url = request ? request.args[0] ?? NOTHING : first;
      const base = root.pkg === "ofetch" ? prop(second, "baseURL") : undefined;
      return [{ method: methodOf(request?.args[1] ?? second), url: joinUrl(js, base, url) }];
    }
    if (isAxios) return axios(inner.filter((p) => p !== "default" && p !== "axios"), defaults.axiosBase);
    if (root.pkg === "ky" || root.pkg === "superagent" || root.pkg === "got" || root.pkg === "wretch") {
      const name = inner.filter((p) => p !== "default").at(-1);
      if (name === undefined) return [{ method: methodOf(second), url: joinUrl(js, prop(second, "prefixUrl"), first) }];
      return VERBS[name] ? [{ method: verb(VERBS[name]!), url: joinUrl(js, prop(second, "prefixUrl"), first) }] : undefined;
    }
    return undefined;
  }
  // `const api = axios.create({ baseURL })`
  if (root.t === "res" && root.callee.t === "ext") {
    const from = root.callee;
    const created = from.path.at(-1);
    const config = root.args[0] ?? NOTHING;
    if ((from.pkg === "axios" || from.pkg === "global" && from.path[0] === "axios") && created === "create") return axios(path, prop(config, "baseURL") ?? defaults.axiosBase);
    if (from.pkg === "ky" && /^(create|extend)$/.test(created ?? "")) {
      const name = path[0];
      if (name === undefined || VERBS[name]) return [{ method: name === undefined ? methodOf(second) : verb(VERBS[name]!), url: joinUrl(js, prop(config, "prefixUrl"), first) }];
    }
    if (from.pkg === "ofetch" && created === "create" && !path.length) return [{ method: methodOf(second), url: joinUrl(js, prop(config, "baseURL"), first) }];
  }
  return undefined;

  function axios(names: string[], base: Value | undefined): Request[] | undefined {
    const name = names[0];
    if (names.length > 1) return undefined;
    const config = name === "request" || name === undefined ? (first.t === "obj" ? first : second) : undefined;
    if (config !== undefined || name === "request") {
      const url = first.t === "obj" ? prop(first, "url") ?? any("url") : first;
      const own = config && prop(config, "baseURL");
      return [{ method: first.t === "any" ? runtime("method") : methodOf(config), url: joinUrl(js, own ?? base, url) }];
    }
    if (!VERBS[name!]) return undefined;
    const options = /^(get|delete|head|options)$/.test(name!) ? second : args[2];
    return [{ method: verb(VERBS[name!]!), url: joinUrl(js, (options && prop(options, "baseURL")) ?? base, first) }];
  }
}

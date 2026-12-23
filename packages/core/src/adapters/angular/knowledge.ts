import { children, isClass, isFunction, keyName, unwrap, type Node } from "../angularjs/parse.js";
import { flatten } from "../angularjs/symbols.js";
import { clientRequests, functionsIn, type EffectKnowledge, type Request } from "../spa/effects.js";
import type { ModuleGraph } from "../spa/modules.js";
import { any, digest, ext, NOTHING, optionsOf, record, str, type ClassValue, type Env, type FnValue, type InstanceValue, type Interpreter, type Knowledge, type Value } from "../spa/values.js";

const CORE = "@angular/core";
const HTTP = "@angular/common/http";
export const ROUTER = "@angular/router";
const VERBS: Record<string, string> = { get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE", head: "HEAD", options: "OPTIONS", jsonp: "GET" };
/** Services that open a component over the page, and where they receive it. */
const OPENERS: Record<string, RegExp> = {
  MatDialog: /^open$/, Dialog: /^open$/, NgbModal: /^open$/, NgbOffcanvas: /^open$/, MatBottomSheet: /^open$/, BsModalService: /^show$/, DialogService: /^open$/, NzModalService: /^create$/, NzDrawerService: /^create$/, ModalController: /^create$/, TuiDialogService: /^open$/,
};

export const isExt = (v: Value | undefined, pkg: string, ...path: string[]): boolean => v?.t === "ext" && v.pkg === pkg && path.every((p, i) => v.path[i] === p) && v.path.length === path.length;
/** Name of the package function that made a value: `provideRouter(...)`, `new InjectionToken(...)`. */
export const madeBy = (v: Value | undefined, pkg: string): string | undefined => (v?.t === "res" && v.callee.t === "ext" && v.callee.pkg === pkg ? v.callee.path.join(".") : undefined);
const prop = (v: Value | undefined, name: string): Value | undefined => (v?.t === "obj" ? v.props.get(name)?.() : undefined);

/** Argument of `@Component({...})` and the like. */
export function decorated(js: Interpreter, cls: ClassValue, name: string): Value | undefined {
  for (const d of (cls.node.decorators ?? []) as Node[]) {
    const call = unwrap(d.expression as Node);
    if (call?.type === "CallExpression" && call.callee.type === "Identifier" && call.callee.name === name) return js.evaluate((call.arguments as Node[])[0], cls.env);
  }
  return undefined;
}

/** What the dependency injection of the app gives for each token. */
export class Injector {
  private readonly providers = new Map<string, Value>();
  private readonly instances = new Map<Node, InstanceValue>();
  readonly interceptors: Value[] = [];
  private readonly busy = new Set<string>();

  constructor(private readonly js: () => Interpreter) {}

  provide(provider: Value): void {
    const token = prop(provider, "provide");
    if (!token) return;
    if (isExt(token, HTTP, "HTTP_INTERCEPTORS")) {
      const given = prop(provider, "useClass") ?? prop(provider, "useExisting");
      if (given?.t === "class") this.interceptors.push(this.js().instanceMember(this.instance(given), "intercept"));
      return;
    }
    const key = digest(token);
    if (!this.providers.has(key)) this.providers.set(key, provider);
  }

  instance(cls: ClassValue): InstanceValue {
    let found = this.instances.get(cls.node);
    if (!found) this.instances.set(cls.node, (found = this.js().instance(cls)));
    return found;
  }

  get(token: Value | undefined): Value | undefined {
    if (!token || token.t === "any" || token.t === "const" || token.t === "sym") return undefined;
    const key = digest(token);
    if (this.busy.has(key)) return any("value");
    this.busy.add(key);
    try {
      const provider = this.providers.get(key);
      const existing = prop(provider, "useClass") ?? prop(provider, "useExisting");
      if (existing) return existing.t === "class" && digest(existing) === key ? this.instance(existing) : this.get(existing);
      const value = prop(provider, "useValue");
      if (value) return value;
      const factory = prop(provider, "useFactory") ?? (madeBy(token, CORE) === "InjectionToken" && token.t === "res" ? prop(token.args[1], "factory") : undefined);
      if (factory?.t === "fn") return this.js().returned(factory, []);
      if (token.t === "class") return this.instance(token);
      if (isExt(token, "@angular/common", "DOCUMENT") || isExt(token, CORE, "DOCUMENT")) return ext("global", "document");
      if (token.t === "ext") return { ...token, instance: true };
      return undefined;
    } finally {
      this.busy.delete(key);
    }
  }
}

export function angularKnowledge(js: () => Interpreter, injector: Injector): Knowledge {
  return {
    typed(annotation, env, decorators) {
      for (const d of decorators) {
        const call = unwrap(d.expression as Node);
        if (call?.type === "CallExpression" && call.callee.name === "Inject") return injector.get(js().evaluate((call.arguments as Node[])[0], env));
      }
      const name = annotation?.type === "TSTypeReference" ? (annotation.typeName as Node) : undefined;
      const token = name?.type === "Identifier" ? env.lookup(name.name as string) : undefined;
      return token?.t === "class" || (token?.t === "ext" && token.path.length === 1) ? injector.get(token) : undefined;
    },
    call(callee, args, node, env) {
      if (isExt(callee, CORE, "inject") || (callee.t === "ext" && callee.path[0] === "Injector" && callee.path[1] === "get")) return injector.get(args[0]) ?? any("value");
      if (isExt(callee, CORE, "forwardRef")) return args[0]?.t === "fn" ? js().returned(args[0], []) : undefined;
      // `this.id()`: the present value of a signal. Only what is computed from fixed text is known.
      if (callee.t === "res" || callee.t === "mem") {
        const signal = madeBy(callee, CORE);
        if (signal === "computed" && callee.t === "res" && callee.args[0]?.t === "fn") return js().returned(callee.args[0], [], env.level);
        if (!args.length) return any(keyName(unwrap(node.callee as Node)!) ?? (node.callee.name as string | undefined) ?? "value");
      }
      return undefined;
    },
  };
}

/** Address that `router.navigate(commands)` or `[routerLink]="commands"` goes to. */
export function linkOf(js: Interpreter, commands: Value): Value {
  if (commands.t !== "arr") return commands;
  const parts: Value[] = [];
  for (const item of commands.items) {
    // Matrix parameters, and `{ outlets }`.
    if (item.t === "obj" || item.t === "const") continue;
    const before = parts.at(-1);
    if (before) {
      const text = js.fixed(before);
      const next = js.fixed(item);
      if (!text?.endsWith("/") && !next?.startsWith("/")) parts.push(str("/"));
    }
    parts.push(item);
  }
  return parts.length ? js.concat(parts) : str("/");
}

export interface AngularContext {
  /** Functions of the templates that listen to `output()` or `EventEmitter`, by where it is created. */
  listeners: Map<Node, FnValue[]>;
  /** NgRx effects, by the action that starts them. */
  effects: Map<string, FnValue[]>;
}

export function angularEffects(js: () => Interpreter, injector: Injector, context: AngularContext): EffectKnowledge {
  /** What the interceptors do to the address of every request. */
  const intercepted = (request: Request): Request => {
    let { url } = request;
    for (const interceptor of injector.interceptors) {
      if (interceptor.t !== "fn") continue;
      const first = flatten(js().sym(url))[0]?.[0];
      // They are written for the addresses of the app, and let the complete ones through.
      if (first && "text" in first && /^([a-z][a-z0-9+.-]*:)?\/\//i.test(first.text)) return { ...request, url };
      const env = js().callEnv(interceptor, [record({ url, urlWithParams: url }, true), any("next")]);
      const changed = clonedUrl(interceptor.node);
      if (changed) url = js().evaluate(changed, env);
    }
    return { ...request, url };
  };

  return {
    requests(callee, args) {
      const [first = NOTHING] = args;
      if (callee.t === "ext" && callee.pkg === HTTP) {
        const [service, name] = callee.path;
        if (service === "HttpClient" && name) {
          if (VERBS[name]) return [intercepted({ method: { k: "str", v: VERBS[name]! }, url: first })];
          if (name === "request") {
            const made = first.t === "res" && isExt(first.callee, HTTP, "HttpRequest") ? first.args : args;
            return [intercepted({ method: js().sym(made[0] ?? any("method")), url: made[1] ?? any("url") })];
          }
          return undefined;
        }
        if (service === "httpResource") {
          return optionsOf(first.t === "fn" ? js().returned(first, []) : first).filter((r) => r.t !== "const").map((r) => {
            const method = prop(r, "method");
            return intercepted({ method: method ? js().sym(method) : { k: "str", v: "GET" }, url: r.t === "obj" ? prop(r, "url") ?? any("url") : r });
          });
        }
        return undefined;
      }
      return clientRequests(js(), callee, args, {});
    },
    effect(callee, args, at, push) {
      if (callee.t !== "ext" || !callee.instance) return undefined;
      const [service = "", method = ""] = callee.path;
      if (callee.pkg === ROUTER && service === "Router" && /^(navigate|navigateByUrl)$/.test(method)) {
        const target = args[0] ?? NOTHING;
        const tree = target.t === "res" && target.callee.t === "ext" && target.callee.path[1] === "createUrlTree" ? target : undefined;
        const commands = tree ? tree.args[0] ?? NOTHING : target;
        const relativeTo = prop(tree ? tree.args[1] : args[1], "relativeTo");
        for (const option of optionsOf(linkOf(js(), commands))) if (option.t !== "const") push({ kind: "nav", target: js().sym(option), at, ...(relativeTo ? {} : { relative: "/" }) });
        return true;
      }
      if (OPENERS[service]?.test(method)) {
        const component = args.flatMap((a) => (a.t === "obj" ? ["component", "nzContent", "content"].flatMap((k) => prop(a, k) ?? []) : [a])).find((a) => a.t === "class");
        if (component) push({ kind: "modal", component, at });
        // What happens when it closes is written after it: `.afterClosed().subscribe(...)`.
        return undefined;
      }
      return undefined;
    },
    runs(callee, args) {
      if (callee.t === "mem" && callee.name === "emit" && callee.base.t === "res") return context.listeners.get(callee.base.node);
      if (callee.t === "ext" && callee.instance && callee.path[0] === "Store" && callee.path[1] === "dispatch") return args.flatMap((a) => context.effects.get(actionKey(a)) ?? []);
      // `form.valueChanges.subscribe(...)` and the operators of RxJS run what they receive: that is general.
      return callee.t === "res" ? callee.args.flatMap((a) => functionsIn(a)) : undefined;
    },
  };
}

/** `load()` and `load` are the same action, and so are `Books.load()` and `Books.load` of a group. */
const actionKey = (v: Value): string => digest(v.t === "res" && !madeBy(v, "@ngrx/store") ? v.callee : v);

/** The new address in `request.clone({ url: ... })`. */
function clonedUrl(fn: Node): Node | undefined {
  let found: Node | undefined;
  const visit = (n: Node): void => {
    if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && keyName(n.callee as Node) === "clone") {
      const url = ((n.arguments as Node[])[0]?.properties as Node[] | undefined)?.find((p) => keyName(p) === "url");
      if (url) found = url.value as Node;
    }
    children(n).forEach(visit);
  };
  visit(fn);
  return found;
}

/** `createEffect(() => this.actions$.pipe(ofType(load), switchMap(...)))`, in classes and in functions. */
export function ngrxEffects(js: Interpreter, graph: ModuleGraph, injector: Injector): Map<string, FnValue[]> {
  const out = new Map<string, FnValue[]>();
  for (const module of graph.modules.values()) {
    if (!module.text.includes("createEffect")) continue;
    const visit = (n: Node, env: Env): void => {
      if (isClass(n)) {
        const inst = injector.instance({ t: "class", node: n, env });
        for (const m of n.body.body as Node[]) if (m.value && !isFunction(m.value as Node)) visit(m.value as Node, inst.env);
        return;
      }
      if (n.type === "CallExpression" && n.callee.name === "createEffect") {
        const fn = js.evaluate((n.arguments as Node[])[0], env);
        if (fn.t !== "fn") return;
        const inside = js.callEnv(fn, []);
        const types = (x: Node): void => {
          if (x.type === "CallExpression" && x.callee.name === "ofType") for (const a of js.arguments(x, inside)) out.set(actionKey(a), [...(out.get(actionKey(a)) ?? []), fn]);
          children(x).forEach(types);
        };
        types(fn.node);
        return;
      }
      if (!isFunction(n)) children(n).forEach((c) => visit(c, env));
    };
    visit(module.parsed.program, js.envOf(module));
  }
  return out;
}


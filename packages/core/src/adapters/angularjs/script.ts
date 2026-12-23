import type {
  Callee, ComponentConfig, ExportFact, HtmlFacts, JsFacts, Loc, MethodFact, Op, RouteFact, StateEntry, StateRef, Sym, UnitFact, UnitRef, UnknownFact, ViewFact,
} from "./facts.js";
import { extractHtml, isEmptyValue, parseControllerName } from "./html.js";
import { children, isClass, isFunction, keyName, literalString, Locator, parseScript, unwrap, type Node } from "./parse.js";
import { buildScopes, functionKey, parameterName, resolveFunction, type ResolvedFunction, type Scope, type ScopedNode, type ScopeTree } from "./scope.js";
import { either, fixed, literal, mapSym, member, refersToOthers, runtime, substitute, text } from "./symbols.js";

const HTTP_METHODS: Record<string, string> = { get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE", head: "HEAD", jsonp: "GET" };
const RESOURCE_METHODS: Record<string, string> = { get: "GET", query: "GET", save: "POST", remove: "DELETE", delete: "DELETE" };
const MODAL_OPENERS: Record<string, string[]> = {
  $uibModal: ["open"], $modal: ["open"], $mdDialog: ["show"], ngDialog: ["open", "openConfirm"], $mdBottomSheet: ["show"], $ionicModal: ["fromTemplateUrl"],
};
const ROUTE_PROVIDERS = new Set(["$routeProvider", "$stateProvider", "$urlRouterProvider", "stateHelperProvider", "$stateRegistryProvider", "$stateRegistry", "$urlServiceProvider", "$urlService", "$uiRouterProvider", "$uiRouter", "routerHelper", "routerHelperProvider"]);
/** Services reached through the router object: `$uiRouter.stateRegistry`, `transition.router.stateService`. */
const ROUTER_MEMBERS: Record<string, string> = { stateRegistry: "$stateRegistry", stateProvider: "$stateProvider", stateService: "$state", urlService: "$urlService", urlRouterProvider: "$urlRouterProvider" };
/** What only the object of a state has, apart from its name. */
const STATE_KEYS = ["url", "component", "views", "template", "templateUrl", "templateProvider", "parent", "abstract", "redirectTo", "lazyLoad", "loadChildren"];
const GUARD_EVENTS = /^\$(routeChangeStart|stateChangeStart|locationChangeStart)$/;
const REGISTRATIONS = new Set(["controller", "component", "directive", "factory", "service", "provider", "constant", "value", "run", "config"]);
/** Credentials written in the code are not needed to know the app and must not reach the cache on disk. */
const CREDENTIAL = /(secret|passw(or)?d|token|api_?-?key|credential|private_?key)$/i;
const WRAPPERS = /^(debounce|throttle|bind|partial|once|curry)$/;
const MAX_DEPTH = 24;
const MAX_UNROLL = 300;
const MAX_STEPS = 1500;
/** A variable with more assignments than this is working state, not a configuration value. */
const MAX_VALUES = 6;

interface UnitContext {
  key: string;
  node: Node;
  fact: UnitFact;
  /** Values assigned to `this.x`, `vm.x`, `$scope.x` or returned in the service object. */
  props: Map<string, ScopedNode[]>;
  directive: boolean;
}

export function extractScript(source: string, path: string): JsFacts {
  return new ScriptExtractor(source, path).run();
}

class ScriptExtractor {
  private readonly at: Locator;
  private readonly program: Node;
  private readonly tree: ScopeTree;
  private readonly facts: JsFacts;
  private readonly contexts = new Map<Node, UnitContext>();
  private unit: UnitContext | undefined;
  /** Calls read as routing because their receiver is an injected ui-router or ngRoute service. */
  private readonly routed = new Set<Node>();
  private readonly looseStates: { node: Node; config: ScopedNode; name?: string }[] = [];
  private evaluating = new Set<unknown>();
  /** Nested evaluations in progress, and how many more the outermost one may start. */
  private steps = 0;
  private stepLimit = 0;

  constructor(source: string, path: string) {
    this.at = new Locator(source);
    const parsed = parseScript(source, path);
    this.program = parsed.program;
    this.tree = buildScopes(this.program);
    this.facts = {
      type: "js", parse: parsed.quality,
      ...(parsed.error ? { syntaxError: { message: parsed.error.message, loc: this.at.at(parsed.error.offset, Math.min(source.length, parsed.error.offset + 1)) } } : {}),
      usesAngular: false, registrations: [], units: {}, constants: [], routes: [], stateImports: [], stateExports: {}, redirects: [], templates: [], exports: {}, models: [], location: [], unknowns: [], notes: [],
    };
  }

  run(): JsFacts {
    this.scan(this.program, this.tree.root);
    for (const { node, config, name } of this.looseStates) if (!this.routed.has(node)) this.state(config, name, undefined, (node.arguments as Node[])[0]!, true);
    return this.facts;
  }

  private html(source: string, start?: Loc): HtmlFacts {
    const facts = extractHtml(source, start);
    this.facts.models.push(...facts.models);
    return facts;
  }

  private loc(node: Node): Loc {
    return this.at.at(node.start, node.end);
  }

  private unknown(category: UnknownFact["category"], code: string, summary: string, node: Node, severity: UnknownFact["severity"] = "degraded"): void {
    this.facts.unknowns.push({ category, code, summary, severity, loc: this.loc(node) });
  }

  // ---------- file level: registrations and exports ----------

  private scan(node: Node, scope: Scope): void {
    if (node.type === "CallExpression") {
      this.amd(node, scope);
      this.registration(node, scope);
      this.looseState(node, scope);
    }
    if (node.type === "ExportDefaultDeclaration") this.exportValue("default", node.declaration as Node, scope);
    if (node.type === "ExportAllDeclaration") this.facts.exports[`*${node.source.value}`] = { k: "imp", from: String(node.source.value), name: "*" };
    if (node.type === "ExportNamedDeclaration") {
      for (const s of node.specifiers as Node[]) {
        const local = (s.local.name ?? s.local.value) as string;
        const name = (s.exported.name ?? s.exported.value) as string;
        if (node.source) this.facts.exports[name] = { k: "imp", from: String(node.source.value), name: local };
        else this.exportValue(name, s.local as Node, scope);
      }
      const d = node.declaration as Node | undefined;
      if (d?.type === "VariableDeclaration") for (const v of d.declarations as Node[]) if (v.id.type === "Identifier" && v.init) this.exportValue(v.id.name as string, v.init as Node, scope);
      if ((isFunction(d) || isClass(d)) && d.id) this.exportValue(d.id.name as string, d, scope);
    }
    if (node.type === "AssignmentExpression" && node.left.type === "MemberExpression") {
      const left = node.left as Node;
      const object = left.object as Node;
      const isModule = (n: Node): boolean => n.type === "MemberExpression" && n.object.name === "module" && keyName(n) === "exports";
      if (isModule(left)) this.exportValue("default", node.right as Node, scope);
      else if (object.name === "exports" || isModule(object)) this.exportValue(keyName(left) ?? "default", node.right as Node, scope);
    }
    const inner = isFunction(node) ? this.tree.of.get(node)! : scope;
    for (const child of children(node)) this.scan(child, inner);
  }

  /**
   * `registry.register({ name, url, template })` in a file loaded on demand: the registry arrives as
   * a plain argument, so the state is only recognized by its shape (name, path and view).
   */
  private looseState(node: Node, scope: Scope): void {
    const callee = unwrap(node.callee as Node);
    const method = callee?.type === "MemberExpression" ? keyName(callee) : undefined;
    if (method !== "state" && method !== "register") return;
    const args = node.arguments as Node[];
    const config = this.resolveNode(args[args.length > 1 ? 1 : 0], scope);
    if (config?.node.type !== "ObjectExpression") return;
    const has = (key: string): boolean => !!this.property(config.node, key);
    const name = fixed(this.evaluate(args.length > 1 ? args[0] : this.property(config.node, "name"), scope));
    const url = fixed(this.evaluate(this.property(config.node, "url"), config.scope));
    if (!name || !/^[\w-]+(\.[\w-]+)*$/.test(name) || !url || !/^\^?\//.test(url)) return;
    if (["template", "templateUrl", "templateProvider", "controller", "component", "views"].some(has)) this.looseStates.push({ node, config, ...(args.length > 1 ? { name } : {}) });
  }

  /** RequireJS entry modules with literal dependencies and anonymous module factories. */
  private amd(node: Node, scope: Scope): void {
    const callee = unwrap(node.callee as Node);
    if (callee?.type !== "Identifier" || !["require", "define"].includes(callee.name as string) || scope.lookup(callee.name as string)) return;
    const [deps, factory] = node.arguments as Node[];
    if (deps?.type !== "ArrayExpression" || !isFunction(factory)) return;
    const inner = this.tree.of.get(factory)!;
    for (const [i, dep] of (deps.elements as (Node | null)[]).entries()) {
      const spec = literalString(dep);
      const param = (factory.params as Node[])[i];
      const name = param && parameterName(param);
      if (!name || !spec || !/^(?:angular|\.\.?\/[\w.-]+(?:\/[\w.-]+)*|[\w-]+(?:\/[\w.-]+)+)$/.test(spec)) continue;
      const binding = inner.bindings.get(name);
      if (binding && !binding.opaque && !binding.values.length) {
        const from = spec === "angular" || spec.startsWith(".") ? spec : `./${spec}`;
        binding.imported = { from, name: "default" };
      }
    }
    if (callee.name === "define" && scope === this.tree.root) {
      const values = returnValues(factory);
      if (values.length === 1) this.exportValue("default", values[0]!, inner);
    }
  }

  private exportValue(name: string, node: Node, scope: Scope): void {
    const fn = resolveFunction(this.tree, node, scope);
    let fact: ExportFact | undefined;
    if (fn && "imported" in fn) fact = { k: "imp", ...fn.imported };
    else if (fn) fact = { k: "unit", key: this.unitFor(fn) };
    else {
      const object = this.resolveNode(node, scope);
      if (object?.node.type === "ObjectExpression" && ["template", "templateUrl", "controller"].some((k) => this.property(object.node, k))) {
        fact = { k: "config", config: this.componentConfig(object, node) };
      } else {
        const value = this.evaluate(node, scope);
        if (value.k !== "var" && value.k !== "par") fact = { k: "value", value };
      }
    }
    if (fact) this.facts.exports[name] = fact;
    this.exportStates(name, node, scope);
  }

  /** States are often defined in one file and registered in another: they are read here, where their values are. */
  private exportStates(name: string, node: Node, scope: Scope): void {
    const own = this.statesIn(node, scope);
    if (own.length) {
      this.facts.stateExports[name] = own;
      return;
    }
    const object = this.resolveNode(node, scope);
    if (object?.node.type !== "ObjectExpression") return;
    for (const p of object.node.properties as Node[]) {
      const key = p.type === "Property" ? keyName(p) : undefined;
      const states = key ? this.statesIn(p.value as Node, object.scope) : [];
      if (states.length) this.facts.stateExports[`${name}.${key}`] = states;
    }
  }

  /** The state, the list of states or the import of any of them that an expression stands for. */
  private statesIn(node: Node, scope: Scope, depth = 0): StateEntry[] {
    const ref = this.importRef(node, scope);
    if (ref) return depth ? [{ ref }] : [];
    const found = this.resolveNode(node, scope);
    if (found?.node.type === "ArrayExpression" && depth < 3) {
      const entries = (found.node.elements as (Node | null)[]).flatMap((e): StateEntry[] => {
        const states = e ? this.statesIn(e.type === "SpreadElement" ? (e.argument as Node) : e, found.scope, depth + 1) : [];
        return !e || states.length ? states : [{ unread: true }];
      });
      return entries.some((e) => !("unread" in e)) ? entries : [];
    }
    if (found?.node.type !== "ObjectExpression") return [];
    const nameNode = this.property(found.node, "name");
    const has = (key: string): boolean => !!this.property(found.node, key);
    // Without a name it is the second argument of `.state("name", config)`: then only a URL tells it from a component.
    if (nameNode ? !fixed(this.evaluate(nameNode, found.scope)) || !STATE_KEYS.some(has) : !has("url") || !STATE_KEYS.some((k) => k !== "url" && has(k))) return [];
    const outer = this.facts.routes;
    this.facts.routes = [];
    try {
      this.state(found, nameNode ? undefined : "", undefined, found.node);
      return this.facts.routes;
    } finally {
      this.facts.routes = outer;
    }
  }

  /** `homeState`, `states.home` or `require("./states").home` when they come from another file. */
  private importRef(start: Node | undefined, scope: Scope, depth = 0): StateRef | undefined {
    const node = unwrap(start);
    if (!node || depth > MAX_DEPTH) return undefined;
    if (node.type === "Identifier") {
      const binding = scope.lookup(node.name as string);
      if (binding?.imported) return { ...binding.imported, path: [] };
      const value = binding?.element ?? (binding && !binding.param && !binding.opaque && binding.values.length === 1 ? binding.values[0] : undefined);
      return value ? this.importRef(value.node, value.scope, depth + 1) : undefined;
    }
    if (node.type === "MemberExpression") {
      const base = this.importRef(node.object as Node, scope, depth + 1);
      const key = keyName(node);
      if (!base || key === undefined) return undefined;
      return base.name === "*" ? { ...base, name: key } : { ...base, path: [...base.path, key] };
    }
    if (node.type === "CallExpression" && node.callee.name === "require" && !scope.lookup("require")) {
      const from = literalString((node.arguments as Node[])[0]);
      return from ? { from, name: "default", path: [] } : undefined;
    }
    return undefined;
  }

  /** true: chained from `angular.module(...)`; undefined: cannot tell; false: something else. */
  private moduleReceiver(start: Node | undefined, scope: Scope, depth = 0): boolean | undefined {
    const node = unwrap(start);
    if (!node || depth > 200) return undefined;
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee as Node)!;
      if (callee.type !== "MemberExpression") return undefined;
      const root = keyName(callee) === "module" ? unwrap(callee.object as Node) : undefined;
      if (root?.name === "angular" || (root?.type === "Identifier" && scope.lookup(root.name as string)?.imported?.from === "angular")) {
        this.facts.usesAngular = true;
        return true;
      }
      return this.moduleReceiver(callee.object as Node, scope, depth + 1);
    }
    if (node.type === "Identifier") {
      const binding = scope.lookup(node.name as string);
      for (const v of binding?.values ?? []) if (this.moduleReceiver(v.node, v.scope, depth + 1)) return true;
      return !binding || binding.token ? false : undefined;
    }
    return undefined;
  }

  private registration(node: Node, scope: Scope): void {
    const callee = unwrap(node.callee as Node)!;
    if (callee.type !== "MemberExpression") return;
    const type = keyName(callee);
    if (!type || !REGISTRATIONS.has(type)) return;
    const args = node.arguments as Node[];
    const receiver = this.moduleReceiver(callee.object as Node, scope);
    if (receiver === false || !args.length) return;
    const rooted = receiver === true;
    const at = (n: Node): Loc => this.loc(n);

    if (type === "run" || type === "config") {
      const fn = resolveFunction(this.tree, args[0], scope);
      if (!fn) {
        if (rooted) this.unknown("unsupported-pattern", "unresolved-registration", `The function given to ${type}() could not be read`, args[0]!, "info");
        return;
      }
      if (!rooted && !("tokens" in fn && fn.tokens.some((t) => t.startsWith("$")))) return;
      this.facts.registrations.push({ type, name: type, loc: at(args[0]!), rooted, unit: this.unitRef(fn) });
      return;
    }
    const table = unwrap(args[0])!;
    if (args.length === 1 && table.type === "ObjectExpression") {
      // `.controller({ A: fn, B: fn })`
      for (const p of table.properties as Node[]) {
        const name = p.type === "Property" ? keyName(p) : undefined;
        if (name) this.register(type, name, p.key as Node, p.value as Node, scope, rooted);
      }
      return;
    }
    if (args.length < 2) return;
    const name = fixed(this.evaluate(args[0]!, scope));
    if (name) this.register(type, name, args[0]!, args[1]!, scope, rooted);
    else if (rooted) this.unknown("unsupported-pattern", "dynamic-registration", `The name of a ${type} is computed at runtime`, args[0]!);
  }

  private register(type: string, name: string, nameNode: Node, value: Node, scope: Scope, rooted: boolean): void {
    const loc = this.loc(nameNode);
    if (type === "constant" || type === "value") {
      const sym = this.evaluate(value, scope);
      const fn = rooted ? resolveFunction(this.tree, value, scope) : undefined;
      if (fn && !("imported" in fn)) this.facts.registrations.push({ type: "service", name, loc, rooted, unit: this.unitRef(fn) });
      else if (sym.k !== "var" && sym.k !== "par" && !CREDENTIAL.test(name)) this.facts.constants.push({ name, value: sym, loc });
      return;
    }
    if (type === "component") {
      const object = this.resolveNode(value, scope);
      if (object?.node.type === "ObjectExpression") this.facts.registrations.push({ type, name, loc, rooted, config: this.componentConfig(object, nameNode) });
      else {
        const imported = value.type === "Identifier" ? scope.lookup(value.name as string)?.imported : undefined;
        if (!imported && !rooted) return;
        if (!imported) this.unknown("unsupported-pattern", "unresolved-registration", `The definition of component ${name} could not be read`, value);
        this.facts.registrations.push({ type, name, loc, rooted, ...(imported ? { configImport: imported } : {}) });
      }
      return;
    }
    const fn = resolveFunction(this.tree, value, scope);
    if (type === "directive") {
      const unit = fn ? this.unitRef(fn, true) : undefined;
      const config = fn && !("imported" in fn) ? this.directiveConfig(fn, nameNode) : undefined;
      if (!fn && rooted) this.unknown("unsupported-pattern", "unresolved-registration", `The definition of directive ${name} could not be read`, value);
      if (fn || rooted) this.facts.registrations.push({ type, name, loc, rooted, ...(unit ? { unit } : {}), ...(config ? { config } : {}) });
      return;
    }
    const kind = type === "controller" ? "controller" : "service";
    const object = type === "provider" && !fn ? this.resolveNode(value, scope) : undefined;
    if (fn) this.facts.registrations.push({ type: kind, name, loc, rooted, unit: this.unitRef(fn) });
    else if (object?.node.type === "ObjectExpression") {
      this.facts.registrations.push({ type: kind, name, loc, rooted, unit: { k: "unit", key: this.unitFor({ node: object.node, scope: object.scope, tokens: [], tokenNodes: [] }) } });
    } else if (rooted) {
      this.unknown("unsupported-pattern", "unresolved-registration", `The definition of ${type} ${name} could not be read`, value);
      this.facts.registrations.push({ type: kind, name, loc, rooted });
    }
  }

  private unitRef(fn: NonNullable<ReturnType<typeof resolveFunction>>, directive = false): UnitRef {
    return "imported" in fn ? { k: "imp", ...fn.imported } : { k: "unit", key: this.unitFor(fn, directive) };
  }

  // ---------- values ----------

  /** Name of the injected dependency a node refers to. */
  private tokenOf(start: Node | undefined, scope: Scope, depth = 0): string | undefined {
    const node = unwrap(start);
    if (!node || depth > MAX_DEPTH) return undefined;
    if (node.type === "Identifier") {
      const name = node.name as string;
      const binding = scope.lookup(name);
      if (binding?.token) return binding.token;
      if (!binding || binding.param) return /^\$\w/.test(name) || name === "ngDialog" ? name : undefined;
      return binding.values.length === 1 && !binding.opaque ? this.tokenOf(binding.values[0]!.node, binding.values[0]!.scope, depth + 1) : undefined;
    }
    if (node.type === "MemberExpression" && this.isSelf(node.object as Node, scope)) {
      const values = this.unit?.props.get(keyName(node) ?? "");
      return values?.length === 1 ? this.tokenOf(values[0]!.node, values[0]!.scope, depth + 1) : undefined;
    }
    if (node.type === "MemberExpression") {
      const key = keyName(node) ?? "";
      const base = unwrap(node.object as Node)!;
      if (Object.hasOwn(ROUTER_MEMBERS, key) && (/^\$uiRouter(Provider)?$/.test(this.tokenOf(base, scope, depth + 1) ?? "") || (base.type === "MemberExpression" && keyName(base) === "router"))) return ROUTER_MEMBERS[key];
    }
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && keyName(node.callee as Node) === "get" && this.tokenOf(node.callee.object as Node, scope, depth + 1) === "$injector") {
      return literalString((node.arguments as Node[])[0]);
    }
    return undefined;
  }

  /** `this`, `$scope`, or a variable that holds the view model or the service object. */
  private isSelf(start: Node | undefined, scope: Scope): boolean {
    const node = unwrap(start);
    if (node?.type === "ThisExpression") return true;
    if (node?.type !== "Identifier") return false;
    const name = node.name as string;
    const binding = scope.lookup(name);
    if (binding?.token) return binding.token === "$scope" || binding.token === "$rootScope";
    if (name === "$scope" || name === "$rootScope" || (name === "scope" && binding?.param)) return true;
    const value = binding?.values.length === 1 ? unwrap(binding.values[0]!.node) : undefined;
    if (value?.type === "ThisExpression") return true;
    return value?.type === "ObjectExpression" && !!this.unit && value.start >= this.unit.node.start && value.end <= this.unit.node.end;
  }

  /** Follows a variable, a member of a literal or a call without arguments to the literal behind it. */
  private resolveNode(start: Node | undefined, scope: Scope, depth = 0): ScopedNode | undefined {
    const node = unwrap(start);
    if (!node || depth > MAX_DEPTH) return undefined;
    if (node.type === "Identifier") {
      const binding = scope.lookup(node.name as string);
      const value = binding?.element ?? (binding && !binding.param && !binding.opaque && binding.values.length === 1 ? binding.values[0] : undefined);
      return value ? this.resolveNode(value.node, value.scope, depth + 1) : undefined;
    }
    if (node.type === "MemberExpression") {
      const object = this.resolveNode(node.object as Node, scope, depth + 1);
      const value = object?.node.type === "ObjectExpression" ? this.property(object.node, keyName(node) ?? "") : undefined;
      return value ? this.resolveNode(value, object!.scope, depth + 1) : undefined;
    }
    if (node.type === "CallExpression") {
      const fn = resolveFunction(this.tree, node.callee as Node, scope);
      if (!fn || "imported" in fn || !isFunction(fn.node)) return undefined;
      const values = returnValues(fn.node);
      return values.length === 1 ? this.resolveNode(values[0], this.tree.of.get(fn.node)!, depth + 1) : undefined;
    }
    return { node, scope };
  }

  private property(object: Node, name: string): Node | undefined {
    for (const p of object.properties as Node[]) if (p.type === "Property" && keyName(p) === name) return p.value as Node;
    return undefined;
  }

  /**
   * Bounded on purpose: in code such as an MD5 written by hand every variable depends on all the
   * others, and following them all would never end.
   */
  private evaluate(start: Node | undefined, scope: Scope, depth = 0): Sym {
    if (this.steps === 0) this.stepLimit = MAX_STEPS;
    this.steps++;
    try {
      if (depth > MAX_DEPTH || --this.stepLimit < 0) return runtime("value");
      return this.evaluateNode(unwrap(start), scope, depth);
    } finally {
      this.steps--;
    }
  }

  private evaluateNode(node: Node | undefined, scope: Scope, depth: number): Sym {
    if (!node) return runtime("value");
    const next = (n: Node | undefined, s = scope): Sym => this.evaluate(n, s, depth + 1);
    const value = literalString(node);
    if (value !== undefined) return literal(value);
    switch (node.type) {
      case "TemplateLiteral": {
        const parts: Sym[] = [];
        (node.quasis as Node[]).forEach((q, i) => {
          if (q.value.cooked) parts.push(literal(q.value.cooked as string));
          if (node.expressions[i]) parts.push(next(node.expressions[i] as Node));
        });
        return { k: "cat", parts };
      }
      case "BinaryExpression":
        return node.operator === "+" ? { k: "cat", parts: this.operands(node).map((n) => next(n)) } : runtime("value");
      case "ConditionalExpression": return either([next(node.consequent as Node), next(node.alternate as Node)]);
      case "LogicalExpression": return node.operator === "&&" ? next(node.right as Node) : either([next(node.left as Node), next(node.right as Node)]);
      case "AssignmentExpression": return next(node.right as Node);
      case "Identifier": return this.evaluateIdentifier(node, scope, depth);
      case "ObjectExpression": {
        const props: Record<string, Sym> = {};
        for (const p of node.properties as Node[]) {
          const name = p.type === "Property" ? keyName(p) : undefined;
          if (name && name !== "__proto__" && !isFunction(p.value as Node)) props[name] = CREDENTIAL.test(name) ? runtime(name) : next(p.value as Node);
        }
        return { k: "obj", props };
      }
      case "MemberExpression": {
        const name = keyName(node);
        if (name === undefined) return runtime("value");
        const token = this.tokenOf(node, scope);
        if (token) return { k: "dep", token, path: [] };
        if (this.isSelf(node.object as Node, scope)) return this.guarded(`${this.unit?.key}.${name}`, name, () => {
          const values = this.unit?.props.get(name)?.filter((v) => !isEmptyValue(v.node)) ?? [];
          return values.length && values.length <= MAX_VALUES ? mapSym(either(values.map((v) => next(v.node, v.scope))), (v) => first(name, v)) : runtime(name);
        });
        const value = member(next(node.object as Node), name);
        return this.ofViewModel(node.object as Node, scope) ? mapSym(value, (v) => first(name, v)) : value;
      }
      case "CallExpression": return this.evaluateCall(node, scope, depth);
      default: return runtime("value");
    }
  }

  /** `vm.filter.kind`: the object belongs to the view model. */
  private ofViewModel(start: Node, scope: Scope): boolean {
    let node: Node | undefined = unwrap(start);
    while (node?.type === "MemberExpression") {
      if (this.isSelf(node.object as Node, scope)) return true;
      node = unwrap(node.object as Node);
    }
    return false;
  }

  /** `a + b + c` without recursing once per operand: long concatenated templates are common. */
  private operands(node: Node): Node[] {
    const out: Node[] = [];
    let current: Node | undefined = node;
    while (current?.type === "BinaryExpression" && current.operator === "+") {
      out.unshift(current.right as Node);
      current = unwrap(current.left as Node);
    }
    if (current) out.unshift(current);
    return out;
  }

  private guarded(key: unknown, name: string, fn: () => Sym): Sym {
    if (this.evaluating.has(key)) return runtime(name);
    this.evaluating.add(key);
    try {
      return fn();
    } finally {
      this.evaluating.delete(key);
    }
  }

  private evaluateIdentifier(node: Node, scope: Scope, depth: number): Sym {
    const name = node.name as string;
    const binding = scope.lookup(name);
    if (!binding) return /^\$\w/.test(name) ? { k: "dep", token: name, path: [] } : runtime(name);
    if (binding.element) return this.evaluate(binding.element.node, binding.element.scope, depth + 1);
    if (binding.imported) return { k: "imp", ...binding.imported, path: [] };
    if (binding.token) return { k: "dep", token: binding.token, path: [] };
    if (binding.param && !binding.values.length && !binding.opaque) return { k: "par", ...binding.param, path: [], name };
    if (binding.param || binding.opaque || !binding.values.length || binding.values.length > MAX_VALUES) return runtime(name);
    const token = this.tokenOf(node, scope);
    if (token) return { k: "dep", token, path: [] };
    return this.guarded(binding, name, () => {
      const values = binding.values.filter((v) => !isEmptyValue(v.node));
      const out = either(values.length ? values.map((v) => this.evaluate(v.node, v.scope, depth + 1)) : [runtime(name)]);
      // `var id = something()`: the variable name says more than the expression.
      return out.k === "var" ? runtime(name) : out;
    });
  }

  private evaluateCall(node: Node, scope: Scope, depth: number): Sym {
    const callee = unwrap(node.callee as Node)!;
    const args = node.arguments as Node[];
    const next = (n: Node | undefined): Sym => this.evaluate(n, scope, depth + 1);
    if (callee.type === "Identifier") {
      const name = callee.name as string;
      if (/^(encodeURIComponent|encodeURI|String|Number|parseInt)$/.test(name)) return next(args[0]);
      const file = name === "require" ? literalString(args[0]) : undefined;
      if (file) return { k: "imp", from: file, name: "default", path: [] };
    }
    if (callee.type === "MemberExpression") {
      const name = keyName(callee) ?? "value";
      const object = callee.object as Node;
      if (name === "concat") return { k: "cat", parts: [next(object), ...args.map(next)] };
      if (name === "toString" || name === "trim") return next(object);
      if (/^(getT|t)rusted?As|^getTrusted|^trustAs/.test(name)) return next(args[args.length - 1]);
      if (name === "join") {
        const list = this.resolveNode(object, scope);
        const glue = literalString(args[0]);
        if (list?.node.type === "ArrayExpression" && glue !== undefined) {
          const items = (list.node.elements as Node[]).filter(Boolean);
          return { k: "cat", parts: items.flatMap((e, i) => (i ? [text(glue), this.evaluate(e, list.scope, depth + 1)] : [this.evaluate(e, list.scope, depth + 1)])) };
        }
      }
      if (name === "replace" && args.length === 2) {
        const base = fixed(next(object));
        const search = literalString(args[0]);
        if (base !== undefined && search && base.includes(search)) {
          const at = base.indexOf(search);
          return { k: "cat", parts: [text(base.slice(0, at)), next(args[1]), text(base.slice(at + search.length))] };
        }
      }
    }
    // A local function that builds the string: its returned expression, with these arguments.
    const local = this.localFunction(callee, scope);
    if (local) {
      const values = returnValues(local);
      const inner = this.tree.of.get(local)!;
      if (values.length) return this.guarded(local, "value", () => substitute(either(values.map((v) => this.evaluate(v, inner, depth + 1))), [functionKey(local)], args.map(next)));
    }
    return runtime(callee.type === "MemberExpression" ? (keyName(callee) ?? "value") : ((callee.name as string | undefined) ?? "value"));
  }

  private localFunction(callee: Node, scope: Scope): Node | undefined {
    if (callee.type === "Identifier") {
      const fn = resolveFunction(this.tree, callee, scope);
      return fn && !("imported" in fn) && isFunction(fn.node) ? fn.node : undefined;
    }
    if (callee.type === "MemberExpression" && this.isSelf(callee.object as Node, scope)) {
      const value = this.unit?.props.get(keyName(callee) ?? "")?.[0];
      const fn = value ? resolveFunction(this.tree, value.node, value.scope) : undefined;
      return fn && !("imported" in fn) && isFunction(fn.node) ? fn.node : undefined;
    }
    return undefined;
  }

  // ---------- units ----------

  private unitFor(fn: ResolvedFunction, directive = false): string {
    const known = this.contexts.get(fn.node);
    if (known) return known.key;
    const key = `u${fn.node.start}`;
    const fact: UnitFact = { loc: this.loc(fn.node), deps: [], methods: {}, props: {}, listeners: [], domListeners: [] };
    const context: UnitContext = { key, node: fn.node, fact, props: new Map(), directive };
    this.contexts.set(fn.node, context);
    this.facts.units[key] = fact;
    const outer = this.unit;
    this.unit = context;
    try {
      this.inject(fn);
      this.collectProps(fn.node, isFunction(fn.node) ? this.tree.of.get(fn.node)! : fn.scope);
      const init = this.method("");
      const scope = isFunction(fn.node) ? this.tree.of.get(fn.node)! : fn.scope;
      if (isFunction(fn.node)) this.walkFunction(fn.node, init);
      else if (isClass(fn.node)) this.walkClass(fn.node, fn.scope, init);
      else this.expose(fn.node, scope, init);
      for (const name of this.namesOf(fn)) {
        for (const p of this.tree.prototypes.get(name) ?? []) this.assignMethod(p.name, p.node, fn.scope, init);
      }
      for (const [name, values] of context.props) {
        if (values.length > MAX_VALUES || CREDENTIAL.test(name)) continue;
        const sym = either(values.filter((v) => !isEmptyValue(v.node) && !isFunction(unwrap(v.node))).map((v) => this.evaluate(v.node, v.scope)));
        if (values.length && useful(sym)) fact.props[name] = sym;
      }
    } finally {
      this.unit = outer;
    }
    return key;
  }

  private namesOf(fn: ResolvedFunction): string[] {
    if (fn.node.id?.name) return [fn.node.id.name as string];
    return [...this.tree.prototypes.keys()].filter((name) => fn.scope.lookup(name)?.values.some((v) => unwrap(v.node) === fn.node));
  }

  /** Binds the parameters of a function (or constructor) to the names AngularJS injects. */
  private inject(fn: ResolvedFunction): void {
    const target = isClass(fn.node) ? ((fn.node.body.body as Node[]).find((m) => m.type === "MethodDefinition" && m.kind === "constructor")?.value as Node | undefined) : fn.node;
    const scope = target ? this.tree.of.get(target) : undefined;
    fn.tokens.forEach((token, i) => {
      if (!token) return;
      for (const b of scope?.bindings.values() ?? []) if (b.param?.index === i) b.token = token;
      if (!this.unit!.fact.deps.some((d) => d.token === token)) this.unit!.fact.deps.push({ token, loc: this.loc(fn.tokenNodes[i] ?? fn.node) });
    });
  }

  private collectProps(node: Node, scope: Scope): void {
    const props = this.unit!.props;
    const add = (name: string | undefined, value: Node, s: Scope): void => {
      if (name) props.set(name, [...(props.get(name) ?? []), { node: value, scope: s }]);
    };
    const addObject = (object: Node | undefined, s: Scope): void => {
      if (object?.type === "ObjectExpression") for (const p of object.properties as Node[]) if (p.type === "Property") add(keyName(p), p.value as Node, s);
    };
    const visit = (n: Node, s: Scope): void => {
      if (n.type === "AssignmentExpression" && n.operator === "=" && n.left.type === "MemberExpression" && this.isSelf(n.left.object as Node, s)) add(keyName(n.left as Node), n.right as Node, s);
      if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init) addObject(unwrap(n.init as Node), s);
      if (n.type === "PropertyDefinition" && n.value) add(keyName(n), n.value as Node, s);
      if (n.type === "MethodDefinition" && n.kind === "constructor") {
        for (const p of n.value.params as Node[]) if (p.type === "TSParameterProperty") add(p.parameter.name as string, p.parameter as Node, this.tree.of.get(n.value as Node)!);
      }
      const inner = isFunction(n) ? this.tree.of.get(n)! : s;
      if (n === node && isFunction(n)) for (const v of returnValues(n)) addObject(unwrap(v), inner);
      for (const child of children(n)) visit(child, inner);
    };
    if (node.type === "ObjectExpression") addObject(node, scope);
    visit(node, isFunction(node) ? scope.parent ?? scope : scope);
  }

  private method(name: string, fn?: Node): MethodFact {
    const methods = this.unit!.fact.methods;
    const known = Object.hasOwn(methods, name) ? methods[name]! : (methods[name] = { fns: [], ops: [], sets: [] });
    if (fn && !known.fns.includes(functionKey(fn))) known.fns.push(functionKey(fn));
    return known;
  }

  private walkClass(node: Node, scope: Scope, init: MethodFact): void {
    for (const m of node.body.body as Node[]) {
      if (m.type === "MethodDefinition") {
        if (m.kind === "constructor") {
          init.fns.push(functionKey(m.value as Node));
          this.walkFunction(m.value as Node, init);
        } else if (!m.static) this.assignMethod(keyName(m) ?? "value", m.value as Node, scope, init);
      } else if (m.value && !m.static) {
        if (!this.assignMethod(keyName(m) ?? "value", m.value as Node, scope, init)) this.walk(m.value as Node, scope, init);
      }
    }
  }

  private walkFunction(fn: Node, method: MethodFact): void {
    if (!method.fns.includes(functionKey(fn))) method.fns.push(functionKey(fn));
    this.walkCallback(fn, method);
  }

  private walkCallback(fn: Node, method: MethodFact): void {
    const scope = this.tree.of.get(fn);
    if (!scope) return;
    const body = fn.body as Node;
    if (fn.type === "ArrowFunctionExpression" && body.type !== "BlockStatement") this.walkReturned(body, scope, method);
    else this.walk(body, scope, method);
  }

  /**
   * `vm.save = <node>`: when the value is a function (written here, by name, or taken from a
   * service) it becomes a method. Returns false when it is not one.
   */
  private assignMethod(name: string, start: Node, scope: Scope, current: MethodFact): boolean {
    const node = unwrap(start)!;
    if (isFunction(node)) {
      this.walkFunction(node, this.method(name, node));
      return true;
    }
    if (node.type === "ArrayExpression") {
      const fn = resolveFunction(this.tree, node, scope);
      if (!fn || "imported" in fn || !fn.tokens.length || !isFunction(fn.node)) return false;
      this.inject(fn);
      this.walkFunction(fn.node, this.method(name, fn.node));
      return true;
    }
    if (node.type === "Identifier") {
      const binding = scope.lookup(node.name as string);
      if (binding?.imported) {
        this.method(name).ops.push({ op: "call", callee: this.importedCallee(binding.imported, undefined), args: [], loc: this.loc(node) });
        return false;
      }
      const fn = this.localFunction(node, scope);
      if (!fn) return false;
      this.adopt(node.name as string, fn);
      if (name !== node.name) {
        const method = this.method(name, fn);
        method.ops.push({ op: "call", callee: { k: "local", method: node.name as string }, args: [], loc: this.loc(node) });
      }
      return true;
    }
    if (node.type === "MemberExpression") {
      const token = this.tokenOf(node.object as Node, scope);
      const target = keyName(node);
      if (!token || !target || token.startsWith("$")) return false;
      this.method(name).ops.push({ op: "call", callee: { k: "dep", token, method: target }, args: [], loc: this.loc(node) });
      return false;
    }
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee as Node)!;
      const helper = callee.type === "MemberExpression" ? keyName(callee) : (callee.name as string | undefined);
      if (!helper || !WRAPPERS.test(helper)) return false;
      this.walk(node, scope, this.method(name));
      return true;
    }
    void current;
    return false;
  }

  /** Brings a function written outside the unit (module level helper) into it the first time it is used. */
  private adopt(name: string, fn: Node): void {
    const unit = this.unit!;
    if (fn.start >= unit.node.start && fn.end <= unit.node.end) return;
    if (Object.hasOwn(unit.fact.methods, name) && unit.fact.methods[name]!.fns.includes(functionKey(fn))) return;
    this.walkFunction(fn, this.method(name, fn));
  }

  /** Object that the unit gives to others: its functions are methods, not code that runs now. */
  private expose(object: Node, scope: Scope, method: MethodFact): void {
    for (const p of object.properties as Node[]) {
      if (p.type !== "Property") {
        this.walk(p, scope, method);
        continue;
      }
      const name = keyName(p) ?? "value";
      const value = unwrap(p.value as Node)!;
      if (this.unit!.directive && ["controller", "template", "templateUrl"].includes(name)) continue;
      if (value.type === "ObjectExpression") this.expose(value, scope, method);
      else if (!this.assignMethod(name, value, scope, method)) this.walk(value, scope, method);
    }
  }

  private walkReturned(start: Node, scope: Scope, method: MethodFact): void {
    const node = unwrap(start)!;
    const creation = method === this.unit!.fact.methods[""] || method === this.unit!.fact.methods["$get"];
    if (creation) {
      const resource = this.resourceOf(node, scope);
      if (resource) this.unit!.fact.resource = this.resourceFact(resource);
    }
    if (node.type === "ObjectExpression") this.expose(node, scope, method);
    else this.walk(node, scope, method);
  }

  private walk(node: Node, scope: Scope, method: MethodFact): void {
    switch (node.type) {
      case "FunctionDeclaration":
        this.walkFunction(node, this.method((node.id?.name as string | undefined) ?? "value", node));
        return;
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        this.walkCallback(node, method);
        return;
      case "ReturnStatement":
        if (node.argument) this.walkReturned(node.argument as Node, scope, method);
        return;
      case "VariableDeclarator": {
        const init = unwrap(node.init as Node | undefined);
        if (!init) return;
        if (node.id.type === "Identifier" && (isFunction(init) || init.type === "CallExpression") && this.assignMethod(node.id.name as string, init, scope, method)) return;
        if (init.type === "ObjectExpression") this.expose(init, scope, method);
        else this.walk(init, scope, method);
        return;
      }
      case "AssignmentExpression":
        this.walkAssignment(node, scope, method);
        return;
      case "ArrayExpression": {
        const fn = resolveFunction(this.tree, node, scope);
        if (fn && !("imported" in fn) && fn.tokens.length && isFunction(fn.node) && fn.node.start >= node.start && fn.node.end <= node.end) {
          this.inject(fn);
          this.walkCallback(fn.node, method);
          return;
        }
        break;
      }
      case "CallExpression":
        this.walkCall(node, scope, method);
        return;
      case "NewExpression": {
        const name = node.callee.name as string | undefined;
        if (name && /^(WebSocket|EventSource|XMLHttpRequest)$/.test(name) && !scope.lookup(name)) this.unknown("unsupported-pattern", "unsupported-protocol", `${name} is used directly; its traffic is not in the inventory`, node);
        break;
      }
    }
    for (const child of children(node)) this.walk(child, scope, method);
  }

  private walkAssignment(node: Node, scope: Scope, method: MethodFact): void {
    const left = unwrap(node.left as Node)!;
    const right = unwrap(node.right as Node)!;
    if (left.type === "Identifier") {
      if (!(isFunction(right) && this.assignMethod(left.name as string, right, scope, method))) this.walk(right, scope, method);
      return;
    }
    if (left.type === "MemberExpression") {
      const name = keyName(left) ?? "value";
      if (this.isLocation(left, scope) || (/^(href|hash)$/.test(name) && this.isLocation(left.object as Node, scope))) {
        const value = this.evaluate(right, scope);
        this.op(method, node, { op: "nav", router: "url", target: name === "hash" ? { k: "cat", parts: [text("#"), value] } : value });
      } else if (this.isSelf(left.object as Node, scope)) {
        if (this.assignMethod(name, right, scope, method)) return;
        if (!isEmptyValue(right) && !method.sets.includes(name)) method.sets.push(name);
        if (right.type === "ObjectExpression") {
          this.expose(right, scope, method);
          return;
        }
      }
    }
    this.walk(right, scope, method);
  }

  private isLocation(start: Node, scope: Scope): boolean {
    const node = unwrap(start)!;
    if (node.type === "Identifier") return node.name === "location" && !scope.lookup("location");
    if (node.type !== "MemberExpression" || keyName(node) !== "location") return false;
    return ["window", "document"].includes(node.object.name as string) || ["$window", "$document"].includes(this.tokenOf(node.object as Node, scope) ?? "");
  }

  private op(method: MethodFact, node: Node, op: Op extends infer O ? (O extends { loc: Loc } ? Omit<O, "loc"> : never) : never): void {
    method.ops.push({ ...op, loc: this.loc(node) } as Op);
  }

  // ---------- calls ----------

  private walkCall(node: Node, scope: Scope, method: MethodFact): void {
    const callee = unwrap(node.callee as Node)!;
    const args = node.arguments as Node[];
    const done = new Set<Node>();
    if (callee.type === "MemberExpression" && this.tokenOf(callee, scope) === "$http") {
      this.httpConfig(node, "$http", args[0], scope, method);
    } else if (callee.type === "MemberExpression") this.memberCall(node, callee, args, scope, method, done);
    else this.plainCall(node, callee, args, scope, method);

    if (callee.type === "MemberExpression") this.walk(callee.object as Node, scope, method);
    else if (callee.type !== "Identifier") this.walk(callee, scope, method);
    for (const arg of args) {
      if (done.has(arg)) continue;
      const target = unwrap(arg)!;
      // `.then(onSaved)`, `$timeout(vm.reload)`
      if (target.type === "Identifier" || (target.type === "MemberExpression" && this.isSelf(target.object as Node, scope))) {
        const fn = this.localFunction(target, scope);
        if (fn) {
          const name = target.type === "Identifier" ? (target.name as string) : keyName(target)!;
          this.adopt(name, fn);
          this.op(method, arg, { op: "call", callee: { k: "local", method: name }, args: [] });
        }
      } else this.walk(arg, scope, method);
    }
  }

  private plainCall(node: Node, callee: Node, args: Node[], scope: Scope, method: MethodFact): void {
    if (callee.type !== "Identifier") return;
    const name = callee.name as string;
    const token = this.tokenOf(callee, scope);
    const binding = scope.lookup(name);
    const values = (): Sym[] => args.map((a) => this.evaluate(a, scope));
    if (token === "$http") return this.httpConfig(node, "$http", args[0], scope, method);
    if (token === "$resource") return;
    if (token) return token.startsWith("$") ? undefined : this.op(method, node, { op: "call", callee: { k: "dep", token, method: "" }, args: values() });
    if (!binding) {
      if (name === "fetch") {
        const options = args[1] ? this.evaluate(args[1], scope) : undefined;
        const verb = options ? member(options, "method") : text("GET");
        this.op(method, node, { op: "http", method: verb, url: this.evaluate(args[0], scope), via: "fetch" });
      } else if (/^(confirm|alert|prompt)$/.test(name)) this.nativeDialog(name, node);
      return;
    }
    if (binding.imported) {
      this.op(method, node, { op: "call", callee: this.importedCallee(binding.imported, undefined), args: values() });
      return;
    }
    const fn = this.localFunction(callee, scope);
    if (!fn) return;
    this.adopt(name, fn);
    this.op(method, node, { op: "call", callee: { k: "local", method: name }, args: values() });
  }

  private nativeDialog(name: string, node: Node): void {
    this.facts.notes.push({ code: "native-dialog", message: `${name}() opens a browser dialog: the page stops until it is answered`, loc: this.loc(node) });
  }

  private importedCallee(imported: { from: string; name: string }, method: string | undefined): Callee {
    return imported.name === "*" && method !== undefined
      ? { k: "imp", from: imported.from, name: method, method: "" }
      : { k: "imp", from: imported.from, name: imported.name, method: method ?? "" };
  }

  private httpConfig(node: Node, via: string, config: Node | undefined, scope: Scope, method: MethodFact, fallback = "GET"): void {
    const value = this.evaluate(config, scope);
    const input = unwrap(config);
    const writes = input?.type === "Identifier" ? scope.lookup(input.name as string)?.memberWrites : undefined;
    const property = (key: string) => writes?.has(undefined) || writes?.has(key) ? runtime(key) : member(value, key);
    const verb = property("method");
    this.op(method, node, { op: "http", via, url: property("url"), method: verb.k === "var" && verb.name === "undefined" ? text(fallback) : verb });
  }

  private memberCall(node: Node, callee: Node, args: Node[], scope: Scope, method: MethodFact, done: Set<Node>): void {
    const object = callee.object as Node;
    const name = keyName(callee);
    const token = this.tokenOf(object, scope);
    const values = (): Sym[] => args.map((a) => this.evaluate(a, scope));

    if (token === "$http") {
      const verb = name === undefined ? this.evaluate(callee.property as Node, scope) : HTTP_METHODS[name] ? text(HTTP_METHODS[name]!) : undefined;
      if (verb) this.op(method, node, { op: "http", via: name ? `$http.${name}` : "$http[...]", method: verb, url: this.evaluate(args[0], scope) });
      return;
    }
    if (!name) return;
    if (this.routing(node, callee, name, args, scope, method, done)) return;

    const resource = this.resourceOf(object, scope);
    if (resource) {
      const fact = this.resourceFact(resource);
      const action = fact.actions[name];
      if (action) this.op(method, node, { op: "http", via: `$resource.${name}`, method: action.method, url: action.url ?? fact.url, trimParams: name === "query" || name === "save" });
      return;
    }
    if (token === "$state" && (name === "go" || name === "transitionTo")) return this.op(method, node, { op: "nav", router: "state", target: this.evaluate(args[0], scope) });
    if (token === "$location" && (name === "path" || name === "url") && args.length) return this.op(method, node, { op: "nav", router: "url", target: this.evaluate(args[0], scope) });
    if ((name === "assign" || name === "replace") && this.isLocation(object, scope)) return this.op(method, node, { op: "nav", router: "url", target: this.evaluate(args[0], scope) });
    if (token && MODAL_OPENERS[token]?.includes(name)) return this.openModal(node, token, name, args, scope, method, done);
    if (name === "$on" && args[1]) return this.listener(args, scope, done);
    if ((name === "$emit" || name === "$broadcast") && args.length) {
      const event = fixed(this.evaluate(args[0], scope));
      if (event) this.op(method, node, { op: "broadcast", event });
      return;
    }
    if (token === "$transitions" && args.length) return this.transitionHook(name, args, scope, done);
    if (token === "$templateCache" && name === "put" && args.length >= 2) {
      const id = fixed(this.evaluate(args[0], scope));
      const html = fixed(this.evaluate(args[1], scope));
      if (id !== undefined && html !== undefined) this.facts.templates.push({ id, html: this.html(html, this.loc(args[1]!)), loc: this.loc(args[1]!) });
      return;
    }
    if ((name === "on" || name === "bind") && args[1] && this.isOwnElement(object, scope)) {
      const events = fixed(this.evaluate(args[0], scope));
      const fn = resolveFunction(this.tree, args[1], scope);
      if (events && fn && !("imported" in fn) && isFunction(fn.node)) {
        const key = `@dom:${events}`;
        this.walkFunction(fn.node, this.method(key, fn.node));
        for (const event of events.split(/\s+/)) this.unit!.fact.domListeners.push({ event, method: key, loc: this.loc(node) });
        done.add(args[1]);
      }
      return;
    }
    const target = unwrap(object)!;
    const global = target.type === "Identifier" && !scope.lookup(target.name as string) ? (target.name as string) : undefined;
    if (global === "$" || global === "jQuery") {
      const verbs: Record<string, string> = { get: "GET", getJSON: "GET", post: "POST" };
      if (name === "ajax") {
        const config = this.evaluate(args[0], scope);
        const type = member(config, "type");
        this.httpConfig(node, "$.ajax", args[0], scope, method, type.k === "str" ? type.v : "GET");
      } else if (verbs[name]) this.op(method, node, { op: "http", via: `$.${name}`, method: text(verbs[name]!), url: this.evaluate(args[0], scope) });
      return;
    }
    if (/^(confirm|alert|prompt)$/.test(name) && (global === "window" || token === "$window")) return this.nativeDialog(name, node);
    if ((token === "Upload" || token === "$upload") && name === "upload") return this.httpConfig(node, "Upload.upload", args[0], scope, method, "POST");
    if (token === "$dialog") return this.unknown("unsupported-pattern", "unresolved-modal", `$dialog.${name}(): this dialog service is not analyzed`, node);
    if (token === "Restangular") return this.unknown("unsupported-pattern", "unsupported-client", `Restangular.${name}(): this client is not analyzed`, node);
    if (/^\$(save|update|remove|delete|get|query)$/.test(name)) return this.op(method, node, { op: "instance", method: name.slice(1) });

    if ((name === "extend" || name === "assign" || name === "merge") && args[0] && this.isSelf(args[0], scope)) {
      for (const arg of args.slice(1)) {
        const literal = unwrap(arg)!;
        if (literal.type !== "ObjectExpression") continue;
        this.expose(literal, scope, method);
        done.add(arg);
      }
      return;
    }
    if (this.unroll(node, name, args, object, scope, method, done)) return;
    if (token) {
      if (!token.startsWith("$")) this.op(method, node, { op: "call", callee: { k: "dep", token, method: name }, args: values() });
      return;
    }
    if (target.type === "Identifier") {
      const imported = scope.lookup(target.name as string)?.imported;
      if (imported) return this.op(method, node, { op: "call", callee: this.importedCallee(imported, name), args: values() });
    }
    if (this.isSelf(object, scope)) {
      const fn = this.localFunction(callee, scope);
      if (fn) this.adopt(name, fn);
      this.op(method, node, { op: "call", callee: { k: "local", method: name }, args: values() });
    }
  }

  private isOwnElement(start: Node, scope: Scope): boolean {
    const node = unwrap(start)!;
    if (node.type !== "Identifier") return false;
    return this.tokenOf(node, scope) === "$element" || (this.unit!.directive && /^(elem|element|el|iElement|iElem)$/.test(node.name as string) && !!scope.lookup(node.name as string)?.param);
  }

  private listener(args: Node[], scope: Scope, done: Set<Node>): void {
    const event = fixed(this.evaluate(args[0], scope));
    const fn = resolveFunction(this.tree, args[1], scope);
    if (!event || !fn || "imported" in fn || !isFunction(fn.node)) return;
    const key = `@on:${event}`;
    const method = this.method(key, fn.node);
    this.walkFunction(fn.node, method);
    done.add(args[1]!);
    this.unit!.fact.listeners.push({ event, method: key, loc: this.loc(args[0]!) });
    if (GUARD_EVENTS.test(event) && method.ops.some((o) => o.op === "nav")) this.unknown("auth-flow", "navigation-guard", `A ${event} listener can redirect the navigation: some routes may need a session`, args[0]!, "info");
  }

  private transitionHook(name: string, args: Node[], scope: Scope, done: Set<Node>): void {
    const last = args[args.length - 1]!;
    const fn = resolveFunction(this.tree, last, scope);
    if (!fn || "imported" in fn || !isFunction(fn.node)) return;
    const key = `@transition:${name}`;
    this.walkFunction(fn.node, this.method(key, fn.node));
    done.add(last);
    if (name === "onBefore" || name === "onStart") this.unknown("auth-flow", "navigation-guard", `$transitions.${name}() can redirect the navigation: some states may need a session`, args[0]!, "info");
  }

  private openModal(node: Node, token: string, name: string, args: Node[], scope: Scope, method: MethodFact, done: Set<Node>): void {
    const via = `${token}.${name}`;
    if (token === "$ionicModal") {
      const loc = this.loc(node);
      return this.op(method, node, { op: "modal", via, label: "modal", view: { loc, templateUrl: this.evaluate(args[0], scope) } });
    }
    const config = this.resolveNode(args[0], scope);
    if (config?.node.type === "ObjectExpression") {
      this.op(method, node, { op: "modal", via, label: "modal", view: this.view(config, node) });
      done.add(args[0]!);
      const resolve = this.property(config.node, "resolve");
      if (resolve) this.walk(resolve, config.scope, method);
      return;
    }
    // `$mdDialog.show($mdDialog.confirm()...)`: a dialog without template of its own.
    let preset: string | undefined;
    const visit = (n: Node): void => {
      if (n.type === "MemberExpression" && /^(confirm|alert|prompt)$/.test(keyName(n) ?? "")) preset = keyName(n);
      children(n).forEach(visit);
    };
    const value = args[0]?.type === "Identifier" ? scope.lookup(args[0].name as string)?.values[0]?.node : args[0];
    if (value) visit(value);
    this.op(method, node, { op: "modal", via, label: preset ?? "modal" });
    if (!preset) this.unknown("unsupported-pattern", "unresolved-modal", `The configuration given to ${via}() could not be read`, node);
  }

  // ---------- $resource ----------

  /** The `$resource(...)` call behind a node, if there is one. */
  private resourceOf(start: Node | undefined, scope: Scope, depth = 0): ScopedNode | undefined {
    const node = unwrap(start);
    if (!node || depth > MAX_DEPTH) return undefined;
    if (node.type === "CallExpression") return this.tokenOf(node.callee as Node, scope) === "$resource" ? { node, scope } : undefined;
    if (node.type === "Identifier") {
      const values = scope.lookup(node.name as string)?.values ?? [];
      return values.length === 1 ? this.resourceOf(values[0]!.node, values[0]!.scope, depth + 1) : undefined;
    }
    if (node.type === "MemberExpression" && this.isSelf(node.object as Node, scope)) {
      const values = this.unit?.props.get(keyName(node) ?? "") ?? [];
      return values.length === 1 ? this.resourceOf(values[0]!.node, values[0]!.scope, depth + 1) : undefined;
    }
    return undefined;
  }

  private resourceFact({ node, scope }: ScopedNode): NonNullable<UnitFact["resource"]> {
    const args = node.arguments as Node[];
    const actions: NonNullable<UnitFact["resource"]>["actions"] = {};
    for (const [name, verb] of Object.entries(RESOURCE_METHODS)) actions[name] = { method: text(verb) };
    const custom = this.evaluate(args[2], scope);
    if (custom.k === "obj") {
      for (const [name, config] of Object.entries(custom.props)) {
        const url = member(config, "url");
        const verb = member(config, "method");
        actions[name] = { method: verb.k === "var" && verb.name === "undefined" ? text("GET") : verb, ...(url.k === "var" ? {} : { url }) };
      }
    }
    return { url: this.evaluate(args[0], scope), actions, loc: this.loc(node) };
  }

  // ---------- routing ----------

  /** Runs the body of a `forEach` once per element when the list is a literal, so tables of routes are read. */
  private unroll(node: Node, name: string, args: Node[], object: Node, scope: Scope, method: MethodFact, done: Set<Node>): boolean {
    if (name !== "forEach" && name !== "each" && name !== "map") return false;
    if (!this.unit!.fact.deps.some((d) => ROUTE_PROVIDERS.has(d.token))) return false;
    const [listNode, fnNode] = args.length > 1 && isFunction(unwrap(args[1])) ? [args[0]!, args[1]!] : [object, args[0]];
    const list = this.resolveNode(listNode, scope);
    const fn = unwrap(fnNode);
    if (!fnNode || !isFunction(fn)) return false;
    if (!list) {
      // A list of another file: the body runs once and its element stands for all of them.
      const element = this.importRef(listNode, scope) ? [...this.tree.of.get(fn)!.bindings.values()].find((b) => b.param?.index === 0) : undefined;
      if (!element) return false;
      element.element = { node: listNode, scope };
      this.walkCallback(fn, method);
      delete element.element;
      done.add(fnNode);
      return true;
    }
    const entries: { value: Node; key?: Node }[] = list.node.type === "ArrayExpression"
      ? (list.node.elements as Node[]).filter(Boolean).map((value) => ({ value }))
      : list.node.type === "ObjectExpression" ? (list.node.properties as Node[]).filter((p) => p.type === "Property").map((p) => ({ value: p.value as Node, key: { type: "Literal", value: keyName(p), start: p.key.start as number, end: p.key.end as number } })) : [];
    if (!entries.length || entries.length > MAX_UNROLL) return false;
    const bindings = [...this.tree.of.get(fn)!.bindings.values()].filter((b) => b.param);
    for (const entry of entries) {
      for (const b of bindings) {
        const value = b.param!.index === 0 ? entry.value : b.param!.index === 1 ? entry.key : undefined;
        if (value) b.element = { node: value, scope: list.scope };
      }
      this.walkCallback(fn, method);
    }
    for (const b of bindings) delete b.element;
    done.add(fnNode);
    return true;
  }

  private routing(node: Node, callee: Node, name: string, args: Node[], scope: Scope, method: MethodFact, done: Set<Node>): boolean {
    let root = unwrap(callee.object as Node);
    let token = this.tokenOf(root, scope);
    while (!token && root && (root.type === "CallExpression" || root.type === "MemberExpression")) {
      root = unwrap(root.type === "CallExpression" ? (root.callee as Node) : (root.object as Node));
      token = this.tokenOf(root, scope);
    }
    if (token === "$locationProvider") {
      const value = unwrap(args[0]);
      if (name === "html5Mode" && value) {
        const enabled = value.type === "ObjectExpression" ? unwrap(this.property(value, "enabled")) : value;
        const flag = enabled?.type === "Literal" ? !!enabled.value : enabled?.type === "UnaryExpression" && enabled.operator === "!" && enabled.argument.type === "Literal" ? !enabled.argument.value : "dynamic";
        this.facts.location.push({ html5Mode: flag, loc: this.loc(node) });
      }
      if (name === "hashPrefix" && value) this.facts.location.push({ hashPrefix: fixed(this.evaluate(value, scope)) ?? "dynamic", loc: this.loc(node) });
      return true;
    }
    if (!token || !ROUTE_PROVIDERS.has(token)) return false;
    // The configuration is read here; walking it again would mix its functions with the config block.
    args.forEach((a) => done.add(a));
    this.routed.add(node);
    void method;

    if (token === "$routeProvider") {
      if (name === "when") this.ngRoute(node, args, scope);
      if (name === "otherwise") this.fallback(node, args[0], scope);
      return true;
    }
    if (name === "otherwise") {
      this.fallback(node, args[0], scope);
      return true;
    }
    if (name === "when") {
      const target = resolveFunction(this.tree, args[1], scope) ? undefined : args[1];
      this.facts.redirects.push({ from: this.evaluate(args[0], scope), ...(target ? { to: this.evaluate(target, scope) } : {}), loc: this.loc(node) });
      return true;
    }
    if (name === "state" || name === "register" || name === "setNestedState") {
      const named = args.length > 1;
      const ref = this.importRef(args[named ? 1 : 0], scope);
      const config = ref ? undefined : this.resolveNode(args[named ? 1 : 0], scope);
      const first = unwrap(args[0]);
      // `.state(s.name, s)` says the same as `.state(s)`.
      const sameName = named && first?.type === "MemberExpression" && keyName(first) === "name" && JSON.stringify(this.importRef(first.object as Node, scope)) === JSON.stringify(ref);
      const stateName = named && !sameName ? fixed(this.evaluate(args[0], scope)) : undefined;
      if (ref && (!named || sameName || stateName)) this.facts.stateImports.push({ ref, ...(stateName ? { name: stateName } : {}), loc: this.loc(node) });
      else if (config?.node.type !== "ObjectExpression" || (named && !stateName)) this.unknown("dynamic-route", "dynamic-state", `A ui-router state${stateName ? ` (${stateName})` : ""} is built at runtime`, node);
      else this.state(config, stateName, undefined, args[0]!);
      return true;
    }
    if (name === "configureStates") {
      const list = this.resolveNode(args[0], scope);
      if (list?.node.type === "ArrayExpression") {
        for (const item of (list.node.elements as Node[]).filter(Boolean)) {
          const entry = this.resolveNode(item, list.scope);
          const config = entry?.node.type === "ObjectExpression" ? this.resolveNode(this.property(entry.node, "config"), entry.scope) : undefined;
          const stateName = entry && config ? fixed(this.evaluate(this.property(entry.node, "state"), entry.scope)) : undefined;
          if (config?.node.type === "ObjectExpression" && stateName) this.state(config, stateName, undefined, item);
          else this.unknown("dynamic-route", "dynamic-state", "A ui-router state is built at runtime", item);
        }
      } else this.unknown("dynamic-route", "dynamic-state", "The list of ui-router states is built at runtime", node);
      if (args[1]) this.fallback(node, args[1], scope);
      return true;
    }
    return true;
  }

  private fallback(node: Node, target: Node | undefined, scope: Scope): void {
    const config = this.resolveNode(target, scope);
    const loc = this.loc(node);
    if (config?.node.type === "ObjectExpression") {
      const redirect = this.property(config.node, "redirectTo");
      const state = this.property(config.node, "state");
      const hasView = ["template", "templateUrl", "controller"].some((k) => this.property(config.node, k));
      this.facts.redirects.push({ ...(redirect ? { to: this.evaluate(redirect, config.scope) } : {}), ...(state ? { toState: this.evaluate(state, config.scope) } : {}), ...(hasView ? { view: this.view(config, node) } : {}), loc });
      return;
    }
    const value = this.evaluate(target, scope);
    this.facts.redirects.push({ ...(fixed(value) !== undefined || refersToOthers(value) ? { to: value } : {}), loc });
  }

  private ngRoute(node: Node, args: Node[], scope: Scope): void {
    const url = this.evaluate(args[0], scope);
    const config = this.resolveNode(args[1], scope);
    // The linker checks the path, which may be made of injected constants of other files.
    if (config?.node.type !== "ObjectExpression" && (fixed(url) !== undefined || refersToOthers(url))) this.unknown("dynamic-route", "dynamic-route-config", "The configuration of an ngRoute route could not be read", args[1] ?? node);
    const base: RouteFact = { router: "ngRoute", url, abstract: false, lazy: false, views: [], resolves: [], optionalParams: [], loc: this.loc(args[0]!) };
    this.facts.routes.push(config?.node.type === "ObjectExpression" ? { ...base, ...this.routeConfig(config, node, "url") } : base);
  }

  private state(config: ScopedNode, given: string | undefined, parent: string | undefined, at: Node, loose = false): void {
    const { node, scope } = config;
    const own = given ?? fixed(this.evaluate(this.property(node, "name"), scope));
    if (own === undefined || (!own && given === undefined)) return this.unknown("dynamic-route", "dynamic-state", "A ui-router state has no name that can be read", node);
    const parentNode = this.property(node, "parent");
    const parentValue = parentNode ? this.resolveNode(parentNode, scope) : undefined;
    const declared = parentValue?.node.type === "ObjectExpression" ? fixed(this.evaluate(this.property(parentValue.node, "name"), parentValue.scope)) : parentNode ? fixed(this.evaluate(parentNode, scope)) : undefined;
    // `parent: appState.name` says the same as `parent: appState`.
    const parentObject = parentNode?.type === "MemberExpression" && keyName(parentNode) === "name" ? (parentNode.object as Node) : parentNode;
    const parentRef = parentObject && !declared ? this.importRef(parentObject, scope) : undefined;
    if (parentNode && !declared && !parentRef && !isEmptyValue(parentNode)) return this.unknown("dynamic-route", "dynamic-state", `The parent of the ui-router state ${own} is decided at runtime`, node);
    const name = parent && !own.startsWith(`${parent}.`) ? `${parent}.${own}` : own;
    const urlNode = this.property(node, "url");
    const urlObject = urlNode ? this.resolveNode(urlNode, scope) : undefined;
    const url = urlNode ? this.evaluate(urlObject?.node.type === "ObjectExpression" ? this.property(urlObject.node, "value") : urlNode, scope) : undefined;
    const abstract = unwrap(this.property(node, "abstract"));
    const future = name.endsWith(".**");
    const parentName = declared ?? parent;
    const fact: RouteFact = {
      router: "ui-router", name: future ? name.slice(0, -3) : name,
      ...(url && !isEmptyValue(urlNode) ? { url } : {}),
      ...(parentName ? { parent: parentName } : {}), ...(parentRef ? { parentRef } : {}),
      abstract: (abstract?.type === "Literal" && abstract.value === true) || (abstract?.type === "UnaryExpression" && abstract.operator === "!" && abstract.argument.value === 0),
      views: [], resolves: [], optionalParams: [], loc: this.loc(at.type === "ObjectExpression" ? (this.property(node, "name") ?? this.property(at, "state") ?? at) : at),
      lazy: future, ...(future ? { future } : {}), ...(loose ? { loose } : {}),
    };
    const rest = this.routeConfig(config, node, "state");
    this.facts.routes.push({ ...fact, ...rest, lazy: rest.lazy || future });
    const nested = this.property(node, "children");
    const list = nested ? this.resolveNode(nested, scope) : undefined;
    if (list?.node.type === "ArrayExpression") {
      for (const child of (list.node.elements as Node[]).filter(Boolean)) {
        const c = this.resolveNode(child, list.scope);
        if (c?.node.type === "ObjectExpression") this.state(c, undefined, name, child, loose);
      }
    }
  }

  private routeConfig(config: ScopedNode, at: Node, redirectKind: "url" | "state"): Pick<RouteFact, "views" | "resolves" | "lazy" | "optionalParams"> & Partial<RouteFact> {
    const { node, scope } = config;
    const views: ViewFact[] = [];
    if (["template", "templateUrl", "templateProvider", "controller", "controllerProvider", "component"].some((k) => this.property(node, k))) views.push(this.view(config, at));
    const named = this.resolveNode(this.property(node, "views"), scope);
    if (named?.node.type === "ObjectExpression") {
      for (const p of named.node.properties as Node[]) {
        const value = p.type === "Property" ? this.resolveNode(p.value as Node, named.scope) : undefined;
        if (value?.node.type === "ObjectExpression") views.push(this.view(value, value.node));
        else {
          const component = value ? fixed(this.evaluate(value.node, value.scope)) : undefined;
          if (component && p.type === "Property") views.push({ loc: this.loc(p), component });
        }
      }
    }
    const resolves: UnitRef[] = [];
    let lazy = !!(this.property(node, "lazyLoad") ?? this.property(node, "loadChildren"));
    const resolve = this.resolveNode(this.property(node, "resolve"), scope);
    if (resolve?.node.type === "ObjectExpression") {
      for (const p of resolve.node.properties as Node[]) {
        const fn = p.type === "Property" ? resolveFunction(this.tree, p.value as Node, resolve.scope) : undefined;
        if (!fn) continue;
        resolves.push(this.unitRef(fn));
        if (!("imported" in fn)) {
          let loads = fn.tokens.includes("$ocLazyLoad");
          const visit = (n: Node): void => {
            if (n.type === "ImportExpression") loads = true;
            children(n).forEach(visit);
          };
          visit(fn.node);
          lazy ||= loads;
        }
      }
    }
    const enter = resolveFunction(this.tree, this.property(node, "onEnter"), scope);
    const optionalParams: string[] = [];
    const params = this.resolveNode(this.property(node, "params"), scope);
    if (params?.node.type === "ObjectExpression") {
      for (const p of params.node.properties as Node[]) {
        const name = p.type === "Property" ? keyName(p) : undefined;
        const value = name ? unwrap(p.value as Node) : undefined;
        if (name && (value?.type !== "ObjectExpression" || this.property(value, "value") || this.property(value, "squash"))) optionalParams.push(name);
      }
    }
    const redirect = this.property(node, "redirectTo");
    const target = redirect ? this.resolveNode(redirect, scope) : undefined;
    const redirectValue = redirect && !isFunction(target?.node) && target?.node.type !== "ArrayExpression"
      ? this.evaluate(target?.node.type === "ObjectExpression" ? this.property(target.node, "state") : redirect, target?.node.type === "ObjectExpression" ? target.scope : scope)
      : undefined;
    return {
      views, resolves, lazy, optionalParams, ...(enter ? { onEnter: this.unitRef(enter) } : {}),
      ...(redirectValue && (fixed(redirectValue) !== undefined || refersToOthers(redirectValue)) ? { redirectTo: redirectValue, redirectKind } : {}),
      ...(redirect && !(redirectValue && (fixed(redirectValue) !== undefined || refersToOthers(redirectValue))) ? { dynamicRedirect: true } : {}),
    };
  }

  // ---------- views ----------

  private view(config: ScopedNode, at: Node): ViewFact {
    const { node, scope } = config;
    const fact: ViewFact = { loc: this.loc(at) };
    const valueOf = (n: Node): Sym => {
      const fn = resolveFunction(this.tree, n, scope);
      if (!fn || "imported" in fn || !isFunction(fn.node)) return this.evaluate(n, scope);
      const inner = this.tree.of.get(fn.node)!;
      const values = returnValues(fn.node);
      return values.length ? either(values.map((v) => this.evaluate(v, inner))) : runtime("value");
    };
    const url = this.property(node, "templateUrl");
    if (url) {
      fact.templateUrl = valueOf(url);
      fact.loc = this.loc(url);
    }
    const inline = this.property(node, "template");
    if (inline) {
      const value = valueOf(inline);
      const html = fixed(value);
      if (html !== undefined) fact.inline = this.html(html, this.loc(inline));
      else fact.template = value;
      fact.loc = this.loc(inline);
    }
    const controller = this.property(node, "controller");
    if (controller) {
      const fn = resolveFunction(this.tree, controller, scope);
      const name = fn ? undefined : fixed(this.evaluate(controller, scope));
      if (fn) fact.controller = this.unitRef(fn);
      else if (name) {
        const parsed = parseControllerName(name);
        fact.controller = { k: "name", name: parsed.name };
        if (parsed.as) fact.controllerAs = parsed.as;
      } else fact.dynamic = "controller";
      if (!url && !inline) fact.loc = this.loc(controller);
    }
    const as = fixed(this.property(node, "controllerAs") ? this.evaluate(this.property(node, "controllerAs"), scope) : undefined);
    if (as) fact.controllerAs = as;
    const component = this.property(node, "component");
    if (component) {
      const name = fixed(this.evaluate(component, scope));
      if (name) fact.component = name;
      else fact.dynamic = "component";
    }
    for (const key of ["templateProvider", "controllerProvider"]) if (this.property(node, key)) fact.dynamic = key;
    return fact;
  }

  private componentConfig(config: ScopedNode, at: Node): ComponentConfig {
    return { ...this.view(config, at), bindings: this.bindings(this.resolveNode(this.property(config.node, "bindings"), config.scope)) };
  }

  private directiveConfig(fn: ResolvedFunction, at: Node): ComponentConfig {
    const scope = isFunction(fn.node) ? this.tree.of.get(fn.node)! : fn.scope;
    for (const value of isFunction(fn.node) ? returnValues(fn.node) : []) {
      const object = this.resolveNode(value, scope);
      if (object?.node.type !== "ObjectExpression") continue;
      const isolated = this.bindings(this.resolveNode(this.property(object.node, "scope"), object.scope));
      const bound = this.bindings(this.resolveNode(this.property(object.node, "bindToController"), object.scope));
      const restrict = fixed(this.property(object.node, "restrict") ? this.evaluate(this.property(object.node, "restrict"), object.scope) : undefined);
      return { ...this.view(object, at), bindings: { ...isolated, ...bound }, ...(restrict ? { restrict } : {}) };
    }
    return { loc: this.loc(at), bindings: {} };
  }

  private bindings(object: ScopedNode | undefined): ComponentConfig["bindings"] {
    const out: ComponentConfig["bindings"] = {};
    if (object?.node.type !== "ObjectExpression") return out;
    for (const p of object.node.properties as Node[]) {
      const name = p.type === "Property" ? keyName(p) : undefined;
      const spec = name ? literalString(p.value as Node) : undefined;
      const match = spec ? /^\s*([&<=@])\*?\??\s*(\w*)/.exec(spec) : null;
      if (name && match) out[name] = { mode: match[1]!, attr: match[2] || name };
    }
    return out;
  }
}

/** Values a function can return, without entering the functions inside it. */
export function returnValues(fn: Node): Node[] {
  const body = fn.body as Node | undefined;
  if (!body) return [];
  if (body.type !== "BlockStatement") return [body];
  const out: Node[] = [];
  const visit = (node: Node): void => {
    if (isFunction(node) || isClass(node)) return;
    if (node.type === "ReturnStatement") {
      if (node.argument) out.push(node.argument as Node);
      return;
    }
    children(node).forEach(visit);
  };
  visit(body);
  return out;
}

/** A word may be one of several options; a value with a slash is a path written by the developer. */
const first = (name: string, sym: Sym): Sym | undefined => ((sym.k === "str" || sym.k === "first") && sym.v && !sym.v.includes("/") ? { k: "first", name, v: sym.v } : undefined);

function useful(sym: Sym): boolean {
  if (sym.k === "str" || sym.k === "first" || sym.k === "dep" || sym.k === "imp") return true;
  if (sym.k === "cat") return sym.parts.some(useful);
  if (sym.k === "alt") return sym.options.some(useful);
  return sym.k === "obj" && Object.values(sym.props).some(useful);
}

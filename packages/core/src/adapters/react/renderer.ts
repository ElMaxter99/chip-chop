import type { InventoryAction, LocatorHint, RouteParam } from "../../contracts/index.js";
import { children, isFunction, keyName, literalString, unwrap, type Node } from "../angularjs/parse.js";
import type { Sym } from "../angularjs/facts.js";
import { flatten, redacted } from "../angularjs/symbols.js";
import { joinPath, parseRouteUrl } from "../angularjs/urls.js";
import { fileName, topName, type EffectKnowledge, type EffectWalker } from "../spa/effects.js";
import type { At, InventoryBuilder } from "../spa/inventory.js";
import { locOf } from "../spa/modules.js";
import { alternatives, any, digest, NOTHING, optionsOf, record, str, type ClassValue, type FnValue, type Interpreter, type JsxValue, type ResultValue, type Value } from "../spa/values.js";
import { externalName, isRouter } from "./knowledge.js";

/** Where the renderer is: which component draws, below which address. */
export interface Place {
  owner?: string;
  /** Address of the route being drawn, for relative links and for `<Routes>` inside a page. */
  path: string;
  route?: string;
  /** Collects the components that a route puts on screen by itself. */
  top?: string[];
}

interface RouteNode { path?: Value; index: boolean; element?: Value; children: RouteNode[]; lazy: boolean; at: At; redirect?: Value }

type Drawable = FnValue | ClassValue;
/** `open`: something else gives it more properties (a store, a router). */
interface Component { value: Drawable; lazy: boolean; props: Map<string, () => Value>; open?: boolean }

const EVENTS: Record<string, InventoryAction["event"]> = {
  onClick: "click", onPress: "click", onMouseDown: "click", onPointerDown: "click", onSelect: "click", onDoubleClick: "custom", onSubmit: "submit", onChange: "change", onValueChange: "change", onCheckedChange: "change",
  onInput: "input", onKeyDown: "input", onKeyUp: "input", onKeyPress: "input", onDrop: "custom",
};
/** They keep what is typed, like `ng-model`: an action only when they do something more. */
const TYPING = new Set<InventoryAction["event"]>(["change", "input"]);
const INPUT_ROLES: Record<string, string> = { button: "button", submit: "button", reset: "button", checkbox: "checkbox", radio: "radio", text: "textbox", email: "textbox", tel: "textbox", url: "textbox", search: "searchbox", number: "spinbutton", range: "slider" };
/** Times that one component is drawn with different data. The rest would only repeat what is known. */
const MAX_VARIANTS = 40;
const MAX_RENDERS = 6_000;
/** Expressions that one component may cost, and all of them. */
const SHARE = 40_000;
const TOTAL = 2_000_000;
const LIFECYCLE = /^(componentDid\w+|componentWill\w+|UNSAFE_\w+|getSnapshotBeforeUpdate)$/;

export class ReactRenderer {
  readonly path: string[] = ["/"];
  readonly contexts = new Map<Node, Value>();
  routePrefix = "";
  /** A router of the app was read: its routes are in the inventory. */
  routed = false;
  exhausted = false;
  private basename = "";
  /** For each component and its data, the addresses where it was drawn; undefined when the address changes nothing. */
  private readonly drawn = new Map<Node, Map<string, Set<string> | undefined>>();
  /** Times that something depended on the address of the page. */
  pathUses = 0;
  private readonly drawing: Node[] = [];
  /** JSX that a parent gave to the component being drawn: the parent draws it. */
  private readonly handed: Set<Node>[] = [];
  /** Handlers that a parent already declared as an action of its own. */
  private readonly passed = new Set<Node>();
  /** JSX already drawn as the page of a route: `<PrivateRoute path="/x"><Page /></PrivateRoute>`. */
  private readonly placed = new Set<Node>();
  private readonly ids = new Map<Node, string>();
  private renders = 0;

  constructor(private readonly js: Interpreter, private readonly walker: EffectWalker, private readonly effects: EffectKnowledge, private readonly inventory: InventoryBuilder, private readonly routerMajor?: number) {}

  private at(node: Node, env: { module: JsxValue["env"]["module"] }): At {
    return { file: env.module.path, loc: locOf(env.module, node), loose: env.module.parsed.quality === "loose" };
  }

  // ---------- values ----------

  draw(value: Value, place: Place): void {
    switch (value.t) {
      case "alt": value.options.forEach((o) => this.draw(o, place)); return;
      case "arr": value.items.forEach((o) => this.draw(o, place)); return;
      case "jsx":
        if (place.top || (!this.handed.at(-1)?.has(value.node) && !this.placed.has(value.node))) this.element(value, place);
        return;
      // A render prop: `{(data) => <Row data={data} />}`.
      case "fn": this.draw(this.js.returned(value, [], undefined, false), place); return;
      case "res": {
        const name = externalName(value.callee);
        if (name && isRouter(name.pkg) && name.name === "useRoutes") this.routes(this.objectRoutes(value.args[0] ?? NOTHING, value), place);
        else if (name?.name === "createPortal") this.draw(value.args[0] ?? NOTHING, place);
        return;
      }
      default: return;
    }
  }

  private attributes(el: Node, env: JsxValue["env"]): { props: Map<string, () => Value>; nodes: Map<string, Node>; open: boolean } {
    const props = new Map<string, () => Value>();
    const nodes = new Map<string, Node>();
    let open = false;
    for (const a of (el.openingElement?.attributes ?? []) as Node[]) {
      if (a.type === "JSXSpreadAttribute") {
        for (const o of optionsOf(this.js.evaluate(a.argument as Node, env))) {
          if (o.t === "obj") { o.props.forEach((get, k) => props.set(k, get)); open ||= o.open; }
          else if (o.t !== "const") open = true;
        }
        continue;
      }
      const name = a.name.type === "JSXNamespacedName" ? `${a.name.namespace.name}:${a.name.name.name}` : (a.name.name as string);
      nodes.set(name, a);
      props.set(name, a.value ? () => this.js.evaluate(a.value as Node, env) : () => ({ t: "const", v: true }));
    }
    const kids = this.childValues(el, env);
    if (kids.length) props.set("children", () => (kids.length === 1 ? kids[0]!() : { t: "arr", items: kids.map((k) => k()), open: false }));
    return { props, nodes, open };
  }

  private childValues(el: Node, env: JsxValue["env"]): (() => Value)[] {
    return ((el.children ?? []) as Node[]).filter((c) => !(c.type === "JSXText" && !String(c.value).trim()) && !(c.type === "JSXExpressionContainer" && c.expression.type === "JSXEmptyExpression")).map((c) => () => this.js.evaluate(c, env));
  }

  // ---------- elements ----------

  private element(value: JsxValue, place: Place): void {
    const { node, env } = value;
    if (node.type === "JSXFragment") return this.kids(node, env, place);
    const nameNode = node.openingElement.name as Node;
    const { props, nodes, open } = this.attributes(node, env);
    const intrinsic = nameNode.type === "JSXIdentifier" && /^[a-z]/.test(nameNode.name as string) && !env.has(nameNode.name as string) ? (nameNode.name as string) : undefined;
    if (intrinsic) {
      this.events(intrinsic, value, props, nodes, place);
      this.inAttributes(props, nodes, place);
      return this.kids(node, env, place);
    }
    const label = env.module.text.slice(nameNode.start, nameNode.end);
    const seen = new Set<string>();
    for (const option of optionsOf(this.js.evaluate(nameNode, env))) {
      const component = routerPart(option);
      if (component.t === "ext" && seen.has(digest(component))) continue;
      seen.add(digest(component));
      const known = externalName(component);
      if (known && isRouter(known.pkg)) {
        this.router(known.name, value, props, nodes, place);
        continue;
      }
      const provider = component.t === "mem" && component.name === "Provider" ? component.base : component;
      if (provider.t === "res" && externalName(provider.callee)?.name === "createContext") {
        const given = props.get("value");
        if (given) this.contexts.set(provider.node, given());
        this.kids(node, env, place);
        continue;
      }
      const styled = styledTag(component);
      const found = styled ? undefined : this.componentOf(component);
      if (!found) {
        this.events(styled ?? label, value, props, nodes, place);
        this.inAttributes(props, nodes, place);
        this.kids(node, env, place);
        continue;
      }
      this.events(label, value, props, nodes, place, true);
      const id = this.component(found, props, open, { ...place, top: undefined });
      if (place.owner && id) this.inventory.relate("component-contains", place.owner, id, [this.inventory.evidenceFor(this.at(node.openingElement as Node, env), label)]);
      if (id) place.top?.push(id);
      // What it was given is drawn here, once it has set its contexts.
      this.inAttributes(props, nodes, place);
      this.kids(node, env, place);
    }
  }

  private kids(node: Node, env: JsxValue["env"], place: Place): void {
    for (const child of this.childValues(node, env)) this.draw(child(), place);
  }

  /** `<Card header={<Title />}>`: also on screen. */
  private inAttributes(props: Map<string, () => Value>, nodes: Map<string, Node>, place: Place): void {
    for (const name of nodes.keys()) {
      if (/^(on[A-Z]|className$|style$|key$|ref$|id$|type$|value$|name$)/.test(name)) continue;
      const v = props.get(name)?.();
      if (v?.t === "jsx" || v?.t === "arr" || v?.t === "alt") this.draw(v, { ...place, top: undefined });
    }
  }

  componentOf(value: Value, depth = 0): Component | undefined {
    if (depth > 8) return undefined;
    if (value.t === "fn" || value.t === "class") return { value, lazy: false, props: new Map() };
    if (value.t === "ns") return this.componentOf(this.js.member(value, "default"), depth + 1);
    if (value.t === "alt") {
      for (const o of value.options) { const found = this.componentOf(o, depth + 1); if (found) return found; }
      return undefined;
    }
    if (value.t !== "res") return undefined;
    const name = externalName(value.callee);
    if (name && /^(lazy|loadable|lazyWithPreload|lazyRetry)$|^default$/.test(name.name) && value.args[0]?.t === "fn" && (name.pkg === "react" || /loadable|lazy/.test(name.pkg))) {
      const module = this.loaded(value.args[0]);
      const found = module && this.componentOf(this.js.member(module, "default"), depth + 1);
      return found && { ...found, lazy: true };
    }
    // `connect(mapState, mapDispatch)(View)`, `withStyles(styles)(View)`, `styled(View)`, `observer(View)`.
    const inner = [...value.args, ...(value.callee.t === "res" ? value.callee.args.filter(() => styledRoot(value)) : [])].find((a) => a.t === "fn" || a.t === "class" || a.t === "res");
    const found = inner && this.componentOf(inner, depth + 1);
    if (!found) return undefined;
    const props = new Map(found.props);
    if (value.callee.t === "res" && externalName(value.callee.callee)?.name === "connect") {
      const map = value.callee.args[1];
      const actions = map?.t === "fn" ? this.js.returned(map, [any("dispatch"), any("props")]) : map;
      if (actions?.t === "obj") actions.props.forEach((get, k) => props.set(k, get));
    }
    // `connect(state => ...)(View)`, `withRouter(View)`: a property that nobody writes is not `undefined`.
    const wrapper = externalName(value.callee.t === "res" ? value.callee.callee : value.callee)?.name;
    return { ...found, props, open: found.open || !/^(memo|forwardRef|observer|lazy)$/.test(wrapper ?? "") };
  }

  /** Module that a lazy loader brings, also through helpers of the app that retry it. */
  private loaded(loader: FnValue): Value | undefined {
    const module = (fn: FnValue): Value | undefined => optionsOf(this.js.returned(fn, [])).find((o) => o.t === "ns" || (o.t === "obj" && o.props.has("default")));
    const own = module(loader);
    if (own) return own;
    const names = new Set<string>();
    const visit = (n: Node): void => { if (n.type === "Identifier") names.add(n.name as string); children(n).forEach(visit); };
    visit(loader.node);
    for (const name of names) {
      for (const v of optionsOf(loader.env.lookup(name) ?? NOTHING)) {
        const found = v.t === "fn" && v.node.body && v.node !== loader.node ? module(v) : undefined;
        if (found) return found;
      }
    }
    return undefined;
  }

  idOf(value: Drawable): string {
    const known = this.ids.get(value.node);
    if (known) return known;
    const { module } = value.env;
    const name = topName(module, value.node) ?? fileName(module.path);
    const id = this.inventory.component("component", module.path, name, this.at(value.node, value.env));
    this.ids.set(value.node, id);
    return id;
  }

  component(found: Component, given: Map<string, () => Value>, partial: boolean, place: Place): string | undefined {
    const { value } = found;
    const open = partial || !!found.open;
    const id = this.idOf(value);
    const props = new Map([...given, ...found.props]);
    const key = digest({ t: "obj", props, open }, 2);
    const seen = this.drawn.get(value.node) ?? new Map<string, Set<string> | undefined>();
    this.drawn.set(value.node, seen);
    const places = seen.get(key);
    if (seen.has(key) ? !places || places.has(place.path) || places.size >= MAX_VARIANTS : seen.size >= MAX_VARIANTS) return id;
    if (this.drawing.filter((n) => n === value.node).length > 0) return id;
    if (++this.renders > MAX_RENDERS || this.drawing.length > 40 || this.js.work > TOTAL) {
      this.exhausted = true;
      return id;
    }
    seen.set(key, (places ?? new Set<string>()).add(place.path));
    const before = this.pathUses;
    this.js.within(SHARE, () => this.inside(value, id, props, open, place));
    if (this.pathUses === before) seen.set(key, undefined);
    return id;
  }

  private inside(value: Drawable, id: string, props: Map<string, () => Value>, open: boolean, place: Place): void {
    this.drawing.push(value.node);
    this.handed.push(new Set([...props.values()].flatMap((get) => jsxIn(get()))));
    this.path.push(place.path);
    try {
      const inside: Place = { ...place, owner: id, top: undefined };
      const argument: Value = { t: "obj", props, open };
      if (value.t === "fn") {
        const env = this.js.callEnv(value, [argument]);
        if (value.node.body?.type === "BlockStatement") this.inventory.use(id, this.walker.body(value, env));
        else this.walker.reached.add(value.node);
        for (const r of returned(value.node)) this.draw(this.js.evaluate(r, env), inside);
      } else {
        const inst = this.js.instance(value, [argument]);
        inst.extra.set("props", () => argument);
        // Like `useState`: where it starts says nothing about what will be on screen.
        inst.extra.set("state", () => any("state"));
        for (const m of value.node.body.body as Node[]) {
          const name = keyName(m);
          if (name && LIFECYCLE.test(name)) this.inventory.use(id, this.walker.of(this.js.instanceMember(inst, name)));
        }
        const constructor = this.js.constructorEnv(inst);
        const body = (value.node.body.body as Node[]).find((m) => m.kind === "constructor")?.value as Node | undefined;
        if (constructor && body) this.inventory.use(id, this.walker.body({ t: "fn", node: body, env: constructor }, constructor));
        const render = this.js.instanceMember(inst, "render");
        if (render.t === "fn") this.draw(this.js.returned(render, []), inside);
      }
    } finally {
      this.path.pop();
      this.handed.pop();
      this.drawing.pop();
    }
  }

  // ---------- actions ----------

  private events(tag: string, value: JsxValue, props: Map<string, () => Value>, nodes: Map<string, Node>, place: Place, own = false): void {
    if (!place.owner) return;
    const { node, env } = value;
    const wanted = new Map([...props.keys()].flatMap((name): [string, InventoryAction["event"]][] => (EVENTS[name] ? [[name, EVENTS[name]!]] : tag === "form" && name === "action" ? [[name, "submit"]] : [])));
    for (const [name, event] of wanted) {
      const handler = props.get(name)!();
      const functions = optionsOf(handler).flatMap((h) => (h.t === "fn" ? [h] : this.effects.runs?.(h, []) ?? []));
      if (name === "action" && !functions.length) continue;
      if (own) functions.forEach((f) => this.passed.add(f.node));
      else if (functions.length && functions.every((f) => this.passed.has(f.node) && !nodes.get(name)?.value?.expression?.body)) continue;
      // An event that arrives in the properties and nobody uses here is not an action of this place.
      else if (!functions.length && !nodes.has(name)) continue;
      else if (!functions.length && place.owner && isProp(nodes.get(name))) continue;
      const effects = functions.flatMap((f) => this.walker.of(f, [any("event")]));
      if (TYPING.has(event) && !effects.length) continue;
      const source = nodes.get(name)?.value as Node | undefined;
      const expression = source?.type === "JSXExpressionContainer" ? (source.expression as Node) : source;
      if (effects.some((e) => e.kind === "nav" && this.relative(e.target))) this.pathUses++;
      this.inventory.action({
        owner: place.owner, event, handler: expression ? env.module.text.slice(expression.start, expression.end) : name, locator: this.locator(tag, value, props, event), at: this.at(nodes.get(name) ?? (node.openingElement as Node), env), effects, base: place.path,
      });
    }
    if (tag === "a" && props.has("href")) this.link(value, props, nodes, "href", place);
  }

  private link(value: JsxValue, props: Map<string, () => Value>, nodes: Map<string, Node>, name: string, place: Place): void {
    if (!place.owner) return;
    const { node, env } = value;
    let target = props.get(name)?.() ?? NOTHING;
    if (target.t === "obj") target = target.props.get("pathname")?.() ?? any("url");
    const fixed = this.js.fixed(target);
    if (target.t === "const" || fixed === "" || (fixed !== undefined && /^(#(?!!?\/)|javascript:|mailto:|tel:|[a-z][a-z0-9+.-]*:\/\/|\/\/)/i.test(fixed))) return;
    if (name === "href" && fixed === undefined && target.t !== "sym") return;
    if (this.relative(this.js.sym(target))) this.pathUses++;
    const at = this.at(nodes.get(name) ?? (node.openingElement as Node), env);
    const source = nodes.get(name)?.value as Node | undefined;
    const locator = this.locator("a", value, props, "navigate");
    if (fixed?.startsWith("/") && redacted(fixed) === fixed) locator.selector = `a[href="${this.routePrefix}${this.basename}${fixed.replace(/["\\]/g, "\\$&")}"]`;
    this.inventory.action({
      owner: place.owner, event: "navigate", handler: source ? env.module.text.slice(source.start, source.end).replace(/^\{\s*|\s*\}$/g, "") : name, locator, at, base: place.path,
      effects: [{ kind: "nav", target: fixed !== undefined && this.basename && name !== "href" && fixed.startsWith("/") ? { k: "str", v: joinPath(this.basename, fixed) } : this.js.sym(target), at: { module: env.module, loc: at.loc } }],
    });
  }

  private locator(tag: string, value: JsxValue, props: Map<string, () => Value>, event: InventoryAction["event"]): LocatorHint {
    const text = (name: string): string | undefined => {
      const v = props.get(name)?.();
      const fixed = v && this.js.fixed(v);
      return fixed?.trim() || undefined;
    };
    const testId = text("data-testid");
    const id = text("id");
    const field = text("name");
    const type = (text("type") ?? "text").toLowerCase();
    const role = text("role") ?? (tag === "input" ? INPUT_ROLES[type] : tag === "textarea" ? "textbox" : tag === "select" ? "combobox" : /^(a|Nav-?Link|Link)$|Link$/.test(tag) ? "link" : /button$/i.test(tag) || tag === "summary" ? "button" : undefined);
    const name = text("aria-label") ?? (role && !/^(input|select|textarea)$/.test(tag) ? this.label(value) : undefined);
    let selector = id && !/["\\\s]|\d{2,}/.test(id) ? `#${id.replace(/[^\w-]/g, "\\$&")}` : field && /^(input|select|textarea|button|form)$/.test(tag) ? `${tag}[name="${field.replace(/["\\]/g, "\\$&")}"]${type === "radio" && text("value") ? `[value="${text("value")!.replace(/["\\]/g, "\\$&")}"]` : ""}` : undefined;
    if (event === "submit" && !selector && !testId) selector = this.formSelector(value);
    return { ...(testId ? { testId } : {}), ...(role && name ? { role, name } : {}), ...(selector ? { selector } : {}) };
  }

  /** A form without a name of its own is the one that holds a field known by the code. */
  private formSelector(value: JsxValue): string | undefined {
    let found: string | undefined;
    const visit = (n: Node): void => {
      if (found) return;
      if (n.type === "JSXElement") {
        const attr = (name: string): string | undefined => {
          const a = (n.openingElement.attributes as Node[]).find((x) => x.type === "JSXAttribute" && x.name.name === name);
          return a ? literalString(a.value?.type === "JSXExpressionContainer" ? (a.value.expression as Node) : (a.value as Node)) : undefined;
        };
        const [testId, id, name] = [attr("data-testid"), attr("id"), attr("name")];
        const own = testId ? `[data-testid="${testId}"]` : id && !/\s|\d{2,}/.test(id) ? `#${id}` : name ? `[name="${name}"]` : undefined;
        if (own && !/["\\]/.test(own.replace(/^\[[\w-]+="|"\]$/g, ""))) { found = `form:has(${own})`; return; }
      }
      children(n).forEach(visit);
    };
    for (const c of value.node.children as Node[]) visit(c);
    return found;
  }

  /** Text of the element when all of it is written in the code. */
  private label(value: JsxValue): string | undefined {
    let dynamic = false;
    const read = (n: Node): string => {
      if (n.type === "JSXText") return String(n.value);
      if (n.type === "JSXExpressionContainer") {
        if (n.expression.type === "JSXEmptyExpression") return "";
        const fixed = this.js.fixed(this.js.evaluate(n.expression as Node, value.env));
        if (fixed === undefined) dynamic = true;
        return fixed ?? "";
      }
      if (n.type === "JSXElement" || n.type === "JSXFragment") {
        const tag = n.openingElement?.name?.name as string | undefined;
        // Another component decides its own text; an icon has none, but that is not known here.
        if (tag && !/^[a-z]/.test(tag)) dynamic = true;
        return (n.children as Node[]).map(read).join("");
      }
      dynamic = true;
      return "";
    };
    const text = ((value.node.children ?? []) as Node[]).map(read).join("").replace(/\s+/g, " ").trim();
    return dynamic || !text || text.length > 80 ? undefined : text;
  }

  // ---------- routes ----------

  private router(name: string, value: JsxValue, props: Map<string, () => Value>, nodes: Map<string, Node>, place: Place): void {
    const { node, env } = value;
    switch (name) {
      case "BrowserRouter": case "Router": case "HashRouter": case "MemoryRouter": case "unstable_HistoryRouter": {
        if (name === "HashRouter") this.routePrefix = "#";
        const history = props.get("history")?.();
        if (history?.t === "res" && externalName(history.callee)?.name === "createHashHistory") this.routePrefix = "#";
        if (name === "Router" && this.tableRouter(value, props, history, place)) return;
        this.base(props.get("basename")?.() ?? (history?.t === "res" ? history.args[0] && this.js.member(history.args[0], "basename") : undefined), this.at(node.openingElement as Node, env));
        return this.kids(node, env, place);
      }
      case "RouterProvider": {
        for (const router of optionsOf(props.get("router")?.() ?? NOTHING)) {
          const kind = router.t === "res" ? externalName(router.callee)?.name : undefined;
          if (router.t !== "res" || !kind || !/^create\w*Router$/.test(kind)) {
            this.lost("The router is built at runtime", this.at(node.openingElement as Node, env));
            continue;
          }
          if (kind === "createHashRouter") this.routePrefix = "#";
          const options = router.args[1];
          if (options?.t === "obj") this.base(options.props.get("basename")?.(), this.at(router.node, router.env));
          this.routes(this.objectRoutes(router.args[0] ?? NOTHING, router), place);
        }
        return;
      }
      case "Routes":
        return this.routes(this.childValues(node, env).flatMap((c) => this.jsxRoutes(c())), place);
      case "Switch":
        this.routed = true;
        return this.kids(node, env, place);
      case "Route":
        return this.legacyRoute(value, props, place);
      case "Redirect": {
        const from = props.get("from")?.();
        const to = props.get("to")?.();
        const source = from && this.js.fixed(from);
        const target = to && this.js.fixed(to.t === "obj" ? to.props.get("pathname")?.() : to);
        if (source !== undefined && target !== undefined) this.inventory.route({ ...parse(joinPath(this.basename, source)), at: this.at(node.openingElement as Node, env), redirectTo: joinPath(this.basename, target) });
        else if (!from && target !== undefined && !place.top) this.inventory.diagnose("info", "default-route", `Redirects to ${target}`, this.at(node.openingElement as Node, env));
        return;
      }
      case "Link": case "NavLink":
        this.link(value, props, nodes, "to", place);
        this.inAttributes(props, nodes, place);
        return this.kids(node, env, place);
      case "Navigate": case "Outlet":
        return;
      case "Form":
        this.events("form", value, props, nodes, place);
        return this.kids(node, env, place);
      default:
        this.inAttributes(props, nodes, place);
        return this.kids(node, env, place);
    }
  }

  /** React Router 1 to 3: `<Router history={browserHistory} routes={routes} />`, or the routes inside, each one below its parent. */
  private tableRouter(value: JsxValue, props: Map<string, () => Value>, history: Value | undefined, place: Place): boolean {
    if (this.routerMajor === undefined || this.routerMajor > 3) return false;
    const { node, env } = value;
    // `syncHistoryWithStore(browserHistory, store)`, `useRouterHistory(createHashHistory)({ basename })`
    const parts = (v: Value | undefined, depth = 4): Value[] => (!v || !depth ? [] : v.t === "res" ? [v, ...parts(v.callee, depth - 1), ...v.args.flatMap((a) => parts(a, depth - 1))] : [v]);
    const all = parts(history);
    if (all.some((v) => /^(hashHistory|createHashHistory)$/.test(externalName(v)?.name ?? "")) || (!history && this.routerMajor < 3)) this.routePrefix = "#";
    const options = all.find((v) => v.t === "obj" && v.props.has("basename"));
    const at = this.at(node.openingElement as Node, env);
    this.base(options && this.js.member(options, "basename"), at);
    const given = props.get("routes")?.() ?? props.get("children")?.() ?? NOTHING;
    this.routes(this.table(given, at), place);
    return true;
  }

  /** Routes written as elements, or as `{ path, component, indexRoute, childRoutes }`. */
  private table(value: Value, at: At): RouteNode[] {
    if (value.t === "alt") return value.options.flatMap((o) => this.table(o, at));
    if (value.t === "arr") return value.items.flatMap((i) => this.table(i, at));
    if (value.t === "const") return [];
    if (value.t === "fn") return this.table(this.js.returned(value, []), at);
    if (value.t === "obj") {
      const get = (key: string): Value | undefined => value.props.get(key)?.();
      const index = get("indexRoute");
      const children = [...(index?.t === "obj" ? [this.tableRoute((k) => index.props.get(k)?.(), true, [], at)] : []), ...this.table(get("childRoutes") ?? NOTHING, at)].flat();
      return this.tableRoute(get, false, children, at);
    }
    if (value.t !== "jsx") {
      this.lost("Part of the list of routes is built at runtime", at);
      return [];
    }
    const { node, env } = value;
    if (node.type === "JSXFragment") return this.childValues(node, env).flatMap((c) => this.table(c(), at));
    const { props } = this.attributes(node, env);
    const get = (key: string): Value | undefined => props.get(key)?.();
    const here = this.at(node.openingElement as Node, env);
    const name = externalName(routerPart(optionsOf(this.js.evaluate(node.openingElement.name as Node, env))[0]!))?.name;
    const children = this.childValues(node, env).flatMap((c) => this.table(c(), here));
    const to = (v: Value | undefined): { redirect: Value } => ({ redirect: v ?? any("url") });
    if (name === "Redirect" || name === "IndexRedirect") {
      const from = get("from") ?? get("path");
      return [{ ...(from ? { path: from } : {}), index: name === "IndexRedirect", children: [], lazy: false, at: here, ...to(get("to")) }];
    }
    if (name === "NotFoundRoute") return [];
    return this.tableRoute(get, name === "IndexRoute" || name === "DefaultRoute", children, here);
  }

  private tableRoute(get: (key: string) => Value | undefined, index: boolean, children: RouteNode[], at: At): RouteNode[] {
    let element = get("component") ?? get("handler");
    let lazy = false;
    const loader = get("getComponent");
    if (!element && loader?.t === "fn") {
      lazy = true;
      element = this.handedOver(loader);
      if (!element) this.lost("The page that a lazy route loads could not be read", at, "lazy-route-not-found");
    }
    // `components={{ main: Page, side: Menu }}`
    const named = get("components");
    if (!element && named?.t === "obj") element = { t: "arr", items: [...named.props.values()].map((v) => v()), open: false };
    const path = get("path");
    const own: RouteNode = { ...(path ? { path } : {}), index, ...(element ? { element } : {}), children, lazy, at };
    // A route with children and a page of its own is also an address: `/users` with `/users/:id` inside.
    if (children.length && path && !children.some((c) => c.index)) children.push({ index: true, children: [], lazy, at });
    const text = path && this.js.fixed(path);
    // `/users(/:id)`: the address with and without that part.
    const variants = text === undefined ? [] : withOptional(text);
    return variants.length > 1 ? variants.map((v) => ({ ...own, path: str(v) })) : [own];
  }

  /** `getComponent={(location, done) => import("./Page").then((m) => done(null, m.default))}`, and with `require.ensure`. */
  private handedOver(loader: FnValue): Value | undefined {
    let found: Value | undefined;
    const visit = (n: Node, env: JsxValue["env"]): void => {
      if (found) return;
      const isModule = n.type === "ImportExpression" || (n.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === "require");
      if (isModule) {
        // `require.ensure([], (require) => require("./Page"))`: that parameter is the same function.
        const module = this.js.evaluate(n, n.type === "ImportExpression" ? env : this.js.envOf(env.module));
        const page = module.t === "ns" || module.t === "obj" ? this.js.member(module, "default") : module;
        if (this.componentOf(page)) found = page;
        return;
      }
      children(n).forEach((c) => visit(c, isFunction(n) ? this.js.callEnv({ t: "fn", node: n, env }, []) : env));
    };
    visit(loader.node, loader.env);
    return found;
  }

  private base(value: Value | undefined, at: At): void {
    if (!value || value.t === "const") return;
    const fixed = this.js.fixed(value);
    if (fixed === undefined) this.inventory.raise("unsupported-pattern", "dynamic-basename", "The base address of the router is decided at runtime: the routes are listed without it", at, "info");
    else if (fixed.replace(/\/$/, "")) {
      this.basename = joinPath("/", fixed);
      this.path[0] = this.basename;
    }
  }

  private lost(summary: string, at: At, code = "dynamic-route-path"): void {
    this.inventory.raise("dynamic-route", code, summary, at);
  }

  /** `<Route>` elements inside `<Routes>`, through fragments, lists and conditions. */
  private jsxRoutes(value: Value): RouteNode[] {
    if (value.t === "alt") return value.options.flatMap((o) => this.jsxRoutes(o));
    if (value.t === "arr") {
      return value.items.flatMap((i) => this.jsxRoutes(i));
    }
    if (value.t !== "jsx") return [];
    const { node, env } = value;
    if (node.type === "JSXFragment") return this.childValues(node, env).flatMap((c) => this.jsxRoutes(c()));
    const name = externalName(routerPart(optionsOf(this.js.evaluate(node.openingElement.name as Node, env))[0]!));
    const at = this.at(node.openingElement as Node, env);
    if (!name || !isRouter(name.pkg) || name.name !== "Route") {
      // `<AuthRoute path="/settings" element={...} />`: a component of the app that behaves like a route.
      const { props } = this.attributes(node, env);
      if (props.has("path") || props.has("index")) return [{ ...(props.has("path") ? { path: props.get("path")!() } : {}), index: props.has("index"), element: value, children: [], lazy: false, at }];
      this.lost("Something that is not a <Route> decides part of the routes", at, "unsupported-route-element");
      return [];
    }
    const { props } = this.attributes(node, env);
    const get = (key: string): Value | undefined => { const v = props.get(key)?.(); return v?.t === "const" && v.v === undefined ? undefined : v; };
    const children = this.childValues(node, env).flatMap((c) => this.jsxRoutes(c()));
    return [this.routeNode(get, children, at)];
  }

  private objectRoutes(value: Value, from: ResultValue): RouteNode[] {
    if (value.t === "alt") return value.options.flatMap((o) => this.objectRoutes(o, from));
    if (value.t === "jsx") return this.jsxRoutes(value);
    const at = this.at(from.node, from.env);
    if (value.t !== "arr") {
      this.lost("The list of routes is built at runtime", at);
      return [];
    }
    if (value.open) this.lost("Part of the list of routes is built at runtime", at);
    return value.items.flatMap((item) => optionsOf(item)).flatMap((item) => {
      if (item.t === "jsx") return this.jsxRoutes(item);
      if (item.t !== "obj") {
        if (item.t !== "const") this.lost("A route of the list is built at runtime", at);
        return [];
      }
      const get = (key: string): Value | undefined => { const v = item.props.get(key)?.(); return v?.t === "const" && v.v === undefined ? undefined : v; };
      const children = get("children");
      return [this.routeNode(get, children ? this.objectRoutes(children, from) : [], at)];
    });
  }

  private routeNode(get: (key: string) => Value | undefined, children: RouteNode[], at: At): RouteNode {
    const index = get("index");
    let element = get("element");
    let lazy = false;
    const loader = get("lazy");
    if (loader?.t === "fn") {
      lazy = true;
      const loaded = this.js.returned(loader, []);
      for (const o of optionsOf(loaded)) {
        if (o.t !== "ns" && o.t !== "obj") continue;
        for (const key of ["Component", "element", "default"]) {
          const v = this.js.member(o, key);
          if (v.t !== "any" && v.t !== "const") { element ??= v; break; }
        }
      }
      if (!element) this.lost("The page that a lazy route loads could not be read", at, "lazy-route-not-found");
    }
    element ??= get("Component") ?? get("component");
    // `element={<Navigate to="/login" />}`
    let redirect: Value | undefined;
    if (element?.t === "jsx" && element.node.type === "JSXElement") {
      const name = externalName(this.js.evaluate(element.node.openingElement.name as Node, element.env));
      if (name && isRouter(name.pkg) && name.name === "Navigate") redirect = this.attributes(element.node, element.env).props.get("to")?.() ?? any("url");
    }
    const path = get("path");
    const place = element?.t === "jsx" ? this.at((element.node.openingElement ?? element.node) as Node, element.env) : at;
    return { ...(path ? { path } : {}), index: !!index && !(index.t === "const" && !index.v), ...(element ? { element } : {}), children, lazy, at: at.loc.line === at.loc.endLine ? at : place, ...(redirect ? { redirect } : {}) };
  }

  private relative(target: Sym): boolean {
    return flatten(target).some(([first]) => first && "text" in first && !/^(\/|[a-z][a-z0-9+.-]*:)/i.test(first.text));
  }

  private routes(nodes: RouteNode[], place: Place): void {
    this.routed = true;
    this.pathUses++;
    this.emit(nodes, place.path === "/" && this.basename ? this.basename : place.path, place.route, [], place);
  }

  private emit(nodes: RouteNode[], base: string, parent: string | undefined, layouts: string[], place: Place): void {
    for (const node of nodes) {
      const raw = node.path ? this.js.fixed(node.path) : undefined;
      if (node.path && raw === undefined) {
        this.lost("The path of a route is built at runtime", node.at);
        continue;
      }
      const splat = raw !== undefined && /(^|\/)\*$/.test(raw);
      const text = raw?.replace(/\/?\*$/, "");
      const full = text === undefined || text === "" ? base : text.startsWith("/") && (text === base || text.startsWith(`${base === "/" ? "" : base}/`)) ? text : joinPath(base, text);
      const url = parse(full);
      const own = this.screen(node.element, { ...place, path: full, ...(parent ? { route: parent } : {}) });
      if (own.lazy) node.lazy = true;
      const components = [...layouts, ...own.ids];
      if (node.children.length) {
        let id = parent;
        if (text) id = this.inventory.route({ ...url, at: node.at, abstract: true, componentIds: components, ...(parent ? { parent } : {}), ...(node.lazy ? { lazy: true } : {}) });
        this.emit(node.children, full, id, components, place);
        continue;
      }
      // Any other address: a page without a route of its own.
      if (splat && !text) {
        if (node.redirect) this.inventory.diagnose("info", "default-route", `Any other URL goes to ${this.js.fixed(node.redirect) ?? "an address decided at runtime"}`, node.at);
        // `/users/*` whose own page has more routes inside is not a "not found".
        continue;
      }
      if (raw === undefined && !node.index) continue;
      if (node.redirect) {
        const to = this.js.fixed(node.redirect);
        if (to === undefined) this.inventory.raise("dynamic-route", "dynamic-redirect", `Route ${url.path} decides its redirection at runtime`, node.at, "info");
        else this.inventory.route({ ...url, at: node.at, redirectTo: to.startsWith("/") ? joinPath(this.basename, to) : joinPath(base, to.replace(/^(\.\.?\/)+/, "")), ...(parent ? { parent } : {}) });
        continue;
      }
      this.inventory.route({ ...url, at: node.at, componentIds: components, ...(parent ? { parent } : {}), ...(node.lazy ? { lazy: true } : {}) });
    }
  }

  /** Draws the page of a route and says which components it puts on screen. */
  private screen(element: Value | undefined, place: Place): { ids: string[]; lazy: boolean } {
    if (!element) return { ids: [], lazy: false };
    const top: string[] = [];
    let lazy = false;
    const inside: Place = { ...place, top };
    delete inside.owner;
    for (const o of optionsOf(element)) {
      if (o.t === "jsx") {
        this.placed.add(o.node);
        const component = o.node.type === "JSXElement" ? this.componentOf(this.js.evaluate(o.node.openingElement.name as Node, o.env)) : undefined;
        lazy ||= !!component?.lazy;
        this.draw(o, inside);
        continue;
      }
      const component = this.componentOf(o);
      if (!component) { this.draw(o, inside); continue; }
      lazy ||= component.lazy;
      const id = this.component(component, routeProps(place.path), true, { ...inside, top: undefined });
      if (id) top.push(id);
    }
    return { ids: [...new Set(top)], lazy };
  }

  /** `<Route>` of React Router 5, wherever it is: its path is always complete. */
  private legacyRoute(value: JsxValue, props: Map<string, () => Value>, place: Place): void {
    this.routed = true;
    this.pathUses++;
    const { node, env } = value;
    const at = this.at(node.openingElement as Node, env);
    const given = props.get("path")?.();
    // `component` is drawn by the router; `render` and `children` may be functions that say what to draw.
    const view = (["component", "render", "element", "children"] as const).flatMap((k) => {
      const v = props.get(k)?.();
      if (!v || v.t === "const") return [];
      return [k === "component" ? v : alternatives(optionsOf(v).map((o) => (o.t === "fn" ? this.js.returned(o, [], undefined, false) : o)))];
    })[0];
    if (!given || (given.t === "const" && given.v === undefined)) {
      place.top?.push(...this.screen(view, place).ids);
      return;
    }
    const paths = (given.t === "arr" ? given.items : optionsOf(given)).flatMap((option) => {
      const raw = this.js.fixed(option);
      if (raw !== undefined) return spelled(raw);
      this.lost("The path of a route is built at runtime", at);
      return [];
    });
    for (const raw of paths) {
      if (raw === "*") { this.screen(view, place); continue; }
      const url = parse(joinPath(this.basename, raw.replace(/\/?\*$/, "")));
      const parent = place.route && url.path.startsWith(place.path === "/" ? "/" : `${place.path}/`) ? place.route : undefined;
      const id = this.inventory.route({ ...url, at, ...(parent ? { parent } : {}) });
      const { ids, lazy } = this.screen(view, { ...place, path: url.path, route: id });
      this.inventory.route({ ...url, at, componentIds: ids, ...(parent ? { parent } : {}), ...(lazy ? { lazy: true } : {}) });
    }
  }
}

/** `/users(/:id)` → `/users`, `/users/:id`: optional parts of React Router 1 to 3. */
function withOptional(path: string): string[] {
  const [group, inner] = /\(([^()]*)\)/.exec(path) ?? [];
  if (group === undefined || path.includes(":") && /:\w+\(/.test(path)) return [path];
  return [...new Set([path.replace(group, ""), path.replace(group, inner!)].flatMap(withOptional))];
}

const routeProps = (path: string): Map<string, () => Value> => new Map([["match", () => record({ path: str(path), url: str(path) }, true)]]);

/** `/(public|private)?` are the addresses `/`, `/public` and `/private`. */
function spelled(path: string): string[] {
  const [group, words, optional] = /(?<![\w:)])\(([\w-]+(?:\|[\w-]+)*)\)(\?)?/.exec(path) ?? [];
  if (!group || !words) return [path];
  return [...words.split("|"), ...(optional ? [""] : [])].flatMap((w) => spelled(path.replace(group, w)));
}

/** Path of React Router as the shared reader understands it: `:id(\d+)` → `{id:\d+}`. */
function parse(path: string): { path: string; params: RouteParam[] } {
  let out = "";
  for (let i = 0; i < path.length; ) {
    const m = /^:(\w+)\(/.exec(path.slice(i));
    if (!m) { out += path[i++]; continue; }
    let depth = 0;
    let end = i + m[0].length - 1;
    for (; end < path.length; end++) {
      if (path[end] === "\\") end++;
      else if (path[end] === "(") depth++;
      else if (path[end] === ")" && --depth === 0) break;
    }
    out += `{${m[1]}:${path.slice(i + m[0].length, end)}}`;
    i = end + 1;
    if (path[i] === "?") i++;
  }
  const { path: clean, params } = parseRouteUrl(out);
  return { path: clean, params };
}

function returned(fn: Node): Node[] {
  if (fn.body?.type !== "BlockStatement") return fn.body ? [fn.body as Node] : [];
  const out: Node[] = [];
  const visit = (node: Node): void => {
    if (isFunction(node) || /^Class/.test(node.type)) return;
    if (node.type === "ReturnStatement") { if (node.argument) out.push(node.argument as Node); return; }
    children(node).forEach(visit);
  };
  visit(fn.body as Node);
  return out;
}

function jsxIn(value: Value, depth = 3): Node[] {
  if (value.t === "jsx") return [value.node];
  if (!depth) return [];
  if (value.t === "arr") return value.items.flatMap((i) => jsxIn(i, depth - 1));
  if (value.t === "alt") return value.options.flatMap((i) => jsxIn(i, depth - 1));
  return [];
}

/** `onClick={props.onClick}`, `onClick={onClick}` of a component drawn without it. */
const isProp = (attribute: Node | undefined): boolean => {
  const e = unwrap(attribute?.value?.expression as Node | undefined);
  const name = e?.type === "Identifier" ? (e.name as string) : e?.type === "MemberExpression" ? keyName(e) : undefined;
  return !!name && name === attribute?.name?.name;
};

/** `withSentryRouting(Route)` is still a `Route`. */
function routerPart(value: Value): Value {
  if (value.t !== "res" || value.callee.t !== "ext") return value;
  return value.args.find((a) => a.t === "ext" && isRouter(a.pkg)) ?? value;
}

const styledRoot = (value: ResultValue): boolean => {
  const name = value.callee.t === "res" ? externalName(value.callee.callee) : undefined;
  return !!name && /styled|emotion|linaria/.test(name.pkg);
};

/** ``styled.button`...` `` draws a button. */
function styledTag(value: Value): string | undefined {
  let at: Value | undefined = value;
  while (at?.t === "res" || at?.t === "mem") at = at.t === "res" ? at.callee : at.base;
  return at?.t === "ext" && /styled|emotion|linaria/.test(at.pkg) && at.path.length > 1 ? at.path[1] : undefined;
}

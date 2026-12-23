import type { InventoryAction, LocatorHint } from "../../contracts/index.js";
import type { Loc } from "../angularjs/facts.js";
import { children, isFunction, keyName, unwrap, type Node } from "../angularjs/parse.js";
import { flatten, redacted } from "../angularjs/symbols.js";
import { joinPath, parseRouteUrl } from "../angularjs/urls.js";
import type { EffectWalker } from "../spa/effects.js";
import type { At, InventoryBuilder } from "../spa/inventory.js";
import { join, locOf, type ModuleGraph, type ParsedModule } from "../spa/modules.js";
import { any, Env, optionsOf, type ClassValue, type FnValue, type InstanceValue, type Interpreter, type Value } from "../spa/values.js";
import { decorated, isExt, linkOf, madeBy, ROUTER, type AngularContext, type Injector } from "./knowledge.js";
import { expressionOf, parseBinding, parseTemplate, splitTop, type Attribute, type TemplateNode } from "./template.js";

type Element = TemplateNode & { t: "element" };

interface Component {
  cls: ClassValue;
  id: string;
  inst: InstanceValue;
  selectors: Selector[];
  template: TemplateNode[];
  /** File of the template: its own one, or the one of the class. */
  file: string;
}
interface Selector { tag?: string; attrs: { name: string; value?: string }[] }

const EVENTS: Record<string, InventoryAction["event"]> = {
  click: "click", dblclick: "custom", mousedown: "click", pointerdown: "click", tap: "click", onClick: "click", press: "click", submit: "submit", ngSubmit: "submit", change: "change", ngModelChange: "change",
  selectionChange: "change", onChange: "change", input: "input", keyup: "input", keydown: "input", keypress: "input", drop: "custom",
};
const TYPING = new Set<InventoryAction["event"]>(["change", "input"]);
const INPUT_ROLES: Record<string, string> = { button: "button", submit: "button", reset: "button", checkbox: "checkbox", radio: "radio", text: "textbox", email: "textbox", tel: "textbox", url: "textbox", search: "searchbox", number: "spinbutton", range: "slider" };
const LIFECYCLE = /^ng(OnInit|OnChanges|DoCheck|AfterViewInit|AfterContentInit|AfterViewChecked|AfterContentChecked|OnDestroy)$/;
const MAX_ITEMS = 12;

/** Names of a template: the ones it creates and the members of its component. */
class Scope extends Env {
  constructor(private readonly js: Interpreter, private readonly inst: InstanceValue, private readonly locals = new Map<string, Value>(), written: ParsedModule = inst.env.module) {
    super(written, inst.env);
  }
  override has(name: string): boolean { return this.locals.has(name) || this.member(name) !== undefined; }
  override lookup(name: string): Value | undefined { return this.locals.get(name) ?? this.member(name); }
  with(name: string, value: Value): Scope { return new Scope(this.js, this.inst, new Map(this.locals).set(name, value)); }
  /** The same names, for code that is written at a point of the template. */
  within(module: ParsedModule): Scope { return new Scope(this.js, this.inst, this.locals, module); }
  private member(name: string): Value | undefined {
    const value = this.js.instanceMember(this.inst, name);
    return value.t === "any" && value.from === this.inst ? undefined : value;
  }
}

export class AngularRenderer {
  routePrefix = "";
  exhausted = false;
  private readonly components = new Map<Node, Component>();
  private readonly byTag = new Map<string, Component[]>();
  private readonly anyTag: Component[] = [];
  private readonly drawn = new Map<Node, Set<string> | undefined>();
  private readonly drawing: Node[] = [];
  private pathUses = 0;

  constructor(private readonly js: Interpreter, private readonly walker: EffectWalker, private readonly injector: Injector, private readonly context: AngularContext, private readonly inventory: InventoryBuilder,
    private readonly graph: ModuleGraph, private readonly readTemplate: (path: string) => string | undefined) {}

  private at(node: Node, env: Env): At {
    return { file: env.module.path, loc: locOf(env.module, node), loose: env.module.parsed.quality === "loose" };
  }

  // ---------- components ----------

  /** Every `@Component` of the files that were read, with its template. */
  collect(classes: ClassValue[]): void {
    for (const cls of classes) {
      const meta = decorated(this.js, cls, "Component");
      if (!meta) continue;
      const { module } = cls.env;
      const get = (name: string): Value | undefined => (meta.t === "obj" ? meta.props.get(name)?.() : undefined);
      const name = (cls.node.id?.name as string | undefined) ?? module.path.split("/").pop()!.replace(/\.\w+$/, "");
      const url = this.js.fixed(get("templateUrl"));
      const inline = get("template");
      const file = url === undefined ? undefined : url.startsWith("/") ? join("", url.slice(1)) : join(module.path.split("/").slice(0, -1).join("/"), url);
      const text = file ? this.readTemplate(file) : undefined;
      const where = this.at(cls.node, cls.env);
      const id = this.inventory.component("component", module.path, name, { ...where, loc: locOf(module, (cls.node.id as Node | undefined) ?? cls.node) });
      if (url !== undefined && text === undefined) this.inventory.raise("unresolved-template", "template-not-found", `The template ${url} of ${name} is not in the repository`, where);
      const written = inline && this.inlineText(cls);
      if (inline && !written) this.inventory.raise("unresolved-template", "dynamic-template", `The template of ${name} is built by code`, where);
      const component: Component = {
        cls, id, inst: this.injector.instance(cls), file: file && text !== undefined ? file : module.path,
        selectors: (this.js.fixed(get("selector")) ?? "").split(",").flatMap((s) => selectorOf(s.trim()) ?? []),
        template: text !== undefined ? parseTemplate(text) : written ? parseTemplate(written.text, written.loc) : [],
      };
      this.components.set(cls.node, component);
      for (const s of component.selectors) if (s.tag) this.byTag.set(s.tag, [...(this.byTag.get(s.tag) ?? []), component]); else if (s.attrs.length) this.anyTag.push(component);
      for (const key of ["providers", "viewProviders"]) this.provide(get(key));
    }
  }

  private inlineText(cls: ClassValue): { text: string; loc: Loc } | undefined {
    for (const d of cls.node.decorators as Node[]) {
      const property = ((unwrap(d.expression as Node)?.arguments as Node[] | undefined)?.[0]?.properties as Node[] | undefined)?.find((p) => keyName(p) === "template");
      if (!property) continue;
      const node = unwrap(property.value as Node)!;
      const text = node.type === "TemplateLiteral" && !(node.expressions as Node[]).length ? ((node.quasis as Node[])[0]!.value.cooked as string) : this.js.fixed(this.js.evaluate(node, cls.env));
      return text === undefined ? undefined : { text, loc: locOf(cls.env.module, node) };
    }
    return undefined;
  }

  /** Collects who listens to the outputs of each component: `(confirmed)="remove()"`. */
  listen(): void {
    for (const component of this.components.values()) {
      this.walkTemplate(component.template, new Scope(this.js, component.inst), component, (el, scope) => {
        for (const child of this.matches(el)) {
          if (child === component) continue;
          for (const a of el.attrs) {
            const name = /^\(([\w$]+)\)$/.exec(a.name)?.[1] ?? /^on-([\w$]+)$/.exec(a.name)?.[1];
            const emitter = name && this.outputOf(child, name);
            const handler = emitter ? this.handler(a, scope, component) : undefined;
            if (emitter && handler) this.context.listeners.set(emitter, [...(this.context.listeners.get(emitter) ?? []), handler]);
          }
        }
      });
    }
  }

  private outputOf(component: Component, name: string): Node | undefined {
    for (let cls: ClassValue | undefined = component.cls, i = 0; cls && i < 5; cls = this.js.parentClass(cls), i++) {
      for (const m of cls.node.body.body as Node[]) {
        if (!m.value || isFunction(m.value as Node)) continue;
        const alias = [...((m.decorators ?? []) as Node[]).flatMap((d) => (d.expression.callee?.name === "Output" ? [(d.expression.arguments as Node[])[0]] : [])), ...(m.value.type === "CallExpression" ? (m.value.arguments as Node[]).flatMap((a) => (a.type === "ObjectExpression" ? (a.properties as Node[]).filter((p) => keyName(p) === "alias").map((p) => p.value as Node) : [])) : [])].find((a) => typeof a?.value === "string")?.value as string | undefined;
        if ((alias ?? keyName(m)) !== name) continue;
        const value = this.js.instanceMember(component.inst, keyName(m)!);
        return value.t === "res" ? value.node : undefined;
      }
    }
    return undefined;
  }

  /** The template seen as a file whose only code is one attribute, so that what it causes points there. */
  private written(a: Attribute, component: Component): ParsedModule {
    const { module } = component.cls.env;
    const name = (component.cls.node.id?.name as string | undefined) ?? component.file;
    return { ...module, path: component.file, locator: { at: () => a.loc } as unknown as ParsedModule["locator"], topLevel: [{ name, start: 0, end: Infinity }] };
  }

  private handler(a: Attribute, scope: Scope, component: Component): FnValue | undefined {
    const program = parseBinding(a.value);
    return program && { t: "fn", node: { type: "ArrowFunctionExpression", params: [], body: { ...program, type: "BlockStatement" }, start: 0, end: 0 } as unknown as Node, env: scope.within(this.written(a, component)) };
  }

  private matches(el: Element): Component[] {
    const fits = (s: Selector): boolean => (!s.tag || s.tag === el.tag) && s.attrs.every((w) => el.attrs.some((a) => a.name.replace(/^\[\(?|\)?\]$|^\*/g, "") === w.name && (w.value === undefined || a.value === w.value)));
    return [...new Set([...(this.byTag.get(el.tag) ?? []), ...this.anyTag])].filter((c) => c.selectors.some(fits)).slice(0, 2);
  }

  idOf(value: Value): string | undefined {
    if (value.t !== "class") return undefined;
    return this.components.get(value.node)?.id;
  }

  /**
   * Dialogs and other components that only the code creates: `dialog.open(Confirm)`, `outlet = Chart`.
   * One that is only declared, imported or used as a type never appears, and is not drawn.
   */
  drawDialogs(): void {
    const used = new Set<Node>();
    for (const module of this.graph.modules.values()) {
      const env = this.js.envOf(module);
      const visit = (n: Node): void => {
        if (n.type === "ImportDeclaration" || n.type === "Decorator" || n.type === "ExportSpecifier" || n.type.startsWith("TSType") || n.type === "TSInterfaceDeclaration") return;
        if (n.type === "Identifier") {
          const value = env.lookup(n.name as string);
          if (value?.t === "class") used.add(value.node);
          return;
        }
        for (const child of children(n)) if (child !== n.id && !(n.type === "MemberExpression" && !n.computed && child === n.property)) visit(child);
      };
      visit(module.parsed.program);
    }
    for (const [node, component] of this.components) if (used.has(node) && !this.drawn.has(node)) this.draw(component, "/");
  }

  drawClass(value: Value, path: string): string | undefined {
    const component = value.t === "class" ? this.components.get(value.node) : undefined;
    if (component) this.draw(component, path);
    return component?.id;
  }

  private draw(component: Component, path: string): void {
    const { cls, inst, id } = component;
    const places = this.drawn.get(cls.node);
    if ((this.drawn.has(cls.node) && (!places || places.has(path) || places.size > 40)) || this.drawing.includes(cls.node)) return;
    if (this.drawing.length > 40 || this.js.work > 2_000_000) {
      this.exhausted = true;
      return;
    }
    this.drawn.set(cls.node, (places ?? new Set<string>()).add(path));
    const before = this.pathUses;
    this.drawing.push(cls.node);
    this.js.within(60_000, () => {
      if (!places) this.starts(inst, id);
      this.walkTemplate(component.template, new Scope(this.js, inst), component, (el, scope) => {
        this.element(el, scope, component, path);
        for (const child of this.matches(el)) {
          if (child === component) continue;
          this.inventory.relate("component-contains", id, child.id, [this.inventory.evidenceFor({ file: component.file, loc: el.loc }, `<${el.tag}>`)]);
          this.draw(child, path);
        }
      });
    });
    this.drawing.pop();
    if (this.pathUses === before) this.drawn.set(cls.node, undefined);
  }

  /** What the component does when it appears: constructor, initial values and life cycle. */
  private starts(inst: InstanceValue, id: string): void {
    for (let cls: ClassValue | undefined = inst.cls, i = 0; cls && i < 5; cls = this.js.parentClass(cls), i++) {
      const own = cls === inst.cls ? inst : this.injector.instance(cls);
      const constructor = this.js.constructorEnv(own);
      for (const m of cls.node.body.body as Node[]) {
        const name = keyName(m);
        if (m.kind === "constructor") {
          if (constructor && m.value.body) this.inventory.use(id, this.walker.body({ t: "fn", node: m.value as Node, env: constructor }, constructor));
        } else if (name && LIFECYCLE.test(name) && m.value) this.inventory.use(id, this.walker.of(this.js.instanceMember(inst, name)));
        else if (m.type !== "MethodDefinition" && m.value && !m.static && !isFunction(m.value as Node)) this.inventory.use(id, this.walker.expression(m.value as Node, own.env));
      }
    }
  }

  // ---------- templates ----------

  /** Visits the elements with the names that each one can use. */
  private walkTemplate(nodes: TemplateNode[], scope: Scope, component: Component, visit: (el: Element, scope: Scope) => void): void {
    for (const node of nodes) {
      if (node.t === "text") continue;
      if (node.t === "block") {
        const loop = node.name === "for" ? /^\s*([\w$]+)\s+of\s+([\s\S]+)$/.exec(splitTop(node.params, /;/)[0]!) : null;
        const alias = /;\s*as\s+([\w$]+)/.exec(node.params);
        const scopes = loop ? this.items(loop[2]!, scope).map((v) => scope.with(loop[1]!, v)) : [alias ? scope.with(alias[1]!, this.value(splitTop(node.params, /;/)[0]!, scope)) : scope];
        for (const s of scopes) this.walkTemplate(node.children, s, component, visit);
        continue;
      }
      let scopes = [scope];
      for (const a of node.attrs) {
        // `*ngFor="let item of items; let i = index"`
        const loop = a.name === "*ngFor" ? /^\s*let\s+([\w$]+)\s+of\s+([\s\S]+)$/.exec(splitTop(a.value, /;/)[0]!) : null;
        if (loop) scopes = this.items(loop[2]!, scope).map((v) => scope.with(loop[1]!, v));
        else if (a.name === "*ngIf" || a.name === "*ngLet") {
          const alias = /\bas\s+([\w$]+)/.exec(a.value);
          if (alias) scopes = scopes.map((s) => s.with(alias[1]!, this.value(a.value.slice(0, alias.index).replace(/;\s*$/, ""), s)));
        } else if (a.name.startsWith("let-")) scopes = scopes.map((s) => s.with(a.name.slice(4), any(a.name.slice(4))));
        else if (a.name.startsWith("#")) scopes = scopes.map((s) => s.with(a.name.slice(1), any(a.name.slice(1))));
      }
      for (const s of scopes) {
        visit(node, s);
        this.walkTemplate(node.children, s, component, visit);
      }
    }
  }

  /** A list written in the code is walked item by item; any other one, once. */
  private items(source: string, scope: Scope): Value[] {
    const list = this.value(source, scope);
    return list.t === "arr" && !list.open && list.items.length && list.items.length <= MAX_ITEMS ? list.items : [list.t === "arr" && list.items.length ? list.items[0]! : any("item")];
  }

  private value(source: string, scope: Scope): Value {
    const e = expressionOf(parseBinding(source));
    return e ? this.js.evaluate(e, scope) : any("value");
  }

  /** Text of an attribute: written, or bound to something fixed. */
  private attribute(el: Element, scope: Scope, name: string): string | undefined {
    for (const a of el.attrs) {
      if (a.name === name && !a.value.includes("{{")) return a.value;
      if (a.name === name) return this.interpolated(a.value, scope);
      if (a.name === `[${name}]` || a.name === `[attr.${name}]`) return this.js.fixed(this.value(a.value, scope));
    }
    return undefined;
  }

  private interpolated(text: string, scope: Scope): string | undefined {
    let known = true;
    const out = text.replace(/\{\{([\s\S]*?)\}\}/g, (_, e: string) => {
      const value = /(?<!\|)\|(?!\|)/.test(e) ? undefined : this.js.fixed(this.value(e, scope));
      if (value === undefined) known = false;
      return value ?? "";
    });
    return known ? out : undefined;
  }

  private element(el: Element, scope: Scope, component: Component, path: string): void {
    for (const a of el.attrs) {
      const at: At = { file: component.file, loc: a.loc };
      const written = /^\(([\w$.:-]+)\)$/.exec(a.name)?.[1] ?? /^on-([\w$.]+)$/.exec(a.name)?.[1];
      const event = written ? EVENTS[written.replace(/^(document|window|body):/, "").split(".")[0]!] : undefined;
      if (event && a.value.trim()) {
        const handler = this.handler(a, scope, component);
        const effects = handler ? this.walker.of(handler) : [];
        if (TYPING.has(event) && !effects.length) continue;
        if (effects.some((e) => e.kind === "nav" && e.relative === undefined)) this.pathUses++;
        this.inventory.action({ owner: component.id, event, handler: a.value, locator: this.locator(el, scope, event), at, effects, base: path });
        continue;
      }
      if (/^\[?routerLink\]?$/.test(a.name)) this.link(el, a, scope, component, path);
      else if ((a.name === "href" || a.name === "[href]" || a.name === "[attr.href]") && el.tag === "a") this.link(el, a, scope, component, path);
    }
  }

  private link(el: Element, a: Attribute, scope: Scope, component: Component, path: string): void {
    const bound = a.name.startsWith("[");
    const interpolation = !bound && a.value.includes("{{");
    const raw: Value = bound ? this.value(a.value, scope) : interpolation ? this.interpolation(a.value, scope) : { t: "sym", sym: { k: "str", v: a.value } };
    const target = linkOf(this.js, raw);
    const own = /routerLink/.test(a.name);
    const fixed = this.js.fixed(target);
    if (target.t === "const" || (!own && (fixed === undefined || !fixed || /^(#(?!!?\/)|javascript:|mailto:|tel:|[a-z][a-z0-9+.-]*:|\/\/)/i.test(fixed)))) return;
    const sym = this.js.sym(target);
    if (flatten(sym).some(([first]) => first && "text" in first && !first.text.startsWith("/"))) this.pathUses++;
    const locator = this.locator(el, scope, "navigate");
    if (el.tag === "a" && fixed?.startsWith("/") && redacted(fixed) === fixed && !locator.selector) locator.selector = `a[href="${this.routePrefix}${fixed.replace(/["\\]/g, "\\$&")}"]`;
    const loc = { module: this.written(a, component), loc: a.loc };
    this.inventory.action({ owner: component.id, event: "navigate", handler: a.value, locator, at: { file: component.file, loc: a.loc }, base: path, effects: [{ kind: "nav", target: sym, at: loc }] });
  }

  private interpolation(text: string, scope: Scope): Value {
    return this.js.concat(text.split(/(\{\{[\s\S]*?\}\})/).filter(Boolean).map((p) => (p.startsWith("{{") ? this.value(p.slice(2, -2), scope) : { t: "sym", sym: { k: "str", v: p } })));
  }

  private locator(el: Element, scope: Scope, event: InventoryAction["event"]): LocatorHint {
    const text = (name: string): string | undefined => this.attribute(el, scope, name)?.trim() || undefined;
    const testId = text("data-testid");
    const type = (text("type") ?? "text").toLowerCase();
    const role = text("role") ?? (el.tag === "input" ? INPUT_ROLES[type] : el.tag === "textarea" ? "textbox" : el.tag === "select" ? "combobox" : el.tag === "a" ? "link" : el.tag === "button" || el.tag === "summary" ? "button" : undefined);
    const name = text("aria-label") ?? (role && !/^(input|select|textarea)$/.test(el.tag) ? this.label(el, scope) : undefined);
    let selector = this.ownSelector(el);
    if (event === "submit" && !selector && !testId) {
      const field = this.descendants(el).map((d) => this.ownSelector(d)).find(Boolean);
      if (field) selector = `form:has(${field.replace(/^\w+(?=\[)/, "")})`;
    }
    return { ...(testId ? { testId } : {}), ...(role && name ? { role, name } : {}), ...(selector ? { selector } : {}) };
  }

  /** The attributes written in a template arrive to the page as they are, in lower case. */
  private ownSelector(el: Element): string | undefined {
    const get = (name: string): string | undefined => { const v = el.attrs.find((a) => a.name === name)?.value; return v && !/["\\{]|\d{3,}/.test(v) ? v : undefined; };
    const id = get("id");
    if (id && !/\s/.test(id)) return `#${id.replace(/[^\w-]/g, "\\$&")}`;
    const field = get("name");
    const value = get("value");
    if (field) return `${el.tag}[name="${field}"]${get("type") === "radio" && value ? `[value="${value}"]` : ""}`;
    const control = get("formControlName");
    return control ? `${el.tag}[formcontrolname="${control}"]` : undefined;
  }

  private descendants(node: TemplateNode): Element[] {
    if (node.t === "text") return [];
    return node.children.flatMap((c) => (c.t === "element" ? [c, ...this.descendants(c)] : this.descendants(c)));
  }

  private label(el: Element, scope: Scope): string | undefined {
    let known = true;
    const read = (n: TemplateNode): string => {
      if (n.t === "text") {
        const text = this.interpolated(n.text, scope);
        known &&= text !== undefined;
        return text ?? "";
      }
      // Something that is there only sometimes, or that writes its own text.
      if (n.t === "block" || n.tag.includes("-") || n.attrs.some((a) => a.name.startsWith("*") || /^\[(innerText|innerHTML|textContent|translate)\]$|^translate$/.test(a.name))) {
        known = false;
        return "";
      }
      return n.children.map(read).join("");
    };
    if (el.attrs.some((a) => /^\[(innerText|innerHTML|textContent|translate)\]$|^translate$/.test(a.name))) return undefined;
    const text = decode(el.children.map(read).join("")).replace(/\s+/g, " ").trim();
    return known && text && text.length <= 80 ? text : undefined;
  }

  // ---------- dependency injection and routes ----------

  /** Providers and routes of `bootstrapApplication`, of an `@NgModule` or of a route. */
  provide(value: Value | undefined, routes: Value[] = [], seen = new Set<Node>()): Value[] {
    if (!value) return routes;
    if (value.t === "arr") value.items.forEach((v) => this.provide(v, routes, seen));
    else if (value.t === "alt") value.options.forEach((v) => this.provide(v, routes, seen));
    else if (value.t === "obj") {
      if (value.props.has("provide")) {
        this.injector.provide(value);
        const token = value.props.get("provide")!();
        if (isExt(token, "@angular/common", "LocationStrategy") && isExt(value.props.get("useClass")?.(), "@angular/common", "HashLocationStrategy")) this.routePrefix = "#";
        if (isExt(token, ROUTER, "ROUTES")) { const given = value.props.get("useValue")?.(); if (given) routes.push(given); }
      } else {
        // The configuration of the app, or `{ ngModule, providers }`.
        this.provide(value.props.get("ngModule")?.(), routes, seen);
        this.provide(value.props.get("providers")?.(), routes, seen);
      }
    } else if (value.t === "class") {
      const meta = decorated(this.js, value, "NgModule");
      if (!meta || seen.has(value.node)) return routes;
      seen.add(value.node);
      if (meta.t === "obj") for (const key of ["imports", "providers", "exports"]) this.provide(meta.props.get(key)?.(), routes, seen);
    } else if (value.t === "res") {
      const router = madeBy(value, ROUTER);
      if (router === "provideRouter" || router === "RouterModule.forRoot" || router === "RouterModule.forChild" || router === "provideRoutes") {
        if (value.args[0]) routes.push(value.args[0]);
        const options = value.args[1];
        if (options?.t === "obj") { const hash = options.props.get("useHash")?.(); if (hash?.t === "const" && hash.v) this.routePrefix = "#"; }
        if (value.args.slice(1).some((f) => madeBy(f, ROUTER) === "withHashLocation")) this.routePrefix = "#";
      } else if (madeBy(value, "@angular/common/http") === "provideHttpClient") {
        for (const feature of value.args) if (madeBy(feature, "@angular/common/http") === "withInterceptors" && feature.t === "res") for (const f of feature.args[0]?.t === "arr" ? feature.args[0].items : []) this.injector.interceptors.push(f);
      } else if (/^(importProvidersFrom|mergeApplicationConfig|makeEnvironmentProviders|provideAppInitializer)$/.test(madeBy(value, "@angular/core") ?? "")) value.args.forEach((a) => this.provide(a, routes, seen));
    }
    return routes;
  }

  emit(list: Value, base: string, parent: string | undefined, layouts: string[], from: At): void {
    for (const option of optionsOf(list)) {
      if (option.t !== "arr") {
        if (option.t !== "const") this.inventory.raise("dynamic-route", "dynamic-route-path", "The list of routes is built at runtime", from);
        continue;
      }
      if (option.open) this.inventory.raise("dynamic-route", "dynamic-route-path", "Part of the list of routes is built at runtime", from);
      for (const item of option.items) for (const route of optionsOf(item)) this.route(route, base, parent, layouts, from);
    }
  }

  private route(route: Value, base: string, parent: string | undefined, layouts: string[], from: At): void {
    if (route.t === "arr") return this.emit(route, base, parent, layouts, from);
    if (route.t !== "obj") {
      if (route.t !== "const") this.inventory.raise("dynamic-route", "dynamic-route-path", "A route of the list is built at runtime", from);
      return;
    }
    const get = (key: string): Value | undefined => { const v = route.props.get(key)?.(); return v?.t === "const" && v.v === undefined ? undefined : v; };
    const at = this.placeOf(route) ?? from;
    this.provide(get("providers"));
    if (get("matcher")) {
      this.inventory.raise("dynamic-route", "route-matcher", "A route decides its addresses with a function", at);
      return;
    }
    const outlet = this.js.fixed(get("outlet"));
    if (outlet !== undefined && outlet !== "primary") {
      this.inventory.raise("dynamic-route", "named-outlet", `The route for the outlet "${outlet}" is not followed: its page is drawn beside another one`, at, "info");
      return;
    }
    const raw = get("path") ? this.js.fixed(get("path")) : "";
    if (raw === undefined) {
      this.inventory.raise("dynamic-route", "dynamic-route-path", "The path of a route is built at runtime", at);
      return;
    }
    const full = raw === "" ? base : joinPath(base, raw);
    const url = parseRouteUrl(full);
    let component = get("component");
    let lazy = false;
    const loader = get("loadComponent");
    if (loader) {
      lazy = true;
      component = this.loaded(loader, (v) => v.t === "class");
      if (!component) this.inventory.raise("dynamic-route", "lazy-route-not-found", `The component that ${full} loads could not be read`, at);
    }
    const id = component && this.drawClass(component, url.path);
    if (component && !id && component.t !== "ext") this.inventory.diagnose("warning", "route-component-not-found", `The component of ${full} was not found`, at);
    const redirect = get("redirectTo");
    if (raw === "**") {
      if (redirect) this.inventory.diagnose("info", "default-route", `Any other URL goes to ${this.js.fixed(redirect) ?? "an address decided at runtime"}`, at);
      return;
    }
    const guards = ["canActivate", "canActivateChild", "canMatch", "canLoad"].flatMap((k) => { const v = get(k); return v?.t === "arr" ? v.items : []; }).map((g) => this.nameOf(g));
    const note = guards.length ? `Guarded by ${[...new Set(guards)].join(", ")}` : undefined;
    const title = this.js.fixed(get("title"));
    const common = { ...url, at, ...(title ? { name: title } : {}), ...(note ? { note } : {}), ...(parent ? { parent } : {}) };
    if (redirect) {
      const to = this.js.fixed(redirect);
      if (to === undefined) this.inventory.raise("dynamic-route", "dynamic-redirect", `Route ${url.path} decides its redirection at runtime`, at, "info");
      else this.inventory.route({ ...common, redirectTo: to.startsWith("/") ? to : joinPath(base, to) });
      return;
    }
    const screen = id ? [...layouts, id] : layouts;
    const kids = get("children");
    const later = get("loadChildren");
    if (!kids && !later) {
      this.inventory.route({ ...common, componentIds: screen, ...(lazy ? { lazy } : {}) });
      return;
    }
    let own = parent;
    if (raw !== "") own = this.inventory.route({ ...common, abstract: true, componentIds: screen, ...(lazy || later ? { lazy: true } : {}) });
    if (kids) this.emit(kids, full, own, screen, at);
    if (!later) return;
    const loaded = later.t === "sym" ? this.legacy(this.js.fixed(later), at) : this.loaded(later, (v) => v.t === "class" || v.t === "arr");
    if (!loaded) this.inventory.raise("dynamic-route", "lazy-route-not-found", `The routes that ${full} loads could not be read`, at);
    else if (loaded.t === "class") for (const r of this.provide(loaded)) this.emit(r, full, own, screen, at);
    else this.emit(loaded, full, own, screen, at);
  }

  /** `() => import("./users.routes").then((m) => m.ROUTES)`; without `then`, the default export. */
  private loaded(loader: Value, wanted: (v: Value) => boolean): Value | undefined {
    if (loader.t !== "fn") return undefined;
    for (const v of optionsOf(this.js.returned(loader, []))) {
      if (wanted(v)) return v;
      const inner = v.t === "ns" || v.t === "obj" ? this.js.member(v, "default") : undefined;
      if (inner && wanted(inner)) return inner;
    }
    return undefined;
  }

  /** `"./users/users.module#UsersModule"`, before Angular 8. */
  private legacy(text: string | undefined, at: At): Value | undefined {
    const [file, name] = (text ?? "").split("#");
    if (!file || !name) return undefined;
    const path = this.graph.resolve(at.file, file) ?? this.graph.file(join("src", file)) ?? this.graph.file(file);
    const module = path ? this.graph.modules.get(path) : undefined;
    return module && this.js.exported(module, name);
  }

  private nameOf(v: Value): string {
    if (v.t === "class") return (v.node.id?.name as string | undefined) ?? "a class";
    if (v.t === "fn") return v.env.module.topLevel.find((t) => t.start <= v.node.start && t.end >= v.node.end)?.name ?? "a function";
    return v.t === "ext" ? v.path.join(".") : v.t === "res" ? this.nameOf(v.callee) : "a function";
  }

  private readonly places = new Map<Value, At>();
  private placeOf(route: Value): At | undefined {
    return this.places.get(route);
  }

  /** Remembers where each route is written, for the evidence. */
  locate(list: Node, env: Env): void {
    const visit = (n: Node): void => {
      if (n.type === "ObjectExpression" && (n.properties as Node[]).some((p) => /^(path|matcher)$/.test(keyName(p) ?? ""))) {
        const v = this.js.evaluate(n, env);
        if (v.t === "obj") this.places.set(v, this.at(n, env));
      }
      if (!isFunction(n)) children(n).forEach(visit);
    };
    visit(list);
  }
}

function selectorOf(text: string): Selector | undefined {
  const clean = text.replace(/:not\([^)]*\)/g, "");
  if (!clean || /[\s>+~]/.test(clean.replace(/\[[^\]]*\]/g, ""))) return undefined;
  const tag = /^[\w-]+/.exec(clean)?.[0]?.toLowerCase();
  const attrs = [...clean.matchAll(/\[([\w.-]+)(?:=["']?([^"'\]]*)["']?)?\]/g)].map((m) => ({ name: m[1]!, ...(m[2] !== undefined ? { value: m[2] } : {}) }));
  return tag || attrs.length ? { ...(tag ? { tag } : {}), attrs } : undefined;
}

const decode = (text: string): string => text.replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, n: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " ", "#39": "'" })[n] ?? _);

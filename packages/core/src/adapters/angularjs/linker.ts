import {
  CONTRACTS_VERSION, actionId, componentId, contentHash, evidenceId, normalizeRoutePattern, routeId, serviceCallId, serviceId, unknownId,
  type ActionTarget, type AdapterRef, type AppInventory, type CommitSha, type ComponentKind, type Confidence, type Diagnostic, type Evidence,
  type HttpMethod, type InventoryAction, type InventoryComponent, type InventoryRelation, type InventoryRoute, type InventoryService,
  type RelationKind, type RouteParam, type ServiceCall, type SourceRange, type Unknown, type UnknownCategory, type UnknownSeverity,
} from "../../contracts/index.js";
import type { ComponentConfig, ExportFact, ExprCall, FileFacts, HtmlEvent, HtmlFacts, JsFacts, Loc, Op, RegistrationFact, RouteFact, StateRef, Sym, UnitFact, UnitRef, ViewFact } from "./facts.js";
import { fixed, flatten, hasParameters, mapSym, member, runtime, substitute, text, urlPatterns } from "./symbols.js";
import { joinPath, matchRoute, parseRouteUrl } from "./urls.js";

export const PRODUCER = "w1:angularjs";
const MAX_CALL_DEPTH = 16;
const METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
/** POST requests that open a session or ask for data instead of changing it, by the fixed part of the URL. */
const HARMLESS_POST = /(log-?in|log-?out|sign-?in|sign-?out|auth|token|session|search|query|filter|refresh)(\/|$|\*)/i;
const DESTRUCTIVE_WORD = /(^|[^a-z])(delete|remove|destroy|erase|purge|discard|wipe)|(Delete|Remove|Destroy|Erase|Purge)/;
/** Functions that dialogs and forms put in the scope: they belong to the libraries, not to the app. */
const LIBRARY_CALL = /^\$(close|dismiss|hide|event|index|apply|evalAsync|digest|setPristine|setDirty|setTouched|setUntouched|setValidity|setSubmitted|rollbackViewValue|commitViewValue|setViewValue)$/;
const DIALOG_CALL = /^(closeThisDialog|confirm)$/; // ngDialog
/** Methods of plain values: `vm.items.push(x)` changes local data. */
const VALUE_CALL = /^(push|pop|shift|unshift|splice|slice|concat|indexOf|includes|join|sort|reverse|filter|map|find|toString|trim|split|replace|toLowerCase|toUpperCase|preventDefault|stopPropagation|focus|blur|select|getTime)$/;

export interface LinkInput {
  commit: CommitSha;
  repoId: string;
  adapter: AdapterRef;
  files: Map<string, FileFacts>;
  /** AngularJS version found in the manifests or script tags, if any. */
  version?: string;
  /** Files whose facts come from an incomplete tree. */
  extraDiagnostics: Diagnostic[];
}

export interface LinkOutput {
  inventory: AppInventory;
  unknowns: Unknown[];
  diagnostics: Diagnostic[];
}

interface Template {
  /** File where the markup is written: an .html file, or the host of an inline template. */
  file: string;
  html: HtmlFacts;
  /** Set only for templates that are a file of their own. */
  templateFile?: string;
  key: string;
}

interface Unit {
  id: string;
  file: string;
  fact: UnitFact;
}

type Effect =
  | { type: "http"; unit: Unit; op: Loc; method: Sym; url: Sym; trimParams: boolean; at: { file: string; loc: Loc } }
  | { type: "nav"; router: "state" | "url"; target: Sym; file: string; loc: Loc }
  | { type: "modal"; key: string }
  | { type: "set"; name: string; unit: string }
  | { type: "lost"; name: string };

/** Where a template expression looks for its names, from the outside in. */
interface Context {
  unit?: Unit;
  as?: string;
  /** Component whose `&` bindings are visible. */
  component?: ComponentEntry;
}

interface ComponentEntry {
  name: string;
  kind: "component" | "directive";
  id: string;
  file: string;
  registration: RegistrationFact;
  config?: ComponentConfig;
  configFile: string;
  usages: { attrs: HtmlFacts["uses"][number]["attrs"]; contexts: Context[] }[];
}

interface PendingAction {
  event: HtmlEvent;
  file: string;
  owner: string;
  contexts: Context[];
  states: string[];
}

interface CallRow {
  owner: Unit;
  method: string;
  pattern: string;
  resolved: boolean;
  evidence: Set<string>;
  unknown?: string;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const place = (file: string, loc: Loc): string => `${file}:${loc.line}:${loc.column}:${loc.endLine}:${loc.endColumn}`;
const range = (loc: Loc): SourceRange => ({ startLine: loc.line, startColumn: loc.column, endLine: loc.endLine, endColumn: loc.endColumn });
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const basename = (path: string): string => path.split("/").pop()!;
const dirname = (path: string): string => path.split("/").slice(0, -1).join("/");

export function link(input: LinkInput): LinkOutput {
  return new Linker(input).run();
}

class Linker {
  private readonly evidence = new Map<string, Evidence>();
  private readonly unknowns = new Map<string, Unknown>();
  private readonly diagnostics = new Map<string, Diagnostic>();
  private readonly components = new Map<string, InventoryComponent>();
  private readonly routes = new Map<string, InventoryRoute>();
  private readonly actions = new Map<string, InventoryAction>();
  private readonly relations = new Map<string, InventoryRelation>();

  private readonly scripts: [string, JsFacts][] = [];
  private readonly pages: [string, HtmlFacts][] = [];
  /** Names of the properties that some template lets the user change. */
  private readonly editable = new Set<string>();
  private readonly controllers = new Map<string, { file: string; registration: RegistrationFact }>();
  private readonly directives = new Map<string, ComponentEntry>();
  private readonly services = new Map<string, { file: string; registration: RegistrationFact }>();
  private readonly constants = new Map<string, { file: string; value: Sym }>();
  private readonly virtualTemplates = new Map<string, Template>();
  private readonly unitNames = new Map<string, { name: string; file: string; registered: boolean }>();
  private readonly componentUnits = new Map<string, Set<Unit>>();
  private readonly listeners = new Map<string, { unit: Unit; method: string }[]>();
  private readonly rootMethods = new Map<string, Unit>();

  private readonly stateRoutes = new Map<string, { id?: string; path: string; params: RouteParam[] }>();
  private readonly modalIds = new Map<string, string>();
  private readonly inlineModals: { id: string; file: string; triggers: string[]; units: string[] }[] = [];
  private readonly rendered = new Set<string>();
  /** Templates being rendered now, to stop at one that includes itself. */
  private readonly rendering = new Set<string>();
  private readonly usedTemplates = new Set<string>();
  private readonly pending: PendingAction[] = [];
  private readonly calls = new Map<string, CallRow>();
  private readonly effectCache = new Map<string, Effect[]>();
  private cuts = 0;
  private readonly symbolDepth = { value: 0 };

  constructor(private readonly input: LinkInput) {
    for (const [file, facts] of [...input.files].sort(([a], [b]) => compare(a, b))) {
      if (facts.type === "js") this.scripts.push([file, facts]);
      else this.pages.push([file, facts]);
    }
  }

  run(): LinkOutput {
    this.index();
    const prefix = this.routePrefix();
    this.registeredComponents();
    this.modals();
    this.pagesWithApp();
    this.buildRoutes(prefix);
    this.renderDirectives();
    const handlers = this.pending.map((p) => ({ pending: p, effects: this.handlerEffects(p) }));
    const dom = this.domListeners();
    this.collectCalls([...handlers.map((h) => h.effects), ...dom.map((d) => d.effects)]);
    for (const h of handlers) if (!leavesApp(h.pending.event, prefix)) this.action(h.pending, h.effects);
    for (const d of dom) this.addAction(d.owner, d.event, d.handler, undefined, this.evidenceFor(d.file, d.loc, d.handler), this.targets(d.effects, d.file, []));
    this.serviceRelations();
    this.leftovers();
    return this.output(prefix);
  }

  // ---------- evidence, unknowns, diagnostics ----------

  private evidenceFor(file: string, loc: Loc, symbol?: string, options: { note?: string; confidence?: Confidence } = {}): string {
    const facts = this.input.files.get(file);
    const broken = facts?.type === "js" && facts.parse === "loose";
    const base = { origin: "static" as const, kind: "source" as const, commit: this.input.commit, file, range: range(loc), ...(symbol ? { symbol: clip(symbol, 200) } : {}) };
    const id = evidenceId(base);
    if (!this.evidence.has(id)) {
      this.evidence.set(id, { id, ...base, confidence: broken ? "low" : (options.confidence ?? "high"), verification: "unverified", ...(options.note ? { note: clip(options.note, 500) } : {}) });
    }
    return id;
  }

  private raise(category: UnknownCategory, code: string, summary: string, file: string, loc: Loc, severity: UnknownSeverity = "degraded", blocks: { routes?: string[] } = {}): string {
    const fragments = [{ file, range: range(loc), hash: loc.hash }];
    const id = unknownId(category, fragments);
    const known = this.unknowns.get(id);
    if (known) {
      const routes = [...new Set([...(known.blocks.routes ?? []), ...(blocks.routes ?? [])])].sort(compare);
      if (routes.length) known.blocks.routes = routes;
      return id;
    }
    const evidence = [this.evidenceFor(file, loc, undefined, { confidence: "low" })];
    this.unknowns.set(id, {
      schemaVersion: CONTRACTS_VERSION, id, category, summary: clip(summary, 300), producer: PRODUCER, fragments, evidence,
      blocks: { ...(blocks.routes?.length ? { routes: [...blocks.routes].sort(compare) } : {}) },
      severity, status: "open", contextHash: contentHash(fragments), attempts: [],
    });
    this.diagnose(severity === "info" ? "info" : "warning", code, summary, file, loc, evidence);
    return id;
  }

  private diagnose(level: Diagnostic["level"], code: string, message: string, file: string, loc: Loc, evidence?: string[]): void {
    const key = `${code}|${place(file, loc)}|${message}`;
    if (!this.diagnostics.has(key)) this.diagnostics.set(key, { level, code, message, file, range: range(loc), ...(evidence ? { evidence } : {}) });
  }

  private relate(kind: RelationKind, from: string, to: string, evidence: string[]): void {
    if (from === to) return;
    const key = `${kind}|${from}|${to}`;
    const known = this.relations.get(key);
    if (known) known.evidence = union(known.evidence, evidence);
    else this.relations.set(key, { from, to, kind, origin: "static", evidence: union([], evidence) });
  }

  private component(kind: ComponentKind, file: string | undefined, name: string, evidence: string, templateFile?: string): string {
    const id = componentId(kind, file, name);
    const known = this.components.get(id);
    if (known) {
      known.evidence = union(known.evidence, [evidence]);
      if (templateFile && !known.templateFile) known.templateFile = templateFile;
    } else {
      this.components.set(id, { id, kind, name, ...(file ? { file } : {}), ...(templateFile ? { templateFile } : {}), origin: "static", evidence: [evidence] });
    }
    return id;
  }

  private owns(component: string, unit: Unit | undefined): void {
    if (unit) this.componentUnits.set(component, (this.componentUnits.get(component) ?? new Set()).add(unit));
  }

  // ---------- index ----------

  private index(): void {
    for (const [file, facts] of this.scripts) {
      for (const r of facts.registrations) {
        const table = r.type === "controller" ? this.controllers : r.type === "service" ? this.services : undefined;
        if (table) {
          if (table.has(r.name)) this.diagnose("warning", "duplicate-registration", `${r.type} ${r.name} is registered more than once; the first one is used`, file, r.loc);
          else table.set(r.name, { file, registration: r });
        }
        const unit = r.unit ? this.unitOf(r.unit, file) : undefined;
        if (unit && !this.unitNames.has(unit.id)) this.unitNames.set(unit.id, r.type === "service" ? { name: r.name, file, registered: true } : { name: r.name, file: unit.file, registered: false });
      }
      for (const c of facts.constants) if (!this.constants.has(c.name)) this.constants.set(c.name, { file, value: c.value });
      for (const t of facts.templates) this.virtualTemplates.set(t.id, { file, html: t.html, key: `${file}#${t.id}` });
      for (const [key, fact] of Object.entries(facts.units)) {
        const unit: Unit = { id: `${file}#${key}`, file, fact };
        for (const l of fact.listeners) this.listeners.set(l.event, [...(this.listeners.get(l.event) ?? []), { unit, method: l.method }]);
        if (fact.deps.some((d) => d.token === "$rootScope")) for (const name of Object.keys(fact.methods)) if (name && !this.rootMethods.has(name)) this.rootMethods.set(name, unit);
      }
      for (const u of facts.unknowns) this.raise(u.category, u.code, u.summary, file, u.loc, u.severity);
      for (const n of facts.notes) this.diagnose("info", n.code, n.message, file, n.loc);
      if (facts.syntaxError) {
        const { message, loc } = facts.syntaxError;
        if (facts.parse === "loose") {
          this.diagnose("error", "parser-syntax-error", `${message}. The file was read as far as possible`, file, loc);
          this.raise("unsupported-pattern", "partial-file", `${file} has a syntax error: part of it may be missing from the inventory`, file, loc);
        } else this.diagnose("warning", "parser-recovered", message, file, loc);
      }
    }
    const templates = [...this.pages.map(([, html]) => html)];
    for (let html = templates.pop(); html; html = templates.pop()) {
      for (const name of html.models) this.editable.add(name);
      templates.push(...html.templates.map((t) => t.html));
    }
    for (const [, facts] of this.scripts) for (const name of facts.models) this.editable.add(name);
    for (const [file, html] of this.pages) for (const t of html.templates) this.virtualTemplates.set(t.id, { file, html: t.html, key: `${file}#${t.id}` });
  }

  private unitOf(ref: UnitRef, file: string, depth = 0): Unit | undefined {
    if (depth > MAX_CALL_DEPTH) return undefined;
    if (ref.k === "unit") {
      const facts = this.input.files.get(file);
      const fact = facts?.type === "js" ? facts.units[ref.key] : undefined;
      return fact ? { id: `${file}#${ref.key}`, file, fact } : undefined;
    }
    if (ref.k === "name") {
      const c = this.controllers.get(ref.name);
      return c?.registration.unit ? this.unitOf(c.registration.unit, c.file, depth + 1) : undefined;
    }
    const found = this.exported(file, ref.from, ref.name);
    return found?.fact.k === "unit" ? this.unitOf({ k: "unit", key: found.fact.key }, found.file, depth + 1) : undefined;
  }

  private resolvePath(from: string, spec: string): string | undefined {
    if (!spec.startsWith(".")) return undefined;
    const parts = dirname(from).split("/").filter(Boolean);
    for (const s of spec.split("/")) {
      if (s === "..") parts.pop();
      else if (s !== ".") parts.push(s);
    }
    const base = parts.join("/");
    return [base, ...["js", "ts", "mjs", "cjs"].map((e) => `${base}.${e}`), base.replace(/\.js$/, ".ts"), `${base}/index.js`, `${base}/index.ts`].find((p) => this.input.files.has(p));
  }

  private exported(from: string, spec: string, name: string, depth = 0): { file: string; fact: ExportFact } | undefined {
    const file = this.resolvePath(from, spec);
    const facts = file ? this.input.files.get(file) : undefined;
    if (!file || facts?.type !== "js" || depth > MAX_CALL_DEPTH) return undefined;
    const direct = Object.hasOwn(facts.exports, name) ? facts.exports[name] : undefined;
    if (direct?.k === "imp") return this.exported(file, direct.from, direct.name, depth + 1);
    if (direct) return { file, fact: direct };
    for (const [key, fact] of Object.entries(facts.exports)) {
      if (!key.startsWith("*") || fact.k !== "imp") continue;
      const found = this.exported(file, fact.from, name, depth + 1);
      if (found) return found;
    }
    return undefined;
  }

  /** States that an import stands for, following re-exports. The facts belong to the file that defines them. `unread` is called when a list has more than what could be read. */
  private exportedStates(from: string, ref: StateRef, unread: () => void = () => {}, depth = 0): { file: string; fact: RouteFact }[] {
    const file = this.resolvePath(from, ref.from);
    const facts = file ? this.input.files.get(file) : undefined;
    if (!file || facts?.type !== "js" || depth > MAX_CALL_DEPTH) return [];
    const read = (key: string): { file: string; fact: RouteFact }[] => (Object.hasOwn(facts.stateExports, key) ? facts.stateExports[key]! : []).flatMap((s) => {
      if (!("unread" in s) && !("ref" in s)) return [{ file, fact: s }];
      const states = "ref" in s ? this.exportedStates(file, s.ref, unread, depth + 1) : [];
      if (!states.length) unread();
      return states;
    });
    if (ref.name === "*") return Object.keys(facts.stateExports).flatMap(read);
    const key = [ref.name, ...ref.path].join(".");
    for (const candidate of [key, `default.${key}`, ...(ref.name === "default" && ref.path.length ? [ref.path.join(".")] : [])]) {
      const found = read(candidate);
      if (found.length) return found;
    }
    // `forEach` over an object of states: `{ home: {...}, login: {...} }`.
    const inside = Object.keys(facts.stateExports).filter((k) => k.startsWith(`${key}.`)).flatMap(read);
    if (inside.length) return inside;
    const again = Object.hasOwn(facts.exports, ref.name) ? facts.exports[ref.name] : undefined;
    if (again?.k === "imp") {
      const [head, ...rest] = ref.path;
      return again.name === "*" && head === undefined ? this.exportedStates(file, { from: again.from, name: "*", path: [] }, unread, depth + 1)
        : this.exportedStates(file, { from: again.from, ...(again.name === "*" ? { name: head!, path: rest } : { name: again.name, path: ref.path }) }, unread, depth + 1);
    }
    for (const [name, fact] of Object.entries(facts.exports)) {
      if (!name.startsWith("*") || fact.k !== "imp") continue;
      const found = this.exportedStates(file, { ...ref, from: fact.from }, unread, depth + 1);
      if (found.length) return found;
    }
    return [];
  }

  /** Replaces injected constants and imports with their values. */
  private value(sym: Sym, file: string): Sym {
    if (this.symbolDepth.value > 12) return sym;
    this.symbolDepth.value++;
    try {
      return mapSym(sym, (s) => {
        if (s.k === "first") return this.editable.has(s.name) ? runtime("value") : text(s.v);
        if (s.k === "dep") {
          const constant = this.constants.get(s.token);
          if (constant) return this.value(s.path.reduce(member, constant.value), constant.file);
          const service = this.services.get(s.token);
          const unit = service?.registration.unit ? this.unitOf(service.registration.unit, service.file) : undefined;
          const [head, ...rest] = s.path;
          const prop = unit && head !== undefined && Object.hasOwn(unit.fact.props, head) ? unit.fact.props[head] : undefined;
          return prop && unit ? this.value(rest.reduce(member, prop), unit.file) : undefined;
        }
        if (s.k === "imp") {
          let path = s.path;
          let found = this.exported(file, s.from, s.name);
          if (!found && s.name === "default" && path[0]) {
            found = this.exported(file, s.from, path[0]);
            path = path.slice(1);
          }
          return found?.fact.k === "value" ? this.value(path.reduce(member, found.fact.value), found.file) : undefined;
        }
        return undefined;
      });
    } finally {
      this.symbolDepth.value--;
    }
  }

  // ---------- location ----------

  private routePrefix(): AppInventory["routePrefix"] {
    let html5: boolean | undefined;
    let hash: string | undefined;
    for (const [file, facts] of this.scripts) {
      for (const l of facts.location) {
        if (l.html5Mode === "dynamic" || l.hashPrefix === "dynamic") this.raise("unsupported-pattern", "dynamic-location-mode", "The URL mode ($locationProvider) is decided at runtime", file, l.loc);
        if (typeof l.html5Mode === "boolean") html5 ??= l.html5Mode;
        if (typeof l.hashPrefix === "string" && l.hashPrefix !== "dynamic") hash ??= l.hashPrefix;
      }
    }
    if (html5) return "";
    if (hash !== undefined) return hash === "" ? "#" : "#!";
    const [major, minor] = (this.input.version ?? "").split(".").map(Number);
    // 1.6 changed the default prefix from "" to "!".
    if (major === 1 && minor !== undefined && !Number.isNaN(minor)) return minor >= 6 ? "#!" : "#";
    let bang = 0;
    let plain = 0;
    for (const [, html] of this.pages) {
      for (const e of html.events) {
        if (e.nav?.router !== "url") continue;
        if (e.handler.startsWith("#!/")) bang++;
        else if (e.handler.startsWith("#/")) plain++;
      }
    }
    return plain > bang ? "#" : "#!";
  }

  // ---------- templates ----------

  /**
   * File behind a templateUrl. The URL is relative to a served folder that is not known for sure:
   * folders with a page come first, then the only file that ends like the URL. Never a guess between two.
   */
  private findTemplate(url: string, from: string): Template | "ambiguous" | undefined {
    const inline = this.virtualTemplates.get(url) ?? this.virtualTemplates.get(url.replace(/^\//, ""));
    if (inline) return inline;
    const clean = url.split(/[?#]/)[0]!.replace(/^(\.?\/)+/, "");
    if (!clean) return undefined;
    const at = (path: string): Template | undefined => {
      const html = this.input.files.get(path);
      return html?.type === "html" ? { file: path, html, templateFile: path, key: path } : undefined;
    };
    const roots = this.pages.filter(([, h]) => h.document).map(([f]) => dirname(f));
    for (const root of new Set([...roots, ""])) {
      const found = at(root ? `${root}/${clean}` : clean);
      if (found) return found;
    }
    const relative = url.startsWith(".") ? this.resolvePath(from, url) : undefined;
    if (relative) return at(relative);
    const suffix = this.pages.filter(([f]) => f.endsWith(`/${clean}`));
    if (suffix.length === 1) return at(suffix[0]![0]);
    return suffix.length > 1 ? "ambiguous" : undefined;
  }

  private viewTemplates(view: ViewFact, file: string, label: string): Template[] {
    if (view.inline) return [{ file, html: view.inline, key: `${file}#${place(file, view.loc)}` }];
    if (view.dynamic) this.raise("unresolved-template", "dynamic-view", `${label}: the ${view.dynamic} decides the view at runtime`, file, view.loc);
    const out: Template[] = [];
    const source = view.templateUrl ?? view.template;
    if (!source) return out;
    if (source.k === "imp" && source.path.length === 0) {
      const path = this.resolvePath(file, source.from.replace(/^.*!/, ""));
      const html = path ? this.input.files.get(path) : undefined;
      if (path && html?.type === "html") return [{ file: path, html, templateFile: path, key: path }];
    }
    for (const parts of flatten(this.value(source, file))) {
      const url = parts.length === 1 && "text" in parts[0]! ? parts[0].text : undefined;
      const found = url === undefined ? undefined : this.findTemplate(url, file);
      if (found && found !== "ambiguous") out.push(found);
      else if (url === undefined) this.raise("unresolved-template", "dynamic-template", `${label}: the template is chosen at runtime`, file, view.loc);
      else this.raise("unresolved-template", found ? "ambiguous-template" : "template-not-found", found ? `${label}: several files match the template ${url}` : `${label}: template ${url} is not in the repository`, file, view.loc);
    }
    return out;
  }

  /** Walks one template: nested controllers, dialogs, components, includes and events. */
  private render(template: Template, owner: string, contexts: Context[], states: string[] = []): void {
    this.usedTemplates.add(template.key);
    const key = `${owner}|${template.key}|${states.join(",")}|${contexts.map((c) => `${c.unit?.id ?? ""}@${c.as ?? ""}`).join(";")}`;
    if (this.rendered.has(key)) return;
    this.rendered.add(key);
    this.rendering.add(template.key);
    const { html, file } = template;
    const scopes: { owner: string; contexts: Context[] }[] = [];
    for (const s of html.scopes) {
      const outer = scopes[s.parent] ?? { owner, contexts };
      if (s.kind === "controller") {
        const entry = this.controllers.get(s.controller!);
        if (!entry) this.raise("unsupported-pattern", "controller-not-found", `ng-controller ${s.controller} is not registered in the repository`, file, s.loc, "info");
        const unit = entry ? this.unitOf({ k: "name", name: s.controller! }, file) : undefined;
        const evidence = this.evidenceFor(file, s.loc, s.controller);
        const id = entry ? this.controllerId(s.controller!) : outer.owner;
        this.relate("component-contains", outer.owner, id, [evidence]);
        scopes.push({ owner: id, contexts: [...outer.contexts, { ...(unit ? { unit } : {}), ...(s.as ? { as: s.as } : {}) }] });
      } else if (s.kind === "modal") {
        const evidence = this.evidenceFor(file, s.loc, s.modalName);
        const id = this.component("modal", file, s.modalName!, evidence, template.templateFile);
        this.relate("component-contains", outer.owner, id, [evidence]);
        this.inlineModals.push({ id, file, triggers: s.modalTriggers ?? [], units: outer.contexts.flatMap((c) => (c.unit ? [c.unit.id] : [])) });
        scopes.push({ owner: id, contexts: outer.contexts });
      } else scopes.push(outer);
    }
    for (const use of html.uses) {
      const at = scopes[use.scope]!;
      const element = this.directives.get(use.tag);
      for (const name of new Set([use.tag, ...use.names])) {
        const entry = this.directives.get(name);
        if (!entry) continue;
        const isTag = name === use.tag;
        if (!isTag && (entry.kind === "component" || (entry.config?.restrict && !/[AC]/.test(entry.config.restrict)))) continue;
        // `contact="vm.c"` on an element whose component declares it is a value, not the directive.
        if (!isTag && element && Object.values(element.config?.bindings ?? {}).some((b) => b.attr === name)) continue;
        this.relate("component-contains", at.owner, entry.id, [this.evidenceFor(file, use.loc, name)]);
        entry.usages.push({ attrs: use.attrs, contexts: at.contexts });
      }
    }
    for (const include of html.includes) {
      const at = scopes[include.scope]!;
      const url = include.target ? fixed(include.target) : undefined;
      const found = url === undefined ? undefined : this.findTemplate(url, file);
      if (!found || found === "ambiguous") {
        this.raise("unresolved-template", url === undefined ? "dynamic-template" : found ? "ambiguous-template" : "template-not-found", url === undefined ? "ng-include chooses its template at runtime" : `ng-include: template ${url} ${found ? "matches several files" : "is not in the repository"}`, file, include.loc);
        continue;
      }
      const evidence = this.evidenceFor(file, include.loc, url);
      const id = this.component("template", found.templateFile ?? found.file, url!, evidence, found.templateFile);
      this.relate("component-contains", at.owner, id, [evidence]);
      if (this.rendering.has(found.key)) this.diagnose("info", "recursive-template", `Template ${url} includes itself: only its first level is analyzed`, file, include.loc);
      else this.render(found, id, at.contexts, states);
    }
    for (const event of html.events) this.pending.push({ event, file, owner: scopes[event.scope]!.owner, contexts: scopes[event.scope]!.contexts, states });
    this.rendering.delete(template.key);
  }

  // ---------- components ----------

  private controllerId(name: string): string {
    const { file, registration } = this.controllers.get(name)!;
    const unit = this.unitOf({ k: "name", name }, file);
    const id = this.component("controller", unit?.file ?? file, name, this.evidenceFor(file, registration.loc, name, { confidence: registration.rooted ? "high" : "medium" }));
    this.owns(id, unit);
    return id;
  }

  private registeredComponents(): void {
    for (const name of this.controllers.keys()) this.controllerId(name);
    for (const [file, facts] of this.scripts) {
      for (const r of facts.registrations) {
        if (r.type !== "component" && r.type !== "directive") continue;
        if (this.directives.has(r.name)) {
          this.diagnose("warning", "duplicate-registration", `${r.type} ${r.name} is registered more than once; the first one is used`, file, r.loc);
          continue;
        }
        let config = r.config;
        let configFile = file;
        if (r.configImport) {
          const found = this.exported(file, r.configImport.from, r.configImport.name);
          if (found?.fact.k === "config") {
            config = found.fact.config;
            configFile = found.file;
          } else this.raise("unsupported-pattern", "unresolved-registration", `The definition of component ${r.name} could not be read`, file, r.loc);
        }
        const id = this.component(r.type, configFile, r.name, this.evidenceFor(file, r.loc, r.name, { confidence: r.rooted ? "high" : "medium" }));
        this.directives.set(r.name, { name: r.name, kind: r.type, id, file, registration: r, ...(config ? { config } : {}), configFile, usages: [] });
      }
    }
  }

  private renderDirectives(): void {
    for (const entry of this.directives.values()) {
      const contexts: Context[] = [];
      const link = entry.registration.unit ? this.unitOf(entry.registration.unit, entry.file) : undefined;
      if (link) contexts.push({ unit: link, component: entry });
      this.owns(entry.id, link);
      const config = entry.config;
      if (!config) continue;
      const unit = this.viewController(config, entry.configFile, entry.id, entry.name);
      this.owns(entry.id, unit);
      contexts.push({ ...(unit ? { unit } : {}), as: config.controllerAs ?? (entry.kind === "component" ? "$ctrl" : ""), component: entry });
      this.viewTemplates(config, entry.configFile, `${entry.kind} ${entry.name}`).forEach((template, i) => {
        const component = this.components.get(entry.id)!;
        if (i === 0 && template.templateFile) component.templateFile = template.templateFile;
        this.render(template, entry.id, contexts);
      });
    }
  }

  /** Controller of a view; the registered one also becomes a component contained in it. */
  private viewController(view: ViewFact, file: string, owner: string, label: string): Unit | undefined {
    if (!view.controller) return undefined;
    const unit = this.unitOf(view.controller, file);
    if (view.controller.k === "name") {
      const name = view.controller.name;
      if (this.controllers.has(name)) this.relate("component-contains", owner, this.controllerId(name), [this.evidenceFor(file, view.loc, name)]);
      else this.raise("unsupported-pattern", "controller-not-found", `${label}: controller ${name} is not registered in the repository`, file, view.loc);
    } else if (unit && !this.unitNames.has(unit.id)) this.unitNames.set(unit.id, { name: label, file: unit.file, registered: false });
    return unit;
  }

  private modals(): void {
    for (const [file, facts] of this.scripts) {
      for (const [key, fact] of Object.entries(facts.units)) {
        const unit: Unit = { id: `${file}#${key}`, file, fact };
        for (const [method, m] of Object.entries(fact.methods)) {
          for (const op of m.ops) if (op.op === "modal") this.modal(unit, method, op);
        }
      }
    }
  }

  private modal(unit: Unit, method: string, op: Op & { op: "modal" }): void {
    const key = place(unit.file, op.loc);
    if (this.modalIds.has(key)) return;
    const view = op.view;
    const evidence = this.evidenceFor(unit.file, op.loc, op.via);
    if (view?.component) {
      const entry = this.directives.get(view.component);
      if (entry) this.modalIds.set(key, entry.id);
      else this.raise("unsupported-pattern", "component-not-found", `${op.via}: component ${view.component} is not registered in the repository`, unit.file, view.loc);
      if (entry) return;
    }
    const templates = view ? this.viewTemplates(view, unit.file, op.via) : [];
    const template = templates[0];
    const controller = view?.controller?.k === "name" ? view.controller.name : undefined;
    const url = view?.templateUrl ? fixed(this.value(view.templateUrl, unit.file)) : undefined;
    const name = controller ?? (url ? basename(url).replace(/\.\w+$/, "") : `${this.unitNames.get(unit.id)?.name ?? basename(unit.file)}${method ? `.${method}` : ""}:${op.label}`);
    const id = this.component("modal", template?.templateFile ?? unit.file, name, evidence, template?.templateFile);
    this.modalIds.set(key, id);
    if (!view) return;
    const own = this.viewController(view, unit.file, id, name);
    this.owns(id, own);
    const parent: Context[] = view.controllerAs || own ? [{ ...(own ? { unit: own } : {}), as: view.controllerAs ?? "" }] : [{ unit }];
    for (const t of templates) this.render(t, id, parent);
  }

  private pagesWithApp(): void {
    for (const [file, html] of this.pages) {
      if (!html.ngApp && !(html.document && (html.outlet || html.scopes.length > 1))) continue;
      const loc = html.scopes[0]!.loc;
      const id = this.component("view", file, file, this.evidenceFor(file, loc, "ng-app"), file);
      this.render({ file, html, templateFile: file, key: file }, id, []);
    }
  }

  // ---------- routes ----------

  private buildRoutes(prefix: string): void {
    const states = new Map<string, { file: string; fact: RouteFact }>();
    const add = (file: string, given: RouteFact): void => {
      const parent = given.parentRef ? this.exportedStates(file, given.parentRef)[0]?.fact.name : given.parent;
      if (given.parentRef && !parent) {
        this.raise("dynamic-route", "parent-state-not-found", `State ${given.name} hangs from an object that could not be read: its URL is unknown`, file, given.loc);
        return;
      }
      const fact = given.parentRef ? { ...given, parent: parent! } : given;
      const known = states.get(fact.name!);
      // The state that is loaded later completes the one that announced it, in any order.
      if (known && known.fact.future !== fact.future) states.set(fact.name!, known.fact.future ? { file, fact: { ...fact, lazy: true } } : { ...known, fact: { ...known.fact, lazy: true } });
      else if (known) this.diagnose("warning", "duplicate-state", `State ${fact.name} is defined more than once; the first one is used`, file, fact.loc);
      else states.set(fact.name!, { file, fact });
    };
    for (const [file, facts] of this.scripts) {
      for (const fact of facts.routes) {
        if (fact.router === "ngRoute") {
          const path = fixed(this.value(fact.url!, file));
          if (path !== undefined) this.route(file, fact, parseRouteUrl(path, fact.optionalParams), undefined);
          else this.raise("dynamic-route", "dynamic-route-path", "The path of an ngRoute route is built at runtime", file, fact.loc);
          continue;
        }
        add(file, fact);
      }
      for (const { ref, name, loc } of facts.stateImports) {
        let complete = true;
        const found = this.exportedStates(file, ref, () => (complete = false)).filter((s) => name || s.fact.name);
        if (!found.length || !complete) this.raise("dynamic-route", "dynamic-state", `A ui-router state${name ? ` (${name})` : ""} comes from ${ref.from} and could not be read there`, file, loc);
        const future = name?.endsWith(".**");
        // The name given is of the state itself, not of its children.
        for (const s of name ? found.slice(0, 1) : found) add(s.file, name ? { ...s.fact, name: future ? name.slice(0, -3) : name, ...(future ? { future, lazy: true } : {}) } : s.fact);
      }
    }
    // Parents before children, whatever the order in the files.
    const done = new Set<string>();
    const visit = (name: string, chain: string[]): void => {
      const state = states.get(name);
      if (!state || done.has(name)) return;
      done.add(name);
      const parent = parentOf(state.fact);
      if (parent && !chain.includes(parent)) visit(parent, [...chain, name]);
      this.stateRoute(name, state.file, state.fact, parent, states);
    };
    for (const name of [...states.keys()].sort(compare)) visit(name, []);
    this.redirects(prefix);
  }

  private stateRoute(name: string, file: string, fact: RouteFact, parent: string | undefined, states: Map<string, { file: string; fact: RouteFact }>): void {
    const above = parent ? this.stateRoutes.get(parent) : undefined;
    if (parent && !above) {
      this.raise("dynamic-route", "parent-state-not-found", `State ${name} hangs from ${parent}, which is not in the repository or could not be read: its URL is unknown`, file, fact.loc, states.has(parent) ? "info" : "degraded");
      return;
    }
    const raw = fact.url ? fixed(this.value(fact.url, file)) : undefined;
    if (fact.url && raw === undefined) {
      this.raise("dynamic-route", "dynamic-route-path", `The URL of state ${name} is built at runtime`, file, fact.loc);
      return;
    }
    if (!raw) {
      // Same URL as the parent: it is another view of that route, not a route.
      this.stateRoutes.set(name, { ...(above?.id ? { id: above.id } : {}), path: above?.path ?? "", params: above?.params ?? [] });
      const target = above?.id ? this.routes.get(above.id) : undefined;
      const components = this.routeViews(fact, file, `state ${name}`, target?.id, [name]);
      if (target) {
        target.componentIds = union(target.componentIds, components);
        // The child is the visible page of an abstract parent with the same URL.
        if (target.abstract && !fact.abstract) {
          target.abstract = false;
          target.name = name;
        }
      } else this.orphanViews.set(name, components);
      if (!fact.abstract) this.diagnose("info", "state-without-url", `State ${name} has no URL of its own: it can only be reached with an action`, file, fact.loc);
      return;
    }
    const own = parseRouteUrl(raw, fact.optionalParams);
    const path = own.absolute || !above ? own.path : joinPath(above.path, own.path);
    const params = own.absolute || !above ? own.params : [...above.params, ...own.params];
    const id = this.route(file, fact, { path, params }, above?.id, name);
    this.stateRoutes.set(name, { id, path, params });
    // Layout states without URL are also on screen.
    for (let p = parent; p && !this.stateRoutes.get(p)?.id; p = parentOf(states.get(p)!.fact)) {
      const layout = this.orphanViews.get(p) ?? [];
      const route = this.routes.get(id)!;
      route.componentIds = union(route.componentIds, layout);
      for (const c of layout) this.relate("route-renders", id, c, route.evidence);
    }
  }

  private readonly orphanViews = new Map<string, string[]>();

  private route(file: string, fact: RouteFact, url: { path: string; params: RouteParam[] }, parentId: string | undefined, name?: string): string {
    const path = normalizeRoutePattern(url.path);
    const id = routeId(path);
    const evidence = this.evidenceFor(file, fact.loc, name ?? path, { ...(fact.loose ? { confidence: "medium" as const } : {}), ...(fact.dynamicRedirect ? { note: "redirectTo is decided at runtime" } : {}) });
    if (fact.dynamicRedirect) this.raise("dynamic-route", "dynamic-redirect", `Route ${path} decides its redirection at runtime`, file, fact.loc, "info", { routes: [id] });
    const known = this.routes.get(id);
    if (known) {
      known.evidence = union(known.evidence, [evidence]);
      if (known.abstract && !fact.abstract) {
        known.abstract = false;
        if (name) known.name = name;
      } else if (!fact.abstract) this.diagnose("warning", "duplicate-route", `Several routes use ${path}`, file, fact.loc);
      known.lazy = known.lazy || fact.lazy || undefined;
      if (!known.lazy) delete known.lazy;
    } else {
      this.routes.set(id, {
        id, path, ...(name ? { name } : {}), params: url.params, ...(parentId && parentId !== id ? { parentId } : {}), abstract: fact.abstract,
        ...(fact.lazy ? { lazy: true } : {}), componentIds: [], origin: "static", evidence: [evidence],
      });
    }
    if (parentId) this.relate("route-child", parentId, id, [evidence]);
    const route = this.routes.get(id)!;
    if (fact.redirectTo) this.pendingRedirects.push({ route: id, fact, file });
    route.componentIds = union(route.componentIds, this.routeViews(fact, file, name ? `state ${name}` : `route ${path}`, id, name ? [name] : []));
    return id;
  }

  private readonly pendingRedirects: { route: string; fact: RouteFact; file: string }[] = [];

  private redirects(prefix: string): void {
    for (const { route, fact, file } of this.pendingRedirects) {
      const target = fixed(this.value(fact.redirectTo!, file));
      const path = fact.redirectKind === "state" ? this.stateRoutes.get(target ?? "")?.path : target;
      if (path) this.routes.get(route)!.redirectTo = normalizeRoutePattern(parseRouteUrl(path).path);
      else this.raise("dynamic-route", "redirect-not-found", `The redirection of ${this.routes.get(route)!.path} could not be resolved`, file, fact.loc, "info", { routes: [route] });
    }
    for (const [file, facts] of this.scripts) {
      for (const r of facts.redirects) {
        const to = r.toState ? this.stateRoutes.get(fixed(this.value(r.toState, file)) ?? "")?.path : r.to ? fixed(this.value(r.to, file)) : undefined;
        if (r.view) this.viewOwner(r.view, file, "not-found route", []);
        if (r.from) {
          const from = fixed(this.value(r.from, file));
          if (from === undefined || to === undefined) {
            this.raise("dynamic-route", "dynamic-redirect", "A URL redirection is decided at runtime", file, r.loc, "info");
            continue;
          }
          const parsed = parseRouteUrl(from);
          const path = normalizeRoutePattern(parsed.path);
          const id = routeId(path);
          const evidence = this.evidenceFor(file, r.loc, path);
          if (!this.routes.has(id)) this.routes.set(id, { id, path, params: parsed.params, abstract: false, redirectTo: normalizeRoutePattern(parseRouteUrl(to).path), componentIds: [], origin: "static", evidence: [evidence] });
        } else if (to !== undefined) this.diagnose("info", "default-route", `Any other URL goes to ${prefix}${normalizeRoutePattern(to)}`, file, r.loc);
        else if (!r.view) this.raise("dynamic-route", "dynamic-redirect", "The default route is decided at runtime", file, r.loc, "info");
      }
    }
  }

  private routeViews(fact: RouteFact, file: string, label: string, route: string | undefined, states: string[]): string[] {
    const out: string[] = [];
    for (const view of fact.views) {
      const rendered = this.viewOwner(view, file, label, states);
      for (const id of rendered) if (route) this.relate("route-renders", route, id, [this.evidenceFor(file, view.loc, label)]);
      out.push(...rendered);
    }
    if (fact.onEnter) {
      // A state that opens a dialog when it is entered: the dialog is its view.
      const unit = this.unitOf(fact.onEnter, file);
      if (unit && !this.unitNames.has(unit.id)) this.unitNames.set(unit.id, { name: `${label} onEnter`, file: unit.file, registered: false });
      for (const e of unit ? this.effects(unit, "") : []) {
        const id = e.type === "modal" ? this.modalIds.get(e.key) : undefined;
        if (!id) continue;
        if (route) this.relate("route-renders", route, id, this.components.get(id)!.evidence);
        this.owns(id, unit);
        out.push(id);
      }
    }
    for (const ref of fact.resolves) {
      const unit = this.unitOf(ref, file);
      if (!unit) continue;
      if (!this.unitNames.has(unit.id)) this.unitNames.set(unit.id, { name: `${label} resolve`, file: unit.file, registered: false });
      for (const id of out) this.owns(id, unit);
    }
    return [...new Set(out)];
  }

  /** Components that a view puts on screen. */
  private viewOwner(view: ViewFact, file: string, label: string, states: string[]): string[] {
    if (view.component) {
      const entry = this.directives.get(view.component);
      if (entry) return [entry.id];
      this.raise("unsupported-pattern", "component-not-found", `${label}: component ${view.component} is not registered in the repository`, file, view.loc);
      return [];
    }
    const templates = this.viewTemplates(view, file, label);
    const named = view.controller?.k === "name" && this.controllers.has(view.controller.name) ? view.controller.name : undefined;
    const evidence = this.evidenceFor(file, view.loc, label);
    const out: string[] = [];
    if (named) {
      const id = this.controllerId(named);
      const unit = this.unitOf({ k: "name", name: named }, file);
      const contexts: Context[] = [{ ...(unit ? { unit } : {}), as: view.controllerAs ?? "" }];
      out.push(id);
      for (const t of templates) {
        const component = this.components.get(id)!;
        if (!t.templateFile || !component.templateFile || component.templateFile === t.templateFile) {
          if (t.templateFile) component.templateFile = t.templateFile;
          this.render(t, id, contexts, states);
        } else {
          // The same controller with another template is another view.
          const other = this.component("view", t.templateFile, t.templateFile, evidence, t.templateFile);
          this.relate("component-contains", other, id, [evidence]);
          this.render(t, other, contexts, states);
          out.push(other);
        }
      }
      return out;
    }
    if (!view.controller && templates.length === 1 && view.inline) {
      // `template: '<contact-list></contact-list>'` renders the component itself.
      const html = view.inline;
      const uses = html.uses.map((u) => this.directives.get(u.tag)).filter((e): e is ComponentEntry => !!e);
      if (uses.length && !html.events.length && !html.includes.length && html.scopes.length === 1) {
        html.uses.forEach((u) => this.directives.get(u.tag)?.usages.push({ attrs: u.attrs, contexts: [] }));
        return [...new Set(uses.map((e) => e.id))];
      }
    }
    if (!templates.length && !view.controller) return [];
    for (const t of templates.length ? templates : [undefined]) {
      const name = t?.templateFile ?? label;
      const id = this.component("view", t?.templateFile ?? file, name, evidence, t?.templateFile);
      const unit = this.viewController(view, file, id, label);
      this.owns(id, unit);
      if (t) this.render(t, id, [{ ...(unit ? { unit } : {}), as: view.controllerAs ?? "" }], states);
      out.push(id);
    }
    return out;
  }

  // ---------- effects ----------

  /** Everything a method may cause, following local functions, services, imports and broadcasts. */
  private effects(unit: Unit, name: string, stack: string[] = []): Effect[] {
    const key = `${unit.id}|${name}`;
    const cached = this.effectCache.get(key);
    if (cached) return cached;
    if (stack.includes(key) || stack.length > MAX_CALL_DEPTH) {
      this.cuts++;
      return [];
    }
    const cuts = this.cuts;
    const method = Object.hasOwn(unit.fact.methods, name) ? unit.fact.methods[name]! : undefined;
    if (!method) return [];
    const next = [...stack, key];
    const out: Effect[] = method.sets.map((s) => ({ type: "set", name: s, unit: unit.id }));
    for (const op of method.ops) out.push(...this.opEffects(unit, op, next));
    const unique = new Map(out.map((e) => [effectKey(e), e]));
    const result = [...unique.values()];
    // Inside a cycle some calls were cut: that result is only valid for the method that started it.
    if (!stack.length || cuts === this.cuts) this.effectCache.set(key, result);
    return result;
  }

  private opEffects(unit: Unit, op: Op, stack: string[]): Effect[] {
    switch (op.op) {
      case "http":
        return [{ type: "http", unit, op: op.loc, method: op.method, url: op.url, trimParams: !!op.trimParams, at: { file: unit.file, loc: op.loc } }];
      case "nav":
        return [{ type: "nav", router: op.router, target: op.target, file: unit.file, loc: op.loc }];
      case "modal":
        return [{ type: "modal", key: place(unit.file, op.loc) }];
      case "broadcast":
        return (this.listeners.get(op.event) ?? []).flatMap((l) => this.effects(l.unit, l.method, stack));
      case "instance":
        return unit.fact.deps.flatMap((d) => this.resourceCall(d.token, op.method, { file: unit.file, loc: op.loc }) ?? []);
      case "call": {
        const args = op.args.map((a) => this.value(a, unit.file));
        const at = { file: unit.file, loc: op.loc };
        if (op.callee.k === "local") return this.applied(unit, op.callee.method, args, at, stack) ?? [];
        if (op.callee.k === "dep") return this.serviceCall(op.callee.token, op.callee.method, args, at, stack) ?? [];
        const found = this.exported(unit.file, op.callee.from, op.callee.name) ?? (op.callee.name === "default" ? this.exported(unit.file, op.callee.from, op.callee.method) : undefined);
        const target = found?.fact.k === "unit" ? this.unitOf({ k: "unit", key: found.fact.key }, found.file) : undefined;
        if (!target) return [];
        if (!this.unitNames.has(target.id)) this.unitNames.set(target.id, { name: op.callee.name === "default" ? basename(target.file).replace(/\.\w+$/, "") : op.callee.name, file: target.file, registered: false });
        return this.applied(target, Object.hasOwn(target.fact.methods, op.callee.method) ? op.callee.method : "", args, at, stack) ?? [];
      }
    }
  }

  private serviceCall(token: string, method: string, args: Sym[], at: { file: string; loc: Loc }, stack: string[]): Effect[] | undefined {
    const service = this.services.get(token);
    const unit = service?.registration.unit ? this.unitOf(service.registration.unit, service.file) : undefined;
    if (!unit) return undefined;
    return this.applied(unit, method, args, at, stack) ?? this.resourceCall(token, method, at);
  }

  private resourceCall(token: string, method: string, at: { file: string; loc: Loc }): Effect[] | undefined {
    const service = this.services.get(token);
    const unit = service?.registration.unit ? this.unitOf(service.registration.unit, service.file) : undefined;
    const resource = unit?.fact.resource;
    const action = resource && Object.hasOwn(resource.actions, method) ? resource.actions[method] : undefined;
    if (!unit || !resource || !action) return undefined;
    return [{ type: "http", unit, op: resource.loc, method: action.method, url: action.url ?? resource.url, trimParams: method === "query" || method === "save", at }];
  }

  /** Effects of a method called with known arguments. Only URLs still open take their values. */
  private applied(unit: Unit, name: string, args: Sym[], at: { file: string; loc: Loc }, stack: string[]): Effect[] | undefined {
    if (!Object.hasOwn(unit.fact.methods, name)) return undefined;
    const fns = unit.fact.methods[name]!.fns;
    return this.effects(unit, name, stack).map((e) => {
      if (e.type === "nav") return hasParameters(e.target) ? { ...e, target: substitute(e.target, fns, args) } : e;
      if (e.type !== "http" || !this.isOpen(e)) return e;
      const url = substitute(e.url, fns, args);
      const method = substitute(e.method, fns, args);
      const before = this.rowsOf(e).map((r) => r.id).join();
      const applied = { ...e, url, method };
      // The caller is the evidence only when it says something about the URL.
      return this.rowsOf(applied).map((r) => r.id).join() === before ? applied : { ...applied, at };
    });
  }

  private isOpen(e: Effect & { type: "http" }): boolean {
    if (!hasParameters(e.url) && !hasParameters(e.method)) return false;
    return this.verb(e.method, e.unit.file) === undefined || urlPatterns(this.value(e.url, e.unit.file)).some((p) => !p.resolved);
  }

  private verb(sym: Sym, file: string): HttpMethod | undefined {
    const value = this.value(sym, file);
    // `request({ url })`: the wrapper reads a method that the caller did not give.
    if (value.k === "var" && value.name === "undefined") return "GET";
    const text = fixed(value)?.toUpperCase();
    return text && METHODS.has(text) ? (text as HttpMethod) : undefined;
  }

  // ---------- requests ----------

  /** Unit → name and file of the inventory service that makes its requests. */
  private serviceOf(unit: Unit): { name: string; file: string } {
    const known = this.unitNames.get(unit.id);
    if (known?.registered) return { name: known.name, file: known.file };
    return { name: `${known?.name ?? basename(unit.file).replace(/\.\w+$/, "")}:$http`, file: known?.file ?? unit.file };
  }

  private rowsOf(e: Effect & { type: "http" }): { id: string; method: string; pattern: string; resolved: boolean }[] {
    const service = this.serviceOf(e.unit);
    const method = this.verb(e.method, e.unit.file) ?? "ANY";
    return urlPatterns(this.value(e.url, e.unit.file)).filter((p) => !/\.html?$/i.test(p.pattern)).map((p) => {
      const pattern = e.trimParams ? p.pattern.replace(/(\/:[A-Za-z_]\w*)+$/, "") || "/" : p.pattern;
      return { id: serviceCallId(serviceId(service.file, service.name), method, pattern), method, pattern, resolved: p.resolved };
    });
  }

  private collectCalls(handlers: Effect[][]): void {
    const all: (Effect & { type: "http" })[] = [];
    const add = (effects: Effect[]): void => {
      for (const e of effects) if (e.type === "http") all.push(e);
    };
    for (const unit of this.liveUnits()) for (const name of Object.keys(unit.fact.methods)) add(this.effects(unit, name));
    handlers.forEach(add);

    const byOp = new Map<string, (Effect & { type: "http" })[]>();
    for (const e of all) {
      const key = `${e.unit.id}|${place(e.unit.file, e.op)}|${JSON.stringify([e.trimParams])}`;
      byOp.set(key, [...(byOp.get(key) ?? []), e]);
    }
    for (const [, group] of [...byOp].sort(([a], [b]) => compare(a, b))) {
      // A wrapper (`request(method, path)`) is only listed on its own when no caller completes it.
      const complete = group.filter((e) => !this.isOpen(e));
      for (const e of complete.length ? complete : group) this.addCall(e);
    }
  }

  private addCall(e: Effect & { type: "http" }): void {
    const service = this.serviceOf(e.unit);
    for (const row of this.rowsOf(e)) {
      const evidence = this.evidenceFor(e.at.file, e.at.loc, service.name);
      const known = this.calls.get(row.id);
      if (known) {
        known.evidence.add(evidence);
        continue;
      }
      let unknown: string | undefined;
      if (!row.resolved) unknown = this.raise("dynamic-endpoint", "dynamic-endpoint", `${service.name}: the URL of a ${row.method} request is built at runtime (${row.pattern})`, e.at.file, e.at.loc);
      else if (row.method === "ANY") unknown = this.raise("dynamic-endpoint", "dynamic-method", `${service.name}: the method of a request to ${row.pattern} is decided at runtime`, e.at.file, e.at.loc);
      this.calls.set(row.id, { owner: e.unit, method: row.method, pattern: row.pattern, resolved: row.resolved, evidence: new Set([evidence]), ...(unknown ? { unknown } : {}) });
    }
  }

  private liveUnits(): Unit[] {
    const out = new Map<string, Unit>();
    for (const [file, facts] of this.scripts) {
      for (const r of facts.registrations) {
        const unit = r.unit ? this.unitOf(r.unit, file) : undefined;
        if (unit) out.set(unit.id, unit);
      }
    }
    for (const units of this.componentUnits.values()) for (const u of units) out.set(u.id, u);
    return [...out.values()].sort((a, b) => compare(a.id, b.id));
  }

  private serviceRelations(): void {
    for (const [component, units] of this.componentUnits) {
      for (const unit of units) {
        // Direct dependencies and, through them, the services they use.
        const seen = new Set<string>();
        const queue: { token: string; file: string; loc: Loc; via?: string }[] = unit.fact.deps.map((d) => ({ ...d, file: unit.file }));
        while (queue.length) {
          const d = queue.shift()!;
          const service = this.services.get(d.token);
          if (!service || seen.has(d.token)) continue;
          seen.add(d.token);
          const evidence = this.evidenceFor(d.file, d.loc, d.token, d.via ? { note: `Used through ${d.via}` } : {});
          this.relate("component-uses-service", component, serviceId(service.file, d.token), [evidence]);
          const target = service.registration.unit ? this.unitOf(service.registration.unit, service.file) : undefined;
          for (const inner of target?.fact.deps ?? []) queue.push({ ...inner, file: target!.file, via: d.via ?? d.token });
        }
        // Requests made without a registered service: `$http` in the controller or in an imported module.
        for (const name of Object.keys(unit.fact.methods)) {
          for (const e of this.effects(unit, name)) {
            if (e.type === "modal") {
              const modal = this.modalIds.get(e.key);
              if (modal) this.relate("component-contains", component, modal, this.components.get(modal)!.evidence);
            }
            if (e.type !== "http" || this.unitNames.get(e.unit.id)?.registered || !this.rowsOf(e).some((r) => this.calls.has(r.id))) continue;
            const service = this.serviceOf(e.unit);
            this.relate("component-uses-service", component, serviceId(service.file, service.name), [this.evidenceFor(e.at.file, e.at.loc, service.name)]);
          }
        }
      }
    }
  }

  // ---------- actions ----------

  private handlerEffects(p: PendingAction): Effect[] {
    if (p.event.nav) return [{ type: "nav", ...p.event.nav, file: p.file, loc: p.event.loc }];
    return this.expressionEffects(p.event, p.contexts, p.file, p.event.loc, 0);
  }

  private expressionEffects(expr: { calls: ExprCall[]; sets: string[] }, contexts: Context[], file: string, loc: Loc, depth: number): Effect[] {
    const out: Effect[] = [];
    for (const name of expr.sets) for (const c of contexts) if (c.unit) out.push({ type: "set", name, unit: c.unit.id });
    if (expr.sets.length && !contexts.some((c) => c.unit)) out.push(...expr.sets.map((name) => ({ type: "set" as const, name, unit: "" })));
    for (const call of expr.calls) out.push(...(this.callEffects(call, contexts, file, loc, depth) ?? [{ type: "lost", name: call.path.join(".") }]));
    return out;
  }

  /** undefined = the function is not in any controller that the template can see. */
  private callEffects(call: ExprCall, contexts: Context[], file: string, loc: Loc, depth: number): Effect[] | undefined {
    let path = call.path;
    while (path[0] === "this" || path[0] === "$parent") path = path.slice(1);
    const [head, ...rest] = path;
    if (!head || depth > 6) return undefined;
    if (head === "$state" && /^(go|transitionTo)$/.test(rest[0] ?? "")) return [{ type: "nav", router: "state", target: call.args[0] ?? runtime("state"), file, loc }];
    if (head === "$location" && /^(path|url)$/.test(rest[0] ?? "")) return [{ type: "nav", router: "url", target: call.args[0] ?? runtime("url"), file, loc }];
    if (LIBRARY_CALL.test(head) || LIBRARY_CALL.test(path[path.length - 1]!) || head === "$root" && !rest.length) return [];
    const at = { file, loc };
    for (const c of [...contexts].reverse()) {
      const aliased = !!c.as && head === c.as;
      const names = aliased ? rest : c.as && !c.unit ? [] : path;
      if (!names.length) continue;
      const [name, member2] = names as [string, string | undefined];
      if (c.unit && names.length === 1) {
        const effects = this.applied(c.unit, name, call.args, at, []);
        if (effects) return effects;
      }
      // `vm.api.remove(x)` with `vm.api = api`
      const prop = c.unit && Object.hasOwn(c.unit.fact.props, name) ? c.unit.fact.props[name] : undefined;
      if (member2 && prop?.k === "dep" && !prop.path.length) {
        const effects = this.serviceCall(prop.token, member2, call.args, at, []);
        if (effects) return effects;
      }
      // `vm.dialog.save()`: functions of nested objects are kept with the ones of the unit.
      if (c.unit && names.length === 2) {
        const effects = this.applied(c.unit, member2!, call.args, at, []);
        if (effects) return effects;
      }
      // `$ctrl.onDelete()`: what each parent passed to the `&` binding.
      const binding = c.component?.config?.bindings[name];
      if (binding && (aliased || c.component!.kind === "directive")) {
        return c.component!.usages.flatMap((u) => {
          const passed = u.attrs[binding.attr];
          return passed ? this.expressionEffects(passed, u.contexts, file, loc, depth + 1) : [];
        });
      }
    }
    // A directive without its own scope sees the one of the place where it is used.
    const component = contexts.find((c) => c.component?.kind === "directive")?.component;
    for (const u of component?.usages ?? []) {
      const effects = u.contexts.length ? this.callEffects(call, u.contexts, file, loc, depth + 1) : undefined;
      if (effects) return effects;
    }
    const name = head === "$root" ? rest[0]! : head;
    if (path.length === 1 && DIALOG_CALL.test(head)) return [];
    if (path.length > 1 && VALUE_CALL.test(path[path.length - 1]!)) return [];
    const root = path.length === 1 || head === "$root" ? this.rootMethods.get(name) : undefined;
    return root ? this.applied(root, name, call.args, at, []) : undefined;
  }

  private targets(effects: Effect[], file: string, states: string[]): ActionTarget[] {
    const out = new Map<string, ActionTarget>();
    const add = (t: ActionTarget): void => void out.set(JSON.stringify(t), t);
    for (const e of effects) {
      if (e.type === "http") {
        const rows = this.rowsOf(e).filter((r) => this.calls.has(r.id));
        for (const r of rows) add({ kind: "request", serviceCallId: r.id });
      } else if (e.type === "modal") {
        const id = this.modalIds.get(e.key);
        if (id) add({ kind: "modal", componentId: id });
      } else if (e.type === "set") {
        for (const m of this.inlineModals) if (m.triggers.includes(e.name) && (e.unit ? m.units.includes(e.unit) : m.file === file)) add({ kind: "modal", componentId: m.id });
      } else if (e.type === "nav") {
        for (const t of this.destinations(e, states)) add(t);
      }
    }
    return [...out.values()];
  }

  private destinations(e: Effect & { type: "nav" }, states: string[]): ActionTarget[] {
    const lost = (code: string, summary: string): ActionTarget => ({ kind: "unknown", unknownId: this.raise("dynamic-route", code, summary, e.file, e.loc, "info") });
    const out: ActionTarget[] = [];
    for (const parts of flatten(this.value(e.target, e.file))) {
      const text = parts.length === 1 && "text" in parts[0]! ? parts[0].text : parts.length ? undefined : "";
      if (e.router === "state") {
        if (text === undefined) {
          out.push(lost("dynamic-navigation", "A navigation chooses its state at runtime"));
          continue;
        }
        const names = /^[.^]/.test(text) ? states.map((s) => relativeState(s, text)) : [text];
        const found = names.map((n) => this.stateRoutes.get(n)?.id).filter((id): id is string => !!id);
        if (found.length) out.push(...found.map((routeId) => ({ kind: "route" as const, routeId })));
        else out.push(lost("state-not-found", `State ${text} has no known URL`));
        continue;
      }
      if (text !== undefined && /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(text)) continue; // another site
      const first = parts[0];
      if (!first || !("text" in first)) {
        out.push(lost("dynamic-navigation", "A navigation chooses its URL at runtime"));
        continue;
      }
      const route = matchRoute(parts, [...this.routes.values()].filter((r) => !r.abstract));
      if (route) out.push({ kind: "route", routeId: route.id });
      else if (this.routes.size) out.push(lost("route-not-found", `No known route matches ${flattenText(parts)}`));
    }
    return out;
  }

  private action(p: PendingAction, effects: Effect[]): void {
    const { event, file } = p;
    const targets = this.targets(effects, file, p.states);
    if (event.invalid) this.raise("unsupported-pattern", "expression-syntax-error", `The expression of ${event.attr} could not be read`, file, event.loc, "info");
    for (const e of effects) {
      if (e.type === "lost") targets.push({ kind: "unknown", unknownId: this.raise("unsupported-pattern", "handler-not-found", `${e.name}() is not in any controller that this template can see`, file, event.loc, "info") });
    }
    const evidence = this.evidenceFor(file, event.loc, event.attr, event.conditions.length ? { note: `Visible when: ${event.conditions.join(" && ")}` } : {});
    this.addAction(p.owner, event.event, event.handler, event.locator, evidence, dedupe(targets));
  }

  private addAction(owner: string, event: InventoryAction["event"], handler: string, locator: InventoryAction["locator"], evidence: string, targets: ActionTarget[]): void {
    const id = actionId(owner, event, handler, locator);
    const requests = targets.flatMap((t) => (t.kind === "request" ? [this.calls.get(t.serviceCallId)!] : []));
    const harmless = (c: CallRow): boolean => ["GET", "HEAD", "OPTIONS"].includes(c.method) || (c.method === "POST" && HARMLESS_POST.test(c.pattern.replace(/:\w+/g, "")));
    const mutates = requests.some((c) => !harmless(c));
    // Without a known destination the name is the only hint, and running a deletion by mistake is worse.
    const destructive = mutates || (event !== "navigate" && targets.some((t) => t.kind === "unknown") && DESTRUCTIVE_WORD.test(handler));
    const known = this.actions.get(id);
    if (known) {
      known.candidateTargets = dedupe([...known.candidateTargets, ...targets]);
      known.destructive ||= destructive;
      known.evidence = union(known.evidence, [evidence]);
    } else {
      this.actions.set(id, { id, componentId: owner, event, handler, ...(locator && Object.keys(locator).length ? { locator } : {}), candidateTargets: dedupe(targets), destructive, origin: "static", evidence: [evidence] });
    }
    for (const t of targets) {
      const to = t.kind === "route" ? t.routeId : t.kind === "modal" ? t.componentId : t.kind === "request" ? t.serviceCallId : undefined;
      if (to) this.relate("action-triggers", id, to, [evidence]);
    }
  }

  private domListeners(): { owner: string; event: InventoryAction["event"]; handler: string; effects: Effect[]; file: string; loc: Loc }[] {
    const events: Record<string, InventoryAction["event"]> = { click: "click", submit: "submit", change: "change", input: "input", keydown: "input", keyup: "input", keypress: "input" };
    const out: ReturnType<Linker["domListeners"]> = [];
    for (const [owner, units] of this.componentUnits) {
      for (const unit of units) {
        for (const l of unit.fact.domListeners) {
          if (l.event.startsWith("$")) continue;
          out.push({ owner, event: events[l.event] ?? "custom", handler: `element.on("${l.event}")`, effects: this.effects(unit, l.method), file: unit.file, loc: l.loc });
        }
      }
    }
    return out;
  }

  // ---------- output ----------

  private leftovers(): void {
    for (const [file, html] of this.pages) {
      if (this.usedTemplates.has(file) || !(html.events.length || html.includes.length || html.scopes.length > 1)) continue;
      this.diagnose("info", "template-not-used", "No route, component or dialog that could be read uses this template", file, html.scopes[0]!.loc);
    }
    if (!this.routes.size) {
      const router = this.scripts.find(([, f]) => f.unknowns.some((u) => u.category === "dynamic-route"));
      if (!router && this.scripts[0]) this.diagnose("warning", "no-routes", "No ngRoute or ui-router routes were found", this.scripts[0][0], { line: 1, column: 1, endLine: 1, endColumn: 1, hash: contentHash("") });
    }
  }

  private output(routePrefix: AppInventory["routePrefix"]): LinkOutput {
    const services = new Map<string, InventoryService>();
    for (const [name, { file, registration }] of this.services) {
      const id = serviceId(file, name);
      services.set(id, { id, name, file, calls: [], origin: "static", evidence: [this.evidenceFor(file, registration.loc, name, { confidence: registration.rooted ? "high" : "medium" })] });
    }
    for (const [id, row] of this.calls) {
      const s = this.serviceOf(row.owner);
      const sid = serviceId(s.file, s.name);
      const evidence = [...row.evidence].sort(compare);
      if (!services.has(sid)) services.set(sid, { id: sid, name: s.name, file: s.file, calls: [], origin: "static", evidence: [this.evidenceFor(row.owner.file, row.owner.fact.loc, s.name)] });
      const call: ServiceCall = { id, method: row.method as ServiceCall["method"], urlPattern: row.pattern, resolved: row.resolved, ...(row.unknown ? { unknownId: row.unknown } : {}), evidence };
      services.get(sid)!.calls.push(call);
    }
    for (const s of services.values()) s.calls.sort((a, b) => compare(`${a.urlPattern} ${a.method}`, `${b.urlPattern} ${b.method}`));
    const by = <T>(items: Iterable<T>, key: (t: T) => string): T[] => [...items].sort((a, b) => compare(key(a), key(b)));
    const unknowns = by(this.unknowns.values(), (u) => u.id);
    const position = (file: string | undefined, r: SourceRange | undefined): string => `${file ?? ""}:${String(r?.startLine ?? 0).padStart(7, "0")}:${String(r?.startColumn ?? 0).padStart(5, "0")}`;
    return {
      inventory: {
        schemaVersion: CONTRACTS_VERSION, repoId: this.input.repoId, commit: this.input.commit, adapter: this.input.adapter, routePrefix,
        routes: by(this.routes.values(), (r) => r.path),
        components: by(this.components.values(), (c) => `${c.kind} ${c.name} ${c.file ?? ""}`),
        actions: by(this.actions.values(), (a) => { const e = this.evidence.get(a.evidence[0]!); return `${position(e?.file, e?.range)} ${a.id}`; }),
        services: by(services.values(), (s) => `${s.name} ${s.file ?? ""}`),
        relations: by(this.relations.values(), (r) => `${r.kind} ${r.from} ${r.to}`),
        evidence: by(this.evidence.values(), (e) => `${position(e.file, e.range)} ${e.id}`),
        unknownIds: unknowns.map((u) => u.id),
      },
      unknowns,
      diagnostics: by([...this.input.extraDiagnostics, ...this.diagnostics.values()], (d) => `${position(d.file, d.range)} ${d.code} ${d.message}`),
    };
  }
}

function union(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])].sort(compare);
}

function dedupe(targets: ActionTarget[]): ActionTarget[] {
  return [...new Map(targets.map((t) => [JSON.stringify(t), t])).entries()].sort(([a], [b]) => compare(a, b)).map(([, t]) => t);
}

function effectKey(e: Effect): string {
  if (e.type === "http") return JSON.stringify([e.type, e.unit.id, place("", e.op), e.method, e.url, e.trimParams, place(e.at.file, e.at.loc)]);
  if (e.type === "nav") return JSON.stringify([e.type, e.router, e.target, place(e.file, e.loc)]);
  return JSON.stringify(e);
}

const parentOf = (fact: RouteFact): string | undefined => fact.parent ?? (fact.name!.includes(".") ? fact.name!.slice(0, fact.name!.lastIndexOf(".")) : undefined);

/** `^` goes up one level, `.x` goes down: `^.detail` from `app.list` is `app.detail`. */
function relativeState(current: string, reference: string): string {
  let base = current;
  let rest = reference;
  while (rest.startsWith("^")) {
    base = base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : "";
    rest = rest.slice(1);
    if (rest.startsWith(".^")) rest = rest.slice(1);
  }
  const tail = rest.replace(/^\./, "");
  return [base, tail].filter(Boolean).join(".");
}

/** With `#` URLs, a link such as `/logout` loads another page: it is not a navigation inside the app. */
const leavesApp = (event: HtmlEvent, prefix: string): boolean => event.nav?.router === "url" && prefix !== "" && !/^(#|\{\{)/.test(event.handler);

const flattenText = (parts: ReturnType<typeof flatten>[number]): string => parts.map((p) => ("text" in p ? p.text : `{${p.hole}}`)).join("");

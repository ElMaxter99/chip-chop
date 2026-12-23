// Per-file facts: what ONE file says, with no knowledge of the others and no commit in them.
// They only depend on the path and content, so they are reused between commits by content hash
// (see analysis-cache.ts). linker.ts joins them into the AppInventory of a commit.

export interface Loc {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  /** contentHash of the fragment, for Unknown.fragments. */
  hash: string;
}

/**
 * A value as far as it can be known without running the code. `var` and `par` are runtime values:
 * the linker turns them into route/URL parameters or into an Unknown, never into a guess.
 */
export type Sym =
  | { k: "str"; v: string }
  | { k: "cat"; parts: Sym[] }
  | { k: "alt"; options: Sym[] }
  | { k: "obj"; props: Record<string, Sym> }
  | { k: "var"; name: string }
  /** First value of a view model property. If a template can change it, it is a runtime value. */
  | { k: "first"; name: string; v: string }
  /** Parameter `index` of the function `fn` (its key in the file), or a member of it: callers may give it a value. */
  | { k: "par"; fn: string; index: number; path: string[]; name: string }
  /** Member of an injected service, constant or value. */
  | { k: "dep"; token: string; path: string[] }
  | { k: "imp"; from: string; name: string; path: string[] };

export type UnitRef =
  | { k: "unit"; key: string }
  | { k: "imp"; from: string; name: string }
  | { k: "name"; name: string };

export type Callee =
  | { k: "local"; method: string }
  | { k: "dep"; token: string; method: string }
  | { k: "imp"; from: string; name: string; method: string };

export type Op = { loc: Loc } & (
  | { op: "http"; method: Sym; url: Sym; trimParams?: boolean; via: string }
  | { op: "nav"; router: "state" | "url"; target: Sym }
  | { op: "modal"; via: string; view?: ViewFact; label: string }
  | { op: "call"; callee: Callee; args: Sym[] }
  /** `item.$save()` on a $resource instance: which resource is only known by the injected ones. */
  | { op: "instance"; method: string }
  | { op: "broadcast"; event: string }
);

export interface MethodFact {
  /** Keys of the functions merged under this name, to match `par` symbols with call arguments. */
  fns: string[];
  ops: Op[];
  /** Properties of the view model that get a truthy or unknown value: they can open inline dialogs. */
  sets: string[];
}

export interface ResourceFact {
  url: Sym;
  actions: Record<string, { method: Sym; url?: Sym }>;
  loc: Loc;
}

/** A function or class with injected dependencies. Method "" is what runs when it is created. */
export interface UnitFact {
  loc: Loc;
  deps: { token: string; loc: Loc }[];
  methods: Record<string, MethodFact>;
  props: Record<string, Sym>;
  resource?: ResourceFact;
  /** Listener methods by `$on` event name. */
  listeners: { event: string; method: string; loc: Loc }[];
  /** DOM listeners bound by a directive on its own element. */
  domListeners: { event: string; method: string; loc: Loc }[];
}

export interface ViewFact {
  loc: Loc;
  templateUrl?: Sym;
  /** Inline template already parsed. */
  inline?: HtmlFacts;
  /** `template` that is not a literal (e.g. an imported .html file). */
  template?: Sym;
  controller?: UnitRef;
  controllerAs?: string;
  component?: string;
  /** Something that decides the view at runtime (templateProvider, controllerProvider...). */
  dynamic?: string;
}

export interface ComponentConfig extends ViewFact {
  /** Isolated scope / bindings: name → `&`, `<`, `=`, `@`, with the attribute name. */
  bindings: Record<string, { mode: string; attr: string }>;
  /** Directives: where it can be used (`E`, `A`, `C`). */
  restrict?: string;
}

export type RegistrationType = "controller" | "component" | "directive" | "service" | "run" | "config";

export interface RegistrationFact {
  type: RegistrationType;
  name: string;
  loc: Loc;
  /** false when the receiver could not be traced to `angular.module(...)`. */
  rooted: boolean;
  unit?: UnitRef;
  config?: ComponentConfig;
  configImport?: { from: string; name: string };
}

export interface RouteFact {
  router: "ngRoute" | "ui-router";
  /** ngRoute path or ui-router url. undefined = the state declares none. */
  url?: Sym;
  name?: string;
  parent?: string;
  /** `parent: appState`, with the object of the state in another file. */
  parentRef?: StateRef;
  abstract: boolean;
  lazy: boolean;
  /** `name.**`: announces a state that another file registers when it is loaded. */
  future?: boolean;
  /** Recognized by its shape: the object that registers it could not be traced to ui-router. */
  loose?: boolean;
  redirectTo?: Sym;
  redirectKind?: "url" | "state";
  dynamicRedirect?: boolean;
  views: ViewFact[];
  resolves: UnitRef[];
  onEnter?: UnitRef;
  /** ui-router `params: { id: { value|squash } }` and ngRoute `:id?`. */
  optionalParams: string[];
  loc: Loc;
}

/** A state, or a list of them, that another file exports. */
export interface StateRef {
  from: string;
  /** `*` = the whole module. */
  name: string;
  path: string[];
}

/** `unread`: an element of the list that could not be read. */
export type StateEntry = RouteFact | { ref: StateRef } | { unread: true };

export interface UnknownFact {
  category: "dynamic-route" | "dynamic-endpoint" | "unresolved-template" | "auth-flow" | "unsupported-pattern";
  code: string;
  summary: string;
  severity: "blocker" | "degraded" | "info";
  loc: Loc;
}

export interface NoteFact {
  code: string;
  message: string;
  loc: Loc;
}

export type ExportFact =
  | { k: "unit"; key: string }
  | { k: "value"; value: Sym }
  | { k: "config"; config: ComponentConfig }
  | { k: "imp"; from: string; name: string };

export interface JsFacts {
  type: "js";
  parse: "ok" | "recovered" | "loose";
  syntaxError?: { message: string; loc: Loc };
  usesAngular: boolean;
  registrations: RegistrationFact[];
  units: Record<string, UnitFact>;
  constants: { name: string; value: Sym; loc: Loc }[];
  routes: RouteFact[];
  /** States registered here and defined in another file. `name`: the one given in `.state("name", config)`. */
  stateImports: { ref: StateRef; name?: string; loc: Loc }[];
  /** State objects this file exports, registered or not, by export name and property (`states.home`). */
  stateExports: Record<string, StateEntry[]>;
  redirects: { from?: Sym; to?: Sym; toState?: Sym; view?: ViewFact; loc: Loc }[];
  /** `$templateCache.put(id, html)`. */
  templates: { id: string; html: HtmlFacts; loc: Loc }[];
  exports: Record<string, ExportFact>;
  /** `HtmlFacts.models` of the inline templates. */
  models: string[];
  location: { html5Mode?: boolean | "dynamic"; hashPrefix?: string | "dynamic"; loc: Loc }[];
  unknowns: UnknownFact[];
  notes: NoteFact[];
}

export interface LocatorFact {
  testId?: string;
  role?: string;
  name?: string;
  selector?: string;
}

/** One call found in a template expression: `vm.remove(contact)` → path ["vm", "remove"]. */
export interface ExprCall {
  path: string[];
  args: Sym[];
}

export interface HtmlScope {
  parent: number;
  kind: "root" | "controller" | "modal";
  controller?: string;
  as?: string;
  modalName?: string;
  /** Names used by the condition that shows an inline dialog. */
  modalTriggers?: string[];
  loc: Loc;
}

export interface HtmlEvent {
  event: "click" | "submit" | "change" | "input" | "custom" | "navigate";
  attr: string;
  handler: string;
  calls: ExprCall[];
  sets: string[];
  /** Only for `navigate`. */
  nav?: { router: "state" | "url"; target: Sym };
  invalid?: boolean;
  locator?: LocatorFact;
  /** Enclosing ng-if/ng-show/ng-hide/ng-switch conditions, outermost first. */
  conditions: string[];
  scope: number;
  loc: Loc;
}

export interface HtmlUse {
  /** Normalized (camelCase) tag name. */
  tag: string;
  /** Normalized attribute names that may be directives. */
  names: string[];
  attrs: Record<string, { source: string; calls: ExprCall[]; sets: string[] }>;
  scope: number;
  loc: Loc;
}

export interface HtmlFacts {
  type: "html";
  /** A whole page (`<html>`), not a fragment. */
  document: boolean;
  ngApp: boolean;
  outlet: boolean;
  /** Last name of what the page lets the user change: `ng-model` and assignments in events. */
  models: string[];
  scripts: string[];
  scopes: HtmlScope[];
  events: HtmlEvent[];
  uses: HtmlUse[];
  includes: { target?: Sym; scope: number; loc: Loc }[];
  /** `<script type="text/ng-template" id="...">`. */
  templates: { id: string; html: HtmlFacts; loc: Loc }[];
}

export type FileFacts = JsFacts | HtmlFacts;

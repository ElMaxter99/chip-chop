import {
  CONTRACTS_VERSION, actionId, componentId, contentHash, evidenceId, normalizeRoutePattern, routeId, serviceCallId, serviceId, unknownId,
  type ActionTarget, type AdapterRef, type AppInventory, type CommitSha, type ComponentKind, type Confidence, type Diagnostic, type Evidence, type HttpMethod,
  type InventoryAction, type InventoryComponent, type InventoryRelation, type InventoryRoute, type InventoryService, type LocatorHint, type RelationKind,
  type RouteParam, type ServiceCall, type SourceRange, type Unknown, type UnknownCategory, type UnknownSeverity,
} from "../../contracts/index.js";
import type { Loc, Sym } from "../angularjs/facts.js";
import { fixed, flatten, redacted, urlPatterns } from "../angularjs/symbols.js";
import { joinPath, matchRoute } from "../angularjs/urls.js";
import type { Effect, Owner, Place } from "./effects.js";
import { partsText } from "./values.js";

const METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
/** POST requests that open a session or ask for data instead of changing it, by the fixed part of the URL. */
const HARMLESS_POST = /(log-?in|log-?out|sign-?in|sign-?out|auth|token|session|search|query|filter|refresh)(\/|$|\*)/i;
const DESTRUCTIVE_WORD = /(^|[^a-z])(delete|remove|destroy|erase|purge|discard|wipe)|(Delete|Remove|Destroy|Erase|Purge)/;

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const union = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])].sort(compare);
const range = (loc: Loc): SourceRange => ({ startLine: loc.line, startColumn: loc.column, endLine: loc.endLine, endColumn: loc.endColumn });
const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
const spot = (p: Place): string => `${p.module.path}:${p.loc.line}:${p.loc.column}:${p.loc.endLine}:${p.loc.endColumn}`;

/** Where a fact is written. Templates have no module, only a file. */
export interface At { file: string; loc: Loc; loose?: boolean }
export const at = (p: Place): At => ({ file: p.module.path, loc: p.loc, loose: p.module.parsed.quality === "loose" });

interface PendingAction { owner: string; event: InventoryAction["event"]; handler: string; locator?: LocatorHint; at: At; effects: Effect[]; base?: string; note?: string }

export interface RouteInput {
  path: string; params: RouteParam[]; at: At; name?: string; parent?: string; abstract?: boolean; lazy?: boolean; redirectTo?: string; componentIds?: string[]; note?: string;
}

/** Gathers what an analysis finds and writes the inventory of one commit, always in the same order. */
export class InventoryBuilder {
  readonly components = new Map<string, InventoryComponent>();
  readonly routes = new Map<string, InventoryRoute>();
  private readonly evidence = new Map<string, Evidence>();
  private readonly unknowns = new Map<string, Unknown>();
  private readonly diagnostics = new Map<string, Diagnostic>();
  private readonly actions = new Map<string, InventoryAction>();
  private readonly relations = new Map<string, InventoryRelation>();
  private readonly services = new Map<string, InventoryService>();
  private readonly calls = new Map<string, { service: string; call: ServiceCall }>();
  private readonly pending: PendingAction[] = [];
  private readonly uses: { component: string; effects: Effect[] }[] = [];
  private readonly loose: Effect[][] = [];
  private redirects: { route: string; to: string; overLayout?: boolean }[] = [];

  constructor(private readonly input: { commit: CommitSha; repoId: string; adapter: AdapterRef; producer: string }, private readonly modalId: (e: Effect & { kind: "modal" }) => string | undefined) {}

  evidenceFor(p: At, symbol?: string, options: { note?: string; confidence?: Confidence } = {}): string {
    const base = { origin: "static" as const, kind: "source" as const, commit: this.input.commit, file: p.file, range: range(p.loc), ...(symbol ? { symbol: clip(symbol, 200) } : {}) };
    const id = evidenceId(base);
    if (!this.evidence.has(id)) this.evidence.set(id, { id, ...base, confidence: p.loose ? "low" : options.confidence ?? "high", verification: "unverified", ...(options.note ? { note: clip(options.note, 500) } : {}) });
    return id;
  }

  raise(category: UnknownCategory, code: string, summary: string, p: At, severity: UnknownSeverity = "degraded", routes: string[] = []): string {
    const fragments = [{ file: p.file, range: range(p.loc), hash: p.loc.hash }];
    const id = unknownId(category, fragments);
    const known = this.unknowns.get(id);
    if (known) {
      const all = union(known.blocks.routes ?? [], routes);
      if (all.length) known.blocks.routes = all;
      return id;
    }
    const evidence = [this.evidenceFor(p, undefined, { confidence: "low" })];
    this.unknowns.set(id, {
      schemaVersion: CONTRACTS_VERSION, id, category, summary: clip(summary, 300), producer: this.input.producer, fragments, evidence,
      blocks: routes.length ? { routes: union([], routes) } : {}, severity, status: "open", contextHash: contentHash(fragments), attempts: [],
    });
    this.diagnose(severity === "info" ? "info" : "warning", code, summary, p, evidence);
    return id;
  }

  diagnose(level: Diagnostic["level"], code: string, message: string, p?: At, evidence?: string[]): void {
    const key = `${code}|${p?.file}|${p?.loc.line}:${p?.loc.column}|${message}`;
    if (!this.diagnostics.has(key)) this.diagnostics.set(key, { level, code, message, ...(p ? { file: p.file, range: range(p.loc) } : {}), ...(evidence ? { evidence } : {}) });
  }

  relate(kind: RelationKind, from: string, to: string, evidence: string[]): void {
    if (from === to) return;
    const key = `${kind}|${from}|${to}`;
    const known = this.relations.get(key);
    if (known) known.evidence = union(known.evidence, evidence);
    else this.relations.set(key, { from, to, kind, origin: "static", evidence: union([], evidence) });
  }

  component(kind: ComponentKind, file: string, name: string, p: At, templateFile?: string): string {
    const id = componentId(kind, file, name);
    if (!this.components.has(id)) this.components.set(id, { id, kind, name, file, ...(templateFile ? { templateFile } : {}), origin: "static", evidence: [this.evidenceFor(p, name)] });
    return id;
  }

  // ---------- routes ----------

  route(input: RouteInput): string {
    const path = normalizeRoutePattern(input.path);
    const id = routeId(path);
    const evidence = this.evidenceFor(input.at, input.name ?? path, input.note ? { note: input.note } : {});
    const known = this.routes.get(id);
    if (known) {
      known.evidence = union(known.evidence, [evidence]);
      known.componentIds = union(known.componentIds, input.componentIds ?? []);
      // A layout whose own address, the index, only goes somewhere else.
      if (known.abstract && input.redirectTo !== undefined && !this.redirects.some((r) => r.route === id)) this.redirects.push({ route: id, to: input.redirectTo, overLayout: true });
      else if (input.redirectTo === undefined && !input.abstract) this.redirects = this.redirects.filter((r) => r.route !== id || !r.overLayout);
      if (known.abstract && !input.abstract) known.abstract = false;
      // The page is worth more than a redirection written for the same address by another layout.
      if (known.redirectTo !== undefined && input.redirectTo === undefined && !input.abstract) delete known.redirectTo;
      if (input.name && !known.name) known.name = input.name;
      if (input.lazy) known.lazy = true;
    } else {
      this.routes.set(id, {
        id, path, ...(input.name ? { name: input.name } : {}), params: input.params, ...(input.parent && input.parent !== id ? { parentId: input.parent } : {}), abstract: !!input.abstract,
        ...(input.lazy ? { lazy: true } : {}), componentIds: union([], input.componentIds ?? []), origin: "static", evidence: [evidence],
      });
      if (input.redirectTo !== undefined) this.redirects.push({ route: id, to: input.redirectTo });
    }
    if (input.parent) this.relate("route-child", input.parent, id, [evidence]);
    for (const c of input.componentIds ?? []) this.relate("route-renders", id, c, [evidence]);
    return id;
  }

  renders(route: string, components: string[]): void {
    const known = this.routes.get(route);
    if (!known) return;
    known.componentIds = union(known.componentIds, components);
    for (const c of components) this.relate("route-renders", route, c, known.evidence);
  }

  // ---------- requests and actions ----------

  /** What a component does by itself: when it starts, when its data changes. */
  use(component: string, effects: Effect[]): void {
    if (effects.length) this.uses.push({ component, effects });
  }

  /** Requests of code that nobody known calls. */
  unreached(effects: Effect[]): void {
    if (effects.length) this.loose.push(effects);
  }

  action(action: PendingAction): void {
    this.pending.push(action);
  }

  private verb(sym: Sym): HttpMethod | "ANY" {
    if (sym.k === "var" && sym.name === "undefined") return "GET";
    const text = fixed(sym)?.toUpperCase();
    return text && METHODS.has(text) ? (text as HttpMethod) : "ANY";
  }

  private rows(e: Effect & { kind: "http" }): { method: HttpMethod | "ANY"; pattern: string; resolved: boolean }[] {
    return urlPatterns(e.url).filter((p) => !/^(data|blob):/.test(p.pattern)).map((p) => ({ method: this.verb(e.method), ...p }));
  }

  private readonly shapes = new Map<string, string>();
  private readonly kept = new Map<string, Set<string>>();

  private service(owner: Owner): string {
    const file = owner.module.path;
    const id = serviceId(file, owner.name);
    if (!this.services.has(id)) this.services.set(id, { id, name: owner.name, file, calls: [], origin: "static", evidence: [this.evidenceFor({ file, loc: owner.loc, loose: owner.module.parsed.quality === "loose" }, owner.name)] });
    return id;
  }

  private collectCalls(): void {
    const all = [...this.uses.map((u) => u.effects), ...this.pending.map((p) => p.effects), ...this.loose].flat().filter((e): e is Effect & { kind: "http" } => e.kind === "http");
    const byOp = new Map<string, (Effect & { kind: "http" })[]>();
    for (const e of all) byOp.set(spot(e.op), [...(byOp.get(spot(e.op)) ?? []), e]);
    for (const [, group] of [...byOp].sort(([a], [b]) => compare(a, b))) {
      const open = (e: Effect & { kind: "http" }): boolean => this.rows(e).some((r) => !r.resolved || r.method === "ANY");
      const complete = group.filter((e) => !open(e));
      // A wrapper (`request(path)`) is only listed on its own when no caller completes it.
      const wrapper = (e: Effect & { kind: "http" }): boolean => open(e) && spot(e.at) === spot(e.op);
      for (const e of complete.length ? group.filter((g) => !wrapper(g)) : group) this.addCall(e);
    }
  }

  private addCall(e: Effect & { kind: "http" }): void {
    const service = this.service(e.owner);
    for (const row of this.rows(e)) {
      // The same request asked for from two places, `/users/:id` and `/users/:userId`, is one.
      const shape = `${service}|${row.method}|${row.pattern.replace(/:\w+/g, ":")}`;
      row.pattern = this.shapes.get(shape) ?? row.pattern;
      this.shapes.set(shape, row.pattern);
      const id = serviceCallId(service, row.method, row.pattern);
      const evidence = this.evidenceFor(at(e.at), e.owner.name);
      this.kept.set(this.effectKey(e), (this.kept.get(this.effectKey(e)) ?? new Set()).add(id));
      const known = this.calls.get(id);
      if (known) {
        known.call.evidence = union(known.call.evidence, [evidence]);
        continue;
      }
      let unknown: string | undefined;
      if (!row.resolved) unknown = this.raise("dynamic-endpoint", "dynamic-endpoint", `${e.owner.name}: the URL of a ${row.method} request is built at runtime (${row.pattern})`, at(e.at));
      else if (row.method === "ANY") unknown = this.raise("dynamic-endpoint", "dynamic-method", `${e.owner.name}: the method of a request to ${row.pattern} is decided at runtime`, at(e.at));
      this.calls.set(id, { service, call: { id, method: row.method, urlPattern: row.pattern, resolved: row.resolved, ...(unknown ? { unknownId: unknown } : {}), evidence: [evidence] } });
    }
  }

  private effectKey(e: Effect & { kind: "http" }): string {
    return `${spot(e.op)}|${spot(e.at)}|${JSON.stringify([e.method, e.url])}`;
  }

  private targets(p: PendingAction): ActionTarget[] {
    const out: ActionTarget[] = [];
    for (const e of p.effects) {
      if (e.kind === "http") for (const id of this.kept.get(this.effectKey(e)) ?? []) out.push({ kind: "request", serviceCallId: id });
      else if (e.kind === "modal") {
        const id = this.modalId(e);
        if (id) out.push({ kind: "modal", componentId: id });
      } else out.push(...this.destinations(e, p.base ?? "/"));
    }
    return [...new Map(out.map((t) => [JSON.stringify(t), t])).entries()].sort(([a], [b]) => compare(a, b)).map(([, t]) => t);
  }

  private destinations(e: Effect & { kind: "nav" }, base: string): ActionTarget[] {
    const lost = (code: string, summary: string): ActionTarget => ({ kind: "unknown", unknownId: this.raise("dynamic-route", code, summary, at(e.at), "info") });
    const out: ActionTarget[] = [];
    const pages = [...this.routes.values()].filter((r) => !r.abstract);
    for (const raw of flatten(e.target)) {
      const first = raw[0];
      if (first && "text" in first && /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(first.text)) continue; // another site
      if (first && !("text" in first)) {
        out.push(lost("dynamic-navigation", "A navigation chooses its URL at runtime"));
        continue;
      }
      let parts = raw;
      const text = first?.text ?? "";
      if (!/^[/#?]/.test(text)) {
        const path = relativePath(e.relative ?? base, text);
        parts = [{ text: text.endsWith("/") && !path.endsWith("/") ? `${path}/` : path }, ...raw.slice(1)];
      }
      else if (/^[?#]/.test(text)) parts = [{ text: e.relative ?? base }];
      const route = matchRoute(parts, pages);
      if (route) out.push({ kind: "route", routeId: route.id });
      else if (pages.length > 1) out.push(lost("route-not-found", `No known route matches ${partsText(parts)}`));
    }
    return out;
  }

  private addActions(): void {
    for (const p of this.pending) {
      const targets = this.targets(p);
      const handler = redacted(clip(p.handler.replace(/\s+/g, " ").trim(), 300));
      const locator = p.locator && Object.keys(p.locator).length ? p.locator : undefined;
      const id = actionId(p.owner, p.event, handler, locator);
      const evidence = this.evidenceFor(p.at, p.event, p.note ? { note: p.note } : {});
      const requests = targets.flatMap((t) => (t.kind === "request" ? [this.calls.get(t.serviceCallId)!.call] : []));
      const harmless = (c: ServiceCall): boolean => ["GET", "HEAD", "OPTIONS"].includes(c.method) || (c.method === "POST" && HARMLESS_POST.test(c.urlPattern.replace(/:\w+/g, "")));
      // Without a known destination the name is the only hint, and running a deletion by mistake is worse.
      const destructive = requests.some((c) => !harmless(c)) || (p.event !== "navigate" && !targets.some((t) => t.kind !== "unknown") && DESTRUCTIVE_WORD.test(`${handler} ${locator?.name ?? ""} ${locator?.testId ?? ""}`));
      const known = this.actions.get(id);
      if (known) {
        known.candidateTargets = [...new Map([...known.candidateTargets, ...targets].map((t) => [JSON.stringify(t), t])).entries()].sort(([a], [b]) => compare(a, b)).map(([, t]) => t);
        known.destructive ||= destructive;
        known.evidence = union(known.evidence, [evidence]);
      } else this.actions.set(id, { id, componentId: p.owner, event: p.event, handler, ...(locator ? { locator } : {}), candidateTargets: targets, destructive, origin: "static", evidence: [evidence] });
      for (const t of targets) {
        const to = t.kind === "route" ? t.routeId : t.kind === "modal" ? t.componentId : t.kind === "request" ? t.serviceCallId : undefined;
        if (to) this.relate("action-triggers", id, to, [evidence]);
      }
    }
  }

  private serviceRelations(): void {
    for (const { component, effects } of [...this.uses, ...this.pending.map((p) => ({ component: p.owner, effects: p.effects }))]) {
      for (const e of effects) {
        if (e.kind === "modal") {
          const id = this.modalId(e);
          if (id) this.relate("component-contains", component, id, [this.evidenceFor(at(e.at))]);
        }
        if (e.kind !== "http" || !this.kept.has(this.effectKey(e))) continue;
        this.relate("component-uses-service", component, this.service(e.owner), [this.evidenceFor(at(e.at), e.owner.name)]);
      }
    }
  }

  output(routePrefix: string, extra: Diagnostic[]): { inventory: AppInventory; unknowns: Unknown[]; diagnostics: Diagnostic[] } {
    for (const { route, to, overLayout } of this.redirects) {
      const known = this.routes.get(route)!;
      // Another layout may have given the address a page of its own.
      if ((overLayout || !known.componentIds.length) && !known.abstract && normalizeRoutePattern(to) !== known.path) known.redirectTo = normalizeRoutePattern(to);
    }
    this.collectCalls();
    this.addActions();
    this.serviceRelations();
    for (const { service, call } of this.calls.values()) this.services.get(service)!.calls.push(call);
    for (const s of this.services.values()) s.calls.sort((a, b) => compare(`${a.urlPattern} ${a.method}`, `${b.urlPattern} ${b.method}`));
    const by = <T>(items: Iterable<T>, key: (t: T) => string): T[] => [...items].sort((a, b) => compare(key(a), key(b)));
    const position = (file: string | undefined, r: SourceRange | undefined): string => `${file ?? ""}:${String(r?.startLine ?? 0).padStart(7, "0")}:${String(r?.startColumn ?? 0).padStart(5, "0")}`;
    const unknowns = by(this.unknowns.values(), (u) => u.id);
    return {
      inventory: {
        schemaVersion: CONTRACTS_VERSION, repoId: this.input.repoId, commit: this.input.commit, adapter: this.input.adapter, routePrefix,
        routes: by(this.routes.values(), (r) => r.path),
        components: by(this.components.values(), (c) => `${c.kind} ${c.name} ${c.file ?? ""}`),
        actions: by(this.actions.values(), (a) => { const e = this.evidence.get(a.evidence[0]!); return `${position(e?.file, e?.range)} ${a.id}`; }),
        services: by([...this.services.values()].filter((s) => s.calls.length), (s) => `${s.name} ${s.file ?? ""}`),
        relations: by(this.relations.values(), (r) => `${r.kind} ${r.from} ${r.to}`),
        evidence: by(this.evidence.values(), (e) => `${position(e.file, e.range)} ${e.id}`),
        unknownIds: unknowns.map((u) => u.id),
      },
      unknowns,
      diagnostics: by([...extra, ...this.diagnostics.values()], (d) => `${position(d.file, d.range)} ${d.code} ${d.message}`),
    };
  }
}

/** `edit` from `/users/:id` is `/users/:id/edit`; `..` goes up. */
export function relativePath(base: string, target: string): string {
  const parts = base.split("/").filter(Boolean);
  const own = target.split("/");
  while (own[0] === ".." || own[0] === ".") if (own.shift() === "..") parts.pop();
  return joinPath(`/${parts.join("/")}`, own.join("/"));
}

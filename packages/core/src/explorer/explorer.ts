import { contentHash, locatorKey, stateId, transitionId } from "../contracts/index.js";
import type {
  AppInventory, CanonicalAction, CaptureRef, ExplorationInput, ExplorationResult, Explorer, FragmentRef, InterceptedRequest, InventoryAction, InventoryRoute, MockEvent,
  ObservedState, RecordedFlow, StateId, TransitionOutcome, Unknown, ViewportSpec,
} from "../contracts/index.js";
import { isUniformPng } from "../imagediff.js";
import { endpointPattern, missingFixture } from "../mocks/missing.js";
import { classify, type Baseline, type Classified } from "./classify.js";
import { ObservedGraph, openQuestion } from "./graph.js";
import { normalizedDom, type InventoryHint, type Seen } from "./page.js";
import { excludedSelectors, inventoryHints, isExcludedRoute, makePlans, mayRun, type Plan, type Policy } from "./plan.js";
import { candidatePaths, fillPath, matchRoute, pageRoutes, routePathOf, urlFor, type RouteMatch } from "./routes.js";
import { BrowserPool, DEFAULT_TIMEOUTS, PageHungError, Scene, type SceneTimeouts, type StepReport } from "./scene.js";

type StopReason = NonNullable<ExplorationResult["stoppedBy"]>;

/** A limit was reached: what has been observed so far is kept. */
class Stop extends Error {
  constructor(readonly reason: StopReason) { super(reason); }
}

/** A step of a known path and where it has to end. */
interface PathStep {
  action: CanonicalAction;
  expect: StateId;
  transition?: string;
}

/** A state whose actions are still to be tried, and how to get back to it from a clean session. */
interface Node {
  id: StateId;
  path: PathStep[];
  depth: number;
  plans: Plan[];
  groups: Set<string>;
}

interface Observation {
  path: string | undefined;
  match: RouteMatch | undefined;
  seen: Seen;
  what: Classified;
  /** Why the page cannot count as seen, if so. */
  invalid?: string;
  blockedBy: Unknown[];
  report: StepReport;
}

export interface PlaywrightExplorerOptions {
  timeouts?: Partial<SceneTimeouts>;
}

/**
 * Walks the original app over a simulated backend and writes down the states it sees and how it got to them.
 * Every action starts from a clean session (`reset` + new browser context) and replays its path, so the result
 * of an action never depends on what was tried before. No AI, no network, no source code.
 */
export class PlaywrightExplorer implements Explorer {
  readonly id = "playwright-explorer";
  readonly version = "1.2.0";

  constructor(private readonly options: PlaywrightExplorerOptions = {}) {}

  explore(input: ExplorationInput): Promise<ExplorationResult> {
    const { lifecycle, baseUrl } = input.runtime;
    if (lifecycle !== "ready" || !baseUrl) return Promise.reject(new Error(`the runtime session is not ready (${lifecycle})`));
    if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname)) return Promise.reject(new Error("the explorer only opens apps served on this computer"));
    if (!input.viewports.length) return Promise.reject(new Error("at least one viewport is needed"));
    return new Exploration(input, { ...DEFAULT_TIMEOUTS, ...this.options.timeouts }).run();
  }
}

class Exploration {
  private readonly pool = new BrowserPool();
  private readonly routes: InventoryRoute[];
  private readonly graph: ObservedGraph;
  private readonly policy: Policy;
  private readonly hints: InventoryHint[];
  private readonly exclude: string[];
  private readonly baselines = new Map<string, Baseline>();
  private readonly nodes = new Map<StateId, Node>();
  private readonly queue: Node[] = [];
  private readonly shellDone = new Set<string>();
  private readonly links = new Set<string>();
  /** Questions of requests without fixture, by request: each one is asked to the mock session once. */
  private readonly asked = new Map<string, Unknown | undefined>();
  private readonly firstEvent: number;
  private readonly startedAt = performance.now();
  private probes = 0;
  private actions = 0;
  private stoppedBy: StopReason | undefined;
  /** Something did not work that a person may want to look at: the snapshot is not complete. */
  private incomplete = false;

  constructor(private readonly input: ExplorationInput, private readonly times: SceneTimeouts) {
    const { inventory, limits, runtime, fixtures } = input;
    this.routes = pageRoutes(inventory);
    this.graph = new ObservedGraph(this.routes);
    this.policy = {
      limits, routes: this.routes, actions: new Map(inventory.actions.map((a) => [a.id, a])), baseUrl: runtime.baseUrl!, prefix: inventory.routePrefix,
      today: fixtures.clock.fixedTime.slice(0, 10),
    };
    this.hints = inventoryHints(inventory);
    this.exclude = excludedSelectors(limits);
    this.firstEvent = input.mocks.events().length;
  }

  private get primary(): ViewportSpec { return this.input.viewports[0]!; }

  async run(): Promise<ExplorationResult> {
    const { signal } = this.input;
    const abort = (): void => void this.pool.close();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await this.within(() => this.discover());
      // The other sizes only need captures. Reaching a limit of actions or states does not prevent them.
      if (this.stoppedBy !== "cancel" && this.stoppedBy !== "time" && this.stoppedBy !== "error") await this.within(() => this.captureOtherViewports());
    } finally {
      signal?.removeEventListener("abort", abort);
      await this.pool.close();
    }
    return this.finish();
  }

  /** Limits, cancellation and unexpected errors end the work, never what has been observed. */
  private async within(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (this.input.signal?.aborted) this.stoppedBy = "cancel";
      else if (error instanceof Stop) this.stoppedBy ??= error.reason;
      else {
        this.stoppedBy = "error";
        this.graph.note("error", "exploration-error", firstLine(error));
      }
    }
  }

  private checkTime(): void {
    if (this.input.signal?.aborted) throw new Stop("cancel");
    if (performance.now() - this.startedAt > this.input.limits.maxDurationMs) throw new Stop("time");
  }

  /** Before each action that is tried. Replaying a known path does not count. */
  private spend(label: string): void {
    this.checkTime();
    if (this.actions >= this.input.limits.maxActions) throw new Stop("actions");
    this.actions++;
    this.input.onEvent?.({ type: "progress", at: now(), done: this.actions, label });
  }

  private async discover(): Promise<void> {
    await this.visitRoutes();
    for (const flow of this.input.seedFlows ?? []) await this.replayFlow(flow);
    for (let node = this.next(); node; node = this.next()) await this.expand(node);
  }

  private next(): Node | undefined {
    return this.input.limits.strategy === "dfs" ? this.queue.pop() : this.queue.shift();
  }

  // ---------- Routes

  private async visitRoutes(): Promise<void> {
    if (!this.routes.length) {
      await this.visit(undefined, ["/"]);
      return;
    }
    const wanted = this.routes.filter((r) => {
      if (!isExcludedRoute(r, this.input.limits)) return true;
      this.graph.note("info", "route-excluded", `La ruta ${r.path} está excluida de la exploración.`, r.evidence);
      return false;
    });
    const home = await this.homeRoute();
    const order = (r: InventoryRoute): number => (r.id === home ? 0 : r.path.includes(":") ? 2 : 1);
    // Routes with parameters go last: by then the app has shown links with real values.
    for (const route of [...wanted].sort((a, b) => order(a) - order(b))) {
      await this.visit(route, candidatePaths(route, this.routes, this.links, this.input.fixtures));
    }
  }

  /** The route the app opens by itself goes first, so that its menus are always tried from the same page. */
  private async homeRoute(): Promise<string | undefined> {
    this.checkTime();
    const scene = await this.open(this.primary);
    try {
      await scene.act({ kind: "goto", value: "/" });
      const seen = await scene.look([], []);
      const path = routePathOf(seen.href, this.policy.baseUrl, this.policy.prefix);
      return path === undefined ? undefined : matchRoute(this.routes, path)?.route.id;
    } catch (error) {
      this.rethrowStop(error);
      return undefined;
    } finally {
      await scene.close();
    }
  }

  private async visit(route: InventoryRoute | undefined, paths: string[]): Promise<void> {
    const pageId = route && stateId({ routeId: route.id, kind: "page", variant: "default" });
    const giveUp = (status: "blocked" | "unreachable", why: string, path?: string, blockedBy: Unknown[] = []): void => {
      this.incomplete = true;
      this.graph.note("warning", status === "blocked" ? "route-blocked" : "route-unreachable", `${route?.path ?? "/"}: ${why}`, route?.evidence);
      if (!route) return;
      this.observe({
        id: pageId!, kind: "page", variant: "default", routeId: route.id, scenarioId: this.scenario, status, captures: [], evidence: [...route.evidence],
        ...(path ? { route: path, routeParams: matchRoute([route], path)?.params ?? {} } : {}), ...(blockedBy.length ? { blockedBy: blockedBy.map((u) => u.id) } : {}),
      });
    };
    if (!paths.length) return giveUp("unreachable", "no se conoce ningún valor para sus parámetros");

    let why = "";
    for (const [i, path] of paths.entries()) {
      const action: CanonicalAction = { kind: "goto", value: path };
      this.spend(`goto ${path}`);
      const scene = await this.open(this.primary);
      try {
        const seen = await this.perform(scene, action);
        if (route && seen.match?.route.id !== route.id) {
          if (seen.seen.password) return giveUp("blocked", `redirige a ${seen.path ?? "otra página"}, que pide iniciar sesión`, path, [this.askLogin(seen, route)]);
          why = `redirige a ${seen.path ?? seen.seen.href}`;
          continue;
        }
        // A value nobody has: the message of the app is about the value, not a state of the route.
        if (route?.path.includes(":") && seen.report.failedStatus === 404 && !seen.blockedBy.length) {
          why = `${path} no existe en los datos simulados`;
          if (i < paths.length - 1) continue;
          return giveUp("unreachable", why, path);
        }
        if (seen.invalid) {
          why = seen.invalid;
          continue;
        }
        await this.arrive(scene, seen, [{ action, expect: seen.what.id }], 0, route?.evidence ?? []);
        return;
      } catch (error) {
        this.rethrowStop(error);
        why = firstLine(error);
      } finally {
        await scene.close();
      }
    }
    giveUp("unreachable", why, paths[0]);
  }

  /** One question for every route behind the same login. */
  private askLogin(seen: Observation, wanted: InventoryRoute): Unknown {
    const login = seen.match?.route;
    const unknown = openQuestion(
      "auth-flow", `Hay rutas que redirigen a ${login?.path ?? seen.path ?? "un inicio de sesión"}: el escenario «${this.scenario}» no tiene una sesión válida para ellas.`,
      [this.fragmentOf(login ?? wanted, { redirectTo: login?.path ?? seen.path ?? "" })], "blocker", [...(login ?? wanted).evidence],
    );
    this.ask(unknown, { state: stateId({ routeId: wanted.id, kind: "page", variant: "default" }), route: wanted.id });
    return unknown;
  }

  /** Where to look in the code. The hash identifies the question: the explorer never reads the source. */
  private fragmentOf(route: InventoryRoute, question: Record<string, string>): FragmentRef {
    const source = this.input.inventory.evidence.find((e) => e.file && route.evidence.includes(e.id));
    return { file: source?.file ?? "index.html", ...(source?.range ? { range: source.range } : {}), hash: contentHash(question) };
  }

  // ---------- Recorded flows

  private async replayFlow(flow: RecordedFlow): Promise<void> {
    const first = flow.steps[0];
    if (!first) return;
    const start = first.kind === "goto" ? this.pathOf(first.value ?? "/") : undefined;
    if (first.kind !== "goto") {
      this.incomplete = true;
      this.graph.note("warning", "flow-without-start", `Flujo «${flow.id}»: el primer paso tiene que abrir una ruta.`);
      return;
    }
    if (this.routes.length && (start === undefined || !matchRoute(this.routes, start))) {
      this.graph.note("info", "flow-skipped", `Flujo «${flow.id}»: esta revisión no tiene la ruta ${first.value ?? "/"}.`);
      return;
    }
    const scene = await this.open(this.primary);
    const path: PathStep[] = [];
    let current: StateId | undefined;
    let fills: string[] = [];
    try {
      for (const [i, step] of flow.steps.entries()) {
        const fail = (why: string): void => {
          this.incomplete = true;
          this.graph.note("warning", "flow-stopped", `Flujo «${flow.id}», paso ${i + 1} (${describe(step)}): ${why}`);
        };
        const known = this.known(step);
        if (known && !mayRun(known, this.input.limits)) return fail("la acción modifica o borra datos y no está autorizada");
        this.spend(`${flow.id}: ${describe(step)}`);
        const result = await this.attempt(scene, current, step, { preconditions: fills, origin: "manual", known, path, depth: 0 });
        if ("failed" in result) return fail(result.failed);
        const expected = step.kind === "goto" ? matchRoute(this.routes, this.pathOf(step.value ?? "/") ?? "")?.route : undefined;
        if (expected && result.observation.match?.route.id !== expected.id) return fail(`redirige a ${result.observation.path ?? "otra página"}`);
        fills = isFill(step) ? [...fills, ...(result.transition ? [result.transition] : [])] : [];
        current = result.observation.what.id;
      }
    } finally {
      await scene.close();
    }
  }

  private pathOf(value: string): string | undefined {
    const url = /^[a-z]+:\/\//i.test(value) || /^\/?#/.test(value) ? urlFor(value, this.policy.baseUrl, this.policy.prefix) : undefined;
    return url ? routePathOf(url, this.policy.baseUrl, this.policy.prefix) : value.split("?")[0];
  }

  private known(action: CanonicalAction): InventoryAction | undefined {
    if (action.inventoryActionId) return this.policy.actions.get(action.inventoryActionId);
    const key = locatorKey(action.locator);
    return key ? this.input.inventory.actions.find((a) => locatorKey(a.locator) === key) : undefined;
  }

  // ---------- Actions of each state

  private async expand(node: Node): Promise<void> {
    if (!node.plans.length) return;
    if (node.depth >= this.input.limits.maxDepth) {
      this.stoppedBy ??= "depth";
      return;
    }
    let lost = 0;
    for (const plan of node.plans) {
      this.checkTime();
      if (plan.shell) {
        if (this.shellDone.has(plan.group)) continue;
        this.shellDone.add(plan.group);
      }
      // A recorded flow may have done it already.
      const known = this.graph.transition(transitionId(node.id, plan.action));
      if (known && known.origin !== "static" && known.outcome.kind !== "failed") continue;
      if (!(await this.tryPlan(node, plan)) && ++lost === 2) {
        this.graph.note("warning", "state-not-reproducible", `No se pudo volver a ${this.nameOf(node.id)}: quedan acciones sin probar.`);
        this.incomplete = true;
        return;
      }
    }
  }

  /** False when the state could not be reached again. */
  private async tryPlan(node: Node, plan: Plan): Promise<boolean> {
    const scene = await this.open(this.primary);
    try {
      if (!(await this.replay(scene, node.path))) return false;
      const path = [...node.path];
      const preconditions: string[] = [];
      let current = node.id;
      for (const fill of plan.fills) {
        this.spend(`${this.nameOf(node.id)}: ${describe(fill)}`);
        const result = await this.attempt(scene, current, fill, { preconditions: [], origin: "runtime", known: undefined, path, depth: node.depth });
        if ("failed" in result) return true;
        if (result.transition) preconditions.push(result.transition);
        current = result.observation.what.id;
      }
      this.spend(`${this.nameOf(node.id)}: ${describe(plan.action)}`);
      const known = plan.action.inventoryActionId ? this.policy.actions.get(plan.action.inventoryActionId) : undefined;
      if (plan.submit && !(await scene.acceptsForm(plan.action))) {
        this.fail(current, plan.action, "el formulario no acepta los datos sintéticos", preconditions, "runtime", known);
        return true;
      }
      await this.attempt(scene, current, plan.action, { preconditions, origin: "runtime", known, path, depth: node.depth + 1 });
      return true;
    } catch (error) {
      this.rethrowStop(error);
      this.incomplete = true;
      this.graph.note("warning", "action-error", `${this.nameOf(node.id)}, ${describe(plan.action)}: ${firstLine(error)}`);
      return true;
    } finally {
      await scene.close();
    }
  }

  /** Repeats a path from a clean session and checks that every step ends where it did. */
  private async replay(scene: Scene, path: PathStep[]): Promise<boolean> {
    for (const step of path) {
      let reached: string;
      try {
        const seen = await this.perform(scene, step.action, this.known(step.action));
        reached = seen.what.id;
      } catch (error) {
        this.rethrowStop(error);
        reached = firstLine(error);
      }
      const same = reached === step.expect;
      if (step.transition) this.graph.replayed(step.transition, same);
      if (!same) {
        this.incomplete = true;
        this.graph.note("warning", "replay-diverged", `${describe(step.action)} ya no lleva a ${this.nameOf(step.expect)}.`);
        return false;
      }
    }
    return true;
  }

  /** Performs an action from a state, writes the transition down and, if the result is new, captures it. */
  private async attempt(
    scene: Scene, from: StateId | undefined, action: CanonicalAction,
    options: { preconditions: string[]; origin: "runtime" | "manual"; known: InventoryAction | undefined; path: PathStep[]; depth: number },
  ): Promise<{ observation: Observation; transition?: string } | { failed: string }> {
    const { known, path, preconditions, origin } = options;
    let seen: Observation;
    try {
      seen = await this.perform(scene, action, known);
    } catch (error) {
      this.rethrowStop(error);
      return this.fail(from, action, firstLine(error), preconditions, origin, known);
    }
    if (seen.invalid) return this.fail(from, action, seen.invalid, preconditions, origin, known);
    if (this.sentToLogin(from, seen, known)) return this.fail(from, action, `redirige a ${seen.path}, que pide iniciar sesión`, preconditions, origin, known);

    const to = seen.what.id;
    this.checkRoom(seen.what);
    const outcome: TransitionOutcome = seen.blockedBy.length ? { kind: "blocked", blockedBy: seen.blockedBy.map((u) => u.id) } : { kind: this.outcomeKind(from, seen, scene) };
    const transition = from && this.graph.record({
      from, action, outcome, preconditions, origin, evidence: [...(known?.evidence ?? [])], ...(outcome.kind === "blocked" || outcome.kind === "no-change" ? {} : { to }),
    }).id;
    if (outcome.kind === "blocked") this.incomplete = true;
    path.push({ action, expect: to, ...(transition ? { transition } : {}) });
    await this.arrive(scene, seen, [...path], options.depth, known?.evidence ?? []);
    return { observation: seen, ...(transition ? { transition } : {}) };
  }

  private fail(from: StateId | undefined, action: CanonicalAction, error: string, preconditions: string[], origin: "runtime" | "manual", known: InventoryAction | undefined): { failed: string } {
    this.incomplete = true;
    if (from) this.graph.record({ from, action, outcome: { kind: "failed", error }, preconditions, origin, evidence: [...(known?.evidence ?? [])] });
    return { failed: error };
  }

  /** The action had to open another route and ended in a login: the session was lost, that page is not its result. */
  private sentToLogin(from: StateId | undefined, seen: Observation, known: InventoryAction | undefined): boolean {
    const targets = (known?.candidateTargets ?? []).flatMap((t) => (t.kind === "route" ? [t.routeId] : []));
    return targets.length > 0 && seen.seen.password && !!seen.match && !targets.includes(seen.match.route.id)
      && seen.match.route.id !== this.graph.state(from ?? "")?.routeId;
  }

  private outcomeKind(from: StateId | undefined, seen: Observation, scene: Scene): "navigated" | "opened" | "closed" | "changed" | "no-change" {
    const { parts, id } = seen.what;
    const before = from ? this.graph.state(from) : undefined;
    if (!before) return "navigated";
    if (before.id === id) return scene.changed ? "changed" : "no-change";
    const overlay = (kind: string): boolean => kind === "modal" || kind === "drawer";
    if (before.routeId !== parts.routeId || (!before.routeId && before.variant !== parts.variant && !parts.parentId && !before.parentId)) return "navigated";
    if (overlay(parts.kind)) return "opened";
    return overlay(before.kind) ? "closed" : "changed";
  }

  // ---------- Observation

  private async open(viewport: ViewportSpec): Promise<Scene> {
    try {
      return await Scene.open(this.input, this.pool, viewport, this.times);
    } catch (error) {
      if (this.input.signal?.aborted) throw new Stop("cancel");
      throw error;
    }
  }

  private async perform(scene: Scene, action: CanonicalAction, known?: InventoryAction): Promise<Observation> {
    const report = await scene.act(action, { confirm: !!known?.destructive });
    const seen = await scene.look(this.hints, this.exclude);
    const path = routePathOf(seen.href, this.policy.baseUrl, this.policy.prefix);
    const match = path === undefined ? undefined : matchRoute(this.routes, path);
    for (const href of seen.links) {
      const link = routePathOf(href, this.policy.baseUrl, this.policy.prefix);
      if (link) this.links.add(link);
    }
    for (const type of new Set(report.dialogs)) this.graph.note("info", "native-dialog", `${describe(action)} abre un diálogo del navegador (${type}), que no se puede capturar.`);
    if (report.popups) this.graph.note("info", "popup-closed", `${describe(action)} abre otra ventana, que no se explora.`);
    // The page is captured as it is, and whoever looks at the result has to know that it may be half drawn.
    for (const crash of new Set(report.crashes)) this.graph.note("warning", "page-error", `${path ?? seen.href}: error de JavaScript sin controlar, la pantalla puede estar incompleta (${firstLine(crash)}).`);
    if (report.settled === "restless") this.graph.note("info", "page-never-still", `La página ${path ?? seen.href} cambia sola sin parar.`);

    const blockedBy = await this.blockers(report, seen);
    const opener = known?.candidateTargets.flatMap((t) => (t.kind === "modal" ? [this.input.inventory.components.find((c) => c.id === t.componentId)?.name ?? ""] : [])).find(Boolean);
    const placeBefore = scene.memory.place;
    const what = classify(
      seen, { path: path ?? "/", match },
      { blocked: blockedBy.length > 0, ...(report.failedStatus ? { failedStatus: report.failedStatus } : {}), ...(opener ? { opener } : {}) }, scene.memory, this.baselines,
    );
    scene.remember(report, scene.memory.place !== placeBefore);
    const invalid = path === undefined ? "sale de la aplicación"
      : report.settled === "pending" ? "la página no terminó de cargar"
      : blockedBy.length ? undefined
      : seen.blank ? "la pantalla quedó en blanco"
      : seen.emptyView && report.errors.length ? `la vista quedó vacía tras un error: ${firstLine(report.errors[0])}` : undefined;
    return { path, match, seen, what, blockedBy, report, ...(invalid ? { invalid } : {}) };
  }

  /**
   * Requests without fixture that prevent the view from counting as seen. A call to another origin (telemetry) only
   * does when the view shows the consequences; otherwise its question loses severity.
   */
  private async blockers(report: StepReport, seen: Seen): Promise<Unknown[]> {
    const found = new Map<string, Unknown>();
    const broken = seen.blank || seen.emptyView || (!report.failedStatus && seen.alerts.some((a) => !a.success));
    for (const event of report.events) {
      if (event.decision !== "blocked" || event.reason === "unsupported-protocol") continue;
      const request = report.sent.find((r) => r.method === event.method && r.url === event.url);
      const unknown = await this.questionFor(event, request);
      if (!unknown) continue;
      const own = new URL(event.url).origin === new URL(this.policy.baseUrl).origin;
      const blocks = unknown.severity === "blocker" && (own || broken);
      if (blocks) found.set(unknown.id, unknown);
      this.ask(blocks || unknown.severity !== "blocker" ? unknown : { ...unknown, severity: "degraded" });
    }
    return [...found.values()];
  }

  /** The mock session knows how to word its questions; the contract gives them with the decision. */
  private async questionFor(event: MockEvent, request: InterceptedRequest | undefined): Promise<Unknown | undefined> {
    const key = `${event.method} ${event.url} ${request?.body ?? ""}`;
    if (this.asked.has(key)) return this.asked.get(key);
    const asked = request ?? { method: event.method as InterceptedRequest["method"], url: event.url, headers: {}, resourceType: "xhr" as const };
    let unknown: Unknown | undefined;
    if (["xhr", "fetch", "document"].includes(asked.resourceType)) {
      const decision = await this.input.mocks.handle(asked);
      this.probes++;
      const url = new URL(event.url);
      const origin = url.origin === new URL(this.policy.baseUrl).origin ? "" : url.origin;
      unknown = decision.kind === "blocked" ? decision.unknown ?? missingFixture(this.scenario, { method: event.method, endpoint: origin + endpointPattern(url.pathname) }) : undefined;
    }
    this.asked.set(key, unknown);
    return unknown;
  }

  private get scenario(): string { return this.input.fixtures.scenario.id; }

  private nameOf(id: StateId): string {
    const state = this.graph.state(id);
    return state ? `${state.route ?? ""} (${state.variant})`.trim() : id;
  }

  private ask(unknown: Unknown, blocks: { state?: StateId; route?: string } = {}): void {
    if (this.graph.ask(unknown, blocks)) this.input.onEvent?.({ type: "unknown", at: now(), unknown });
  }

  /** Before writing a transition down: its destination has to fit in the catalogue too. */
  private checkRoom(what: Classified): void {
    const news = [...new Set([what.id, what.base.id])].filter((id) => !this.graph.state(id));
    if (news.length && this.graph.size + news.length > this.input.limits.maxStates) throw new Stop("states");
  }

  private observe(state: ObservedState): boolean {
    if (!this.graph.state(state.id) && this.graph.size >= this.input.limits.maxStates) throw new Stop("states");
    const news = this.graph.observe(state);
    if (news) this.input.onEvent?.({ type: "state", at: now(), stateId: state.id, status: state.status });
    return news;
  }

  /** Writes a state down the first time it is properly seen, captures it and leaves its actions waiting. */
  private async arrive(scene: Scene, seen: Observation, path: PathStep[], depth: number, evidence: string[]): Promise<void> {
    const { what, match } = seen;
    if (this.graph.state(what.id)?.status === "verified") return;
    const place = {
      scenarioId: this.scenario, route: seen.path!, ...(match ? { routeId: match.route.id, routeParams: match.params } : {}),
    };
    const { base } = what;
    if (base.id !== what.id && !this.graph.state(base.id)) {
      const { id, kind, variant } = base;
      this.observe({ id, kind, variant, ...place, status: "discovered", captures: [], evidence: [...(match?.route.evidence ?? [])] });
    }
    const state: ObservedState = {
      id: what.id, kind: what.parts.kind, variant: what.parts.variant, ...place, ...(what.parts.parentId ? { parentId: what.parts.parentId } : {}),
      status: seen.blockedBy.length ? "blocked" : "verified", captures: [], evidence: [...new Set([...(what.parts.parentId ? [] : match?.route.evidence ?? []), ...evidence])],
      ...(seen.seen.title ? { title: seen.seen.title } : {}), ...(seen.blockedBy.length ? { blockedBy: seen.blockedBy.map((u) => u.id) } : {}),
    };
    // An action nobody could foresee ended in an excluded route: it is written down and left alone.
    if (match && isExcludedRoute(match.route, this.input.limits)) {
      this.observe({ ...state, status: "discovered" });
      return;
    }
    if (!match) this.askRoute(seen, state.id);
    if (seen.blockedBy.length) {
      this.incomplete = true;
      for (const unknown of seen.blockedBy) this.ask(unknown, { state: state.id, ...(match ? { route: match.route.id } : {}) });
      this.observe(state);
      return;
    }
    const capture = await this.capture(scene, state.id, this.primary);
    if (!capture) {
      this.incomplete = true;
      this.graph.note("warning", "blank-capture", `La captura de ${seen.path} (${state.variant}) quedó en blanco o de un solo color.`);
      this.observe({ ...state, status: "unreachable" });
      return;
    }
    this.observe({ ...state, captures: [capture] });
    this.enqueue(seen, path, depth);
  }

  private askRoute(seen: Observation, state: StateId): void {
    const pattern = endpointPattern(seen.path!);
    if (!this.routes.length) return;
    this.ask(openQuestion("dynamic-route", `La app abre ${pattern}, una ruta que el análisis del código no encontró.`, [{ file: "index.html", hash: contentHash({ route: pattern }) }], "info"), { state });
  }

  private enqueue(seen: Observation, path: PathStep[], depth: number): void {
    const { plans, refused } = makePlans(seen.seen.elements, this.policy, seen.path!);
    for (const { group, name, reason, actionId } of refused) {
      if (this.shellDone.has(`refused ${group}`)) continue;
      this.shellDone.add(`refused ${group}`);
      const where = `«${name}» en ${seen.path}`;
      if (reason === "destructive") this.graph.note("info", "destructive-not-allowed", `No se prueba ${where}: modifica o borra datos y no está autorizada${actionId ? ` (${actionId})` : ""}.`);
      else if (reason === "excluded") this.graph.note("info", "action-excluded", `No se prueba ${where}: está excluida.`);
      else if (reason === "ambiguous-locator") this.graph.note("info", "ambiguous-locator", `No se prueba ${where}: no hay forma de distinguirla de otra igual.`);
    }
    const groups = new Set(plans.map((p) => p.group));
    // What a tab or drawer shares with the page under it has already been tried from there.
    const parent = seen.what.id === seen.what.base.id ? undefined : this.nodes.get(seen.what.base.id);
    const own = plans.filter((p) => p.tab || !parent?.groups.has(p.group) || seen.what.parts.kind === "modal");
    const node: Node = { id: seen.what.id, path, depth, plans: own, groups };
    this.nodes.set(node.id, node);
    this.queue.push(node);
  }

  // ---------- Captures

  /** Undefined when the image has a single colour: that is not a page. */
  private async capture(scene: Scene, id: StateId, viewport: ViewportSpec): Promise<CaptureRef | undefined> {
    const { page } = scene;
    const png = await scene.guard(page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" }));
    if (isUniformPng(png)) return undefined;
    const aria = await scene.guard(page.locator("body").ariaSnapshot());
    const dom = await scene.guard(page.evaluate(normalizedDom));
    const base = `states/${id}/${viewport.name}`;
    const { artifacts } = this.input;
    await artifacts.put(`${base}.png`, png, "image/png");
    await artifacts.put(`${base}.aria.yml`, this.portable(`${aria}\n`), "text/yaml");
    await artifacts.put(`${base}.dom.html`, this.portable(dom), "text/html");
    await artifacts.put(`${base}.requests.json`, json(this.apiCalls(scene)), "application/json");
    await artifacts.put(`${base}.console.json`, json([...new Set(scene.errorLog.map((e) => this.portable(e)))].sort().map((text) => ({ type: "error", text }))), "application/json");
    return { viewport: viewport.name, png: `${base}.png`, aria: `${base}.aria.yml`, dom: `${base}.dom.html`, requests: `${base}.requests.json`, console: `${base}.console.json` };
  }

  /** Each run has its own local port: it cannot be part of what is compared. */
  private portable(text: string): string {
    const { host } = new URL(this.policy.baseUrl);
    return text.replaceAll(`http://${host}`, "").replaceAll(`ws://${host}`, "");
  }

  /** Calls since the page was opened, once each. The app's own files are not calls: moving a template changes no behaviour. */
  private apiCalls(scene: Scene): { method: string; url: string; decision: string }[] {
    const calls = scene.apiLog.filter((e) => e.decision !== "passthrough").map(({ method, url, decision }) => ({ method, url: this.portable(url), decision }));
    return [...new Map(calls.map((c) => [`${c.method} ${c.url} ${c.decision}`, c])).entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, c]) => c);
  }

  private async captureOtherViewports(): Promise<void> {
    for (const viewport of this.input.viewports.slice(1)) {
      for (const node of this.nodes.values()) {
        this.checkTime();
        const state = this.graph.state(node.id)!;
        const scene = await this.open(viewport);
        try {
          const capture = (await this.replay(scene, node.path)) ? await this.capture(scene, node.id, viewport) : undefined;
          if (capture) state.captures.push(capture);
          else this.missingViewport(node.id, viewport);
        } catch (error) {
          this.rethrowStop(error);
          this.missingViewport(node.id, viewport);
        } finally {
          await scene.close();
        }
      }
    }
  }

  private missingViewport(id: StateId, viewport: ViewportSpec): void {
    this.incomplete = true;
    this.graph.note("warning", "viewport-not-captured", `${this.nameOf(id)} no se pudo capturar en ${viewport.name}.`);
  }

  // ---------- End

  private finish(): ExplorationResult {
    const { inventory, limits, mocks } = this.input;
    for (const route of this.routes) {
      if (this.graph.allStates().some((s) => s.routeId === route.id)) continue;
      this.graph.observe({
        id: stateId({ routeId: route.id, kind: "page", variant: "default" }), kind: "page", variant: "default", routeId: route.id, scenarioId: this.scenario,
        status: "discovered", captures: [], evidence: [...route.evidence], ...(route.path.includes(":") ? {} : { route: fillPath(route, {}) ?? "/" }),
      });
    }
    this.predictStatic(inventory);
    const pending = this.routes.some((r) => !isExcludedRoute(r, limits) && this.graph.routeStatus(r.id) !== "verified");
    const status = this.stoppedBy === "cancel" ? "cancelled" : this.stoppedBy || this.incomplete || pending ? "partial" : "complete";
    return {
      status, ...(this.stoppedBy ? { stoppedBy: this.stoppedBy } : {}),
      states: this.graph.allStates(), transitions: this.graph.allTransitions(), coverage: this.graph.coverage(mocks.events().slice(this.firstEvent), this.probes),
      unknowns: this.graph.unknowns(), diagnostics: this.graph.diagnostics(),
    };
  }

  /** Navigation that the code announces and nobody has tried, between pages that are in the catalogue. */
  private predictStatic(inventory: AppInventory): void {
    const pageOf = (route: string): StateId | undefined => {
      const id = stateId({ routeId: route, kind: "page", variant: "default" });
      return this.graph.state(id) && id;
    };
    const tried = new Set(this.graph.allTransitions().map((t) => `${t.from}:${t.action.inventoryActionId}`));
    const parents = new Map<string, string[]>();
    for (const r of inventory.relations) if (r.kind === "component-contains") parents.set(r.to, [...(parents.get(r.to) ?? []), r.from]);
    const holders = (component: string, seen = new Set<string>()): Set<string> => {
      if (!seen.has(component)) {
        seen.add(component);
        for (const parent of parents.get(component) ?? []) holders(parent, seen);
      }
      return seen;
    };
    for (const action of inventory.actions) {
      if (!locatorKey(action.locator)) continue;
      const within = holders(action.componentId);
      const sources = inventory.relations.filter((r) => r.kind === "route-renders" && within.has(r.to)).flatMap((r) => pageOf(r.from) ?? []);
      const targets = action.candidateTargets.flatMap((t) => (t.kind === "route" ? pageOf(t.routeId) ?? [] : []));
      if (targets.length !== 1 && action.event !== "submit" && !action.destructive) continue;
      const canonical: CanonicalAction = { kind: action.event === "submit" ? "submit" : "click", locator: action.locator!, inventoryActionId: action.id };
      for (const from of new Set(sources)) {
        if (!tried.has(`${from}:${action.id}`)) this.graph.predict(from, canonical, targets.length === 1 ? targets[0] : undefined, [...action.evidence]);
      }
    }
  }

  /** Failures of one page are written down; limits and cancellation end the run. */
  private rethrowStop(error: unknown): void {
    if (this.input.signal?.aborted) throw new Stop("cancel");
    if (error instanceof Stop) throw error;
    if (error instanceof PageHungError) this.graph.note("warning", "page-hung", "Una página dejó de responder y se abrió otro navegador.");
  }
}

const now = (): string => new Date().toISOString();
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const isFill = (action: CanonicalAction): boolean => action.kind === "fill" || action.kind === "select";
const describe = (action: CanonicalAction): string => (action.kind === "goto" ? `goto ${action.value}` : `${action.kind} ${locatorKey(action.locator)}`.trim());

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split("\n")[0] || "error desconocido").replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/g, "").slice(0, 300);
}

// Test doubles of the v2 ports that drive a real browser and a real build, for the W8 suite.
// They are NOT the product: W2, W3 and W4 own the implementations and replace them in `QaPorts`.
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { angularJsStableInPage } from "../angularjs.js";
import { isUniformPng } from "../imagediff.js";
import { createMetricsRecorder } from "../metrics/recorder.js";
import { prepareTarget } from "../runner.js";
import { matchUrl } from "../urlMatch.js";
import {
  CONTRACTS_VERSION, buildFingerprint, contentHash, stateId, transitionId, unknownId,
} from "../contracts/index.js";
import { StaticMockEngine } from "../contracts/testing/fakes.js";
import type {
  AppInventory, CanonicalAction, CoverageCount, Diagnostic, ExplorationInput, ExplorationResult, Explorer, FixtureSet, InterceptedRequest, InventoryRoute,
  MockDecision, MockEngine, MockEvent, MockHandler, MockResponse, MockSession, NetworkPolicy, ObservedState, ObservedTransition, ResourceType, RuntimeFailureCode,
  RuntimeProvider, RuntimeRequest, RuntimeSession, RuntimeSessionInfo, TransitionOutcome, Unknown,
} from "../contracts/index.js";
import { trackPreparation } from "./measure.js";

// ---------- Witness: nobody starts an AI CLI ----------

/** Puts fake AI CLIs first in PATH: any code that tries to start one leaves a trace. `remove` restores PATH. */
export function aiWitness(): { called(): boolean; remove(): void } {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-qa-ai-"));
  const path = process.env.PATH;
  for (const cli of ["claude", "copilot", "codex"]) {
    writeFileSync(join(dir, cli), `#!/bin/sh\necho ${cli} >> "${join(dir, "called")}"\nexit 1\n`);
    chmodSync(join(dir, cli), 0o755);
    writeFileSync(join(dir, `${cli}.cmd`), `@echo ${cli}>> "${join(dir, "called")}"\r\n@exit /b 1\r\n`);
  }
  process.env.PATH = [dir, path].join(delimiter);
  return {
    called: () => existsSync(join(dir, "called")),
    remove() {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---------- RuntimeProvider over the legacy preparation (worktree + build + static server) ----------

export class LegacyRuntimeProvider implements RuntimeProvider {
  readonly id = "qa-legacy-runtime";
  private count = 0;

  async start(request: RuntimeRequest): Promise<RuntimeSession> {
    const { revision, recipe, consent } = request;
    let info: RuntimeSessionInfo = {
      id: `qa-${++this.count}`, repoId: revision.repoId, commit: revision.commit, recipeHash: revision.buildRecipeHash,
      buildFingerprint: buildFingerprint({ commit: revision.commit, recipeHash: revision.buildRecipeHash, node: process.versions.node }),
      reusedBuild: false, lifecycle: "pending", phases: [], tools: { node: process.versions.node },
    };
    const stop = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, stop.signal]) : stop.signal;
    const rec = createMetricsRecorder({ runId: info.id, engine: "v2", command: "runtime", commits: [revision.commit], chipchop: "qa" });
    const tracker = trackPreparation(rec, recipe.install);
    const logTail: string[] = [];
    let cleanup = async (): Promise<void> => {};

    const boot = async (): Promise<RuntimeSessionInfo> => {
      const fail = (code: RuntimeFailureCode, message: string): never => {
        const failure = { phase: info.lifecycle, code, message, logTail: logTail.slice(-20) };
        info = { ...info, lifecycle: code === "cancelled" ? "cancelled" : "failed", failure, phases: rec.finish("failed").phases };
        throw Object.assign(new Error(message), { failure });
      };
      if (consent.scope !== "execute" || consent.recipeHash !== revision.buildRecipeHash) fail("consent-missing", "no consent for this recipe");
      try {
        const target = await prepareTarget({
          hostAppDir: request.projectDir, target: { label: revision.commit, ref: revision.commit }, catalog: "ref", install: !!recipe.install, keepWorktree: false, signal,
          log: (line) => {
            tracker.line(line);
            logTail.push(line);
            const lifecycle = ({ checkout: "checking-out", install: "installing", build: "building", boot: "booting" } as Record<string, RuntimeSessionInfo["lifecycle"]>)[tracker.current() ?? ""];
            if (lifecycle) info = { ...info, lifecycle };
            request.log?.(line);
          },
        });
        cleanup = target.cleanup;
        await tracker.end();
        info = { ...info, lifecycle: "ready", baseUrl: target.baseUrl, phases: rec.finish("ok").phases };
        return info;
      } catch (error) {
        const phase = tracker.current();
        await tracker.end(error);
        if (signal.aborted) return fail("cancelled", "cancelled");
        const code = ({ checkout: "checkout-failed", install: "install-failed", build: "build-failed" } as Record<string, RuntimeFailureCode>)[phase ?? ""] ?? "boot-failed";
        return fail(code, (error as Error).message);
      }
    };
    const ready = boot();
    ready.catch(() => {});
    return {
      info: () => info,
      whenReady: () => ready,
      cancel: async (reason) => {
        stop.abort(new DOMException(reason ?? "cancelled", "AbortError"));
        await ready.catch(() => {});
        await cleanup();
        info = { ...info, lifecycle: "cancelled" };
      },
      dispose: async () => {
        await ready.catch(() => {});
        if (info.lifecycle !== "disposed") await cleanup();
        info = { ...info, lifecycle: "disposed" };
      },
    };
  }
}

// ---------- Stateful MockEngine with Playwright interception ----------

type Row = Record<string, unknown>;

/** Static and sequence handlers plus policy come from the W0 double; this adds `crud`, matching by body and `attach`. */
export class StatefulMockEngine implements MockEngine {
  readonly id = "qa-stateful-mocks";
  readonly version = "0.0.0";
  readonly capabilities = { stateful: true };

  validate(): Diagnostic[] { return []; }

  async openSession(options: { fixtures: FixtureSet; sessionId: string; policy: NetworkPolicy; appOrigin: string }): Promise<MockSession> {
    const { fixtures } = options;
    // crud answers are computed here and handed to the W0 double as one-off static handlers, so matching order and policy live in one place.
    const log: MockEvent[] = [];
    // `matchUrl` ignores the origin, so a pattern without one only counts for the app itself (same reading as W3), and only to read.
    const patterns = options.policy.allow.filter((r) => r.match.kind === "url-pattern");
    const policy = { ...options.policy, allow: options.policy.allow.filter((r) => r.match.kind !== "url-pattern") };
    const appPattern = (request: InterceptedRequest): MockDecision | undefined => {
      if (request.method !== "GET" || new URL(request.url).origin !== options.appOrigin) return undefined;
      const rule = patterns.find((r) => r.match.kind === "url-pattern" && matchUrl(r.match.pattern, request.url) && (r.resourceTypes?.includes(request.resourceType) ?? true));
      return rule && { kind: "passthrough", rule: rule.reason };
    };
    let store: Record<string, Row[]>;
    let created: number;
    let fallback: MockSession;
    const seed = async (): Promise<void> => {
      store = structuredClone(fixtures.collections ?? {});
      created = 0;
      fallback = await new StaticMockEngine().openSession({ ...options, policy, fixtures: { ...fixtures, handlers: fixtures.handlers.filter((h) => h.behavior.kind !== "crud") } });
    };
    await seed();

    const crud = (handler: MockHandler, request: InterceptedRequest): MockResponse => {
      const behavior = handler.behavior as Extract<MockHandler["behavior"], { kind: "crud" }>;
      const rows = (store[behavior.collection] ??= []);
      const idField = behavior.idField ?? "id";
      const body = (): Row => (request.body ? JSON.parse(request.body) as Row : {});
      if (behavior.operation === "list") return { status: 200, json: structuredClone(rows) };
      if (behavior.operation === "create") {
        const row = { ...body(), [idField]: `${behavior.collection}-new-${++created}` };
        rows.push(row);
        return { status: 201, json: structuredClone(row) };
      }
      const id = pathParam(handler.match.urlPattern, request.url, behavior.idParam ?? "id");
      const index = rows.findIndex((r) => String(r[idField]) === id);
      if (index < 0) return { status: 404, json: { error: "not found" } };
      if (behavior.operation === "delete") {
        rows.splice(index, 1);
        return { status: 204 };
      }
      if (behavior.operation === "update") rows[index] = { ...rows[index], ...body(), [idField]: rows[index]![idField] };
      return { status: 200, json: structuredClone(rows[index]) };
    };

    const handle = async (request: InterceptedRequest): Promise<MockDecision> => {
      const handler = request.resourceType === "websocket" ? undefined : fixtures.handlers.find((h) => matches(h, request));
      const decision: MockDecision = handler?.behavior.kind === "crud"
        ? { kind: "fulfill", handlerId: handler.id, response: crud(handler, request) }
        : (!handler && appPattern(request)) || await fallback.handle(request);
      log.push({
        at: new Date().toISOString(), method: request.method, url: request.url, decision: decision.kind,
        ...(decision.kind === "fulfill" ? { handlerId: decision.handlerId } : {}), ...(decision.kind === "blocked" ? { reason: decision.reason } : {}),
      });
      return decision;
    };

    return {
      sessionId: options.sessionId,
      scenarioId: fixtures.scenario.id,
      handle,
      reset: seed,
      events: () => log,
      attach: (context) => attach(context, handle, fixtures),
      close: async () => {},
    };
  }
}

function pathParam(pattern: string, url: string, name: string): string | undefined {
  const at = pattern.split("/").indexOf(`:${name}`);
  return at < 0 ? undefined : decodeURIComponent(new URL(url).pathname.split("/")[at] ?? "");
}

function matches(handler: MockHandler, request: InterceptedRequest): boolean {
  const { method, urlPattern } = handler.match;
  return (method === "ANY" || method === request.method) && matchUrl(urlPattern, request.url);
}

const RESOURCE_TYPES: ResourceType[] = ["document", "xhr", "fetch", "script", "stylesheet", "image", "font", "media", "websocket", "eventsource"];

async function attach(context: BrowserContext, handle: MockSession["handle"], fixtures: FixtureSet): Promise<() => Promise<void>> {
  const storage = fixtures.session.kind === "fictitious-user" ? fixtures.session.storage : undefined;
  await context.addInitScript(({ local, session }) => {
    for (const [k, v] of Object.entries(local)) localStorage.setItem(k, v);
    for (const [k, v] of Object.entries(session)) sessionStorage.setItem(k, v);
  }, { local: storage?.localStorage ?? {}, session: storage?.sessionStorage ?? {} });
  await context.routeWebSocket(/.*/, async (socket) => {
    await handle({ method: "GET", url: socket.url(), headers: {}, resourceType: "websocket" });
    await socket.close();
  });
  await context.route("**/*", async (route, request) => {
    const type = request.resourceType() as ResourceType;
    const body = request.postData();
    const decision = await handle({
      method: request.method() as InterceptedRequest["method"], url: request.url(), headers: request.headers(),
      resourceType: RESOURCE_TYPES.includes(type) ? type : "other", ...(body !== null ? { body } : {}),
    });
    // The page may be gone by the time the decision is ready: that is not an error of the run.
    const answer = decision.kind === "passthrough" ? route.continue()
      : decision.kind === "blocked" ? route.abort("blockedbyclient")
      : route.fulfill({
        status: decision.response.status, headers: decision.response.headers ?? {},
        ...(decision.response.json !== undefined ? { json: decision.response.json } : { body: decision.response.text ?? "" }),
      });
    await answer.catch(() => {});
  });
  return () => context.unroute("**/*");
}

// ---------- Explorer that only replays recorded flows ----------

interface Seen { route?: InventoryRoute; path: string; dialog?: string; tab?: string; alert?: string; empty: boolean; blank: boolean }

/** Replays `seedFlows` and records what it sees. It discovers nothing by itself: that is W4's job. */
export class FlowReplayExplorer implements Explorer {
  readonly id = "qa-flow-replay";
  readonly version = "0.0.0";

  async explore(input: ExplorationInput): Promise<ExplorationResult> {
    const { mocks, inventory, fixtures, signal } = input;
    const states = new Map<string, ObservedState>();
    const transitions = new Map<string, ObservedTransition>();
    const unknowns = new Map<string, Unknown>();
    const diagnostics: Diagnostic[] = [];
    const routes = inventory.routes.filter((r) => !r.abstract).sort((a, b) => a.params.length - b.params.length);
    const flows = (input.seedFlows ?? []).filter((f) => f.steps[0]?.kind !== "goto" || findRoute(routes, f.steps[0].value ?? ""));
    let stoppedBy: ExplorationResult["stoppedBy"];

    // With LCD text, a glyph paints a coloured fringe one pixel outside its box. When only part of the page is repainted, Chromium
    // sometimes leaves that pixel of the previous view, and two captures of the same commit differ (Chromium 161, Ubuntu 26.04).
    const browser = await chromium.launch({ args: ["--disable-lcd-text", "--disable-partial-raster"] });
    const stop = (): void => { void browser.close(); };
    signal?.addEventListener("abort", stop, { once: true });
    try {
      for (const viewport of input.viewports) {
        for (const flow of flows) {
          signal?.throwIfAborted();
          await mocks.reset();
          const context = await browser.newContext({
            viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: viewport.deviceScaleFactor, locale: fixtures.locale,
            timezoneId: fixtures.clock.timezone, reducedMotion: "reduce", colorScheme: "light", serviceWorkers: "block",
          });
          await context.clock.setFixedTime(new Date(fixtures.clock.fixedTime));
          const detach = await mocks.attach(context);
          const page = await context.newPage();
          page.setDefaultTimeout(5000);
          const errors: string[] = [];
          page.on("pageerror", (e) => errors.push(e.message));
          const settle = settler(page);
          let current: ObservedState | undefined;
          for (const action of flow.steps) {
            signal?.throwIfAborted();
            const from = mocks.events().length;
            let failure: string | undefined;
            try { await perform(page, input.runtime.baseUrl!, inventory.routePrefix, action); await settle(); }
            catch (error) { signal?.throwIfAborted(); failure = (error as Error).message.split("\n")[0]!; }
            const seen = await look(page, inventory.routePrefix, routes);
            const events = mocks.events().slice(from);
            const missing = events.filter((e) => e.reason === "missing-mock").map((e) => missingFixture(e, inventory));
            for (const u of missing) unknowns.set(u.id, u);

            if (action.kind === "goto" && !failure && seen.route !== findRoute(routes, action.value ?? "")) {
              failure = `redirected to ${seen.path}`;
              const wanted = findRoute(routes, action.value ?? "")!;
              const id = stateId({ routeId: wanted.id, kind: "page", variant: "default" });
              if (!states.has(id)) states.set(id, { id, kind: "page", variant: "default", routeId: wanted.id, route: action.value!, scenarioId: fixtures.scenario.id, status: "unreachable", captures: [], evidence: [] });
            }
            const next = describe(seen, fixtures.scenario.id, missing.map((u) => u.id));
            if (next) {
              const known = states.get(next.id);
              const state = known && known.status !== "unreachable" ? known : next;
              states.set(state.id, state);
              if (state.status === "verified" && !state.captures.some((c) => c.viewport === viewport.name)) {
                const png = await page.screenshot({ animations: "disabled" });
                if (isUniformPng(png)) state.status = "unreachable";
                else {
                  const folder = `states/${state.id}/${viewport.name}`;
                  await input.artifacts.put(`${folder}.png`, png, "image/png");
                  await input.artifacts.put(`${folder}.aria.yml`, await page.locator("body").ariaSnapshot(), "text/yaml");
                  await input.artifacts.put(`${folder}.requests.json`, JSON.stringify(events.map((e) => `${e.method} ${new URL(e.url).pathname} ${e.decision}`).sort()), "application/json");
                  await input.artifacts.put(`${folder}.console.json`, JSON.stringify(errors), "application/json");
                  state.captures.push({ viewport: viewport.name, png: `${folder}.png`, aria: `${folder}.aria.yml`, requests: `${folder}.requests.json`, console: `${folder}.console.json` });
                  input.onEvent?.({ type: "state", at: new Date().toISOString(), stateId: state.id, status: state.status });
                }
              }
            }
            if (current) record(transitions, current, next, action, failure, missing.map((u) => u.id));
            if (failure) {
              diagnostics.push({ level: "warning", code: "flow-stopped", message: `${flow.id}: ${action.kind} ${action.value ?? action.locator?.testId ?? ""}: ${failure}` });
              break;
            }
            current = next;
          }
          await detach();
          await context.close();
        }
      }
    } catch (error) {
      if (!signal?.aborted) throw error;
      stoppedBy = "cancel";
    } finally {
      signal?.removeEventListener("abort", stop);
      await browser.close();
    }

    const list = [...states.values()];
    const steps = [...transitions.values()];
    const count = (decision: MockEvent["decision"]): number => mocks.events().filter((e) => e.decision === decision).length;
    return {
      status: stoppedBy ? "cancelled" : list.length > 0 && !diagnostics.length && list.every((s) => s.status === "verified") ? "complete" : "partial",
      ...(stoppedBy ? { stoppedBy } : {}),
      states: list, transitions: steps, unknowns: [...unknowns.values()], diagnostics,
      coverage: {
        routes: tally(routes.map((r) => bestStatus(list.filter((s) => s.routeId === r.id)))),
        states: tally(list.map((s) => s.status)),
        transitions: {
          total: steps.length, replayed: steps.filter((t) => !["failed", "blocked"].includes(t.outcome.kind)).length,
          failed: steps.filter((t) => t.outcome.kind === "failed").length, blocked: steps.filter((t) => t.outcome.kind === "blocked").length, staticOnly: 0,
        },
        requests: { mocked: count("fulfill"), blocked: count("blocked"), passthrough: count("passthrough") },
      },
    };
  }
}

const findRoute = (routes: InventoryRoute[], path: string): InventoryRoute | undefined => routes.find((r) => matchUrl(r.path, path));

function bestStatus(states: ObservedState[]): ObservedState["status"] {
  for (const status of ["verified", "blocked", "unreachable"] as const) if (states.some((s) => s.status === status)) return status;
  return "discovered";
}

function tally(statuses: ObservedState["status"][]): CoverageCount {
  const n = (s: ObservedState["status"]): number => statuses.filter((x) => x === s).length;
  return { total: statuses.length, discovered: n("discovered"), verified: n("verified"), blocked: n("blocked"), unreachable: n("unreachable"), unsupported: n("unsupported") };
}

/** Waits until AngularJS is stable and no request is in flight, twice in a row (a lazy module starts its own requests late). */
function settler(page: Page): () => Promise<void> {
  const inflight = new Set<unknown>();
  page.on("request", (r) => inflight.add(r));
  page.on("requestfinished", (r) => inflight.delete(r));
  page.on("requestfailed", (r) => inflight.delete(r));
  return async () => {
    for (let quiet = 0, tries = 0; quiet < 2; tries++) {
      if (tries > 100) throw new Error("the page did not settle");
      const result = await page.evaluate(angularJsStableInPage, 5000);
      quiet = result === "stable" && inflight.size === 0 ? quiet + 1 : 0;
      await page.waitForTimeout(50);
    }
  };
}

async function perform(page: Page, baseUrl: string, prefix: string, action: CanonicalAction): Promise<void> {
  if (action.kind === "goto") {
    await page.goto(`${baseUrl}/${prefix}${action.value}`);
    return;
  }
  const { testId } = action.locator ?? {};
  if (!testId) throw new Error("the QA flows only use test ids");
  const target = page.getByTestId(testId);
  if (action.kind === "click") {
    await target.click();
    // The next view may leave a native control under the pointer; Chromium paints its hover style at some later moment, so captures would differ.
    await page.mouse.move(0, 0);
  }
  else if (action.kind === "fill") await target.fill(action.value ?? "");
  else throw new Error(`the QA flows do not use ${action.kind}`);
}

async function look(page: Page, prefix: string, routes: InventoryRoute[]): Promise<Seen> {
  const dom = await page.evaluate(() => {
    const id = (selector: string): string | undefined => document.querySelector(selector)?.getAttribute("data-testid") ?? undefined;
    return {
      hash: location.hash, dialog: id('[role="dialog"]'), tab: id('[role="tab"][aria-selected="true"]:not([data-default-tab])'), alert: id('[role="alert"]'),
      empty: !!document.querySelector('[data-testid="empty"]'), blank: !document.body.innerText.trim(),
    };
  });
  const path = dom.hash.startsWith(prefix) ? dom.hash.slice(prefix.length) : "/";
  const route = findRoute(routes, path);
  return { path, empty: dom.empty, blank: dom.blank, ...(route ? { route } : {}), ...(dom.dialog ? { dialog: dom.dialog } : {}), ...(dom.tab ? { tab: dom.tab } : {}), ...(dom.alert ? { alert: dom.alert } : {}) };
}

function describe(seen: Seen, scenarioId: string, blockedBy: string[]): ObservedState | undefined {
  if (!seen.route || seen.blank) return undefined;
  const page = { routeId: seen.route.id, kind: "page" as const, variant: "default" };
  const parts = seen.dialog ? { kind: "modal" as const, variant: `modal:${seen.dialog}`, parentId: stateId(page) }
    : seen.tab ? { routeId: seen.route.id, kind: "tab" as const, variant: `tab:${seen.tab}`, parentId: stateId(page) }
    : seen.alert && !blockedBy.length ? { ...page, kind: "error" as const, variant: `error:${seen.alert}` }
    : seen.empty ? { ...page, kind: "empty" as const, variant: "empty" } : page;
  const values = seen.path.split("/");
  const routeParams = Object.fromEntries(seen.route.path.split("/").flatMap((part, i) => (part.startsWith(":") ? [[part.slice(1), values[i]!]] : [])));
  return {
    id: stateId(parts), ...parts, route: seen.path, routeParams, scenarioId, captures: [], evidence: [],
    ...(blockedBy.length ? { status: "blocked" as const, blockedBy } : { status: "verified" as const }),
  };
}

function record(all: Map<string, ObservedTransition>, from: ObservedState, to: ObservedState | undefined, action: CanonicalAction, failure: string | undefined, blockedBy: string[]): void {
  const id = transitionId(from.id, action);
  const outcome: TransitionOutcome = failure ? { kind: "failed", error: failure }
    : blockedBy.length ? { kind: "blocked", blockedBy }
    : !to || to.id === from.id ? { kind: "no-change" }
    : to.kind === "modal" ? { kind: "opened" }
    : from.kind === "modal" && to.routeId && to.id === from.parentId ? { kind: "closed" }
    : from.kind !== "modal" && to.routeId === from.routeId ? { kind: "changed" } : { kind: "navigated" };
  const target = to && !["failed", "blocked", "no-change"].includes(outcome.kind) ? { to: to.id } : {};
  const before = all.get(id);
  const same = before && before.to === target.to && before.outcome.kind === outcome.kind;
  all.set(id, { id, from: from.id, ...target, action, preconditions: [], outcome, origin: "runtime", reproducible: !before ? "untested" : same ? "yes" : "no", attempts: (before?.attempts ?? 0) + 1, evidence: [] });
}

/** The request cites the file that makes it when the inventory knows it, so two different requests never share an id. */
function missingFixture(event: MockEvent, inventory: AppInventory): Unknown {
  const path = new URL(event.url).pathname;
  const services = inventory.services.filter((s) => s.calls.some((c) => c.method === event.method && (c.resolved ? matchUrl(c.urlPattern, path) : true)));
  const fragments = [{ file: services[0]?.file ?? "index.html", hash: contentHash(`${event.method} ${path}`) }];
  return {
    schemaVersion: CONTRACTS_VERSION, id: unknownId("missing-fixture", fragments), category: "missing-fixture", summary: `No handler for ${event.method} ${path}`,
    producer: "w8:qa", fragments, evidence: [], blocks: {}, severity: "blocker", status: "open", contextHash: contentHash(fragments), attempts: [],
  };
}

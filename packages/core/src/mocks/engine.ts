import type { BrowserContext } from "playwright";
import type {
  Diagnostic, FixtureSet, InterceptedRequest, MockDecision, MockEngine, MockEvent, MockHandler, MockResponse, MockSession, NetworkPolicy, Unknown,
} from "../contracts/index.js";
import { attachToContext } from "./attach.js";
import type { CallSite } from "./callsites.js";
import { corsHeaders, handlerMatches, preflight } from "./match.js";
import { missingFixtureFor } from "./missing.js";
import { allowedBy } from "./policy.js";
import { payloadCheck } from "./schema.js";
import { CollectionStore } from "./store.js";
import { validateFixtures } from "./validate.js";

export class InvalidFixturesError extends Error {
  constructor(readonly diagnostics: Diagnostic[]) {
    super(`invalid fixtures: ${diagnostics.map((d) => d.message).slice(0, 5).join("; ")}`);
  }
}

export class StatefulMockEngine implements MockEngine {
  readonly id = "stateful-mocks";
  readonly version = "1.0.0";
  readonly capabilities = { stateful: true };

  /** `callSites(inventory, tree)` makes missing fixtures point at the code that asks for them. */
  constructor(private readonly options: { callSites?: readonly CallSite[] } = {}) {}

  validate(fixtures: FixtureSet): Diagnostic[] {
    return validateFixtures(fixtures);
  }

  async openSession(options: { fixtures: FixtureSet; sessionId: string; policy: NetworkPolicy; appOrigin: string }): Promise<StatefulMockSession> {
    const errors = this.validate(options.fixtures).filter((d) => d.level === "error");
    if (errors.length) throw new InvalidFixturesError(errors);
    return new StatefulMockSession({ ...options, fixtures: structuredClone(options.fixtures), appOrigin: new URL(options.appOrigin).origin, callSites: this.options.callSites ?? [] });
  }
}

export class StatefulMockSession implements MockSession {
  readonly sessionId: string;
  readonly scenarioId: string;
  private readonly fixtures: FixtureSet;
  private readonly policy: NetworkPolicy;
  private readonly appOrigin: string;
  private readonly callSites: readonly CallSite[];
  private readonly store: CollectionStore;
  private readonly requestChecks = new Map<string, (data: unknown) => string[]>();
  private readonly log: MockEvent[] = [];
  private readonly missing = new Map<string, Unknown>();
  private readonly closing = new AbortController();
  private calls = new Map<string, number>();

  constructor(options: { fixtures: FixtureSet; sessionId: string; policy: NetworkPolicy; appOrigin: string; callSites: readonly CallSite[] }) {
    this.sessionId = options.sessionId;
    this.scenarioId = options.fixtures.scenario.id;
    this.fixtures = options.fixtures;
    this.policy = options.policy;
    this.appOrigin = options.appOrigin;
    this.callSites = options.callSites;
    this.store = new CollectionStore(options.fixtures);
    for (const h of options.fixtures.handlers) if (h.contract?.request) this.requestChecks.set(h.id, payloadCheck(h.contract.request));
  }

  async handle(req: InterceptedRequest): Promise<MockDecision> {
    if (this.closing.signal.aborted) throw new Error(`mock session ${this.sessionId} is closed`);
    const { decision, note } = this.decide(req);
    if (decision.kind === "blocked" && decision.unknown) this.missing.set(decision.unknown.id, decision.unknown);
    const reason = decision.kind === "blocked" ? decision.reason : note;
    this.log.push({
      at: new Date().toISOString(), method: req.method, url: req.url, decision: decision.kind,
      ...(decision.kind === "fulfill" ? { handlerId: decision.handlerId } : {}),
      ...(reason ? { reason } : {}),
    });
    return decision;
  }

  async reset(): Promise<void> {
    this.store.reset();
    this.calls = new Map();
  }

  events(): readonly MockEvent[] {
    return this.log;
  }

  /** Fixtures the app asked for and nobody declared, once each. */
  unknowns(): Unknown[] {
    return [...this.missing.values()];
  }

  /**
   * Installs interception plus the fictitious session, clock and random seed of the scenario.
   * Attach before opening the app. Detaching, or a failed attach, leaves the context without any network.
   * The context must be created with `serviceWorkers: "block"`.
   */
  attach(context: BrowserContext): Promise<() => Promise<void>> {
    if (this.closing.signal.aborted) return Promise.reject(new Error(`mock session ${this.sessionId} is closed`));
    return attachToContext(context, { fixtures: this.fixtures, appOrigin: this.appOrigin, handle: (req) => this.handle(req), closed: this.closing.signal });
  }

  /** From here on attached contexts get no answer at all: closing never opens the network. */
  async close(): Promise<void> {
    this.closing.abort();
  }

  private decide(req: InterceptedRequest): { decision: MockDecision; note?: string } {
    if (req.resourceType === "websocket" || req.resourceType === "eventsource") return { decision: { kind: "blocked", reason: "unsupported-protocol" } };
    const url = URL.parse(req.url);
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return { decision: { kind: "blocked", reason: "unsupported-protocol" } };

    const cors = preflight(this.fixtures.handlers, req, this.appOrigin);
    if (cors) return { decision: { kind: "fulfill", ...cors } };

    // API calls ask the fixtures first. Pages ask the policy first, so a broad `/**` mock never replaces
    // the app itself; for other files only a handler for that precise URL goes before the policy.
    const isApi = req.resourceType === "xhr" || req.resourceType === "fetch";
    const matching = this.fixtures.handlers.filter((h) => handlerMatches(h, req));
    const first = isApi ? matching[0] : req.resourceType === "document" ? undefined : matching.find((h) => !h.match.urlPattern.includes("*"));
    if (first) return this.answer(first, req);
    const rule = allowedBy(this.policy, this.appOrigin, req);
    if (rule) return { decision: { kind: "passthrough", rule } };
    if (matching[0]) return this.answer(matching[0], req);

    const sameOrigin = url.origin === this.appOrigin;
    return {
      decision: {
        kind: "blocked",
        reason: sameOrigin ? "missing-mock" : "egress-denied",
        ...(sameOrigin || isApi ? { unknown: missingFixtureFor(this.fixtures, req, this.appOrigin, this.callSites) } : {}),
      },
    };
  }

  private answer(handler: MockHandler, req: InterceptedRequest): { decision: MockDecision; note?: string } {
    const broken = this.requestChecks.get(handler.id)?.(parseBody(req.body)) ?? [];
    const response = broken.length ? { status: 400, json: { error: "request does not match the contract", details: broken } } : this.respond(handler, req);
    if (new URL(req.url).origin !== this.appOrigin) {
      const own = response.headers ?? {};
      response.headers = { ...corsHeaders(req, this.appOrigin, Object.keys(own)), ...own };
    }
    return { decision: { kind: "fulfill", handlerId: handler.id, response }, ...(broken.length ? { note: "request-contract-mismatch" } : {}) };
  }

  private respond(handler: MockHandler, req: InterceptedRequest): MockResponse {
    const b = handler.behavior;
    if (b.kind === "crud") return this.store.run(handler, b, req);
    if (b.kind === "static") return structuredClone(b.response);
    const n = this.calls.get(handler.id) ?? 0;
    this.calls.set(handler.id, n + 1);
    return structuredClone(b.responses[Math.min(n, b.responses.length - 1)]!);
  }
}

function parseBody(body: string | undefined): unknown {
  try {
    return JSON.parse(body ?? "");
  } catch {
    return body;
  }
}

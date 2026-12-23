import type { BrowserContext } from "playwright";
import type { ContentHash, Diagnostic, EvidenceId, HandlerId, HttpMethod, IsoDateTime, Origin } from "./common.js";
import type { JsonSchemaObject } from "./inventory.js";
import type { Unknown } from "./unknowns.js";
import type { NetworkPolicy } from "./session.js";

export interface MockResponse {
  status: number;
  headers?: Record<string, string>;
  json?: unknown;
  text?: string;
  delayMs?: number;
}

export type MockBehavior =
  | { kind: "static"; response: MockResponse }
  /** Responses in order; the last one repeats. */
  | { kind: "sequence"; responses: MockResponse[] }
  /** Stateful handler over an in-session collection (FixtureSet.collections). */
  | { kind: "crud"; collection: string; operation: "list" | "get" | "create" | "update" | "delete"; idParam?: string; idField?: string };

export interface MockMatch {
  method: HttpMethod | "ANY";
  /** Same syntax as the legacy mocks (`matchUrl`): `/api/contacts/:id`, `*`. */
  urlPattern: string;
  query?: Record<string, string>;
  /** Subset the JSON body must contain. */
  bodyContains?: Record<string, unknown>;
}

export interface MockHandler {
  id: HandlerId;
  match: MockMatch;
  behavior: MockBehavior;
  contract?: { request?: JsonSchemaObject; response?: JsonSchemaObject };
  /** Bumped when a person or a resolver changes the handler. */
  version: number;
  origin: Origin;
  evidence: EvidenceId[];
}

export type FixtureSession =
  | { kind: "anonymous" }
  | {
      kind: "fictitious-user";
      /** Invented user. Never real names, emails or tokens. */
      user: Record<string, unknown>;
      storage?: {
        localStorage?: Record<string, string>;
        sessionStorage?: Record<string, string>;
        cookies?: { name: string; value: string; path?: string }[];
      };
    };

export type ResetPolicy = "per-session" | "per-flow" | "per-state" | "never";

/**
 * A scenario: everything the simulated backend needs to answer deterministically.
 * Reuse is by `contractHash` + `fixtureHash` (ids.ts `fixtureHashes`), never by branch name.
 */
export interface FixtureSet {
  schemaVersion: string;
  id: string;
  scenario: { id: string; title: string; description?: string };
  seed: number;
  clock: { fixedTime: IsoDateTime; timezone: string };
  locale: string;
  session: FixtureSession;
  handlers: MockHandler[];
  /** Seed data for `crud` handlers, by collection name. Synthetic only. */
  collections?: Record<string, Record<string, unknown>[]>;
  resetPolicy: ResetPolicy;
  /** Hash of handler matches + contracts (what the app may ask). */
  contractHash: ContentHash;
  /** Hash of the whole set minus the two hashes (what the backend answers). */
  fixtureHash: ContentHash;
  /** Always true: fixtures are invented data. Validation rejects anything else. */
  synthetic: true;
  origin: Origin;
  evidence: EvidenceId[];
}

export type ResourceType = "document" | "xhr" | "fetch" | "script" | "stylesheet" | "image" | "font" | "media" | "websocket" | "eventsource" | "other";

export interface InterceptedRequest {
  method: HttpMethod;
  url: string;
  headers: Record<string, string>;
  body?: string;
  resourceType: ResourceType;
}

export type MockDecision =
  | { kind: "fulfill"; handlerId: HandlerId; response: MockResponse }
  /** Allowed by the NetworkPolicy (the app's own static files). Never an API call by default. */
  | { kind: "passthrough"; rule: string }
  | { kind: "blocked"; reason: "missing-mock" | "egress-denied" | "unsupported-protocol"; unknown?: Unknown };

export interface MockEvent {
  at: IsoDateTime;
  method: string;
  url: string;
  decision: MockDecision["kind"];
  handlerId?: HandlerId;
  reason?: string;
}

export interface MockEngineCapabilities {
  /** Supports `crud` and `sequence` with a per-session store. W3 must ship with true. */
  stateful: boolean;
}

/** Port implemented by W3. Used by the demo (W3/W7), the explorer (W4) and legacy capture. */
export interface MockEngine {
  readonly id: string;
  readonly version: string;
  readonly capabilities: MockEngineCapabilities;
  /** Static checks of a FixtureSet (schema, handler contracts, synthetic data rules). */
  validate(fixtures: FixtureSet): Diagnostic[];
  openSession(options: { fixtures: FixtureSet; sessionId: string; policy: NetworkPolicy; appOrigin: string }): Promise<MockSession>;
}

export interface MockSession {
  readonly sessionId: string;
  readonly scenarioId: string;
  /** Pure decision for one request. Never forwards to a real backend. */
  handle(request: InterceptedRequest): Promise<MockDecision>;
  /** Restores collections and sequences to the FixtureSet seed. */
  reset(): Promise<void>;
  events(): readonly MockEvent[];
  /** Installs interception on a Playwright context. Returns a function that removes it. */
  attach(context: BrowserContext): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

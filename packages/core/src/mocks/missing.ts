import { CONTRACTS_VERSION, contentHash, unknownId, type FragmentRef, type InterceptedRequest, type Unknown } from "../contracts/index.js";
import { matchUrl } from "../urlMatch.js";
import { endpointOf, siteOf, type CallSite } from "./callsites.js";

const ID_SEGMENT = /^(?::.+|\{.+\}|\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,}|[a-z]{1,4}[-_]\d+)$/i;

/** `/api/contacts/c-001` and `/api/contacts/:contactId` are the same endpoint: `/api/contacts/:id`. */
export function endpointPattern(pathname: string): string {
  return pathname.split("/").map((segment) => (ID_SEGMENT.test(segment) ? ":id" : segment)).join("/");
}

/** GraphQL sends every operation to one URL: the operation name tells them apart. */
function operationName(body: string | undefined): string | undefined {
  try {
    const name = (JSON.parse(body ?? "") as { operationName?: unknown } | null)?.operationName;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

/** What the engine cannot see in a request. */
export interface MissingContext {
  /** `callSites(inventory, tree)`: missing fixtures point at the code that asks for them. */
  callSites?: readonly CallSite[];
  /**
   * Calls that someone declared the views do not need (telemetry), as absolute URL patterns: `https://stats.example.com/**`.
   * They stay blocked in the network; only the question loses severity.
   */
  nonEssential?: readonly string[];
}

export interface MissingEndpoint {
  method: string;
  /** Path pattern, with origin only when it is not the app's. */
  endpoint: string;
  operation?: string;
}

/**
 * The question "which fixture answers this endpoint?". With `source` it points at the code that makes the call,
 * and W6 can build a task from it. It is then the same question in every scenario (same fragments, same id), so the
 * text does not name one: a different text would block the second scenario instead of reusing the answer. Without it, the fragment is only an identity: the scenario's fixture file and a
 * hash of the endpoint. That question is for a person, because there is no code to show. Ids and query values never
 * create duplicates and never end up in the text.
 */
export function missingFixture(scenarioId: string, missing: MissingEndpoint, severity: Unknown["severity"] = "blocker", source?: FragmentRef[]): Unknown {
  const fragments = source ?? [{ file: `.chipchop/fixtures/${scenarioId}.fixtures.json`, hash: contentHash(missing) }];
  const label = `${missing.method} ${missing.endpoint}${missing.operation ? ` (${missing.operation})` : ""}`;
  return {
    schemaVersion: CONTRACTS_VERSION,
    id: unknownId("missing-fixture", fragments),
    category: "missing-fixture",
    summary: `No hay fixture para ${label}${source ? "" : ` en el escenario «${scenarioId}»`}`.slice(0, 300),
    producer: "w3:mocks",
    fragments,
    evidence: [],
    blocks: {},
    severity,
    status: "open",
    contextHash: contentHash(fragments),
    attempts: [],
  };
}

export function missingFixtureFor(scenarioId: string, req: InterceptedRequest, appOrigin: string, context: MissingContext = {}): Unknown {
  const url = new URL(req.url);
  const operation = operationName(req.body);
  const needed = req.resourceType === "xhr" || req.resourceType === "fetch" || req.resourceType === "document";
  // Another origin proves nothing: the whole API of an app can live there. Only a declaration lowers the severity.
  const declared = (context.nonEssential ?? []).some((pattern) => URL.parse(pattern)?.origin === url.origin && matchUrl(pattern, req.url));
  const origin = url.origin === appOrigin ? "" : url.origin;
  // Every GraphQL operation shares one call site, which would merge different questions.
  const site = operation ? undefined : siteOf(context.callSites ?? [], req.method, origin + url.pathname, appOrigin);
  const endpoint = site ? endpointOf(site.urlPattern) : endpointPattern(url.pathname);
  return missingFixture(
    scenarioId,
    { method: req.method, endpoint: origin + endpoint, ...(operation ? { operation } : {}) },
    !needed ? "info" : declared ? "degraded" : "blocker",
    site?.fragments,
  );
}

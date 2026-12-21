import { CONTRACTS_VERSION, contentHash, unknownId, type InterceptedRequest, type Unknown } from "../contracts/index.js";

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

export interface MissingEndpoint {
  method: string;
  /** Path pattern, with origin only when it is not the app's. */
  endpoint: string;
  operation?: string;
}

/**
 * The question "which fixture answers this endpoint in this scenario?". The fragment points at the
 * scenario's fixture file, where the handler is missing; its hash identifies the endpoint, so ids
 * and query values never create duplicates and never end up in the text.
 */
export function missingFixture(scenarioId: string, missing: MissingEndpoint, severity: Unknown["severity"] = "blocker"): Unknown {
  const fragments = [{ file: `.chipchop/fixtures/${scenarioId}.fixtures.json`, hash: contentHash(missing) }];
  const label = `${missing.method} ${missing.endpoint}${missing.operation ? ` (${missing.operation})` : ""}`;
  return {
    schemaVersion: CONTRACTS_VERSION,
    id: unknownId("missing-fixture", fragments),
    category: "missing-fixture",
    summary: `No hay fixture para ${label} en el escenario «${scenarioId}»`.slice(0, 300),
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

export function missingFixtureFor(scenarioId: string, req: InterceptedRequest, appOrigin: string): Unknown {
  const url = new URL(req.url);
  const operation = operationName(req.body);
  const needed = req.resourceType === "xhr" || req.resourceType === "fetch" || req.resourceType === "document";
  return missingFixture(
    scenarioId,
    { method: req.method, endpoint: (url.origin === appOrigin ? "" : url.origin) + endpointPattern(url.pathname), ...(operation ? { operation } : {}) },
    needed ? "blocker" : "info",
  );
}

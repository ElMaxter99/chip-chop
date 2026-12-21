import type { HandlerId, InterceptedRequest, MockHandler, MockResponse } from "../contracts/index.js";
import { entryMatches } from "../mocks.js";
import { matchUrl } from "../urlMatch.js";

/** Same matching rules as the legacy mocks (`entryMatches`), plus `ANY`. */
export function handlerMatches(handler: MockHandler, req: Pick<InterceptedRequest, "method" | "url" | "body">): boolean {
  const { method, urlPattern, query, bodyContains } = handler.match;
  return entryMatches(
    { match: { method: method === "ANY" ? req.method : method, url: urlPattern, ...(query ? { query } : {}), ...(bodyContains ? { bodyContains } : {}) }, response: { status: 200 } },
    { method: req.method, url: req.url, postData: req.body ?? null },
  );
}

/** Values of the `:name` segments of a pattern for a URL that already matches it. */
export function pathParams(pattern: string, url: string): Record<string, string> {
  const path = (value: string): string => {
    const rest = value.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "").split(/[?#]/)[0]!;
    return rest.length > 1 ? rest.replace(/\/$/, "") : rest || "/";
  };
  const names: string[] = [];
  const source = path(pattern).replace(/\*\*|\*|:[A-Za-z_][A-Za-z0-9_]*|[.+?^${}()|[\]\\]/g, (token) => {
    if (token === "**") return ".*";
    if (token === "*") return "[^/]*";
    if (token.length > 1 && token.startsWith(":")) {
      names.push(token.slice(1));
      return "([^/]+)";
    }
    return `\\${token}`;
  });
  const values = new RegExp(`^${source}$`).exec(path(url))?.slice(1) ?? [];
  return Object.fromEntries(names.map((name, i) => [name, decode(values[i] ?? "")]));
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function header(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

/** Headers a browser needs to let the app read a cross-origin answer. */
export function corsHeaders(req: InterceptedRequest, appOrigin: string, exposed: string[] = []): Record<string, string> {
  return {
    "access-control-allow-origin": header(req.headers, "origin") ?? appOrigin,
    "access-control-allow-credentials": "true",
    ...(exposed.length ? { "access-control-expose-headers": exposed.join(", ") } : {}),
  };
}

/**
 * Answer for a CORS preflight whose real request has a handler. The body and query of the real
 * request are not known yet, so only method and path are compared.
 */
export function preflight(handlers: readonly MockHandler[], req: InterceptedRequest, appOrigin: string): { handlerId: HandlerId; response: MockResponse } | undefined {
  const wanted = header(req.headers, "access-control-request-method")?.toUpperCase();
  if (req.method !== "OPTIONS" || !wanted) return undefined;
  const handler = handlers.find((h) => (h.match.method === "ANY" || h.match.method === wanted) && matchUrl(h.match.urlPattern, req.url));
  if (!handler) return undefined;
  const requested = header(req.headers, "access-control-request-headers");
  return {
    handlerId: handler.id,
    response: {
      status: 204,
      headers: { ...corsHeaders(req, appOrigin), "access-control-allow-methods": wanted, ...(requested ? { "access-control-allow-headers": requested } : {}) },
    },
  };
}

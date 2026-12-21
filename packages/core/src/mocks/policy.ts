import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { DEFAULT_NETWORK_POLICY, type InterceptedRequest, type NetworkPolicy } from "../contracts/index.js";
import { matchUrl } from "../urlMatch.js";

const PATTERN_SYNTAX = /[*:]/;
const ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/]+/i;

/**
 * Reason of the rule that lets a request reach the network, if any. Only reads can pass: a write is
 * never a static file. A `url-pattern` without origin is limited to the app's own origin, because
 * `matchUrl` compares paths only and would otherwise open the same path on every host.
 */
export function allowedBy(policy: NetworkPolicy, appOrigin: string, req: Pick<InterceptedRequest, "method" | "url" | "resourceType">): string | undefined {
  if (req.method !== "GET" && req.method !== "HEAD") return undefined;
  const { origin, pathname } = new URL(req.url);
  for (const rule of policy.allow) {
    const types = rule.resourceTypes ?? DEFAULT_NETWORK_POLICY.allow[0]!.resourceTypes!;
    if (!types.includes(req.resourceType)) continue;
    const m = rule.match;
    const allowed =
      m.kind === "app-origin" ? origin === appOrigin
      : m.kind === "origin" ? origin === m.origin
      : !PATTERN_SYNTAX.test(m.pattern) ? origin === appOrigin && pathname === m.pattern // one rule per file: keep it cheap
      : origin === (ORIGIN.exec(m.pattern)?.[0].toLowerCase() ?? appOrigin) && matchUrl(m.pattern, req.url);
    if (allowed) return rule.reason;
  }
  return undefined;
}

export interface StaticAccess {
  /**
   * URL paths (as in `URL.pathname`) of files that exist in what the app serves: `staticFiles()` of the W2
   * session, or `staticFilesIn(dir)` without it. A name with `*` or `:` needs a `passthrough` pattern.
   */
  staticFiles?: string[] | undefined;
  /** Patterns a person authorized: `passthrough` in config.yaml. */
  passthrough?: string[] | undefined;
}

/**
 * DEFAULT_NETWORK_POLICY plus the files that apps load with XHR, such as AngularJS `templateUrl` or
 * translations. A file passes because it is known to exist or because someone authorized its path, never
 * because of its extension: `/api/report.html` may well be a backend.
 */
export function demoNetworkPolicy({ staticFiles = [], passthrough = [] }: StaticAccess = {}): NetworkPolicy {
  const rule = (pattern: string, reason: string): NetworkPolicy["allow"][number] => ({ match: { kind: "url-pattern", pattern }, resourceTypes: ["xhr", "fetch"], reason });
  return {
    default: "deny",
    allow: [
      ...DEFAULT_NETWORK_POLICY.allow,
      ...staticFiles.filter((path) => !PATTERN_SYNTAX.test(path)).map((path) => rule(path, "static file served by the app")),
      ...passthrough.map((pattern) => rule(pattern, `authorized in passthrough (${pattern})`)),
    ],
  };
}

/** URL paths of the templates, translations and similar files under the folder the app is served from. */
export function staticFilesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:html?|svg|json|txt|xml)$/i.test(entry.name))
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep))
    .filter((parts) => !parts.some((part) => part.startsWith(".") || part === "node_modules"))
    .map((parts) => Object.assign(new URL("http://x"), { pathname: `/${parts.join("/")}`.replaceAll("%", "%25") }).pathname) // as the browser writes it
    .sort();
}

/**
 * Second barrier for the browser that runs the app: no name resolves and no proxy is used. Interception
 * answers every request (allowed files are fetched from Node), so the browser itself never needs the network.
 */
export const ISOLATED_BROWSER_ARGS = ["--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server"];

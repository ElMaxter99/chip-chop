import { DEFAULT_NETWORK_POLICY, type InterceptedRequest, type NetworkPolicy } from "../contracts/index.js";
import { matchUrl } from "../urlMatch.js";

const ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/]+/i;

/**
 * Reason of the rule that lets a request reach the network, if any. Only reads can pass: a write is
 * never a static file. A `url-pattern` without origin is limited to the app's own origin, because
 * `matchUrl` compares paths only and would otherwise open the same path on every host.
 */
export function allowedBy(policy: NetworkPolicy, appOrigin: string, req: Pick<InterceptedRequest, "method" | "url" | "resourceType">): string | undefined {
  if (req.method !== "GET" && req.method !== "HEAD") return undefined;
  const { origin } = new URL(req.url);
  for (const rule of policy.allow) {
    const types = rule.resourceTypes ?? DEFAULT_NETWORK_POLICY.allow[0]!.resourceTypes!;
    if (!types.includes(req.resourceType)) continue;
    const m = rule.match;
    const allowed =
      m.kind === "app-origin" ? origin === appOrigin
      : m.kind === "origin" ? origin === m.origin
      : origin === (ORIGIN.exec(m.pattern)?.[0].toLowerCase() ?? appOrigin) && matchUrl(m.pattern, req.url);
    if (allowed) return rule.reason;
  }
  return undefined;
}

/**
 * DEFAULT_NETWORK_POLICY plus the static files that apps load with XHR: AngularJS `templateUrl`,
 * inline SVG and translation JSON. `passthrough` takes the patterns of the same name in config.yaml.
 */
export function demoNetworkPolicy(passthrough: string[] = []): NetworkPolicy {
  const patterns = ["/**.html", "/**.svg", "/**assets/**.json", "/**static/**.json", "/**i18n/**.json", "/**locale/**.json", "/**locales/**.json", "/**lang/**.json", ...passthrough];
  return {
    default: "deny",
    allow: [
      ...DEFAULT_NETWORK_POLICY.allow,
      ...patterns.map((pattern) => ({
        match: { kind: "url-pattern" as const, pattern },
        resourceTypes: ["xhr" as const, "fetch" as const],
        reason: `static file of the app loaded with XHR (${pattern})`,
      })),
    ],
  };
}

/**
 * Second barrier for the browser that runs the app: no name resolves and no proxy is used. Interception
 * answers every request (allowed files are fetched from Node), so the browser itself never needs the network.
 */
export const ISOLATED_BROWSER_ARGS = ["--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server"];

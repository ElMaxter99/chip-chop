import type { AppInventory, FixtureSet, InventoryRoute } from "../contracts/index.js";

export interface RouteMatch {
  route: InventoryRoute;
  params: Record<string, string>;
}

const PARAM = /^:([A-Za-z0-9_]+)(\?|\*)?$/;
/** Parameters with fixed text around them, as in `/@:username` or `/:from-:to`. */
const INNER_PARAM = /:([A-Za-z0-9_]+)[?*]?/g;

const paramNames = (segment: string): string[] => [...segment.matchAll(INNER_PARAM)].map((m) => m[1]!);

/** Values of the parameters of a partly fixed segment, or undefined when the text around them is another. */
function matchInner(segment: string, part: string): Record<string, string> | undefined {
  const fixed = segment.split(/:[A-Za-z0-9_]+[?*]?/).map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const found = new RegExp(`^${fixed.join("(.+?)")}$`).exec(part);
  return found ? Object.fromEntries(paramNames(segment).map((name, i) => [name, found[i + 1]!])) : undefined;
}

/** Routes with a page of their own: abstract layouts and pure redirects have none. */
export const pageRoutes = (inventory: AppInventory): InventoryRoute[] => inventory.routes.filter((r) => !r.abstract && !r.redirectTo);

/**
 * Static text wins over parameters, so `/contacts/new` is not `/contacts/:id` and `/@ana` is not `/:page`.
 * After a rest parameter, more pattern wins: a route `edit` below `/files/:rest*` before `/files/:rest*` itself.
 */
const specificity = (route: InventoryRoute): string =>
  route.path.split("/").map((s) => (s.includes("*") ? "3" : s.startsWith(":") ? "2" : paramNames(s).length ? "1" : "0")).join("") + (route.path.includes("*") ? "4" : "");

export function matchRoute(routes: readonly InventoryRoute[], path: string): RouteMatch | undefined {
  const parts = segments(path);
  const found = routes.flatMap((route) => {
    const params = matchPattern(route, parts);
    return params ? [{ route, params }] : [];
  });
  return found.sort((a, b) => (specificity(a.route) < specificity(b.route) ? -1 : specificity(a.route) > specificity(b.route) ? 1 : 0))[0];
}

const segments = (path: string): string[] => path.split(/[?#]/)[0]!.split("/").filter(Boolean);

function matchPattern(route: InventoryRoute, parts: string[]): Record<string, string> | undefined {
  const optional = new Set(route.params.filter((p) => p.optional).map((p) => p.name));
  return matchSegments(segments(route.path.replace(/\?(?=\/|$)/g, "\u0000")), parts, optional);
}

function matchSegments(wanted: string[], parts: string[], optional: ReadonlySet<string>): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  let i = 0;
  for (const [at, raw] of wanted.entries()) {
    const segment = raw.replace("\u0000", "?");
    const [, name, mark] = PARAM.exec(segment) ?? [];
    if (name && mark === "*") {
      // As ngRoute does: the shortest value that lets the rest of the pattern match, never empty unless it is optional.
      for (let end = i + (optional.has(name) ? 0 : 1); end <= parts.length; end++) {
        const rest = matchSegments(wanted.slice(at + 1), parts.slice(end), optional);
        if (rest) return { ...params, ...(end > i ? { [name]: parts.slice(i, end).map(decode).join("/") } : {}), ...rest };
      }
      return undefined;
    }
    if (segment === "**" || (segment === "*" && at === wanted.length - 1)) return params;
    const part = parts[i];
    if (part === undefined) {
      if (mark === "?") continue;
      return undefined;
    }
    if (name) params[name] = decode(part);
    else if (paramNames(segment).length) {
      const inner = matchInner(segment, decode(part));
      if (!inner) return undefined;
      Object.assign(params, inner);
    }
    else if (segment !== "*" && segment !== decode(part)) return undefined;
    i++;
  }
  return i === parts.length ? params : undefined;
}

function decode(text: string): string {
  try { return decodeURIComponent(text); } catch { return text; }
}

/** Concrete path of a route, or undefined when a mandatory parameter has no value. */
export function fillPath(route: InventoryRoute, values: Record<string, string | undefined>): string | undefined {
  const parts: string[] = [];
  for (const segment of route.path.split("/").filter(Boolean)) {
    const [, name, mark] = PARAM.exec(segment) ?? [];
    if (!name) {
      if (paramNames(segment).some((n) => !values[n])) return undefined;
      parts.push(segment.replace(INNER_PARAM, (_, n: string) => encodeURIComponent(values[n]!)));
      continue;
    }
    const value = values[name];
    if (value) parts.push(mark === "*" ? value.split("/").map(encodeURIComponent).join("/") : encodeURIComponent(value));
    else if (mark !== "?" && !route.params.some((p) => p.name === name && p.optional)) return undefined;
  }
  return `/${parts.join("/")}`;
}

/**
 * Paths to try for a route with parameters, best first: links the app itself shows, rows of the simulated
 * data whose collection is named in the route, and the example of the inventory.
 */
export function candidatePaths(route: InventoryRoute, routes: readonly InventoryRoute[], seenPaths: Iterable<string>, fixtures: FixtureSet): string[] {
  if (!route.path.includes(":")) return [route.path];
  const exact: Record<string, string>[] = [];
  const related: Record<string, string>[] = [];
  const names = route.path.split("/").flatMap(paramNames);
  for (const path of seenPaths) {
    const match = matchRoute(routes, path);
    if (!match) continue;
    if (match.route.id === route.id) exact.push(match.params);
    // `/contacts/:id/edit` can use the id seen in a link to `/contacts/:id`.
    else if (route.path.startsWith(`${match.route.path}/`) && names.every((n) => match.params[n])) related.push(match.params);
  }
  // One link of each kind: more rows of the same list say nothing new.
  const values = [...exact.slice(0, 1), ...related.slice(0, 1)];
  const fromData = dataValues(route.path, fixtures);
  if (fromData) values.push(fromData);
  values.push(Object.fromEntries(route.params.flatMap((p) => (p.example ? [[p.name, p.example]] : []))));
  return [...new Set(values.flatMap((v) => fillPath(route, v) ?? []))];
}

function dataValues(pattern: string, fixtures: FixtureSet): Record<string, string> | undefined {
  const values: Record<string, string> = {};
  const parts = pattern.split("/").filter(Boolean);
  for (const [i, segment] of parts.entries()) {
    const [name, second] = paramNames(segment);
    if (!name || second) continue;
    const collection = parts[i - 1];
    const row = collection ? fixtures.collections?.[collection]?.[0] : undefined;
    const crud = fixtures.handlers.flatMap((h) => (h.behavior.kind === "crud" && h.behavior.collection === collection ? [h.behavior.idField ?? "id"] : []))[0];
    const value = row?.[crud ?? "id"];
    if (typeof value === "string" || typeof value === "number") values[name] = String(value);
  }
  return Object.keys(values).length ? values : undefined;
}

/** Turns an address of the running app into a route path, whatever the router mode. Undefined = outside the app. */
export function routePathOf(href: string, baseUrl: string, prefix: string): string | undefined {
  const url = URL.parse(href);
  const base = new URL(baseUrl);
  if (!url || url.origin !== base.origin) return undefined;
  const root = base.pathname.replace(/\/$/, "");
  if (prefix) {
    if (url.hash.startsWith(prefix)) return clean(url.hash.slice(prefix.length));
    return url.pathname === `${root}/` || url.pathname === root || url.pathname === `${root}/index.html` ? "/" : undefined;
  }
  return url.pathname.startsWith(`${root}/`) || url.pathname === root ? clean(url.pathname.slice(root.length)) : undefined;
}

const clean = (path: string): string => {
  const p = `/${path.split("?")[0]!}`.replace(/\/{2,}/g, "/");
  return p.length > 1 ? p.replace(/\/$/, "") : p;
};

/** Address to open. `value` is a route path (`/contacts`) or what a person recorded (`/#!/contacts`, a whole URL). */
export function urlFor(value: string, baseUrl: string, prefix: string): string {
  const root = `${baseUrl.replace(/\/$/, "")}/`;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  if (prefix && !/^\/?#/.test(value)) return `${root}${prefix}${value.startsWith("/") ? "" : "/"}${value}`;
  return root + value.replace(/^\//, "");
}

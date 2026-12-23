import type { RouteParam } from "../../contracts/index.js";
import type { Part } from "./symbols.js";

export interface RouteUrl {
  /** Pattern with every parameter as `:name`, `:name?` or `:name*` (several segments). */
  path: string;
  params: RouteParam[];
  /** ui-router `^/x`: does not hang from the parent. */
  absolute: boolean;
}

/**
 * Reads the URL syntax of both routers: `:id`, `:id?`, `:rest*`, `{id}`, `{id:int}`, `{id:[0-9]{1,8}}`.
 * The shared `normalizeRoutePattern` only accepts simple braces, so nested ones are reduced here.
 */
export function parseRouteUrl(source: string, optional: string[] = []): RouteUrl {
  const absolute = source.startsWith("^");
  const text = absolute ? source.slice(1) : source;
  const params: RouteParam[] = [];
  let path = "";
  const add = (name: string, isOptional: boolean, type?: string, wildcard = false): void => {
    const example = exampleFor(name, type);
    params.push({ name, optional: isOptional || optional.includes(name), ...(example ? { example } : {}) });
    // The shared pattern has no `*?`: for an optional wildcard only `params` says so.
    path += `:${name}${wildcard ? "*" : isOptional ? "?" : ""}`;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "?") break; // query parameters are not part of the route
    if (c === "{") {
      let depth = 0;
      let end = i;
      for (; end < text.length; end++) {
        if (text[end] === "\\") end++;
        else if (text[end] === "{") depth++;
        else if (text[end] === "}" && --depth === 0) break;
      }
      const [, name, type] = /^\s*(\w+)\s*(?::\s*([\s\S]*))?$/.exec(text.slice(i + 1, end)) ?? [];
      if (name) add(name, false, type);
      i = end;
    } else if (c === ":" && /\w/.test(text[i + 1] ?? "")) {
      const name = /^\w+/.exec(text.slice(i + 1))![0];
      i += name.length;
      const wildcard = text[i + 1] === "*";
      if (wildcard) i++;
      const isOptional = text[i + 1] === "?" && (i + 2 === text.length || text[i + 2] === "/");
      if (isOptional) i++;
      add(name, isOptional, undefined, wildcard);
    } else path += c;
  }
  return { path, params, absolute };
}

/** Synthetic value to visit the route, only when it is known to satisfy the declared type. */
function exampleFor(name: string, type: string | undefined): string | undefined {
  if (!type || type === "string" || type === "path" || type === "any") return /name|slug|category|type|section|tab/i.test(name) ? "example" : "1";
  if (type === "int") return "1";
  if (type === "bool") return "1";
  if (type === "date") return "2026-01-15";
  try {
    // The type comes from the analyzed code: only short expressions without repeated groups are tried.
    if (type.length > 60 || /[+*}]\s*\)?\s*[+*{]/.test(type)) return undefined;
    const pattern = new RegExp(`^(?:${type})$`);
    return ["1", "10", "1000", "example", "a"].find((v) => pattern.test(v));
  } catch {
    return undefined;
  }
}

export function joinPath(parent: string, child: string): string {
  return `${parent.replace(/\/$/, "")}/${child.replace(/^\//, "")}`.replace(/\/$/, "") || "/";
}

export interface RouteCandidate {
  id: string;
  path: string;
  params?: RouteParam[];
}

/**
 * Route a link or `$location.path()` leads to. Runtime values only match parameters; between
 * several candidates the one with more fixed segments wins, as both routers would resolve it.
 */
export function matchRoute(parts: Part[], routes: RouteCandidate[]): RouteCandidate | undefined {
  const HOLE = "\u0000";
  let text = "";
  for (const p of parts) text += "text" in p ? p.text : HOLE;
  const target = segments(text.replace(/^#!?/, "").split(/[?#]/)[0]!);
  let best: { route: RouteCandidate; score: number } | undefined;
  for (const route of routes) {
    const pattern = spread(route, target.length);
    const required = pattern.filter((s) => !(s.startsWith(":") && s.endsWith("?"))).length;
    if (target.length > pattern.length || target.length < required) continue;
    let score = 0;
    const ok = target.every((s, i) => {
      const p = pattern[i]!;
      if (p.startsWith(":")) return true;
      if (/:\w/.test(p)) {
        score += 0.5;
        return s !== HOLE && partlyFixed(p).test(s);
      }
      score++;
      return p === s;
    });
    if (ok && (!best || score > best.score)) best = { route, score };
  }
  return best?.route;
}

/** `:rest*` takes every segment the rest of the pattern leaves free: one parameter for each. */
function spread(route: RouteCandidate, length: number): string[] {
  const pattern = segments(route.path);
  const at = pattern.findIndex((s) => /^:\w+\*$/.test(s));
  if (at < 0) return pattern;
  const least = route.params?.some((p) => p.optional && `:${p.name}*` === pattern[at]) ? 0 : 1;
  return [...pattern.slice(0, at), ...Array<string>(Math.max(least, length - pattern.length + 1)).fill(":rest"), ...pattern.slice(at + 1)];
}

/** `/@:username`: the text around the parameters is fixed. */
const partlyFixed = (segment: string): RegExp =>
  new RegExp(`^${segment.split(/:\w+[?*]?/).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`);

const segments = (path: string): string[] => path.split("/").filter(Boolean);

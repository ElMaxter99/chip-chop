import type { Sym } from "./facts.js";

const MAX_OPTIONS = 12;

export const text = (v: string): Sym => ({ k: "str", v });
export const runtime = (name: string): Sym => ({ k: "var", name });

/** Private keys, JWT and the prefixes of well-known services. */
const KNOWN_SECRET = /-----BEGIN |\beyJ[\w-]{8,}\.[\w-]+|\b(AKIA|AIza|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|[sprw]k_(live|test)_)[\w-]{8,}/;
/** Long hexadecimal, or a long mix of cases with digits in three places: names of code do not look like that. */
const RANDOM = /^([0-9a-f]{32,}|(?=.*[a-z])(?=.*[A-Z])(?=(.*?\d\D+){2}.*\d)[\w+=-]{24,})$/;
const SECRET_QUERY = /([?&][\w-]*(?:secret|passw(?:or)?d|token|api_?-?key|credential|signature)=)[^&#'"\s]*/gi;

/** The same text without credentials in its URLs or path segments. */
export const redacted = (value: string): string => value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, "$1").replace(SECRET_QUERY, "$1").split("/").map((s) => (RANDOM.test(s) ? ":redacted" : s)).join("/");

/**
 * Text of the code as it is kept in the facts, which end up on disk. Only what can be part of a URL,
 * a template or a name is needed: prose and anything that looks like a credential become a runtime
 * value. It is a filter by shape, not a guarantee: a secret that looks like a word gets through.
 */
export function literal(value: string): Sym {
  if (KNOWN_SECRET.test(value) || RANDOM.test(value) || (value.length > 40 && /\s/.test(value) && !/[/<]/.test(value))) return runtime("redacted");
  return text(redacted(value));
}
/** A property looked up in an object that does not have it. */
export const MISSING = "undefined";

export function member(base: Sym, name: string): Sym {
  switch (base.k) {
    case "obj": return base.props[name] ?? runtime(MISSING);
    case "dep": return { ...base, path: [...base.path, name] };
    case "imp": return base.name === "*" ? { ...base, name } : { ...base, path: [...base.path, name] };
    case "par": return { ...base, path: [...base.path, name], name };
    case "alt": return either(base.options.map((o) => member(o, name)));
    default: return runtime(name);
  }
}

export function either(options: Sym[]): Sym {
  const seen = new Map<string, Sym>();
  for (const o of options.flatMap((x) => (x.k === "alt" ? x.options : [x]))) seen.set(JSON.stringify(o), o);
  const unique = [...seen.values()].slice(0, MAX_OPTIONS);
  return unique.length === 1 ? unique[0]! : { k: "alt", options: unique };
}

/** Replaces symbols bottom-up; `fn` returns undefined to keep one. */
export function mapSym(sym: Sym, fn: (s: Sym) => Sym | undefined): Sym {
  if (sym.k === "cat") return { k: "cat", parts: sym.parts.map((p) => mapSym(p, fn)) };
  if (sym.k === "alt") return either(sym.options.map((p) => mapSym(p, fn)));
  if (sym.k === "obj") return { k: "obj", props: Object.fromEntries(Object.entries(sym.props).map(([k, v]) => [k, mapSym(v, fn)])) };
  return fn(sym) ?? sym;
}

/** Gives the parameters of a called function the values of the call. */
export function substitute(sym: Sym, fns: string[], args: Sym[]): Sym {
  return mapSym(sym, (s) => {
    if (s.k !== "par" || !fns.includes(s.fn)) return undefined;
    const arg = args[s.index];
    return arg ? s.path.reduce(member, arg) : undefined;
  });
}

export function hasParameters(sym: Sym): boolean {
  let found = false;
  mapSym(sym, (s) => {
    if (s.k === "par") found = true;
    return undefined;
  });
  return found;
}

/** Whether part of the value is in another file: an injected constant or an import. */
export function refersToOthers(sym: Sym): boolean {
  let found = false;
  mapSym(sym, (s) => {
    if (s.k === "dep" || s.k === "imp") found = true;
    return undefined;
  });
  return found;
}

export type Part = { text: string } | { hole: string };

/** Every possible value as a sequence of fixed text and runtime holes. */
export function flatten(sym: Sym): Part[][] {
  switch (sym.k) {
    case "str":
    case "first": return [[{ text: sym.v }]];
    case "cat": {
      let out: Part[][] = [[]];
      for (const p of sym.parts) {
        const next = flatten(p);
        out = out.flatMap((head) => next.map((tail) => [...head, ...tail])).slice(0, MAX_OPTIONS);
      }
      return out.map(join);
    }
    case "alt": return sym.options.flatMap(flatten).slice(0, MAX_OPTIONS);
    case "obj": return [[{ hole: "object" }]];
    case "var":
    case "par": return [[{ hole: sym.name }]];
    case "dep": return [[{ hole: sym.path[sym.path.length - 1] ?? sym.token }]];
    case "imp": return [[{ hole: sym.path[sym.path.length - 1] ?? sym.name }]];
  }
}

function join(parts: Part[]): Part[] {
  const out: Part[] = [];
  for (const p of parts) {
    const last = out[out.length - 1];
    if ("text" in p && last && "text" in last) last.text += p.text;
    else if (!("text" in p) || p.text) out.push({ ...p });
  }
  return out;
}

export interface UrlPattern {
  pattern: string;
  resolved: boolean;
}

/** Names that hold a piece of path rather than one identifier: they may contain several segments. */
const PATH_LIKE = /^(url|uri|path|endpoint|route|href|resource|suffix|query|querystring|qs|params?|filter|options?|value|object|undefined)$/i;
const identifier = (name: string): string => {
  const clean = name.replace(/[^A-Za-z0-9_]/g, "");
  return /^[A-Za-z_]/.test(clean) ? clean : "param";
};

/**
 * Request URL as `matchUrl` understands it. A runtime value that fills a whole path segment is a
 * parameter (`/contacts/:id`). Anything else is a wildcard and leaves the URL unresolved.
 */
export function urlPatterns(sym: Sym): UrlPattern[] {
  const out = new Map<string, UrlPattern>();
  for (const parts of flatten(sym)) {
    const p = urlPattern(parts);
    out.set(`${p.pattern}|${p.resolved}`, p);
  }
  return [...out.values()];
}

function urlPattern(parts: Part[]): UrlPattern {
  let out = "";
  let resolved = true;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if ("text" in part) {
      const cut = part.text.search(/[?#]/);
      out += cut === -1 ? part.text : part.text.slice(0, cut);
      if (cut !== -1) break;
      continue;
    }
    const next = parts[i + 1];
    const closed = !next || ("text" in next && /^[/?#]/.test(next.text));
    if (out.endsWith("/") && !/^[a-z][a-z0-9+.-]*:\/\/$/i.test(out) && closed && !PATH_LIKE.test(part.hole)) out += `:${identifier(part.hole)}`;
    else {
      out += out === "" || (out.endsWith("/") && closed) ? "**" : "*";
      resolved = false;
    }
  }
  out = out.trim().replace(/\\:/g, ":").replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1").replace(/\*{3,}/g, "**");
  if (!out) return { pattern: "**", resolved: false };
  if (!/^(\/|\*|[a-z][a-z0-9+.-]*:\/\/)/i.test(out)) out = "/" + out.replace(/^(\.\.?\/)+/, "");
  return { pattern: out, resolved };
}

/** Fixed text of a symbol, when there is exactly one. */
export function fixed(sym: Sym | undefined): string | undefined {
  if (!sym) return undefined;
  const values = flatten(sym);
  const only = values.length === 1 ? values[0]! : undefined;
  if (!only) return undefined;
  if (only.length === 0) return "";
  return only.length === 1 && "text" in only[0]! ? only[0].text : undefined;
}

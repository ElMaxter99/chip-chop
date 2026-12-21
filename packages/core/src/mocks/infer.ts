import type { AppInventory, FixtureSet, HandlerId, JsonSchemaObject, MockBehavior, MockHandler, ServiceCall, Unknown } from "../contracts/index.js";
import { contentHash } from "../contracts/index.js";
import { matchUrl } from "../urlMatch.js";
import { siteOf, type CallSite } from "./callsites.js";
import { sealFixtureSet } from "./fixtures.js";
import { endpointPattern, missingFixture } from "./missing.js";
import { payloadCheck } from "./schema.js";

/** A call the app can make, from the inventory (W1) or from an OpenAPI document. */
export type KnownCall = Pick<ServiceCall, "method" | "urlPattern" | "resolved" | "requestShape" | "responseShape" | "evidence"> & { status?: number };

export interface Reconciliation {
  fixtures: FixtureSet;
  added: HandlerId[];
  /** Calls whose answer cannot be deduced. Nothing is invented for them. */
  missing: Unknown[];
  /** Handlers deduced from code that no known call uses any more. They are kept: removing is a decision for a person. */
  stale: HandlerId[];
}

export const inventoryCalls = (inventory: AppInventory): KnownCall[] => inventory.services.flatMap((s) => s.calls);

const withoutOrigin = (url: string): string => url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "") || "/";
const sameMethod = (h: MockHandler, method: string): boolean => h.match.method === "ANY" || method === "ANY" || h.match.method === method;
/** A URL that the pattern matches, to test it against other patterns. */
const concrete = (pattern: string, value = "1"): string => withoutOrigin(pattern).replace(/:[A-Za-z_]\w*|\*+/g, value);

/**
 * Brings a set up to date with the calls of a revision. Existing handlers keep their place and priority;
 * what is missing is added after them, only when its shape is known or it works on a known collection.
 */
export function reconcileFixtures(set: FixtureSet, calls: KnownCall[], sites: readonly CallSite[] = []): Reconciliation {
  const handlers = [...set.handlers];
  const collections = { ...set.collections };
  const added: HandlerId[] = [];
  const missing = new Map<string, Unknown>();
  const known = calls.filter((c) => c.resolved);

  // Two different values: a handler for `/contacts/1` answers one contact, not `/contacts/:id`. A handler limited
  // by query or body does count: whoever wrote it chose which requests have an answer.
  const covered = (c: KnownCall): boolean =>
    handlers.some((h) => sameMethod(h, c.method) && ["1", "other-value"].every((value) => matchUrl(h.match.urlPattern, concrete(c.urlPattern, value))));
  const add = (c: KnownCall, behavior: MockBehavior): void => {
    const id = handlerIdFor(c, handlers);
    const contract = { ...(c.requestShape ? { request: c.requestShape } : {}), ...(c.responseShape ? { response: c.responseShape } : {}) };
    handlers.push({
      id, match: { method: c.method, urlPattern: c.urlPattern }, behavior,
      ...(Object.keys(contract).length ? { contract } : {}), version: 1, origin: "static", evidence: c.evidence,
    });
    added.push(id);
  };

  // Lists first: they create the collections that the other calls of the same resource work on.
  const isList = (c: KnownCall): boolean => c.method === "GET" && c.responseShape?.type === "array";
  for (const c of [...known.filter(isList), ...known.filter((k) => !isList(k))]) {
    if (covered(c)) continue;
    const crud = crudFor(c, handlers);
    if (crud && fitsContract(c, crud, collections)) {
      add(c, crud);
      continue;
    }
    const answer = sampleAnswer(c, set);
    if (answer === undefined) {
      const unknown = missingFixture(set.scenario.id, { method: c.method, endpoint: endpointPattern(withoutOrigin(c.urlPattern)) }, "blocker", siteOf(sites, c.method, concrete(c.urlPattern))?.fragments);
      missing.set(unknown.id, unknown);
      continue;
    }
    const name = collectionName(c.urlPattern);
    if (isList(c) && name && !Object.hasOwn(collections, name) && isCollection(answer.json)) {
      collections[name] = answer.json;
      add(c, { kind: "crud", collection: name, operation: "list" });
    } else {
      add(c, { kind: "static", response: answer });
    }
  }

  const stale = set.handlers.filter((h) => h.origin === "static" && !known.some((c) => sameMethod(h, c.method) && matchUrl(h.match.urlPattern, concrete(c.urlPattern)))).map((h) => h.id);
  return {
    fixtures: added.length ? sealFixtureSet({ ...set, handlers, ...(Object.keys(collections).length ? { collections } : {}) }) : set,
    added, missing: [...missing.values()], stale,
  };
}

/** REST conventions over the collection behind `GET <base>`: `POST <base>` and `GET|PUT|PATCH|POST|DELETE <base>/:id`. */
function crudFor(c: KnownCall, handlers: MockHandler[]): Extract<MockBehavior, { kind: "crud" }> | undefined {
  const path = withoutOrigin(c.urlPattern);
  const item = /^(.+)\/:([A-Za-z_]\w*)$/.exec(path);
  const base = item?.[1] ?? path;
  const list = handlers.find((h) => h.behavior.kind === "crud" && h.behavior.operation === "list" && sameMethod(h, "GET") && matchUrl(h.match.urlPattern, base));
  if (list?.behavior.kind !== "crud") return undefined;
  const operation = item
    ? ({ GET: "get", PUT: "update", PATCH: "update", POST: "update", DELETE: "delete" } as const)[c.method as "GET"]
    : c.method === "POST" ? ("create" as const) : undefined;
  if (!operation) return undefined;
  const { collection, idField } = list.behavior;
  return { kind: "crud", collection, operation, ...(item ? { idParam: item[2]! } : {}), ...(idField ? { idField } : {}) };
}

function fitsContract(c: KnownCall, crud: { collection: string; operation: string }, collections: Record<string, Record<string, unknown>[]>): boolean {
  if (!c.responseShape || crud.operation === "delete") return true;
  try {
    return (collections[crud.collection] ?? []).flatMap(payloadCheck(c.responseShape)).length === 0;
  } catch {
    return false;
  }
}

function sampleAnswer(c: KnownCall, set: FixtureSet): { status: number; json?: unknown } | undefined {
  const status = c.status ?? 200;
  if (status === 204) return { status };
  if (!c.responseShape) return undefined;
  const json = sampleFromSchema(c.responseShape, set);
  try {
    return payloadCheck(c.responseShape)(json).length ? undefined : { status, json };
  } catch {
    return undefined;
  }
}

function collectionName(urlPattern: string): string | undefined {
  const last = withoutOrigin(urlPattern).split("/").at(-1)!;
  return /^[A-Za-z0-9_-]+$/.test(last) ? last : undefined;
}

function isCollection(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length > 0 && value.every((row) => row && ["string", "number"].includes(typeof (row as { id?: unknown }).id));
}

function handlerIdFor(c: KnownCall, handlers: MockHandler[]): HandlerId {
  const base = `${c.method} ${withoutOrigin(c.urlPattern)}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  let id = base;
  for (let n = 2; handlers.some((h) => h.id === id); n++) id = `${base}-${n}`;
  return id;
}

// ---------- Synthetic values from a JSON Schema ----------

/** Deterministic invented value for a schema: same seed and clock, same value. Local `$ref`s are followed. */
export function sampleFromSchema(schema: JsonSchemaObject, set: Pick<FixtureSet, "seed" | "clock">): unknown {
  const visit = (node: unknown, name: string, n: number, depth: number): unknown => {
    if (!node || typeof node !== "object" || depth > 8) return null;
    let s = node as JsonSchemaObject;
    if (typeof s.$ref === "string") return visit(resolvePointer(schema, s.$ref), name, n, depth + 1);
    if ("const" in s) return s.const;
    if (Array.isArray(s.enum)) return s.enum[n % s.enum.length];
    if (Array.isArray(s.allOf)) {
      const parts = s.allOf.map((p: JsonSchemaObject) => (typeof p.$ref === "string" ? (resolvePointer(schema, p.$ref) as JsonSchemaObject) : p));
      s = { ...s, ...Object.assign({}, ...parts), properties: Object.assign({}, s.properties, ...parts.map((p) => p?.properties)) };
    }
    const option = (s.oneOf ?? s.anyOf) as unknown[] | undefined;
    if (Array.isArray(option)) return visit(option[0], name, n, depth + 1);

    const type = Array.isArray(s.type) ? s.type.find((t) => t !== "null") : (s.type ?? (s.properties ? "object" : undefined));
    switch (type) {
      case "object":
        return Object.fromEntries(Object.entries((s.properties ?? {}) as object).map(([key, child]) => [key, visit(child, key, n, depth + 1)]));
      case "array": {
        const size = Math.min(Math.max(3, Number(s.minItems ?? 0)), Number(s.maxItems ?? Infinity));
        return Array.from({ length: size }, (_, i) => visit(s.items, name, i, depth + 1));
      }
      case "integer":
      case "number": {
        const value = Number(s.minimum ?? 1) + n;
        return Math.min(value, Number(s.maximum ?? value));
      }
      case "boolean":
        return n % 2 === 0;
      case "string":
        return sampleText(s, name, n, set);
      default:
        return null;
    }
  };
  return visit(schema, "valor", 0, 0);
}

function sampleText(s: JsonSchemaObject, name: string, n: number, set: Pick<FixtureSet, "seed" | "clock">): string {
  const hash = contentHash({ seed: set.seed, name, n }).slice(7);
  switch (s.format) {
    case "date-time": return set.clock.fixedTime;
    case "date": return set.clock.fixedTime.slice(0, 10);
    case "email": return `persona${n + 1}@example.test`;
    case "uri": return `https://example.test/${name}/${n + 1}`;
    case "uuid": return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  }
  const text = `${name}-${n + 1}`;
  return text.padEnd(Number(s.minLength ?? 0), "x").slice(0, Number(s.maxLength ?? Infinity));
}

function resolvePointer(root: unknown, ref: string): unknown {
  if (!ref.startsWith("#")) return undefined;
  return ref.slice(1).split("/").slice(1).reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key.replaceAll("~1", "/").replaceAll("~0", "~")], root);
}

// ---------- OpenAPI 3 ----------

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Calls described by an OpenAPI 3 document already parsed (JSON or YAML). Only local `$ref`s. */
export function openApiCalls(doc: Doc): KnownCall[] {
  const inline = (node: unknown, parents: string[] = []): unknown => {
    if (Array.isArray(node)) return node.map((child) => inline(child, parents));
    if (!node || typeof node !== "object") return node;
    const ref = (node as { $ref?: unknown }).$ref;
    if (typeof ref === "string") return parents.includes(ref) ? {} : inline(resolvePointer(doc, ref) ?? {}, [...parents, ref]);
    return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, inline(child, parents)]));
  };
  const jsonSchema = (content: Doc | undefined): JsonSchemaObject | undefined =>
    Object.entries(content ?? {}).find(([type]) => /[/+]json\b/.test(type))?.[1]?.schema as JsonSchemaObject | undefined;

  const prefix = withoutOrigin(String(doc.servers?.[0]?.url ?? "")).replace(/\/$/, "");
  const calls: KnownCall[] = [];
  for (const [path, operations] of Object.entries((doc.paths ?? {}) as Doc)) {
    for (const method of ["get", "post", "put", "patch", "delete"] as const) {
      if (!operations?.[method]) continue;
      const operation = inline(operations[method]) as Doc;
      const code = Object.keys(operation.responses ?? {}).filter((c) => /^2\d\d$/.test(c)).sort()[0];
      const requestShape = jsonSchema(operation.requestBody?.content);
      const responseShape = code ? jsonSchema(operation.responses[code].content) : undefined;
      calls.push({
        method: method.toUpperCase() as KnownCall["method"], urlPattern: prefix + path.replace(/\{([A-Za-z_]\w*)\}/g, ":$1"), resolved: true, evidence: [],
        ...(code ? { status: Number(code) } : {}), ...(requestShape ? { requestShape } : {}), ...(responseShape ? { responseShape } : {}),
      });
    }
  }
  return calls;
}

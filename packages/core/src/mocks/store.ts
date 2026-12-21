import { contentHash, type FixtureSet, type InterceptedRequest, type MockHandler, type MockResponse } from "../contracts/index.js";
import { pathParams } from "./match.js";

type Row = Record<string, unknown>;
type Crud = Extract<MockHandler["behavior"], { kind: "crud" }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMBERED = /^(.*?)(\d+)$/;

const failure = (status: number, error: string): MockResponse => ({ status, json: { error } });

/** Collections of one session. Never shared: every session starts from its own copy of the seed. */
export class CollectionStore {
  private rows = new Map<string, Row[]>();
  /** Ids already given or seeded, so a deleted id is never handed out again. */
  private used = new Map<string, unknown[]>();

  constructor(private readonly fixtures: FixtureSet) {
    this.reset();
  }

  reset(): void {
    this.rows = new Map(Object.entries(structuredClone(this.fixtures.collections ?? {})));
    this.used = new Map();
  }

  run(handler: MockHandler, crud: Crud, req: InterceptedRequest): MockResponse {
    const rows = this.rows.get(crud.collection);
    if (!rows) return failure(500, `unknown collection ${crud.collection}`);
    const idField = crud.idField ?? "id";
    if (crud.operation === "list") return { status: 200, json: structuredClone(rows) };

    let body: Row | undefined;
    if (crud.operation === "create" || crud.operation === "update") {
      body = jsonObject(req.body);
      if (!body) return failure(400, "expected a JSON object");
    }
    if (crud.operation === "create") {
      const id = body![idField] ?? this.nextId(crud.collection, rows, idField);
      if (rows.some((row) => String(row[idField]) === String(id))) return failure(409, "duplicate id");
      const row = { ...body, [idField]: id };
      this.usedIds(crud.collection, rows, idField).push(id);
      rows.push(row);
      return { status: 201, json: structuredClone(row) };
    }

    const id = requestedId(handler, crud, req) ?? body?.[idField];
    const index = rows.findIndex((row) => String(row[idField]) === String(id));
    const found = rows[index];
    if (id === undefined || !found) return failure(404, "not found");
    if (crud.operation === "get") return { status: 200, json: structuredClone(found) };
    if (crud.operation === "delete") {
      this.usedIds(crud.collection, rows, idField);
      rows.splice(index, 1);
      return { status: 204 };
    }
    // PUT replaces the record; PATCH and POST (AngularJS $resource.$save) change only what they send.
    const next = { ...(req.method === "PUT" ? {} : found), ...body, [idField]: found[idField] };
    rows[index] = next;
    return { status: 200, json: structuredClone(next) };
  }

  private usedIds(collection: string, rows: Row[], idField: string): unknown[] {
    let ids = this.used.get(collection);
    if (!ids) this.used.set(collection, (ids = rows.map((row) => row[idField])));
    return ids;
  }

  /** Continues the style of the seed ids (3 → 4, c-003 → c-004); otherwise derives one from the seed. */
  private nextId(collection: string, rows: Row[], idField: string): unknown {
    const ids = this.usedIds(collection, rows, idField);
    if (ids.length && ids.every((id) => Number.isSafeInteger(id))) return Math.max(...(ids as number[])) + 1;
    const hash = contentHash({ seed: this.fixtures.seed, collection, n: ids.length }).slice(7);
    if (ids.some((id) => UUID.test(String(id)))) {
      return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    }
    const parts = ids.map((id) => NUMBERED.exec(String(id)));
    const last = parts[0];
    if (last && parts.every((p) => p && p[1] === last[1] && p[2]!.length <= 12)) {
      const next = Math.max(...parts.map((p) => Number(p![2]))) + 1;
      return last[1] + String(next).padStart(last[2]!.length, "0");
    }
    return `${collection}-${hash.slice(0, 12)}`;
  }
}

/** `idParam`, `:id` or the last path parameter; then the query string (`/api/contact?id=3`). */
function requestedId(handler: MockHandler, crud: Crud, req: InterceptedRequest): string | undefined {
  const params = pathParams(handler.match.urlPattern, req.url);
  const query = new URL(req.url).searchParams;
  if (crud.idParam) return params[crud.idParam] ?? query.get(crud.idParam) ?? undefined;
  return params.id ?? Object.values(params).at(-1) ?? query.get(crud.idField ?? "id") ?? undefined;
}

function jsonObject(text: string | undefined): Row | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;
  } catch {
    return undefined;
  }
}

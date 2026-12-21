import { canonicalJson, validateContract, type Diagnostic, type FixtureSet, type MockHandler, type MockResponse } from "../contracts/index.js";
import { sealFixtureSet } from "./fixtures.js";
import { payloadCheck } from "./schema.js";

const CREDENTIAL = /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|sk_live_[A-Za-z0-9]{16,}|xox[abp]-[A-Za-z0-9-]{20,}|AIza[A-Za-z0-9_-]{35})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
/** Domains reserved for documentation and tests (RFC 2606 and RFC 6761). */
const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i;

const responsesOf = (h: MockHandler): MockResponse[] =>
  h.behavior.kind === "static" ? [h.behavior.response] : h.behavior.kind === "sequence" ? h.behavior.responses : [];

/** Static checks of a FixtureSet. `error` prevents opening a session; messages never quote fixture values. */
export function validateFixtures(fixtures: FixtureSet): Diagnostic[] {
  const invalid = validateContract("fixtureSet", fixtures);
  if (invalid.length) return invalid.map((message) => ({ level: "error", code: "fixture-schema-invalid", message }));

  const out: Diagnostic[] = [];
  const add = (level: Diagnostic["level"], code: string, message: string): void => void out.push({ level, code, message });

  const hashes = sealFixtureSet(fixtures);
  if (hashes.contractHash !== fixtures.contractHash || hashes.fixtureHash !== fixtures.fixtureHash) {
    add("error", "fixture-hash-stale", "contractHash or fixtureHash does not match the content: seal the set again (sealFixtureSet)");
  }

  const seen = new Set<string>();
  const open = new Map<string, string>();
  for (const h of fixtures.handlers) {
    if (seen.has(h.id)) add("error", "handler-duplicate-id", `${h.id}: handler id used more than once`);
    seen.add(h.id);

    const key = canonicalJson([h.match.method, h.match.urlPattern]);
    const earlier = open.get(key);
    if (earlier) add("warning", "handler-unreachable", `${h.id}: never answers, ${earlier} comes first with the same method and URL`);
    else if (!h.match.query && !h.match.bodyContains) open.set(key, h.id);

    if (responsesOf(h).some((r) => r.status < 200)) add("error", "response-status-unsupported", `${h.id}: 1xx responses cannot be simulated`);
    if (h.behavior.kind === "crud" && !Object.hasOwn(fixtures.collections ?? {}, h.behavior.collection)) {
      add("error", "collection-missing", `${h.id}: collection "${h.behavior.collection}" does not exist`);
    }
    checkContract(h, fixtures, add);
  }

  for (const [name, rows] of Object.entries(fixtures.collections ?? {})) {
    const fields = new Set(fixtures.handlers.flatMap((h) => (h.behavior.kind === "crud" && h.behavior.collection === name ? [h.behavior.idField ?? "id"] : [])));
    for (const field of fields) {
      const ids = rows.map((row) => row[field]);
      if (ids.some((id) => typeof id !== "string" && typeof id !== "number")) add("error", "record-without-id", `collection "${name}": every record needs a text or number "${field}"`);
      else if (new Set(ids.map(String)).size !== ids.length) add("error", "record-duplicate-id", `collection "${name}": repeated "${field}"`);
    }
  }

  walk({ session: fixtures.session, handlers: fixtures.handlers, collections: fixtures.collections }, "", (path, text) => {
    if (CREDENTIAL.test(text)) add("error", "possible-real-credential", `${path}: looks like a real credential; use an invented value`);
    if ([...text.matchAll(EMAIL)].some((m) => !RESERVED_DOMAIN.test(m[1]!))) {
      add("warning", "possible-personal-data", `${path}: email outside the reserved test domains (example.com, *.test)`);
    }
  });
  return out;
}

function checkContract(h: MockHandler, fixtures: FixtureSet, add: (level: Diagnostic["level"], code: string, message: string) => void): void {
  try {
    if (h.contract?.request) payloadCheck(h.contract.request);
    if (!h.contract?.response) return;
    const check = payloadCheck(h.contract.response);
    let samples = responsesOf(h).filter((r) => r.status < 300 && r.json !== undefined).map((r) => r.json);
    if (h.behavior.kind === "crud" && h.behavior.operation !== "delete") {
      const rows = fixtures.collections?.[h.behavior.collection] ?? [];
      samples = h.behavior.operation === "list" ? [rows] : rows;
    }
    for (const error of new Set(samples.flatMap(check))) add("error", "response-contract-mismatch", `${h.id}: ${error}`);
  } catch {
    add("error", "contract-schema-invalid", `${h.id}: the contract is not a usable JSON Schema`);
  }
}

function walk(value: unknown, path: string, visit: (path: string, text: string) => void): void {
  if (typeof value === "string") visit(path, value);
  else if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) walk(child, `${path}/${key}`, visit);
}

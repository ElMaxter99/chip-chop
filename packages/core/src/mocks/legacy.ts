import { readFileSync } from "node:fs";
import { extname } from "node:path";
import type { Catalog } from "../catalog.js";
import { fixturePath } from "../compatibility.js";
import { CONTRACTS_VERSION, type Diagnostic, type FixtureSession, type FixtureSet, type MockHandler, type MockResponse } from "../contracts/index.js";
import type { Mock, MockEntry } from "../types.js";
import { sealFixtureSet } from "./fixtures.js";

/** Skeleton that `scan.ts` writes with empty answers. It is the last resort, never before a real mock. */
const SKELETON = "scan/endpoints";
const MAX_DELAY_MS = 30_000;
const TEXT_TYPES: Record<string, string> = {
  ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml",
  ".xml": "application/xml", ".csv": "text/csv; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
};

export interface LegacyConversion {
  fixtures: FixtureSet;
  diagnostics: Diagnostic[];
}

/**
 * Converts the manual mocks of a legacy catalog into a FixtureSet. Reads only: the legacy files stay as they are.
 * `mocks` lists the mock ids by priority, as flows and states do (first wins); the login mock goes after them.
 * Without it, all the mocks take part in catalog order.
 */
export function fixturesFromLegacy(
  catalog: Pick<Catalog, "config" | "mocks">,
  options: { assetsDir: string; scenario?: { id: string; title: string }; mocks?: string[] },
): LegacyConversion {
  const { config } = catalog;
  const diagnostics: Diagnostic[] = [];
  const byId = new Map(catalog.mocks.map((m) => [m.id, m]));
  const login = config.auth?.mode === "mocked" ? config.auth.mock : undefined;
  const wanted = options.mocks ?? catalog.mocks.map((m) => m.id).filter((id) => id !== login);
  const order = new Set([...wanted.filter((id) => id !== SKELETON), ...(login ? [login] : []), ...(byId.has(SKELETON) ? [SKELETON] : [])]);

  const handlers: MockHandler[] = [];
  for (const id of order) {
    const mock = byId.get(id);
    if (!mock) diagnostics.push({ level: "warning", code: "legacy-mock-missing", message: `mock "${id}" does not exist` });
    else handlers.push(...convertMock(mock, options.assetsDir, diagnostics));
  }

  const d = config.determinism;
  const scenario = options.scenario ?? { id: "legacy", title: "Mocks manuales" };
  const fixtures = sealFixtureSet({
    schemaVersion: CONTRACTS_VERSION,
    id: scenario.id,
    scenario,
    seed: d.randomSeed,
    clock: { fixedTime: d.fixedTime, timezone: d.timezone },
    locale: d.locale,
    session: legacySession(config.auth?.storage),
    handlers,
    resetPolicy: "per-flow", // the legacy capture opens a new session for each flow
    synthetic: true,
    origin: "manual",
    evidence: [],
  });
  return { fixtures, diagnostics };
}

/** One scenario per legacy flow, with the mocks that flow declares: two flows may answer the same URL differently. */
export function fixturesFromLegacyFlows(catalog: Pick<Catalog, "config" | "mocks" | "flows">, assetsDir: string): (LegacyConversion & { flowId: string })[] {
  return catalog.flows.map((flow) => ({
    flowId: flow.id,
    ...fixturesFromLegacy(catalog, { assetsDir, mocks: flow.mocks ?? [], scenario: { id: `flow-${flow.id}`, title: flow.title } }),
  }));
}

function legacySession(storage: NonNullable<NonNullable<Catalog["config"]["auth"]>["storage"]> | undefined): FixtureSession {
  return storage ? { kind: "fictitious-user", user: {}, storage } : { kind: "anonymous" };
}

const constraints = (e: MockEntry): number => Object.keys(e.match.query ?? {}).length + (e.match.bodyContains ? 1 : 0);

function convertMock(mock: Mock, assetsDir: string, diagnostics: Diagnostic[]): MockHandler[] {
  const out: MockHandler[] = [];
  // In a legacy mock the entry with more constraints wins; in a FixtureSet the first one does.
  const entries = mock.requests.map((entry, index) => ({ entry, index })).sort((a, b) => constraints(b.entry) - constraints(a.entry));
  for (const { entry, index } of entries) {
    const id = `${mock.id.replaceAll("/", ".")}.${index}`;
    const r = entry.response;
    if (mock.id === SKELETON && r.status === 200 && r.text === undefined && !r.file && JSON.stringify(r.json) === "{}") {
      diagnostics.push({ level: "info", code: "legacy-skeleton-skipped", message: `${id}: generated without an answer, it counts as a missing fixture` });
      continue;
    }
    const response = convertResponse(id, r, assetsDir, diagnostics);
    if (!response) continue;
    const { method, url, query, bodyContains } = entry.match;
    out.push({
      id,
      match: { method, urlPattern: url, ...(query ? { query } : {}), ...(bodyContains ? { bodyContains } : {}) },
      behavior: { kind: "static", response },
      ...(entry.responseSchema ? { contract: { response: entry.responseSchema } } : {}),
      version: 1,
      origin: "manual",
      evidence: [],
    });
  }
  return out;
}

function convertResponse(id: string, r: MockEntry["response"], assetsDir: string, diagnostics: Diagnostic[]): MockResponse | undefined {
  const out: MockResponse = { status: r.status, ...(r.headers ? { headers: { ...r.headers } } : {}) };
  if (r.delayMs) {
    out.delayMs = Math.min(r.delayMs, MAX_DELAY_MS);
    if (r.delayMs > MAX_DELAY_MS) diagnostics.push({ level: "warning", code: "legacy-delay-clamped", message: `${id}: delay limited to ${MAX_DELAY_MS} ms` });
  }
  if (r.json !== undefined) return { ...out, json: r.json };
  if (r.text !== undefined) return { ...out, text: r.text };
  if (!r.file) return out;
  const type = TEXT_TYPES[extname(r.file).toLowerCase()];
  if (!type) {
    diagnostics.push({ level: "warning", code: "legacy-binary-body-unsupported", message: `${id}: contracts v1 have no binary bodies (${r.file}); it counts as a missing fixture` });
    return undefined;
  }
  try {
    const text = readFileSync(fixturePath(assetsDir, r.file), "utf8");
    const hasType = Object.keys(out.headers ?? {}).some((name) => name.toLowerCase() === "content-type");
    return { ...out, text, ...(hasType ? {} : { headers: { ...out.headers, "content-type": type } }) };
  } catch {
    diagnostics.push({ level: "warning", code: "legacy-file-unreadable", message: `${id}: cannot read ${r.file} inside .chipchop/assets` });
    return undefined;
  }
}

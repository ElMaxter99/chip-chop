import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  assertContract, fixtureHashes, storageLayout, type FixtureSet, type HandlerId, type MockHandler, type MockResponse,
} from "../contracts/index.js";
import { ensureDir, listFiles, readStructured } from "../fsutil.js";

type Unsealed = Omit<FixtureSet, "contractHash" | "fixtureHash">;

/** Recomputes both hashes. Every change to a set goes through here. */
export function sealFixtureSet(set: Unsealed & Partial<Pick<FixtureSet, "contractHash" | "fixtureHash">>): FixtureSet {
  const { contractHash: _c, fixtureHash: _f, ...body } = set;
  return { ...body, ...fixtureHashes(body) };
}

const SUFFIX = ".fixtures.json";

/** Sets in `.chipchop/fixtures/`. Hashes are recomputed: a person edits the data, not the hashes. */
export function loadFixtureSets(projectDir: string): FixtureSet[] {
  return listFiles(storageLayout(projectDir).committed.fixtures).filter((f) => f.endsWith(SUFFIX)).map((file) => {
    const raw = readStructured<FixtureSet>(file);
    // Hashing needs the handlers; anything more broken than that is reported by the schema.
    const set = assertContract("fixtureSet", Array.isArray(raw?.handlers) ? sealFixtureSet(raw) : raw);
    if (basename(file) !== set.scenario.id + SUFFIX) throw new Error(`${file}: the file name must be ${set.scenario.id}${SUFFIX}`);
    return set;
  });
}

/** Writes a new set. Never replaces an existing file: it may hold manual work. */
export function writeFixtureSet(projectDir: string, set: FixtureSet): string {
  assertContract("fixtureSet", set);
  const dir = storageLayout(projectDir).committed.fixtures;
  ensureDir(dir);
  const file = join(dir, set.scenario.id + SUFFIX);
  writeFileSync(file, `${JSON.stringify(set, null, 2)}\n`, { flag: "wx" });
  return file;
}

/** Adds a handler with priority over the rest, or replaces the one with the same id (raising its version). */
export function withHandler(set: FixtureSet, handler: MockHandler): FixtureSet {
  const current = set.handlers.find((h) => h.id === handler.id);
  const handlers = current
    ? set.handlers.map((h) => (h === current ? { ...handler, version: current.version + 1 } : h))
    : [handler, ...set.handlers];
  return sealFixtureSet({ ...set, handlers });
}

function variant(base: FixtureSet, id: string, title: string, change: Partial<FixtureSet>): FixtureSet {
  return sealFixtureSet({ ...base, ...change, id: `${base.id}-${id}`, scenario: { id: `${base.scenario.id}-${id}`, title } });
}

function replaceBehavior(base: FixtureSet, handlerId: HandlerId, change: (h: MockHandler) => MockResponse): MockHandler[] {
  if (!base.handlers.some((h) => h.id === handlerId)) throw new Error(`unknown handler ${handlerId}`);
  return base.handlers.map((h) => (h.id === handlerId ? { ...h, version: h.version + 1, behavior: { kind: "static", response: change(h) } } : h));
}

/** Same backend with every collection empty. */
export function emptyScenario(base: FixtureSet): FixtureSet {
  return variant(base, "empty", `${base.scenario.title} (sin datos)`, { collections: Object.fromEntries(Object.keys(base.collections ?? {}).map((name) => [name, []])) });
}

/** Same backend with one endpoint failing. */
export function errorScenario(base: FixtureSet, handlerId: HandlerId, status = 500): FixtureSet {
  return variant(base, `error-${status}-${handlerId}`, `${base.scenario.title} (error ${status})`, {
    handlers: replaceBehavior(base, handlerId, () => ({ status, json: { error: "simulated error" } })),
  });
}

/** Same backend with a slow static or `list` endpoint, to see the loading state. A slow list shows the seed data. */
export function loadingScenario(base: FixtureSet, handlerId: HandlerId, delayMs = 5000): FixtureSet {
  return variant(base, `loading-${handlerId}`, `${base.scenario.title} (cargando)`, {
    handlers: replaceBehavior(base, handlerId, ({ behavior: b }) => {
      if (b.kind === "static") return { ...b.response, delayMs };
      if (b.kind === "crud" && b.operation === "list") return { status: 200, json: base.collections?.[b.collection] ?? [], delayMs };
      throw new Error(`${handlerId}: only static and list handlers can be delayed`);
    }),
  });
}

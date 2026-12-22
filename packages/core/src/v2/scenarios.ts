import { join } from "node:path";
import { assertContract, storageLayout, validateRef } from "../contracts/index.js";
import type { FixtureSet, MockHandler, Unknown } from "../contracts/index.js";
import { loadFixtureSets, sealFixtureSet, withHandler } from "../mocks/index.js";
import { ensureDir } from "../fsutil.js";
import { replaceFile } from "../snapshots/fs.js";
import { V2Error } from "./failure.js";

export const HANDLER_SCHEMA = "urn:chip-chop:contract:v1:fixture-set#/$defs/handler";

/** What a person has typed or accepted, checked before it can answer anything. */
export function checkHandler(value: unknown): MockHandler {
  const errors = validateRef(HANDLER_SCHEMA, value);
  if (errors.length) throw new V2Error({ code: "invalid-answer", message: "La respuesta simulada no es válida.", hint: errors.slice(0, 5).join("\n") });
  return value as MockHandler;
}

/**
 * Adds an approved handler to the scenario and saves it in `.chipchop/fixtures/`. The file is read again
 * just before, so what a person edited there meanwhile is kept.
 */
export async function saveHandler(projectDir: string, current: FixtureSet, handler: MockHandler): Promise<{ fixtures: FixtureSet; file: string }> {
  const { fixtures: dir } = storageLayout(projectDir).committed;
  const id = current.scenario.id;
  const saved = loadFixtureSets(projectDir).find((set) => set.scenario.id === id);
  const next = assertContract("fixtureSet", withHandler(saved ?? current, handler));
  const file = join(dir, `${id}.fixtures.json`);
  ensureDir(dir);
  await replaceFile(file, `${JSON.stringify(next, null, 2)}\n`);
  // Handlers deduced from the code of this revision are not in the file, but this session still needs them.
  const known = new Set(next.handlers.map((h) => h.id));
  const deduced = current.handlers.filter((h) => !known.has(h.id));
  const fixtures = deduced.length ? sealFixtureSet({ ...next, handlers: [...next.handlers, ...deduced], collections: { ...current.collections, ...next.collections } }) : next;
  return { fixtures, file };
}

/** Starting point for writing the answer by hand. The endpoint comes from the question, never the data. */
export function handlerDraft(unknown: Unknown): MockHandler {
  const [, method = "GET", urlPattern = "/api/recurso"] = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\S+)/.exec(unknown.summary) ?? [];
  const id = `${method}-${urlPattern}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return { id, match: { method: method as MockHandler["match"]["method"], urlPattern }, behavior: { kind: "static", response: { status: 200, json: {} } }, version: 1, origin: "manual", evidence: [] };
}

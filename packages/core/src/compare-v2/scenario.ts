import { canonicalJson } from "../contracts/index.js";
import type { FixtureSet, MockHandler, NonComparableCode, RevisionSnapshot } from "../contracts/index.js";
import { matchUrl } from "../urlMatch.js";

export interface FixturePair {
  base: FixtureSet;
  head: FixtureSet;
}

/** Whether both snapshots saw the same simulated backend. */
export type ScenarioCheck =
  | { kind: "same" }
  /** Different, and nobody can tell which states it touches. */
  | { kind: "different"; code: NonComparableCode; detail: string }
  /**
   * Same user, clock and seed; only some handlers differ. `touches`: a handler for these requests
   * changed. `answersDiffer`: both backends answer them, differently, so the data alone can make a
   * state appear or vanish. An endpoint that only one side has cannot: calling it would be blocked.
   */
  | { kind: "adapted"; code: NonComparableCode; detail: string; touches: (requests: string[]) => boolean; answersDiffer: (requests: string[]) => boolean };

/** What every screen may depend on, whatever it requests. */
const sharedContext = ({ seed, clock, locale, session, resetPolicy }: FixtureSet): string =>
  canonicalJson({ seed, clock, locale, session, resetPolicy });

/** Everything that decides a handler's answer, including the data and writes of its collection. */
function answerKey(handler: MockHandler, set: FixtureSet): string {
  const { match, behavior, contract } = handler;
  if (behavior.kind !== "crud") return canonicalJson({ match, behavior, contract });
  const siblings = set.handlers.filter((h) => h.behavior.kind === "crud" && h.behavior.collection === behavior.collection);
  return canonicalJson({
    match, behavior, contract,
    data: set.collections?.[behavior.collection] ?? [],
    siblings: siblings.map((h) => canonicalJson({ match: h.match, behavior: h.behavior })).sort(),
  });
}

function changedHandlers({ base, head }: FixturePair): MockHandler[] {
  const keys = (set: FixtureSet) => new Map(set.handlers.map((h) => [answerKey(h, set), h]));
  const [b, h] = [keys(base), keys(head)];
  return [...[...b].filter(([key]) => !h.has(key)), ...[...h].filter(([key]) => !b.has(key))].map(([, handler]) => handler);
}

function sameOrder({ base, head }: FixturePair): boolean {
  const keys = (set: FixtureSet) => set.handlers.map((h) => answerKey(h, set));
  const [b, h] = [keys(base), keys(head)];
  return canonicalJson(b.filter((k) => h.includes(k))) === canonicalJson(h.filter((k) => b.includes(k)));
}

/** Whether some handler matches a `"GET /api/contacts"` line. */
function answers(handlers: MockHandler[], request: string): boolean {
  const space = request.indexOf(" ");
  const [method, url] = [request.slice(0, space), request.slice(space + 1)];
  return handlers.some(({ match }) => (match.method === "ANY" || match.method === method) && matchUrl(match.urlPattern, url));
}

export function checkScenario(base: RevisionSnapshot, head: RevisionSnapshot, fixtures?: FixturePair): ScenarioCheck {
  const [b, h] = [base.scenario, head.scenario];
  if (b.id !== h.id) return { kind: "different", code: "scenario-not-equivalent", detail: `Escenarios distintos: ${b.id} y ${h.id}.` };
  if (b.contractHash === h.contractHash && b.fixtureHash === h.fixtureHash) return { kind: "same" };
  const contract = b.contractHash !== h.contractHash;
  const code: NonComparableCode = contract ? "contract-changed" : "scenario-not-equivalent";
  const what = contract ? "Cambiaron los servicios que usa la aplicación" : "Cambiaron los datos simulados";
  if (!fixtures) return { kind: "different", code, detail: `${what} y no se sabe a qué pantallas afecta.` };
  if (fixtures.base.fixtureHash !== b.fixtureHash || fixtures.head.fixtureHash !== h.fixtureHash) {
    throw new Error("fixtures do not belong to the compared snapshots");
  }
  if (sharedContext(fixtures.base) !== sharedContext(fixtures.head)) {
    return { kind: "different", code: "scenario-not-equivalent", detail: "Cambiaron la sesión, el reloj, el idioma o la semilla del escenario." };
  }
  if (!sameOrder(fixtures)) return { kind: "different", code, detail: `${what}: el orden de las respuestas simuladas es distinto.` };
  const changed = changedHandlers(fixtures);
  return {
    kind: "adapted", code, detail: `${what}: pantallas que los usan.`,
    touches: (requests) => requests.some((r) => answers(changed, r)),
    answersDiffer: (requests) => requests.some((r) => answers(changed, r) && answers(fixtures.base.handlers, r) && answers(fixtures.head.handlers, r)),
  };
}

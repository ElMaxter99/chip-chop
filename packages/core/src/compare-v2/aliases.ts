import YAML from "yaml";
import { routeId, stateId, storageLayout } from "../contracts/index.js";
import type { ObservedState, RevisionSnapshot, RouteId, StateId } from "../contracts/index.js";
import { readIfExists } from "../snapshots/fs.js";

/**
 * `.chipchop/aliases.yaml`, written by a person and committed:
 *
 *   version: 1
 *   routes:                 # base pattern: head pattern
 *     /contacts: /people
 *   states:                 # base state id: head state id
 *     st_0123456789abcdef: st_fedcba9876543210
 */
export interface AliasFile {
  routes: Record<string, string>;
  states: Record<StateId, StateId>;
}

function stringMap(value: unknown, field: string, pattern: RegExp): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`aliases.yaml: "${field}" must be a map`);
  const entries = Object.entries(value);
  for (const [from, to] of entries) {
    if (typeof to !== "string" || !pattern.test(from) || !pattern.test(to)) throw new Error(`aliases.yaml: invalid entry in "${field}": ${from}`);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

export function parseAliases(text: string): AliasFile {
  const data = YAML.parse(text) as unknown;
  if (data === null || data === undefined) return { routes: {}, states: {} };
  if (typeof data !== "object" || Array.isArray(data)) throw new Error("aliases.yaml must be a map");
  const { version, routes, states, ...rest } = data as Record<string, unknown>;
  if (version !== 1) throw new Error('aliases.yaml: "version: 1" is required');
  const unknown = Object.keys(rest);
  if (unknown.length) throw new Error(`aliases.yaml: unknown field "${unknown[0]}"`);
  return { routes: stringMap(routes, "routes", /^(\/|#)/), states: stringMap(states, "states", /^st_[0-9a-f]{16}$/) };
}

export async function loadAliases(projectDir: string): Promise<AliasFile> {
  return parseAliases((await readIfExists(storageLayout(projectDir).committed.aliases))?.toString("utf8") ?? "");
}

/** The id `state` has in the other snapshot once its route or its parent is renamed. */
function renamedId(state: ObservedState, route: RouteId | undefined, parentId: StateId | undefined): StateId {
  return stateId({
    kind: state.kind, variant: state.variant,
    ...(route ? { routeId: route } : {}), ...(parentId ? { parentId } : {}),
  });
}

/**
 * State aliases for this pair of snapshots. A renamed route or parent changes the id of
 * everything under it, so those follow. Only ids that exist in head are proposed.
 */
export function expandAliases(aliases: AliasFile, base: RevisionSnapshot, head: RevisionSnapshot): Record<StateId, StateId> {
  const routes = new Map(Object.entries(aliases.routes).map(([from, to]) => [routeId(from), routeId(to)]));
  const headIds = new Set(head.states.map((s) => s.id));
  const baseById = new Map(base.states.map((s) => [s.id, s]));
  const out: Record<StateId, StateId> = { ...aliases.states };
  const target = (id: StateId, seen: Set<StateId>): StateId => {
    const state = baseById.get(id);
    if (out[id] || !state || seen.has(id)) return out[id] ?? id;
    seen.add(id);
    const route = state.routeId && (routes.get(state.routeId) ?? state.routeId);
    const parent = state.parentId && target(state.parentId, seen);
    if (route === state.routeId && parent === state.parentId) return id;
    const next = renamedId(state, route, parent);
    if (headIds.has(next) && !headIds.has(id)) out[id] = next;
    return next;
  };
  for (const state of base.states) target(state.id, new Set());
  return out;
}

import { locatorKey, transitionId } from "../contracts/index.js";
import type { AppInventory, ObservedState, ObservedTransition, RevisionSnapshot, StateId } from "../contracts/index.js";

export interface Side {
  snapshot: RevisionSnapshot;
  states: Map<StateId, ObservedState>;
  transitions: Map<string, ObservedTransition>;
  inventory?: AppInventory;
  /** Id of the same state in the other snapshot (same id or confirmed alias). */
  twin: Map<StateId, StateId>;
  /** States whose simulated data differs between snapshots, or that do not say what they request. */
  otherData: Set<StateId>;
}

export const makeSide = (snapshot: RevisionSnapshot, inventory?: AppInventory): Side => ({
  snapshot,
  states: new Map(snapshot.states.map((s) => [s.id, s])),
  transitions: new Map(snapshot.transitions.map((t) => [t.id, t])),
  twin: new Map(),
  otherData: new Set(),
  ...(inventory ? { inventory } : {}),
});

/** Really replayed, with an outcome. Static predictions, failures and blocks prove nothing. */
export const wasObserved = (t: ObservedTransition): boolean =>
  t.origin !== "static" && t.outcome.kind !== "failed" && t.outcome.kind !== "blocked";

/** Id the same action has in the other snapshot, where its origin state may be renamed. */
export const twinTransitionId = (t: ObservedTransition, side: Side): string => transitionId(side.twin.get(t.from) ?? t.from, t.action);

/**
 * Why the absence of `state` in `other` proves nothing, or undefined when `other` looked where
 * it should be and it was not there. A timeout, a login or a missing mock is never a removal.
 */
export function absenceDoubt(state: ObservedState, from: Side, other: Side, sameScenario: boolean, seen = new Set<StateId>()): string | undefined {
  if (seen.has(state.id)) return "jerarquía de estados circular";
  seen.add(state.id);
  const scope = scopeOf(state, from, other);
  if (scope === "parent-gone") {
    const parent = from.states.get(state.parentId!)!;
    if (parent.status !== "verified") return "su estado padre no se verificó";
    return absenceDoubt(parent, from, other, sameScenario, seen);
  }
  if (scope === "route-gone") return routeDoubt(state, other, sameScenario && !from.otherData.has(state.id));
  if (scope === "unknown") return "no consta su ruta ni su estado padre";

  if (scope.some((s) => s.status === "blocked")) return "hay estados bloqueados en la misma ruta";
  if (!scope.some((s) => s.status === "verified")) return "ni su ruta ni su estado padre se verificaron";
  if (!sameScenario) return "los escenarios no son equivalentes";

  // A child state only shows up by acting; a page variant, just by visiting its route.
  const openers = [...from.transitions.values()].filter((t) => t.to === state.id && wasObserved(t));
  // The screen may be missing because its data, or the data of what leads to it, is not the same.
  const sources = [state.id, ...(state.parentId ? [state.parentId] : []), ...openers.map((t) => t.from)];
  if (sources.some((id) => from.otherData.has(id))) return "cambiaron los datos simulados de los que depende";
  if (!openers.length && state.parentId) return "no consta qué acción lo abre";
  if (!openers.length && other.snapshot.status !== "complete") return "la exploración no terminó";
  for (const t of openers) {
    const replay = other.transitions.get(twinTransitionId(t, from));
    if (replay ? wasObserved(replay) : actionWithdrawn(t, from, other)) continue;
    const origin = from.states.get(t.from);
    const originGone = !replay && origin && !from.twin.has(t.from) && !absenceDoubt(origin, from, other, sameScenario, seen);
    if (!originGone) return "la acción que lo abre falló, quedó bloqueada o no se ejecutó";
  }
  return undefined;
}

/**
 * The code of `other` no longer has the action. A finished exploration is not enough to say so:
 * it may have stopped short of trying it. An action with the same locator counts as the same one.
 */
export function actionWithdrawn(t: ObservedTransition, from: Side, other: Side): boolean {
  if (!from.inventory || !other.inventory) return false;
  const locator = locatorKey(t.action.locator);
  const has = (side: Side): boolean => side.inventory!.actions.some((a) =>
    a.id === t.action.inventoryActionId || (locator !== "" && locatorKey(a.locator) === locator));
  return has(from) && !has(other);
}

/** States of `other` that show whether it looked in the right place. */
function scopeOf(state: ObservedState, from: Side, other: Side): ObservedState[] | "parent-gone" | "route-gone" | "unknown" {
  if (state.parentId) {
    const parent = other.states.get(from.twin.get(state.parentId) ?? state.parentId);
    if (parent) return [parent, ...[...other.states.values()].filter((s) => s.parentId === parent.id)];
    return from.states.has(state.parentId) ? "parent-gone" : "unknown";
  }
  if (!state.routeId) return "unknown";
  const routes = new Set([state.routeId]);
  for (const s of from.states.values()) {
    const twin = s.routeId === state.routeId ? other.states.get(from.twin.get(s.id) ?? "") : undefined;
    if (twin?.routeId) routes.add(twin.routeId);
  }
  const found = [...other.states.values()].filter((s) => s.routeId && routes.has(s.routeId));
  return found.length ? found : "route-gone";
}

function routeDoubt(state: ObservedState, other: Side, sameScenario: boolean): string | undefined {
  const { snapshot, inventory } = other;
  if (inventory?.routes.some((r) => r.id === state.routeId)) return "la ruta sigue en el código pero no se visitó";
  if (snapshot.status !== "complete") return "la exploración no terminó";
  const { total, verified, blocked } = snapshot.coverage.routes;
  if (blocked) return "hay rutas bloqueadas";
  // Without the inventory, only full route coverage shows that the route is not declared.
  if (!inventory && (verified !== total || !sameScenario)) return "no se puede comprobar si la ruta sigue en el código";
  return undefined;
}

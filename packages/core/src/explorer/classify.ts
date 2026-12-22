import { contentHash, stateId } from "../contracts/index.js";
import type { ObservedStateKind, StateId } from "../contracts/index.js";
import { endpointPattern } from "../mocks/missing.js";
import type { Mark, Seen } from "./page.js";
import type { RouteMatch } from "./routes.js";

/** What makes a state be that state. Everything comes from the route and the code of the app, never from visible text. */
export interface StateParts {
  kind: ObservedStateKind;
  variant: string;
  routeId?: string;
  parentId?: StateId;
}

/** How a route looks when someone has just arrived: what is there from the start is not a state of its own. */
export interface Baseline {
  tabs: string[];
  alerts: string[];
  /** Panels and notices that do not cover the page (menus, cookie banners). */
  overlays: string[];
}

/** Lives as long as the browser context that replays a path. */
export interface SceneMemory {
  place?: string;
  /** Plain page under the dialogs and tabs. */
  base?: StateParts & { id: StateId };
  /** Alerts explained by a failed answer, while they stay on screen. */
  failures: Map<string, string>;
  baseEmpties: string[];
}

export interface Classified {
  parts: StateParts;
  id: StateId;
  /** The page under a dialog or tab. It may never have been seen on its own. */
  base: StateParts & { id: StateId };
}

/** Variants only admit `[a-z0-9:._-]`: a binding such as `!vm.ok` is reduced, and a hash keeps apart what the reduction would merge. */
export function slug(text: string): string {
  const clean = text.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 60);
  const lossless = clean === text.toLowerCase();
  return lossless ? clean : `${clean || "x"}-${contentHash(text).slice(7, 13)}`;
}

const placeOf = (match: RouteMatch | undefined, path: string): string => match?.route.id ?? `url:${endpointPattern(path)}`;

export function classify(
  seen: Seen,
  at: { path: string; match: RouteMatch | undefined },
  step: { failedStatus?: number; blocked: boolean; opener?: string },
  memory: SceneMemory,
  baselines: Map<string, Baseline>,
): Classified {
  const place = placeOf(at.match, at.path);
  const arrived = memory.place !== place;
  const overlayKey = seen.overlay ? seen.overlay.key ?? step.opener ?? "dialog" : undefined;
  if (arrived) {
    memory.place = place;
    memory.failures.clear();
    delete memory.base;
    if (!baselines.has(place)) {
      baselines.set(place, {
        tabs: seen.tabs,
        alerts: step.failedStatus || step.blocked ? [] : seen.alerts.map((a) => a.key),
        overlays: seen.overlay && !seen.overlay.blocking ? [overlayKey!] : [],
      });
    }
  }
  const baseline = baselines.get(place)!;
  const overlay = seen.overlay && !(!seen.overlay.blocking && baseline.overlays.includes(overlayKey!)) ? seen.overlay : undefined;

  const shown = new Set(seen.alerts.map((a) => a.key));
  for (const key of memory.failures.keys()) if (!shown.has(key)) memory.failures.delete(key);
  // A box that was there from the start only means a problem when an answer failed.
  const errors = step.blocked ? [] : seen.alerts.filter((a) => !a.success && (step.failedStatus || memory.failures.has(a.key) || !baseline.alerts.includes(a.key)));
  if (step.failedStatus) for (const a of errors) if (!memory.failures.has(a.key)) memory.failures.set(a.key, String(step.failedStatus));
  const errorOf = (list: Mark[]): string | undefined => list[0] && slug(memory.failures.get(list[0].key) ?? list[0].key);
  const empties = step.blocked ? [] : seen.empties;

  const route = at.match ? { routeId: at.match.route.id } : {};
  const plainVariant = at.match ? "default" : slug(place);
  const tabs = seen.tabs.filter((t) => !baseline.tabs.includes(t));
  const outside = (list: Mark[]): Mark[] => (overlay ? list.filter((m) => !m.inside) : list);

  const plain = (): StateParts => {
    const error = errorOf(outside(errors));
    if (error) return { ...route, kind: "error", variant: suffix(`error:${error}`) };
    if (outside(empties).length) return { ...route, kind: "empty", variant: suffix("empty") };
    return { ...route, kind: "page", variant: plainVariant };
  };
  // Without a route the address is the only thing that tells two pages apart.
  const suffix = (variant: string): string => (at.match ? variant : `${variant}:${plainVariant}`);

  if (!overlay && !tabs.length) {
    const parts = plain();
    const id = stateId(parts);
    memory.base = { ...parts, id };
    memory.baseEmpties = empties.map((e) => e.key);
    return { parts, id, base: memory.base };
  }
  if (!memory.base) {
    const parts = tabs.length ? { ...route, kind: "page" as const, variant: plainVariant } : plain();
    memory.base = { ...parts, id: stateId(parts) };
    memory.baseEmpties = empties.map((e) => e.key);
  }
  const { base } = memory;
  const within = (list: Mark[]): Mark[] => (overlay ? list.filter((m) => m.inside) : list);
  const error = errorOf(within(errors));
  const fresh = within(empties).filter((e) => !memory.baseEmpties.includes(e.key));
  const extra = error ? `:error:${error}` : fresh.length ? ":empty" : "";
  const parts: StateParts = {
    ...route, parentId: base.id,
    ...(overlay ? { kind: overlay.kind, variant: `${overlay.kind}:${slug(overlayKey!)}${extra}` } : { kind: "tab" as const, variant: `tab:${tabs.map(slug).join(".")}${extra}` }),
  };
  return { parts, id: stateId(parts), base };
}

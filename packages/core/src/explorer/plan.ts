import { locatorKey, normalizeRoutePattern } from "../contracts/index.js";
import type { ActionId, AppInventory, CanonicalAction, ExplorationLimits, InventoryAction, InventoryRoute, LocatorHint } from "../contracts/index.js";
import type { ElementSeen, FieldSeen, InventoryHint } from "./page.js";
import { matchRoute, routePathOf } from "./routes.js";

/** Something to try from a state: the fields to fill first, if any, and the action itself. */
export interface Plan {
  fills: CanonicalAction[];
  action: CanonicalAction;
  /** Same element whatever data it shows: one is tried per state. */
  group: string;
  /** Part of the frame of the app, the same in every page: tried once in the whole run. */
  shell: boolean;
  tab: boolean;
  /** Sends a form, which has to accept the values first. */
  submit: boolean;
}

export interface Policy {
  limits: ExplorationLimits;
  actions: Map<ActionId, InventoryAction>;
  routes: InventoryRoute[];
  baseUrl: string;
  prefix: string;
  /** Date of the scenario, `2026-01-15`. */
  today: string;
}

export type Refusal = { group: string; name: string; reason: "destructive" | "excluded" | "ambiguous-locator" | "disabled" | "file-required"; actionId?: ActionId };

/** Only for elements that the inventory does not know: for the rest, `InventoryAction.destructive` decides. */
const DESTRUCTIVE_WORDS = /(?:^|[^a-z])(?:delete|remove|destroy|erase|purge|drop|eliminar|borrar|quitar|suprimir|vaciar|esborrar|supprimer|excluir|apagar|löschen|elimina)(?:$|[^a-z])/i;

export function isDestructive(element: Pick<ElementSeen, "name" | "testId" | "selector" | "codeSelector">): boolean {
  const code = element.codeSelector ? element.selector : "";
  return [element.name, element.testId ?? "", code].some((t) => DESTRUCTIVE_WORDS.test(t.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ")));
}

export const mayRun = (action: InventoryAction, limits: ExplorationLimits): boolean =>
  !action.destructive || (limits.destructiveActions === "allowlist" && (limits.allowlist ?? []).includes(action.id));

/** `exclude` mixes route patterns, which start with `/`, and selectors. */
export const excludedSelectors = (limits: ExplorationLimits): string[] => (limits.exclude ?? []).filter((e) => !e.startsWith("/"));
export function isExcludedRoute(route: InventoryRoute, limits: ExplorationLimits): boolean {
  return (limits.exclude ?? []).filter((e) => e.startsWith("/")).some((e) => {
    const pattern = normalizeRoutePattern(e);
    if (pattern.endsWith("/**")) return route.path === pattern.slice(0, -3) || route.path.startsWith(pattern.slice(0, -2));
    return route.path === pattern;
  });
}

export function inventoryHints(inventory: AppInventory): InventoryHint[] {
  const byName = new Map<string, InventoryAction[]>();
  const hints = inventory.actions.flatMap((a): InventoryHint[] => {
    const { selector, testId, role, name } = a.locator ?? {};
    const submit = a.event === "submit";
    if (selector || testId) return [{ id: a.id, submit, ...(selector ? { selector } : {}), ...(testId ? { testId } : {}) }];
    if (role && name) byName.set(`${submit} ${role} ${name}`, [...(byName.get(`${submit} ${role} ${name}`) ?? []), a]);
    return [];
  });
  for (const same of byName.values()) {
    // Two "Save" buttons cannot be told apart. If one of them changes data, both are treated with that care.
    const action = same.length === 1 ? same[0]! : same.find((a) => a.destructive);
    if (action) hints.push({ id: action.id, submit: action.event === "submit", role: action.locator!.role!, name: action.locator!.name! });
  }
  return hints;
}

export function makePlans(elements: ElementSeen[], policy: Policy, here: string): { plans: Plan[]; refused: Refusal[] } {
  const plans = new Map<string, Plan>();
  const refused = new Map<string, Refusal>();
  const locators = new Map<string, string>();
  for (const element of elements) {
    const known = element.inventoryId ? policy.actions.get(element.inventoryId) : undefined;
    const path = element.href ? routePathOf(element.href, policy.baseUrl, policy.prefix) : undefined;
    // A link to another origin or to a file is not part of the app.
    if (element.href && path === undefined) continue;
    const target = path === undefined ? undefined : matchRoute(policy.routes, path)?.route;
    if (element.selected || path === here) continue;

    const place = path === undefined ? "" : target?.id ?? path;
    const codeKey = known?.id ?? (element.codeSelector ? element.selector : undefined);
    const own = locatorFor(element, known, target);
    // The rows of a list lead to the same page with other data, and here nothing in the code tells them apart.
    const row = !codeKey && target?.path.includes(":") ? "row" : undefined;
    const group = `${element.kind}|${codeKey ?? row ?? locatorKey(own)}|${place}`;
    if (plans.has(group) || refused.has(group)) continue;
    const refuse = (reason: Refusal["reason"]): void => void refused.set(group, { group, reason, name: element.testId ?? (locatorKey(own) || element.tag), ...(known ? { actionId: known.id } : {}) });

    const targets = [...(target ? [target.id] : []), ...(known?.candidateTargets ?? []).flatMap((t) => (t.kind === "route" ? [t.routeId] : []))];
    if (element.excluded || policy.routes.some((r) => targets.includes(r.id) && isExcludedRoute(r, policy.limits))) { refuse("excluded"); continue; }
    if (known ? !mayRun(known, policy.limits) : isDestructive(element)) { refuse("destructive"); continue; }
    if (element.disabled) { refuse("disabled"); continue; }

    let locator = own;
    if (locators.has(locatorKey(locator)) && element.selector) locator = { selector: element.selector };
    if (locators.has(locatorKey(locator))) { refuse("ambiguous-locator"); continue; }
    locators.set(locatorKey(locator), group);

    const link = known ? { inventoryActionId: known.id } : {};
    const base = { group, shell: element.shell, tab: element.role === "tab", submit: element.kind === "submit" };
    if (element.kind === "field") {
      const action = useField(element.field!, policy.today, true);
      if (action) plans.set(group, { ...base, fills: [], action: { ...action, locator, ...link } });
      continue;
    }
    if (element.kind === "submit") {
      const radios = new Set<string>();
      const fills = (element.fields ?? []).flatMap((f) => {
        if (f.type === "radio") {
          const name = f.selector?.replace(/\[value=.*$/, "") ?? "";
          if (radios.has(name)) return [];
          radios.add(name);
        }
        return useField(f, policy.today, false) ?? [];
      });
      plans.set(group, { ...base, fills, action: { kind: element.tag === "form" ? "submit" : "click", locator, ...link } });
      continue;
    }
    plans.set(group, { ...base, fills: [], action: { kind: "click", locator, ...link } });
  }
  return { plans: [...plans.values()], refused: [...refused.values()] };
}

/**
 * Prefers what the code says over what the page shows. A row repeated by data is found by its binding,
 * not by the id or the name of the first contact, so the transition is the same with other data.
 */
function locatorFor(element: ElementSeen, known: InventoryAction | undefined, target: InventoryRoute | undefined): LocatorHint {
  const own: LocatorHint = { ...(element.testId ? { testId: element.testId } : {}), ...(element.role && element.name && !element.longName ? { role: element.role, name: element.name } : {}) };
  // A position in the page is the last resort.
  if (element.codeSelector || !locatorKey(own)) own.selector = element.selector;
  if (element.repeated && element.href && target && !target.path.includes(":")) return { selector: `a[href=${JSON.stringify(new URL(element.href).hash || new URL(element.href).pathname)}]` };
  if (known && known.event !== "submit" && known.locator && locatorKey(known.locator)) return known.locator;
  if (element.repeated && element.codeSelector) return { selector: element.selector };
  return own;
}

/** The value a field gets. `always`: the field is what is being tried; otherwise it is on the way to a submit. */
export function useField(field: FieldSeen, today: string, always: boolean): CanonicalAction | undefined {
  // The label is visible text; the test id and the binding are code.
  const locator: LocatorHint = field.testId ? { testId: field.testId } : { selector: field.selector! };
  if (field.type === "checkbox" || field.type === "radio") {
    return (always || field.required || field.type === "radio") && !field.checked ? { kind: "click", locator } : undefined;
  }
  if (field.options) {
    const current = field.options.find((o) => o.selected);
    const isEmpty = (o: { value: string } | undefined): boolean => !o || !o.value || /^(?:\?|undefined|null)/.test(o.value);
    if (!always && !isEmpty(current)) return undefined;
    const other = field.options.find((o) => !o.selected && !o.disabled && !isEmpty(o));
    return other && { kind: "select", locator, value: other.value };
  }
  // Nobody can invent a value for an unknown pattern: keep what is there.
  if (field.pattern) return undefined;
  const value = syntheticValue(field, today);
  return value === undefined || value === field.value ? undefined : { kind: "fill", locator, value };
}

export function syntheticValue(field: Pick<FieldSeen, "type" | "min" | "max" | "minLength" | "maxLength">, today: string): string | undefined {
  switch (field.type) {
    case "email": return "persona.prueba@example.com";
    case "tel": return "600000000";
    case "url": return "https://www.example.com/";
    case "password": return fit("clave-ficticia", field);
    case "number": {
      const min = field.min ? Number(field.min) : undefined;
      const max = field.max ? Number(field.max) : undefined;
      return String(Math.max(min ?? -Infinity, Math.min(1, max ?? 1)));
    }
    case "date": return field.min && field.min > today ? field.min : field.max && field.max < today ? field.max : today;
    case "datetime-local": return `${today}T09:00`;
    case "month": return today.slice(0, 7);
    case "week": return `${today.slice(0, 4)}-W10`;
    case "time": return "09:00";
    case "color": case "range": return undefined;
    default: return fit("Texto de prueba", field);
  }
}

function fit(text: string, { minLength = 0, maxLength = Infinity }: Pick<FieldSeen, "minLength" | "maxLength">): string {
  const long = text.length < minLength ? text.padEnd(minLength, "a") : text;
  return long.slice(0, maxLength);
}

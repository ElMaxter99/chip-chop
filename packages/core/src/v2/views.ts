import { storageLayout } from "../contracts/index.js";
import type { AppInventory, CanonicalAction, ObservationStatus, RevisionSnapshot, StateId, UnknownId } from "../contracts/index.js";
import { relative, sep } from "node:path";

/** `in-code`: the static analysis found the route and nobody has opened it yet. */
export type ViewStatus = ObservationStatus | "in-code";

export interface StateView {
  id: string;
  name: string;
  kind: string;
  status: ViewStatus;
  title?: string;
  parent?: string;
  source?: string;
  blockedBy: UnknownId[];
  captures: { viewport: string; image?: string }[];
}

export interface FlowView {
  id: string;
  from: string;
  to?: string;
  action: string;
  origin: "static" | "runtime" | "manual";
  outcome: string;
  detail?: string;
  reproducible: "yes" | "no" | "untested";
}

export interface Catalogue {
  states: StateView[];
  flows: FlowView[];
}

export function describeAction({ kind, locator, value }: CanonicalAction): string {
  if (kind === "goto") return `abrir ${value ?? ""}`.trim();
  const target = locator?.name ?? locator?.text ?? locator?.testId ?? locator?.selector ?? locator?.role ?? "";
  const verb = { click: "pulsar", fill: "rellenar", select: "elegir en", press: "tecla en", submit: "enviar" }[kind];
  return `${verb} ${target ? `«${target}»` : "elemento sin localizador"}`;
}

/** Folder of a snapshot relative to `.chipchop/snapshots`, with forward slashes: the address of its images. */
export function snapshotPath(projectDir: string, snapshot: RevisionSnapshot): string {
  const { snapshots } = storageLayout(projectDir);
  return relative(snapshots.root, snapshots.dir(snapshot.key)).split(sep).join("/");
}

/** What is known about a revision: observed states first, then the routes that only the code mentions. Nothing is shown as verified unless it was. */
export function catalogue(projectDir: string, inventory: AppInventory, snapshot?: RevisionSnapshot): Catalogue {
  const states = new Map(snapshot?.states.map((s) => [s.id, s]));
  const evidence = new Map(inventory.evidence.map((e) => [e.id, e]));
  const routes = new Map(inventory.routes.map((r) => [r.id, r]));
  const sourceOf = (ids: string[] = []): string | undefined => {
    const found = ids.map((id) => evidence.get(id)).find((e) => e?.file);
    return found && `${found.file}${found.range ? `:${found.range.startLine}` : ""}`;
  };
  const name = (id: StateId): string => {
    const state = states.get(id);
    if (!state) return id;
    const parent = state.parentId ? states.get(state.parentId) : undefined;
    const place = state.route ?? (state.routeId && routes.get(state.routeId)?.path) ?? parent?.route;
    return [place, state.variant === "default" ? undefined : state.variant].filter(Boolean).join(" · ") || `${state.kind} ${id}`;
  };
  const folder = snapshot && snapshotPath(projectDir, snapshot);

  const observed: StateView[] = [...states.values()].map((s) => {
    const source = sourceOf(s.routeId ? routes.get(s.routeId)?.evidence : undefined);
    return {
      id: s.id, name: name(s.id), kind: s.kind, status: s.status, blockedBy: s.blockedBy ?? [],
      ...(s.title ? { title: s.title } : {}), ...(s.parentId ? { parent: name(s.parentId) } : {}), ...(source ? { source } : {}),
      captures: s.captures.map((c) => ({ viewport: c.viewport, ...(c.png ? { image: `${folder}/${c.png}` } : {}) })),
    };
  });
  const seen = new Set([...states.values()].map((s) => s.routeId));
  const pending: StateView[] = inventory.routes.filter((r) => !r.abstract && !r.redirectTo && !seen.has(r.id)).map((r) => {
    const source = sourceOf(r.evidence);
    return { id: r.id, name: r.path, kind: "page", status: "in-code", blockedBy: [], captures: [], ...(source ? { source } : {}) };
  });
  const flows = (snapshot?.transitions ?? []).map((t): FlowView => ({
    id: t.id, from: name(t.from), ...(t.to ? { to: name(t.to) } : {}), action: describeAction(t.action), origin: t.origin, outcome: t.outcome.kind, reproducible: t.reproducible,
    ...(t.outcome.kind === "failed" ? { detail: t.outcome.error } : {}),
  }));
  return { states: [...observed, ...pending], flows: flows.length ? flows : codeFlows(inventory) };
}

/** Before exploring: the destinations that the code declares, always marked as static. */
function codeFlows(inventory: AppInventory): FlowView[] {
  const components = new Map(inventory.components.map((c) => [c.id, c.name]));
  const routes = new Map(inventory.routes.map((r) => [r.id, r.path]));
  return inventory.actions.flatMap((a) => a.candidateTargets.flatMap((target): FlowView[] => {
    const to = target.kind === "route" ? routes.get(target.routeId) : target.kind === "modal" ? components.get(target.componentId) : undefined;
    if (!to) return [];
    const label = a.locator?.name ?? a.locator?.text ?? a.handler ?? a.event;
    return [{ id: `${a.id}:${to}`, from: components.get(a.componentId) ?? a.componentId, to, action: label, origin: "static", outcome: "not-observed", reproducible: "untested" }];
  }));
}

// Contract fixtures: a small, fully synthetic AngularJS "Agenda" app at two commits.
// Every workstream can build and test against these objects before the real modules exist.
// They are typed (compile-time check) and validated against the JSON Schemas (contracts.test.ts).
import { CONTRACTS_VERSION } from "../version.js";
import {
  actionId, componentId, contentHash, evidenceId, fixtureHashes, recipeHash, repoIdFromRootCommit, routeId, serviceCallId,
  serviceId, snapshotKey, stateId, transitionId, unknownId,
} from "../ids.js";
import type { ArtifactRef, CommitSha, Measurement } from "../common.js";
import type { Evidence } from "../evidence.js";
import type { AppInventory } from "../inventory.js";
import type { FixtureSet } from "../mocks.js";
import type { BuildRecipe, ProjectRevision } from "../revision.js";
import type { CaptureEnvironment, RevisionSnapshot, SnapshotWriter } from "../snapshot.js";
import type { ComparisonReport } from "../comparison.js";
import type { Coverage, ObservedState, ObservedTransition } from "../exploration.js";
import type { Unknown, UsageReport } from "../unknowns.js";
import type { RunMetrics } from "../metrics.js";

export const ROOT_COMMIT: CommitSha = "1111111111111111111111111111111111111111";
export const BASE_COMMIT: CommitSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
/** HEAD: adds /settings, restyles the contact list (CSS only), keeps everything else. */
export const HEAD_COMMIT: CommitSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
export const REPO_ID = repoIdFromRootCommit(ROOT_COMMIT);
export const ADAPTER = { id: "angularjs", version: "0.0.0-fixture" };
const T0 = "2026-01-15T09:00:00.000Z";

export const sampleRecipe = (): BuildRecipe => ({
  packageManager: "npm",
  nodeVersion: "22",
  install: "npm ci",
  serve: { kind: "static", dir: "app", entry: "index.html", historyFallback: false },
  lockfileHash: contentHash("synthetic lockfile"),
  origin: "static",
  evidence: [],
});

export function sampleRevision(commit: CommitSha = BASE_COMMIT, ref = commit === BASE_COMMIT ? "main" : "feature/settings"): ProjectRevision {
  return {
    schemaVersion: CONTRACTS_VERSION,
    repoId: REPO_ID,
    ref,
    commit,
    framework: "angularjs",
    adapter: ADAPTER,
    buildRecipeHash: recipeHash(sampleRecipe()),
    resolvedAt: T0,
  };
}

function ev(commit: CommitSha, file: string, line: number, symbol: string): Evidence {
  const base = { origin: "static" as const, kind: "source" as const, commit, file, range: { startLine: line }, symbol };
  return { id: evidenceId(base), ...base, confidence: "high", verification: "unverified" };
}

const C = {
  login: componentId("controller", "app/login/login.controller.js", "LoginController"),
  list: componentId("controller", "app/contacts/list.controller.js", "ContactListController"),
  detail: componentId("controller", "app/contacts/detail.controller.js", "ContactDetailController"),
  remove: componentId("modal", "app/contacts/delete.modal.html", "DeleteContactModal"),
  settings: componentId("controller", "app/settings/settings.controller.js", "SettingsController"),
};
export const ROUTES = {
  login: routeId("/login"),
  contacts: routeId("/contacts"),
  contact: routeId("/contacts/:id"),
  settings: routeId("/settings"),
};
const SV = serviceId("app/contacts/contacts.service.js", "ContactsService");
const CALLS = {
  list: serviceCallId(SV, "GET", "/api/contacts"),
  get: serviceCallId(SV, "GET", "/api/contacts/:id"),
  remove: serviceCallId(SV, "DELETE", "/api/contacts/:id"),
  report: serviceCallId(SV, "GET", "/api/reports/*"),
};
const ACTIONS = {
  open: actionId(C.list, "click", "vm.open(contact)", { testId: "contact-row" }),
  remove: actionId(C.detail, "click", "vm.confirmDelete()", { role: "button", name: "Delete" }),
};

/** Unknown raised by the static analysis: an endpoint built from a variable. */
export function sampleUnknown(): Unknown {
  const fragments = [{ file: "app/contacts/contacts.service.js", range: { startLine: 31, endLine: 33 }, hash: contentHash("return $http.get(base + kind)") }];
  return {
    schemaVersion: CONTRACTS_VERSION,
    id: unknownId("dynamic-endpoint", fragments),
    category: "dynamic-endpoint",
    summary: "ContactsService.report() builds its URL from a variable",
    producer: "w1:angularjs",
    fragments,
    evidence: [ev(BASE_COMMIT, "app/contacts/contacts.service.js", 31, "ContactsService.report").id],
    blocks: { handlers: ["contacts-report"] },
    severity: "degraded",
    status: "open",
    contextHash: contentHash(fragments),
    attempts: [],
  };
}

export function sampleInventory(commit: CommitSha = BASE_COMMIT): AppInventory {
  const withSettings = commit !== BASE_COMMIT;
  const evidence = [
    ev(commit, "app/app.routes.js", 4, "/login"),
    ev(commit, "app/app.routes.js", 9, "/contacts"),
    ev(commit, "app/app.routes.js", 14, "/contacts/:id"),
    ev(commit, "app/contacts/contacts.service.js", 12, "ContactsService"),
    ...(withSettings ? [ev(commit, "app/app.routes.js", 19, "/settings")] : []),
  ];
  const [eLogin, eList, eDetail, eService, eSettings] = evidence.map((e) => e.id) as [string, string, string, string, string | undefined];
  const routes: AppInventory["routes"] = [
    { id: ROUTES.login, path: "/login", params: [], abstract: false, componentIds: [C.login], origin: "static", evidence: [eLogin] },
    { id: ROUTES.contacts, path: "/contacts", params: [], abstract: false, componentIds: [C.list], origin: "static", evidence: [eList] },
    {
      id: ROUTES.contact, path: "/contacts/:id", params: [{ name: "id", optional: false, example: "c-001" }], parentId: ROUTES.contacts,
      abstract: false, componentIds: [C.detail], origin: "static", evidence: [eDetail],
    },
  ];
  if (withSettings && eSettings) routes.push({ id: ROUTES.settings, path: "/settings", params: [], abstract: false, componentIds: [C.settings], origin: "static", evidence: [eSettings] });
  return {
    schemaVersion: CONTRACTS_VERSION,
    repoId: REPO_ID,
    commit,
    adapter: ADAPTER,
    routePrefix: "#!",
    routes,
    components: [
      { id: C.login, kind: "controller", name: "LoginController", file: "app/login/login.controller.js", templateFile: "app/login/login.html", origin: "static", evidence: [eLogin] },
      { id: C.list, kind: "controller", name: "ContactListController", file: "app/contacts/list.controller.js", origin: "static", evidence: [eList] },
      { id: C.detail, kind: "controller", name: "ContactDetailController", file: "app/contacts/detail.controller.js", origin: "static", evidence: [eDetail] },
      { id: C.remove, kind: "modal", name: "DeleteContactModal", templateFile: "app/contacts/delete.modal.html", origin: "static", evidence: [eDetail] },
      ...(withSettings && eSettings ? [{ id: C.settings, kind: "controller" as const, name: "SettingsController", file: "app/settings/settings.controller.js", origin: "static" as const, evidence: [eSettings] }] : []),
    ],
    actions: [
      { id: ACTIONS.open, componentId: C.list, event: "click", handler: "vm.open(contact)", locator: { testId: "contact-row" }, candidateTargets: [{ kind: "route", routeId: ROUTES.contact }], destructive: false, origin: "static", evidence: [eList] },
      {
        id: ACTIONS.remove, componentId: C.detail, event: "click", handler: "vm.confirmDelete()", locator: { role: "button", name: "Delete" },
        candidateTargets: [{ kind: "modal", componentId: C.remove }, { kind: "request", serviceCallId: CALLS.remove }], destructive: true, origin: "static", evidence: [eDetail],
      },
    ],
    services: [
      {
        id: SV, name: "ContactsService", file: "app/contacts/contacts.service.js", origin: "static", evidence: [eService],
        calls: [
          { id: CALLS.list, method: "GET", urlPattern: "/api/contacts", resolved: true, evidence: [eService] },
          { id: CALLS.get, method: "GET", urlPattern: "/api/contacts/:id", resolved: true, evidence: [eService] },
          { id: CALLS.remove, method: "DELETE", urlPattern: "/api/contacts/:id", resolved: true, evidence: [eService] },
          { id: CALLS.report, method: "GET", urlPattern: "/api/reports/*", resolved: false, unknownId: sampleUnknown().id, evidence: [eService] },
        ],
      },
    ],
    relations: [
      { from: ROUTES.contacts, to: C.list, kind: "route-renders", origin: "static", evidence: [eList] },
      { from: ROUTES.contact, to: C.detail, kind: "route-renders", origin: "static", evidence: [eDetail] },
      { from: ROUTES.contacts, to: ROUTES.contact, kind: "route-child", origin: "static", evidence: [eDetail] },
      { from: C.list, to: SV, kind: "component-uses-service", origin: "static", evidence: [eService] },
      { from: ACTIONS.remove, to: CALLS.remove, kind: "action-triggers", origin: "static", evidence: [eDetail] },
    ],
    evidence,
    unknownIds: [sampleUnknown().id],
  };
}

export function sampleFixtureSet(): FixtureSet {
  const body: Omit<FixtureSet, "contractHash" | "fixtureHash"> = {
    schemaVersion: CONTRACTS_VERSION,
    id: "agenda-default",
    scenario: { id: "default", title: "Usuario con tres contactos" },
    seed: 42,
    clock: { fixedTime: T0, timezone: "Europe/Madrid" },
    locale: "es-ES",
    session: { kind: "fictitious-user", user: { id: "u-1", name: "Ana Prueba" }, storage: { localStorage: { token: "fake-token" } } },
    handlers: [
      { id: "auth-login", match: { method: "POST", urlPattern: "/api/login" }, behavior: { kind: "static", response: { status: 200, json: { ok: true } } }, version: 1, origin: "manual", evidence: [] },
      { id: "contacts-list", match: { method: "GET", urlPattern: "/api/contacts" }, behavior: { kind: "crud", collection: "contacts", operation: "list" }, version: 1, origin: "static", evidence: [] },
      { id: "contacts-get", match: { method: "GET", urlPattern: "/api/contacts/:id" }, behavior: { kind: "crud", collection: "contacts", operation: "get", idParam: "id" }, version: 1, origin: "static", evidence: [] },
      { id: "contacts-delete", match: { method: "DELETE", urlPattern: "/api/contacts/:id" }, behavior: { kind: "crud", collection: "contacts", operation: "delete", idParam: "id" }, version: 1, origin: "static", evidence: [] },
    ],
    collections: {
      contacts: [
        { id: "c-001", name: "Lucía Ejemplo", phone: "600 000 001" },
        { id: "c-002", name: "Marcos Ficticio", phone: "600 000 002" },
        { id: "c-003", name: "Irene Inventada", phone: "600 000 003" },
      ],
    },
    resetPolicy: "per-session",
    synthetic: true,
    origin: "manual",
    evidence: [],
  };
  return { ...body, ...fixtureHashes(body) };
}

export function sampleEnvironment(): CaptureEnvironment {
  return {
    browser: { name: "chromium", version: "0.0.0-fixture" },
    os: { platform: "linux" },
    viewports: [{ name: "desktop", width: 1280, height: 800, deviceScaleFactor: 1 }],
    locale: "es-ES",
    timezone: "Europe/Madrid",
    fixedTime: T0,
    seed: 42,
    configHash: contentHash({ determinism: "fixture" }),
    buildRecipeHash: recipeHash(sampleRecipe()),
  };
}

const notMeasured: Measurement = { status: "not-measured" };
export const emptyUsage = (): UsageReport => ({ calls: notMeasured, inputTokens: notMeasured, outputTokens: notMeasured, costUsd: notMeasured, aiCredits: notMeasured, durationMs: notMeasured });

export const STATES = {
  login: stateId({ routeId: ROUTES.login, kind: "page", variant: "default" }),
  contacts: stateId({ routeId: ROUTES.contacts, kind: "page", variant: "default" }),
  contact: stateId({ routeId: ROUTES.contact, kind: "page", variant: "default" }),
  deleteModal: stateId({ kind: "modal", variant: "modal:delete-contact", parentId: stateId({ routeId: ROUTES.contact, kind: "page", variant: "default" }) }),
  settings: stateId({ routeId: ROUTES.settings, kind: "page", variant: "default" }),
};

function state(id: string, kind: ObservedState["kind"], variant: string, route: string | undefined, routeId: string | undefined, extra: Partial<ObservedState> = {}): ObservedState {
  const slug = variant.replace(/[^a-z0-9]+/g, "-");
  return {
    id, kind, variant, ...(routeId ? { routeId } : {}), ...(route ? { route } : {}), scenarioId: "default", status: "verified",
    captures: [{ viewport: "desktop", png: `states/${id}/desktop.png`, aria: `states/${id}/desktop.aria.yml` }],
    evidence: [], title: `${kind} ${slug}`, ...extra,
  };
}

export function sampleSnapshot(commit: CommitSha = BASE_COMMIT, overrides: { contactStatus?: ObservedState["status"] } = {}): RevisionSnapshot {
  const head = commit !== BASE_COMMIT;
  const blockedBy = overrides.contactStatus === "blocked" ? [sampleUnknown().id] : undefined;
  const states: ObservedState[] = [
    state(STATES.login, "page", "default", "/login", ROUTES.login),
    state(STATES.contacts, "page", "default", "/contacts", ROUTES.contacts),
    state(STATES.contact, "page", "default", "/contacts/c-001", ROUTES.contact, {
      routeParams: { id: "c-001" }, status: overrides.contactStatus ?? "verified", ...(blockedBy ? { blockedBy, captures: [] } : {}),
    }),
    state(STATES.deleteModal, "modal", "modal:delete-contact", undefined, undefined, { parentId: STATES.contact }),
    ...(head ? [state(STATES.settings, "page", "default", "/settings", ROUTES.settings)] : []),
  ];
  const open = { kind: "click" as const, locator: { testId: "contact-row" }, inventoryActionId: ACTIONS.open };
  const remove = { kind: "click" as const, locator: { role: "button", name: "Delete" }, inventoryActionId: ACTIONS.remove };
  const transitions: ObservedTransition[] = [
    { id: transitionId(STATES.contacts, open), from: STATES.contacts, to: STATES.contact, action: open, preconditions: [STATES.login], outcome: { kind: "navigated" }, origin: "runtime", reproducible: "yes", attempts: 2, evidence: [] },
    { id: transitionId(STATES.contact, remove), from: STATES.contact, to: STATES.deleteModal, action: remove, preconditions: [], outcome: { kind: "opened" }, origin: "runtime", reproducible: "yes", attempts: 2, evidence: [] },
  ];
  const verified = states.filter((s) => s.status === "verified").length;
  const coverage: Coverage = {
    routes: { total: head ? 4 : 3, discovered: 0, verified: head ? 4 : 3, blocked: 0, unreachable: 0, unsupported: 0 },
    states: { total: states.length, discovered: 0, verified, blocked: states.length - verified, unreachable: 0, unsupported: 0 },
    transitions: { total: 2, replayed: 2, failed: 0, blocked: 0, staticOnly: 0 },
    requests: { mocked: 6, blocked: 0, passthrough: 12 },
  };
  if (blockedBy) coverage.routes = { ...coverage.routes, verified: coverage.routes.verified - 1, blocked: 1 };
  return {
    schemaVersion: CONTRACTS_VERSION,
    key: snapshotKey(commit, sampleFixtureSet(), sampleEnvironment()),
    revision: sampleRevision(commit),
    inventory: { path: "inventory.json", hash: contentHash(sampleInventory(commit)), bytes: 4096, mediaType: "application/json" },
    scenario: { id: "default", fixtureSetId: "agenda-default", contractHash: sampleFixtureSet().contractHash, fixtureHash: sampleFixtureSet().fixtureHash },
    environment: sampleEnvironment(),
    status: blockedBy ? "partial" : "complete",
    startedAt: T0,
    finishedAt: "2026-01-15T09:02:00.000Z",
    states,
    transitions,
    coverage,
    unknownIds: blockedBy ?? [],
    artifacts: [],
    versions: { contracts: CONTRACTS_VERSION, chipchop: "0.0.0-fixture", adapter: ADAPTER.version },
    diagnostics: [],
  };
}

/** Paths a manifest cites (inventory and captures): a complete snapshot must carry every one. */
export function citedPaths({ inventory, states }: Pick<RevisionSnapshot, "inventory" | "states">): string[] {
  const captures = states.flatMap((s) => s.captures.flatMap(({ viewport: _, ...files }) => Object.values(files)));
  return [...new Set([inventory.path, ...captures])];
}

/**
 * sampleSnapshot only describes files. This writes each file it cites through the writer, as an explorer
 * does, and returns the manifest pointing at what was written. `written` = refs already put by the caller.
 */
export async function writeCitedFiles(writer: SnapshotWriter, manifest: RevisionSnapshot, written: ArtifactRef[] = []): Promise<RevisionSnapshot> {
  const refs = new Map(written.map((r) => [r.path, r]));
  const put = async (path: string, data: string, mediaType: string): Promise<ArtifactRef> => {
    if (!refs.has(path)) refs.set(path, await writer.artifacts.put(path, data, mediaType));
    return refs.get(path)!;
  };
  const inventory = await put(manifest.inventory.path, JSON.stringify(sampleInventory(manifest.key.commit)), "application/json");
  for (const path of citedPaths(manifest)) {
    await put(path, `fixture file ${path}`, path.endsWith(".png") ? "image/png" : path.endsWith(".json") ? "application/json" : "text/plain");
  }
  return { ...manifest, inventory, artifacts: [...refs.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
}

/** Expected comparison of sampleSnapshot(BASE) vs sampleSnapshot(HEAD): CSS change on the list, /settings added. */
export function sampleComparison(): ComparisonReport {
  const base = sampleSnapshot(BASE_COMMIT);
  const head = sampleSnapshot(HEAD_COMMIT);
  const pair = (id: string, classification: "identical" | "visual-only") => ({ baseId: id, headId: id, viewport: "desktop", matchedBy: "id" as const, classification });
  return {
    schemaVersion: CONTRACTS_VERSION,
    id: "aaaaaaa__bbbbbbb__default",
    base: base.key,
    head: head.key,
    generatedAt: "2026-01-15T09:05:00.000Z",
    status: "complete",
    comparable: true,
    nonComparable: [],
    pairs: [pair(STATES.login, "identical"), pair(STATES.contacts, "visual-only"), pair(STATES.contact, "identical"), pair(STATES.deleteModal, "identical")],
    added: [STATES.settings],
    removed: [],
    renamed: [],
    notObserved: [],
    blocked: [],
    diffs: [{ baseId: STATES.contacts, headId: STATES.contacts, viewport: "desktop", visual: { diffPixels: 5120, diffRatio: 0.005, diffImage: `diffs/${STATES.contacts}/desktop.png` }, structure: { ariaChanged: false } }],
    transitions: { added: [], removed: [], changed: [] },
    summary: { identical: 3, visualOnly: 1, structural: 0, behavioral: 0, added: 1, removed: 0, renamed: 0, notObserved: 0, blocked: 0, incomparable: 0 },
    diagnostics: [],
  };
}

export function sampleRunMetrics(): RunMetrics {
  return {
    schemaVersion: CONTRACTS_VERSION,
    runId: "run-fixture-1",
    engine: "v2",
    command: "snapshot",
    repoId: REPO_ID,
    commits: [BASE_COMMIT],
    startedAt: T0,
    finishedAt: "2026-01-15T09:02:00.000Z",
    outcome: "ok",
    phases: [
      { phase: "analyze", startedAt: T0, durationMs: { status: "measured", value: 850, unit: "ms", source: "fixture" }, outcome: "ok" },
      { phase: "build", startedAt: T0, durationMs: { status: "measured", value: 0, unit: "ms", source: "fixture" }, outcome: "ok", reused: true },
    ],
    ai: { invocations: { status: "measured", value: 0, unit: "count", source: "fixture" }, usage: emptyUsage() },
    environment: { os: "linux", node: "22", chipchop: "0.0.0-fixture" },
  };
}

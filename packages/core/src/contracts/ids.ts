import { createHash } from "node:crypto";
import type {
  ActionId, CommitSha, ComponentId, ContentHash, EvidenceId, LocatorHint, RelPath, RouteId, ServiceCallId, ServiceId,
  StateId, TransitionId, UnknownId,
} from "./common.js";
import type { Evidence } from "./evidence.js";
import type { ObservedStateKind, CanonicalAction } from "./exploration.js";
import type { FixtureSet } from "./mocks.js";
import type { BuildRecipe } from "./revision.js";
import type { CaptureEnvironment, SnapshotKey } from "./snapshot.js";
import type { FragmentRef, UnknownCategory } from "./unknowns.js";

// Deterministic ids and hashes shared by every workstream. Changing any function here is a
// MAJOR contract change (stored ids stop matching): add a new function instead.

/** JSON with sorted keys, no whitespace, `undefined` dropped. Arrays keep their order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : sortKeys(v)));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
  return value;
}

export function contentHash(value: unknown): ContentHash {
  const data = typeof value === "string" || value instanceof Uint8Array ? value : canonicalJson(value);
  return "sha256:" + createHash("sha256").update(data).digest("hex");
}

function shortId(prefix: string, parts: unknown): string {
  return `${prefix}_${createHash("sha256").update(canonicalJson(parts)).digest("hex").slice(0, 16)}`;
}

/** Stable across clones and machines: the hash of the repository's first (root) commit. */
export function repoIdFromRootCommit(rootCommit: CommitSha): string {
  return shortId("repo", rootCommit.toLowerCase());
}

/**
 * Canonical route pattern: leading `/`, no trailing `/`, no hash prefix, single slashes,
 * `{id}` / `<id>` / `:id` → `:id`, optional `:id?` / `{id?}` kept. Query strings are dropped.
 */
export function normalizeRoutePattern(pattern: string): string {
  let p = pattern.trim().replace(/^#!?/, "");
  p = p.replace(/\{([A-Za-z0-9_]+)(\?)?(?::[^}]*)?\}/g, ":$1$2").replace(/<([A-Za-z0-9_]+)>/g, ":$1");
  // `:id?` followed by `/` or the end is an optional parameter, not a query string.
  p = p.replace(/(:[A-Za-z0-9_]+)\?(?=\/|$)/g, "$1\u0000").split("?")[0]!.replace(/\u0000/g, "?");
  p = ("/" + p).replace(/\/{2,}/g, "/");
  if (p.length > 1) p = p.replace(/\/$/, "");
  return p;
}

export const routeId = (pattern: string): RouteId => shortId("rt", normalizeRoutePattern(pattern));

export const componentId = (kind: string, file: RelPath | undefined, symbol: string): ComponentId =>
  shortId("cp", { kind, file: file ?? null, symbol });

/** Canonical locator key: the most robust hint only (testId > role+name > selector > text). */
export function locatorKey(locator: LocatorHint | undefined): string {
  if (!locator) return "";
  if (locator.testId) return `testid=${locator.testId}`;
  if (locator.role) return `role=${locator.role}[name=${locator.name ?? ""}]`;
  if (locator.selector) return `css=${locator.selector}`;
  if (locator.text) return `text=${locator.text}`;
  return "";
}

export const actionId = (component: ComponentId, event: string, handler: string | undefined, locator?: LocatorHint): ActionId =>
  shortId("ac", { component, event, handler: handler ?? null, locator: locatorKey(locator) });

export const serviceId = (file: RelPath | undefined, name: string): ServiceId => shortId("sv", { file: file ?? null, name });

export const serviceCallId = (service: ServiceId, method: string, urlPattern: string): ServiceCallId =>
  shortId("sc", { service, method: method.toUpperCase(), url: urlPattern });

/**
 * State identity: route + kind + semantic variant + parent. Never visible text or CSS.
 * States without a route (global modals) are identified by their parent.
 */
export function stateId(parts: { routeId?: RouteId; kind: ObservedStateKind; variant: string; parentId?: StateId }): StateId {
  return shortId("st", { route: parts.routeId ?? null, kind: parts.kind, variant: parts.variant, parent: parts.parentId ?? null });
}

/** goto → URL; other kinds → locator, plus the value for fill/select/press (Enter ≠ Escape). */
export function actionKey(action: CanonicalAction): string {
  if (action.kind === "goto") return `goto:${action.value ?? ""}`;
  const value = action.value !== undefined && action.kind !== "click" && action.kind !== "submit" ? `=${JSON.stringify(action.value)}` : "";
  return `${action.kind}:${locatorKey(action.locator)}${value}`;
}

export const transitionId = (from: StateId, action: CanonicalAction): TransitionId => shortId("tr", { from, action: actionKey(action) });

export function evidenceId(e: Omit<Evidence, "id" | "confidence" | "verification" | "note">): EvidenceId {
  return shortId("ev", {
    origin: e.origin, kind: e.kind, commit: e.commit, file: e.file ?? null, range: e.range ?? null,
    symbol: e.symbol ?? null, trace: e.traceId ?? null, action: e.actionId ?? null, artifact: e.artifact ?? null,
  });
}

/** Same category + same fragments = same unknown, whoever raises it. */
export function unknownId(category: UnknownCategory, fragments: FragmentRef[]): UnknownId {
  const keys = fragments.map((f) => `${f.file}#${f.range?.startLine ?? ""}:${f.hash}`).sort();
  return shortId("uk", { category, fragments: keys });
}

export const recipeHash = (recipe: BuildRecipe): ContentHash => contentHash({ ...recipe, evidence: [], origin: null });

export function buildFingerprint(parts: { commit: CommitSha; recipeHash: ContentHash; lockfileHash?: ContentHash; node?: string; packageManager?: string }): ContentHash {
  return contentHash({ ...parts, lockfileHash: parts.lockfileHash ?? null, node: parts.node ?? null, packageManager: parts.packageManager ?? null });
}

/** contractHash = what the app may ask; fixtureHash = what the backend answers. */
export function fixtureHashes(set: Omit<FixtureSet, "contractHash" | "fixtureHash">): { contractHash: ContentHash; fixtureHash: ContentHash } {
  const contract = set.handlers.map((h) => ({ match: h.match, contract: h.contract ?? null })).sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
  const { origin: _o, evidence: _e, ...rest } = set;
  return { contractHash: contentHash(contract), fixtureHash: contentHash(rest) };
}

export function scenarioHash(set: Pick<FixtureSet, "scenario" | "contractHash" | "fixtureHash">): ContentHash {
  return contentHash({ scenario: set.scenario.id, contract: set.contractHash, fixture: set.fixtureHash });
}

export const captureHash = (env: CaptureEnvironment): ContentHash => contentHash(env);

export function snapshotKey(commit: CommitSha, set: Pick<FixtureSet, "scenario" | "contractHash" | "fixtureHash">, env: CaptureEnvironment): SnapshotKey {
  return { commit, scenarioHash: scenarioHash(set), captureHash: captureHash(env) };
}

export function resolutionCacheKey(parts: { category: UnknownCategory; contextHash: ContentHash; schema: string; provider: string; model?: string }): ContentHash {
  return contentHash({ ...parts, model: parts.model ?? null });
}

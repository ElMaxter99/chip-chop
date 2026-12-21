import type {
  ActionId, CommitSha, ComponentId, EvidenceId, HttpMethod, LocatorHint, Origin, RelPath, RouteId,
  ServiceCallId, ServiceId, UnknownId,
} from "./common.js";
import type { Evidence } from "./evidence.js";
import type { AdapterRef } from "./revision.js";

/** JSON Schema (draft 2020-12) describing a payload. Kept opaque on purpose. */
export type JsonSchemaObject = Record<string, unknown>;

export interface RouteParam {
  name: string;
  optional: boolean;
  /** Synthetic example value used to visit the route. Never real data. */
  example?: string;
}

export interface InventoryRoute {
  id: RouteId;
  /** Canonical pattern: leading `/`, no trailing `/`, params as `:name` (ids.ts `normalizeRoutePattern`). */
  path: string;
  /** Router-specific name (ui-router state name, Angular route title...). */
  name?: string;
  params: RouteParam[];
  parentId?: RouteId;
  /** Abstract ui-router states and layout routes: no page of their own. */
  abstract: boolean;
  redirectTo?: string;
  lazy?: boolean;
  /** Components rendered by this route (also expressed as relations). */
  componentIds: ComponentId[];
  /** Explicit aliases (old patterns) for renamed routes, from .chipchop/aliases.yaml. */
  aliases?: string[];
  origin: Origin;
  evidence: EvidenceId[];
}

export type ComponentKind = "component" | "controller" | "directive" | "template" | "view" | "modal";

export interface InventoryComponent {
  id: ComponentId;
  kind: ComponentKind;
  name: string;
  file?: RelPath;
  templateFile?: RelPath;
  origin: Origin;
  evidence: EvidenceId[];
}

export type ActionEvent = "click" | "submit" | "change" | "input" | "navigate" | "custom";

export type ActionTarget =
  | { kind: "route"; routeId: RouteId }
  | { kind: "modal"; componentId: ComponentId }
  | { kind: "request"; serviceCallId: ServiceCallId }
  | { kind: "unknown"; unknownId: UnknownId };

export interface InventoryAction {
  id: ActionId;
  componentId: ComponentId;
  event: ActionEvent;
  /** Handler expression as written, e.g. `vm.remove(contact)`. */
  handler?: string;
  locator?: LocatorHint;
  /** Candidate destinations from static analysis. Runtime confirms them. */
  candidateTargets: ActionTarget[];
  /** Deletes or mutates data. The explorer only runs it if allowlisted (simulated backend). */
  destructive: boolean;
  origin: Origin;
  evidence: EvidenceId[];
}

export interface ServiceCall {
  id: ServiceCallId;
  method: HttpMethod | "ANY";
  /** URL pattern as `matchUrl` understands it: `/api/contacts/:id`, `*` wildcards. */
  urlPattern: string;
  /** false when the URL is built dynamically and could not be resolved statically. */
  resolved: boolean;
  requestShape?: JsonSchemaObject;
  responseShape?: JsonSchemaObject;
  unknownId?: UnknownId;
  evidence: EvidenceId[];
}

export interface InventoryService {
  id: ServiceId;
  name: string;
  file?: RelPath;
  calls: ServiceCall[];
  origin: Origin;
  evidence: EvidenceId[];
}

export type RelationKind =
  | "route-renders" // route → component
  | "route-child" // route → route
  | "component-contains" // component → component
  | "component-uses-service" // component → service
  | "action-triggers"; // action → route | component | service call

export interface InventoryRelation {
  from: string;
  to: string;
  kind: RelationKind;
  origin: Origin;
  evidence: EvidenceId[];
}

/**
 * Everything known about one revision before (static) and after (runtime) running it.
 * One inventory per commit: never shared between revisions.
 */
export interface AppInventory {
  schemaVersion: string;
  repoId: string;
  commit: CommitSha;
  adapter: AdapterRef;
  /** `""`, `#!` or `#`: how the app prefixes routes in the URL. */
  routePrefix: string;
  routes: InventoryRoute[];
  components: InventoryComponent[];
  actions: InventoryAction[];
  services: InventoryService[];
  relations: InventoryRelation[];
  evidence: Evidence[];
  /** Unknowns raised while building this inventory (full objects live in the unknown queue). */
  unknownIds: UnknownId[];
}

// Test doubles for the W0 ports. They let a workstream run against its neighbours before
// those exist. They are deliberately small: they are NOT the implementations (W1–W6 own those).
import { matchUrl } from "../../urlMatch.js";
import { CONTRACTS_VERSION } from "../version.js";
import { canonicalJson, contentHash } from "../ids.js";
import type { ArtifactRef, CommitSha, Diagnostic, IsoDateTime, RelPath } from "../common.js";
import type { SourceTree } from "../adapter.js";
import type { ComparisonOptions, ComparisonReport, SnapshotComparator, StatePair } from "../comparison.js";
import type { ExplorationInput, ExplorationResult, Explorer } from "../exploration.js";
import type { FixtureSet, InterceptedRequest, MockDecision, MockEngine, MockEvent, MockResponse, MockSession } from "../mocks.js";
import type { NetworkPolicy, RuntimeProvider, RuntimeRequest, RuntimeSession, RuntimeSessionInfo, RuntimeFailureCode } from "../session.js";
import type { PublishOutcome, RevisionSnapshot, SnapshotKey, SnapshotStore, SnapshotWriter } from "../snapshot.js";
import type { ResolutionBudget, ResolutionOutcome, ResolutionTask, UnknownResolver, UsageReport } from "../unknowns.js";
import { buildFingerprint } from "../ids.js";
import { citedPaths } from "./fixtures.js";

const now = (): IsoDateTime => new Date().toISOString();

// ---------- SourceTree ----------

export function memoryTree(commit: CommitSha, files: Record<RelPath, string>): SourceTree {
  return {
    commit,
    list: async () => Object.keys(files).sort(),
    read: async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`no such file at ${commit}: ${path}`);
      return text;
    },
    hash: async (path) => contentHash(files[path] ?? ""),
  };
}

// ---------- RuntimeProvider ----------

export interface FakeRuntimeOptions {
  baseUrl?: string;
  /** Make `start` end in this failure instead of `ready`. */
  failWith?: RuntimeFailureCode;
  /** false = this "system" cannot isolate commands: needs an UnisolatedConsent for the recipe. Default true. */
  canIsolate?: boolean;
  /** URL paths the served revision has. `staticFiles()` answers from here. */
  files?: string[];
}

export class FakeRuntimeProvider implements RuntimeProvider {
  readonly id = "fake-runtime";
  readonly requests: RuntimeRequest[] = [];
  readonly disposed: string[] = [];
  constructor(private readonly options: FakeRuntimeOptions = {}) {}

  async start(request: RuntimeRequest): Promise<RuntimeSession> {
    this.requests.push(request);
    const id = `fake-${this.requests.length}`;
    let info: RuntimeSessionInfo = {
      id,
      repoId: request.revision.repoId,
      commit: request.revision.commit,
      recipeHash: request.revision.buildRecipeHash,
      buildFingerprint: buildFingerprint({ commit: request.revision.commit, recipeHash: request.revision.buildRecipeHash }),
      reusedBuild: false,
      lifecycle: "pending",
      phases: [],
      tools: {},
    };
    const hasCommands = !!(request.recipe.install || request.recipe.build || request.recipe.serve.kind === "command");
    const unisolatedOk = request.unisolatedConsent?.scope === "run-unisolated" && request.unisolatedConsent.recipeHash === request.revision.buildRecipeHash;
    const isolation = !hasCommands ? "not-needed" : this.options.canIsolate !== false ? "isolated" : unisolatedOk ? "unisolated" : undefined;
    const failWith = this.options.failWith ?? (isolation ? undefined : "isolation-unavailable");
    info = failWith
      ? { ...info, lifecycle: "failed", isolation: isolation ?? "pending", failure: { phase: "building", code: failWith, message: "fake failure", logTail: [] } }
      : { ...info, lifecycle: "ready", isolation: isolation!, baseUrl: this.options.baseUrl ?? "http://127.0.0.1:4999" };
    const files = [...(this.options.files ?? [])].sort();
    return {
      info: () => info,
      staticFiles: async (candidates) => {
        if (info.lifecycle !== "ready") throw new Error("session is not ready");
        if (request.recipe.serve.kind === "static") return files;
        if (!candidates) return undefined;
        return [...new Set(candidates.filter((c) => files.includes(c)))].sort();
      },
      whenReady: async () => {
        if (info.lifecycle !== "ready") throw Object.assign(new Error(info.failure?.message ?? "not ready"), { failure: info.failure });
        return info;
      },
      cancel: async () => { info = { ...info, lifecycle: "cancelled" }; },
      dispose: async () => {
        if (info.lifecycle !== "disposed") this.disposed.push(id);
        info = { ...info, lifecycle: "disposed" };
      },
    };
  }
}

// ---------- MockEngine (static only) ----------

function allowedByPolicy(policy: NetworkPolicy, appOrigin: string, req: InterceptedRequest): string | undefined {
  const url = new URL(req.url);
  for (const rule of policy.allow) {
    if (rule.resourceTypes && !rule.resourceTypes.includes(req.resourceType)) continue;
    const m = rule.match;
    if (m.kind === "app-origin" && url.origin === appOrigin) return rule.reason;
    if (m.kind === "origin" && url.origin === m.origin) return rule.reason;
    if (m.kind === "url-pattern" && matchUrl(m.pattern, req.url)) return rule.reason;
  }
  return undefined;
}

/** Static and sequence handlers only (`capabilities.stateful = false`). W3 replaces it. */
export class StaticMockEngine implements MockEngine {
  readonly id = "fake-static-mocks";
  readonly version = "0.0.0";
  readonly capabilities = { stateful: false };

  validate(fixtures: FixtureSet): Diagnostic[] {
    return fixtures.handlers
      .filter((h) => h.behavior.kind === "crud")
      .map((h) => ({ level: "warning" as const, code: "stateful-handler-unsupported", message: `${h.id}: crud handlers need a stateful engine` }));
  }

  async openSession(options: { fixtures: FixtureSet; sessionId: string; policy: NetworkPolicy; appOrigin: string }): Promise<MockSession> {
    const { fixtures, sessionId, policy, appOrigin } = options;
    const log: MockEvent[] = [];
    let calls = new Map<string, number>();
    const record = (req: InterceptedRequest, d: MockDecision): MockDecision => {
      log.push({ at: now(), method: req.method, url: req.url, decision: d.kind, ...(d.kind === "fulfill" ? { handlerId: d.handlerId } : {}), ...(d.kind === "blocked" ? { reason: d.reason } : {}) });
      return d;
    };
    return {
      sessionId,
      scenarioId: fixtures.scenario.id,
      handle: async (req) => {
        if (req.resourceType === "websocket" || req.resourceType === "eventsource") return record(req, { kind: "blocked", reason: "unsupported-protocol" });
        const handler = fixtures.handlers.find((h) => (h.match.method === "ANY" || h.match.method === req.method) && matchUrl(h.match.urlPattern, req.url));
        if (handler && handler.behavior.kind !== "crud") {
          const n = calls.get(handler.id) ?? 0;
          calls.set(handler.id, n + 1);
          const response: MockResponse = handler.behavior.kind === "static"
            ? handler.behavior.response
            : handler.behavior.responses[Math.min(n, handler.behavior.responses.length - 1)]!;
          return record(req, { kind: "fulfill", handlerId: handler.id, response });
        }
        const allowed = allowedByPolicy(policy, appOrigin, req);
        if (allowed) return record(req, { kind: "passthrough", rule: allowed });
        const sameOrigin = new URL(req.url).origin === appOrigin;
        return record(req, { kind: "blocked", reason: sameOrigin ? "missing-mock" : "egress-denied" });
      },
      reset: async () => { calls = new Map(); },
      events: () => log,
      attach: async () => { throw new Error("StaticMockEngine is a test double: use handle()"); },
      close: async () => {},
    };
  }
}

// ---------- SnapshotStore (in memory, reference for the publish rules) ----------

const keyString = (k: SnapshotKey): string => `${k.commit}/${k.scenarioHash}/${k.captureHash}`;

export class InMemorySnapshotStore implements SnapshotStore {
  private readonly published = new Map<string, { manifest: RevisionSnapshot; files: Map<string, Uint8Array> }>();

  async read(key: SnapshotKey) { return structuredClone(this.published.get(keyString(key))?.manifest); }

  async list(filter: { commit?: CommitSha } = {}) {
    return [...this.published.values()].map((v) => v.manifest.key).filter((k) => !filter.commit || k.commit === filter.commit);
  }

  async findReusable(key: SnapshotKey) {
    const found = this.published.get(keyString(key))?.manifest;
    return found?.status === "complete" ? structuredClone(found) : undefined;
  }

  async readArtifact(key: SnapshotKey, ref: ArtifactRef) {
    const data = this.published.get(keyString(key))?.files.get(ref.path);
    if (!data) throw new Error(`artifact not found: ${ref.path}`);
    return data;
  }

  async begin(key: SnapshotKey): Promise<SnapshotWriter> {
    let staging: Map<string, Uint8Array> | undefined = new Map();
    const store = this.published;
    return {
      key,
      artifacts: {
        async put(path, data, mediaType) {
          if (!staging) throw new Error("writer already closed");
          const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
          staging.set(path, bytes);
          return { path, hash: contentHash(bytes), bytes: bytes.byteLength, mediaType };
        },
      },
      async publish(manifest): Promise<PublishOutcome> {
        if (!staging) throw new Error("writer already closed");
        if (keyString(manifest.key) !== keyString(key)) throw new Error("manifest key does not match the writer key");
        // Same rule as a real store: a complete snapshot is reused for ever, so everything it cites must exist.
        for (const ref of [manifest.inventory, ...manifest.artifacts]) {
          const data = staging.get(ref.path);
          if (data && (contentHash(data) !== ref.hash || data.byteLength !== ref.bytes)) throw new Error(`manifest and file disagree: ${ref.path}`);
          if (!data && manifest.artifacts.includes(ref)) throw new Error(`manifest lists an artifact that was not written: ${ref.path}`);
        }
        const missing = manifest.status === "complete" ? citedPaths(manifest).filter((p) => !staging!.has(p)) : [];
        if (missing.length) throw new Error(`a complete snapshot cites files that were not written: ${missing.slice(0, 5).join(", ")}`);
        const path = keyString(key);
        const existing = store.get(path)?.manifest;
        const files = staging;
        staging = undefined;
        if (existing?.status === "complete" && manifest.status !== "complete") return { published: false, reason: "kept-existing-complete", path };
        store.set(path, { manifest: structuredClone(manifest), files });
        return existing ? { published: true, path, replaced: existing.status } : { published: true, path };
      },
      async abort() { staging = undefined; },
    };
  }
}

// ---------- UnknownResolver ----------

const measuredCalls = (n: number): UsageReport => ({
  calls: { status: "measured", value: n, unit: "count", source: "fake-resolver" },
  inputTokens: { status: "not-reported", reason: "fake resolver" },
  outputTokens: { status: "not-reported", reason: "fake resolver" },
  costUsd: { status: "not-reported", reason: "fake resolver" },
  aiCredits: { status: "not-reported", reason: "fake resolver" },
  durationMs: { status: "not-measured" },
});

/** Answers from a table keyed by unknown id. Counts calls, so tests can assert "zero AI". */
export class FakeResolver implements UnknownResolver {
  readonly id = "fake-resolver";
  readonly capabilities = { reportsTokens: false, reportsCost: false, enforcesHardBudget: true };
  calls = 0;
  constructor(private readonly answers: Record<string, unknown> = {}) {}

  async resolve(task: ResolutionTask, budget: ResolutionBudget, signal?: AbortSignal): Promise<ResolutionOutcome> {
    if (signal?.aborted) return { kind: "cancelled", usage: measuredCalls(0) };
    if (budget.maxCalls < 1) return { kind: "budget-exceeded", usage: measuredCalls(0) };
    this.calls++;
    if (!(task.unknown.id in this.answers)) return { kind: "failed", error: "no answer", usage: measuredCalls(1) };
    return { kind: "resolved", output: this.answers[task.unknown.id], usage: measuredCalls(1), cached: false };
  }
}

// ---------- Explorer ----------

export class ScriptedExplorer implements Explorer {
  readonly id = "fake-explorer";
  readonly version = "0.0.0";
  readonly inputs: ExplorationInput[] = [];
  constructor(private readonly result: ExplorationResult) {}
  async explore(input: ExplorationInput) {
    this.inputs.push(input);
    return structuredClone(this.result);
  }
}

// ---------- Comparator (ids only, no pixels) ----------

/**
 * Reference for the comparison invariants (pairs by id/alias, absence rules). It never reads
 * pixels, so every pair is `identical`. W5 replaces it; W7 can use it to build screens.
 */
export class IdOnlyComparator implements SnapshotComparator {
  readonly id = "fake-id-comparator";
  readonly version = "0.0.0";

  async compare(base: RevisionSnapshot, head: RevisionSnapshot, options: ComparisonOptions): Promise<ComparisonReport> {
    const headById = new Map(head.states.map((s) => [s.id, s]));
    const baseById = new Map(base.states.map((s) => [s.id, s]));
    const aliases = options.aliases ?? {};
    const report: ComparisonReport = {
      schemaVersion: CONTRACTS_VERSION,
      id: `${base.key.commit.slice(0, 7)}__${head.key.commit.slice(0, 7)}__${base.scenario.id}`,
      base: base.key, head: head.key, generatedAt: now(),
      status: base.status === "complete" && head.status === "complete" ? "complete" : "partial",
      comparable: true, nonComparable: [], pairs: [], added: [], removed: [], renamed: [], notObserved: [], blocked: [], diffs: [],
      transitions: { added: [], removed: [], changed: [] },
      summary: { identical: 0, visualOnly: 0, structural: 0, behavioral: 0, added: 0, removed: 0, renamed: 0, notObserved: 0, blocked: 0, incomparable: 0 },
      diagnostics: [],
    };
    if (canonicalJson(base.environment) !== canonicalJson(head.environment)) {
      report.comparable = false;
      report.nonComparable.push({ code: "environment-mismatch", detail: "capture environments differ" });
    }
    const matchedHead = new Set<string>();
    for (const b of base.states) {
      const aliasId = aliases[b.id];
      const h = headById.get(b.id) ?? (aliasId ? headById.get(aliasId) : undefined);
      if (b.status === "blocked") { report.blocked.push({ stateId: b.id, side: "base", unknownIds: b.blockedBy ?? [] }); continue; }
      if (!h) {
        if (b.status !== "verified") report.notObserved.push({ stateId: b.id, side: "base", reason: `base status ${b.status}` });
        else if (headObserved(head, b)) report.removed.push(b.id);
        else report.notObserved.push({ stateId: b.id, side: "head", reason: "route or parent not verified in head" });
        continue;
      }
      matchedHead.add(h.id);
      if (h.id !== b.id) report.renamed.push({ baseId: b.id, headId: h.id, status: "confirmed", source: "alias" });
      if (h.status === "blocked") { report.blocked.push({ stateId: h.id, side: "head", unknownIds: h.blockedBy ?? [] }); continue; }
      if (b.status !== "verified" || h.status !== "verified") {
        report.notObserved.push({ stateId: h.status !== "verified" ? h.id : b.id, side: h.status !== "verified" ? "head" : "base", reason: "not verified" });
        continue;
      }
      for (const c of b.captures) {
        const classification: StatePair["classification"] = report.comparable ? "identical" : "incomparable";
        report.pairs.push({ baseId: b.id, headId: h.id, viewport: c.viewport, matchedBy: h.id === b.id ? "id" : "alias", classification });
      }
    }
    for (const h of head.states) {
      if (matchedHead.has(h.id) || baseById.has(h.id)) continue;
      if (h.status === "verified") report.added.push(h.id);
      else if (h.status === "blocked") report.blocked.push({ stateId: h.id, side: "head", unknownIds: h.blockedBy ?? [] });
      else report.notObserved.push({ stateId: h.id, side: "head", reason: `head status ${h.status}` });
    }
    const s = report.summary;
    for (const p of report.pairs) {
      if (p.classification === "identical") s.identical++;
      else if (p.classification === "incomparable") s.incomparable++;
    }
    s.added = report.added.length; s.removed = report.removed.length; s.renamed = report.renamed.length;
    s.notObserved = report.notObserved.length; s.blocked = report.blocked.length;
    return report;
  }
}

/** Head looked where the base state lived: its route (or its parent state) was verified. */
function headObserved(head: RevisionSnapshot, baseState: RevisionSnapshot["states"][number]): boolean {
  if (baseState.parentId) return head.states.some((s) => s.id === baseState.parentId && s.status === "verified");
  if (!baseState.routeId) return false;
  // The route is gone from head's inventory: removal is observed if head completed its exploration.
  const routeStates = head.states.filter((s) => s.routeId === baseState.routeId);
  if (routeStates.length) return routeStates.some((s) => s.status === "verified");
  return head.status === "complete" && head.coverage.routes.blocked === 0;
}



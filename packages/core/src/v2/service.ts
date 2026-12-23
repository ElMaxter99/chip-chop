import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadAiConfig } from "../ai.js";
import { compareSnapshots, gateReasons, thresholdsOf, type CompareSnapshotsResult, type GateMode } from "../compare-v2/index.js";
import { assertContract, canonicalJson, storageLayout } from "../contracts/index.js";
import type {
  ComparisonReport, ExecutionConsent, ExplorationLimits, FixtureSet, MockHandler, PipelineEvent, ReportFormat, ResolutionTask, RevisionSnapshot,
  RuntimeSessionInfo, UnisolatedConsent, Unknown, UnknownId, UnknownResolver, UsageReport,
} from "../contracts/index.js";
import { loadFixtureSets } from "../mocks/index.js";
import { CliResolver, ResolutionSession, ResolutionStore, canAskAi, createTask, type ResolutionResult } from "../resolver/index.js";
import { buildPrompt } from "../resolver/prompt.js";
import { readConfigOnly } from "../runner.js";
import { gitSourceTree } from "../runtime/index.js";
import { DiskSnapshotStore } from "../snapshots/index.js";
import { matchUrl } from "../urlMatch.js";
import type { CaptureResult, PreparedRevision, RevisionDemo, V2Engine } from "./engine.js";
import { V2Error, toFailure, type PermissionRequest } from "./failure.js";
import { HANDLER_SCHEMA, checkHandler, handlerDraft, saveHandler } from "./scenarios.js";
import { catalogue, type Catalogue } from "./views.js";

/** The person's answers for one plan. Each one repeats the hash of the commands that were shown. */
export interface Permissions {
  execute?: string;
  unisolated?: string;
}

export interface RunControls {
  signal?: AbortSignal;
  onEvent?: (event: PipelineEvent) => void;
  log?: (line: string) => void;
}

export interface PlanView {
  plan: string;
  ref: string;
  commit: string;
  framework: string;
  scenario: { id: string; title: string };
  scenarios: { id: string; title: string }[];
  commands: string[];
  recipeHash: string;
  counts: { routes: number; actions: number; calls: number; handlers: number };
  unknowns: UnknownView[];
  diagnostics: { level: string; message: string; file?: string }[];
}

export interface UnknownView {
  id: UnknownId;
  category: string;
  summary: string;
  severity: string;
  status: string;
  places: string[];
  attempts: number;
  /** Writing a simulated answer solves it. The rest need a change in the project or its configuration. */
  answerable: boolean;
  /** There is code to show and a schema to check the answer. */
  canAskAi: boolean;
}

export interface SnapshotView {
  status: RevisionSnapshot["status"];
  finishedAt: string;
  coverage: RevisionSnapshot["coverage"];
  diagnostics: { level: string; message: string; file?: string }[];
}

export interface DemoView {
  plan: string;
  ref: string;
  commit: string;
  scenario: string;
  baseUrl?: string;
  isolation: NonNullable<RuntimeSessionInfo["isolation"]> | "unknown";
  reusedBuild: boolean;
  requests: { mocked: number; blocked: number };
  missing: UnknownView[];
}

export interface AiQuestion {
  /** Literally what the provider receives, already redacted. */
  prompt: string;
  provider: string;
  model?: string;
  notes: readonly string[];
  capabilities: UnknownResolver["capabilities"];
  /** The same evidence was already tried: asking again needs an explicit yes. */
  attempted: boolean;
}

export interface AiPermission {
  provider: string;
  model?: string;
  maxCalls: number;
  maxCostUsd?: number;
  /** The person was told that the provider can exceed the limits. */
  acceptSoftBudget: boolean;
  /** Ask again although this evidence was already tried. */
  retry?: boolean;
}

export interface AiAnswer {
  result: "proposal" | "skipped" | "not-resolved";
  handler?: MockHandler;
  cached?: boolean;
  reason?: string;
  usage?: UsageReport;
}

interface Plan {
  id: string;
  prepared: PreparedRevision;
  fixtures: FixtureSet;
  unknowns: Map<UnknownId, Unknown>;
}

interface Proposal {
  handler: MockHandler;
  task: ResolutionTask;
  session: ResolutionSession;
}

type Resolver = UnknownResolver & { readonly model?: string | undefined; readonly notes?: readonly string[] };

export interface V2ServiceOptions {
  engine: V2Engine;
  /** Finds the AI CLI. It only runs its help. Replaced in tests. */
  createResolver?: (choice: { provider: string; model?: string }, signal?: AbortSignal) => Promise<Resolver>;
}

const MANUAL: Resolver = {
  id: "manual",
  capabilities: { reportsTokens: false, reportsCost: false, enforcesHardBudget: true },
  resolve: () => Promise.reject(new Error("manual answers never call a provider")),
};

const SKIPPED: Record<Extract<ResolutionResult, { skipped: unknown }>["skipped"], string> = {
  "not-open": "Esta incógnita ya está resuelta o descartada. Puedes cambiar la respuesta a mano.",
  "already-attempted": "Ya se preguntó con el mismo código. Para repetirlo hay que pedirlo expresamente.",
  "consent-missing": "Falta tu permiso para enviar los fragmentos.",
  "consent-mismatch": "El permiso era para otro proveedor o modelo.",
  "soft-budget-not-accepted": "Este proveedor no garantiza los límites y no se ha aceptado ese riesgo.",
  "cost-limit-unverifiable": "Este proveedor no informa del coste, así que no se puede aplicar un límite en dólares.",
};

/**
 * The v2 actions as a person sees them: analyse, open the demo, capture, compare and answer what is missing.
 * The CLI and the local server only translate to and from this class, so both ask for the same permissions.
 * It never calls an AI provider except in `askAi`.
 */
export class V2Service {
  private readonly plans = new Map<string, Plan>();
  private readonly proposals = new Map<string, Proposal>();
  private readonly store: DiskSnapshotStore;
  private readonly answers: ResolutionStore;
  private running: { plan: Plan; demo: RevisionDemo } | undefined;

  constructor(readonly projectDir: string, private readonly options: V2ServiceOptions) {
    this.store = new DiskSnapshotStore(projectDir);
    this.answers = new ResolutionStore(projectDir);
  }

  // ---------- Analysis: runs nothing of the project ----------

  async analyze(input: { ref: string; scenario?: string } & RunControls): Promise<PlanView> {
    const { ref, scenario, signal, onEvent } = input;
    const prepared = await this.options.engine.prepareRevision({
      projectDir: this.projectDir, ref, ...(scenario ? { scenario } : {}), ...(signal ? { signal } : {}), ...(onEvent ? { onEvent } : {}),
    });
    signal?.throwIfAborted();
    const plan: Plan = { id: randomUUID(), prepared, fixtures: prepared.fixtures, unknowns: new Map() };
    this.remember(plan, prepared.unknowns);
    this.plans.set(plan.id, plan);
    return this.planView(plan);
  }

  plan(id: string): PlanView {
    return this.planView(this.find(id));
  }

  permission(id: string): PermissionRequest {
    const { id: plan, prepared: { revision, commands } } = this.find(id);
    return { plan, ref: revision.ref ?? revision.commit.slice(0, 7), commit: revision.commit, commands, recipeHash: revision.buildRecipeHash };
  }

  /** The code, plus the last capture of this commit and scenario if there is one. */
  async catalogue(id: string): Promise<Catalogue & { snapshot?: SnapshotView }> {
    const plan = this.find(id);
    const snapshot = await this.lastSnapshot(plan);
    return { ...catalogue(this.projectDir, plan.prepared.inventory, snapshot), ...(snapshot ? { snapshot: snapshotView(snapshot) } : {}) };
  }

  // ---------- Demo ----------

  async openDemo(id: string, permissions: Permissions, controls: RunControls & { headed?: boolean } = {}): Promise<DemoView> {
    const plan = this.find(id);
    await this.closeDemo();
    const consent = this.executionConsent(plan, permissions);
    if (!consent) throw this.missingPermission([plan]);
    const demo = await this.attempt(plan, () => this.options.engine.openRevisionDemo({ ...this.run(plan, permissions, controls), consent, headed: controls.headed ?? true }));
    if (controls.signal?.aborted) {
      await demo.close();
      controls.signal.throwIfAborted();
    }
    this.running = { plan, demo };
    return this.demoView(this.running);
  }

  /** undefined = there is no demo, or the person closed its window. */
  async demo(): Promise<DemoView | undefined> {
    const current = this.running;
    if (!current) return undefined;
    if (current.demo.info().lifecycle !== "ready" || current.demo.demo.page.isClosed()) {
      await this.closeDemo();
      return undefined;
    }
    return this.demoView(current);
  }

  /** Same app, data back to the seed. It also picks up the answers saved since it was opened. */
  async resetDemo(): Promise<DemoView> {
    if (!(await this.demo()) || !this.running) throw new V2Error({ code: "demo-closed", message: "La demo ya no está abierta.", hint: "Ábrela de nuevo." });
    await this.running.demo.demo.reset({ fixtures: this.running.plan.fixtures });
    return this.demoView(this.running);
  }

  async closeDemo(): Promise<void> {
    const current = this.running;
    this.running = undefined;
    await current?.demo.close();
  }

  // ---------- Captures and comparison ----------

  /** Without permission it can still return a valid capture made before; otherwise it says what to ask. */
  async capture(id: string, permissions: Permissions, controls: RunControls & { reuse?: boolean; limits?: Partial<ExplorationLimits> } = {}): Promise<CaptureResult> {
    const plan = this.find(id);
    const consent = this.executionConsent(plan, permissions);
    const result = await this.attempt(plan, () => this.options.engine.captureRevision({
      ...this.run(plan, permissions, controls), ...(consent ? { consent } : {}), reuse: controls.reuse ?? true, ...(controls.limits ? { limits: controls.limits } : {}),
    }));
    this.remember(plan, result.unknowns, true);
    return result;
  }

  async compare(
    sides: Record<"base" | "head", { plan: string; permissions: Permissions }>,
    controls: RunControls & { reuse?: boolean; formats?: ReportFormat[]; mode?: GateMode } = {},
  ): Promise<CompareSnapshotsResult & { reasons: string[]; captures: Record<"base" | "head", CaptureResult> }> {
    const done = new Map<string, CaptureResult>();
    const pending = [sides.base, sides.head].filter((side) => !this.executionConsent(this.find(side.plan), side.permissions));
    // What needs a permission is asked at once, before spending time on the other side.
    const missing: Plan[] = [];
    for (const side of pending) {
      const plan = this.find(side.plan);
      if (controls.reuse === false) missing.push(plan);
      else {
        try {
          done.set(side.plan, await this.capture(side.plan, side.permissions, controls));
        } catch (error) {
          if (!(error instanceof V2Error) || error.failure.code !== "consent-missing") throw error;
          missing.push(plan);
        }
      }
    }
    if (missing.length) throw this.missingPermission(missing);
    const capture = async (side: "base" | "head"): Promise<CaptureResult> => done.get(sides[side].plan) ?? this.capture(sides[side].plan, sides[side].permissions, controls);
    const captures = { base: await capture("base"), head: await capture("head") };
    controls.signal?.throwIfAborted();
    // Asked to capture again, but the store kept an older complete capture because the new one is not: comparing would use the old one unnoticed.
    const kept = controls.reuse === false ? (["base", "head"] as const).filter((side) => captures[side].published?.published === false) : [];
    if (kept.length) {
      throw new V2Error({
        code: "error", message: `La captura nueva de ${kept.map((side) => this.permission(sides[side].plan).ref).join(" y ")} no se completó, así que no se ha comparado.`,
        hint: "Se conserva la captura completa anterior. Para compararla, repite sin forzar una captura nueva (sin --no-reuse).",
      });
    }
    const fixtures = { base: this.find(sides.base.plan).fixtures, head: this.find(sides.head.plan).fixtures };
    const result = await compareSnapshots({
      projectDir: this.projectDir, base: captures.base.snapshot.key, head: captures.head.snapshot.key, fixtures, ...(controls.formats ? { formats: controls.formats } : {}),
      ...thresholdsOf(readConfigOnly(this.projectDir)),
    });
    return { ...result, reasons: gateReasons(result.report, controls.mode ?? "restyle"), captures };
  }

  /** Reports on disk, newest first. A damaged one is left out. */
  comparisons(): { dir: string; report: ComparisonReport; html: boolean }[] {
    const { root } = storageLayout(this.projectDir).comparisons;
    const read = (dir: string) => {
      try {
        const files = readdirSync(join(root, dir));
        return [{ dir, report: assertContract("comparison", JSON.parse(readFileSync(join(root, dir, "report.json"), "utf8"))), html: files.includes("report.html") }];
      } catch {
        return [];
      }
    };
    let dirs: string[] = [];
    try { dirs = readdirSync(root).filter((dir) => !dir.startsWith(".")); } catch { /* nothing compared yet */ }
    return dirs.flatMap(read).sort((a, b) => b.report.generatedAt.localeCompare(a.report.generatedAt));
  }

  // ---------- What is missing: by hand, or with AI when a person asks ----------

  unknowns(id: string): UnknownView[] {
    return this.unknownViews(this.find(id));
  }

  /** The proposal of the AI if there is one; otherwise an empty answer for the endpoint. */
  draft(id: string, unknownId: UnknownId): MockHandler {
    const { unknown } = this.question(id, unknownId);
    return this.proposals.get(`${id} ${unknownId}`)?.handler ?? handlerDraft(unknown);
  }

  /** What would be sent and to whom. It sends nothing. */
  async previewAi(id: string, unknownId: UnknownId, choice: { provider: string; model?: string }, signal?: AbortSignal): Promise<AiQuestion> {
    const { plan, unknown } = this.question(id, unknownId);
    const [task, resolver] = [await this.task(plan, unknown, signal), await this.resolver(choice, signal)];
    const known = this.answers.unknown(unknownId);
    return {
      prompt: buildPrompt(task), provider: resolver.id, ...(resolver.model ? { model: resolver.model } : {}), notes: resolver.notes ?? [], capabilities: resolver.capabilities,
      attempted: !!known?.attempts.some((a) => a.resolver === "ai" && a.contextHash === unknown.contextHash),
    };
  }

  /** The only call to a provider. The answer is a proposal: it changes nothing until `answer`. */
  async askAi(id: string, unknownId: UnknownId, permission: AiPermission, controls: RunControls = {}): Promise<AiAnswer> {
    const { plan, unknown } = this.question(id, unknownId);
    const { signal, onEvent } = controls;
    // The same checks as the preview: there is code to show and it is the code of this revision.
    await this.task(plan, unknown, signal);
    const resolver = await this.resolver(permission, signal);
    const session = new ResolutionSession({
      resolver, store: this.answers, acceptSoftBudget: permission.acceptSoftBudget, ...(onEvent ? { onEvent } : {}),
      consent: {
        scope: "ai", provider: resolver.id, ...(resolver.model ? { model: resolver.model } : {}), maxCalls: permission.maxCalls,
        ...(permission.maxCostUsd !== undefined ? { maxCostUsd: permission.maxCostUsd } : {}), grantedAt: new Date().toISOString(),
      },
    });
    const { results: [result], tasks: [task] } = await this.options.engine.resolveUnknowns({
      projectDir: this.projectDir, revision: plan.prepared.revision, unknowns: [unknown], session, ...(permission.retry ? { authorized: [unknownId] } : {}), ...(signal ? { signal } : {}),
    });
    const outcome = result && "outcome" in result ? result.outcome : undefined;
    if (outcome?.kind === "cancelled") throw new DOMException("cancelled", "AbortError");
    if (!result || "skipped" in result) return { result: "skipped", reason: SKIPPED[result?.skipped ?? "not-open"] };
    if (outcome?.kind === "resolved" && task) {
      const handler = checkHandler(outcome.output);
      this.proposals.set(`${id} ${unknownId}`, { handler, task, session });
      return { result: "proposal", handler, cached: outcome.cached, usage: outcome.usage };
    }
    const reason = outcome?.kind === "invalid" ? "La respuesta no cumple el formato y se ha descartado."
      : outcome?.kind === "budget-exceeded" ? "Se alcanzó el límite antes de tener una respuesta."
      : `El proveedor no dio una respuesta: ${outcome?.kind === "failed" ? outcome.error : "sin detalle"}`;
    return { result: "not-resolved", reason, usage: outcome!.usage };
  }

  /** The person discards the proposal: it is forgotten and the question stays open. */
  discard(id: string, unknownId: UnknownId): UnknownView[] {
    const key = `${id} ${unknownId}`;
    const proposal = this.proposals.get(key);
    if (proposal) proposal.session.reject(proposal.task);
    this.proposals.delete(key);
    return this.unknowns(id);
  }

  /** Saves an answer that a person wrote or reviewed. The next demo, reset or capture uses it. */
  async answer(id: string, unknownId: UnknownId, value: unknown): Promise<{ file: string; unknowns: UnknownView[] }> {
    const { plan, unknown } = this.question(id, unknownId);
    if (!answerable(unknown)) throw new V2Error({ code: "invalid-answer", message: "Esta incógnita no se resuelve con una respuesta simulada." });
    const given = checkHandler(value);
    const proposal = this.proposals.get(`${id} ${unknownId}`);
    const untouched = !!proposal && canonicalJson(proposal.handler) === canonicalJson(given);
    const handler: MockHandler = { ...given, origin: untouched ? "ai" : "manual" };
    const { fixtures, file } = await saveHandler(this.projectDir, plan.fixtures, handler);
    if (!untouched) {
      const manual = new ResolutionSession({ resolver: MANUAL, store: this.answers });
      manual.resolveManually({ unknown, fragments: [], expectedSchema: HANDLER_SCHEMA, instructions: "" }, handler);
    }
    this.proposals.delete(`${id} ${unknownId}`);
    plan.fixtures = fixtures;
    const status = untouched ? "resolved-ai" : "resolved-manual";
    plan.unknowns.set(unknownId, { ...unknown, status });
    // The analysis asks about `/api/reports/*` and the demo about `/api/reports/monthly`: one answer covers both.
    // If it does not, the next demo or capture raises the question again.
    for (const other of plan.unknowns.values()) if (other.status === "open" && covers(handler, other)) plan.unknowns.set(other.id, { ...other, status });
    return { file, unknowns: this.unknowns(id) };
  }

  async close(): Promise<void> {
    await this.closeDemo();
  }

  // ---------- Internals ----------

  private find(id: string): Plan {
    const plan = this.plans.get(id);
    if (!plan) throw new V2Error({ code: "plan-unknown", message: "Este análisis ya no está disponible.", hint: "Vuelve a analizar la rama." });
    return plan;
  }

  private question(id: string, unknownId: UnknownId): { plan: Plan; unknown: Unknown } {
    const plan = this.find(id);
    this.rememberDemo(plan);
    // The store calls it resolved as soon as there is a proposal, saved or not. Whoever names it here still wants an answer.
    const stored = this.answers.unknown(unknownId);
    const unknown = plan.unknowns.get(unknownId) ?? (stored && { ...stored, status: "open" as const });
    if (!unknown) throw new V2Error({ code: "unknown-not-found", message: "Esa incógnita no pertenece a este análisis." });
    return { plan, unknown };
  }

  private async task(plan: Plan, unknown: Unknown, signal?: AbortSignal): Promise<ResolutionTask> {
    if (!askable(unknown)) throw new V2Error({ code: "invalid-answer", message: "No hay código que enseñar a la IA para esta incógnita.", hint: "Escribe la respuesta a mano." });
    const task = await createTask(unknown, await gitSourceTree(this.projectDir, plan.prepared.revision.commit, signal)).catch(() => {
      throw new V2Error({ code: "invalid-answer", message: "El código que señala esta incógnita no es el de esta revisión.", hint: "Analiza de nuevo la rama en la que apareció." });
    });
    if (!task) throw new V2Error({ code: "invalid-answer", message: "Esta incógnita solo se resuelve a mano." });
    return task;
  }

  private resolver(choice: { provider: string; model?: string }, signal?: AbortSignal): Promise<Resolver> {
    if (this.options.createResolver) return this.options.createResolver(choice, signal);
    const config = loadAiConfig(this.projectDir).providers[choice.provider];
    if (!config) throw new V2Error({ code: "invalid-answer", message: `No hay ningún proveedor «${choice.provider}» configurado.` });
    return CliResolver.create({ config, id: choice.provider, ...(choice.model ? { model: choice.model } : {}), ...(signal ? { signal } : {}) });
  }

  private executionConsent({ prepared: { commands, revision } }: Plan, { execute }: Permissions): ExecutionConsent | undefined {
    // With no commands nothing of the project runs: ChipChop only serves its files.
    if (commands.length && execute !== revision.buildRecipeHash) return undefined;
    return { scope: "execute", commands, recipeHash: revision.buildRecipeHash, grantedAt: new Date().toISOString(), grantedBy: "user" };
  }

  private run(plan: Plan, { unisolated }: Permissions, { signal, onEvent, log }: RunControls) {
    const recipeHash = plan.prepared.revision.buildRecipeHash;
    const unisolatedConsent: UnisolatedConsent | undefined = unisolated === recipeHash
      ? { scope: "run-unisolated", recipeHash, grantedAt: new Date().toISOString(), grantedBy: "user" } : undefined;
    return {
      projectDir: this.projectDir, prepared: plan.prepared, fixtures: plan.fixtures, ...(unisolatedConsent ? { unisolatedConsent } : {}),
      ...(signal ? { signal } : {}), ...(onEvent ? { onEvent } : {}), ...(log ? { log } : {}),
    };
  }

  private async attempt<T>(plan: Plan, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if ((error as Error)?.name === "AbortError") throw error;
      throw new V2Error(toFailure(error, this.permission(plan.id)));
    }
  }

  private missingPermission(plans: Plan[]): V2Error {
    return new V2Error({ code: "consent-missing", message: "Falta tu permiso para ejecutar los comandos del proyecto.", permissions: plans.map((plan) => this.permission(plan.id)) });
  }

  /** Newest snapshot of this commit with the data the plan uses now; an older set of data would show other results. */
  private async lastSnapshot({ prepared: { revision }, fixtures }: Plan): Promise<RevisionSnapshot | undefined> {
    const keys = await this.store.list({ commit: revision.commit });
    const snapshots = await Promise.all(keys.map((key) => this.store.read(key).catch(() => undefined)));
    return snapshots
      .filter((s) => s?.scenario.id === fixtures.scenario.id && s.scenario.fixtureHash === fixtures.fixtureHash && s.scenario.contractHash === fixtures.contractHash)
      .sort((a, b) => b!.finishedAt.localeCompare(a!.finishedAt))[0];
  }

  /**
   * `current`: raised with the answers the plan has now, so an answer that was meant to solve it did not. Questions about
   * the code are raised by the analysis whatever the answers say, so for them only the person's answer counts.
   */
  private remember(plan: Plan, raised: Unknown[], current = false): void {
    for (const unknown of raised) {
      const stored = this.answers.unknown(unknown.id);
      // On disk too, so `ai resolve <id>` finds what a demo or a capture raised.
      if (!stored) this.answers.saveUnknown(unknown);
      const previous = plan.unknowns.get(unknown.id);
      const observed = unknown.category === "missing-fixture" || unknown.category === "response-shape";
      if (previous && (!current || (!observed && previous.status !== "open"))) continue;
      // `resolved-ai` in the store may be a proposal that nobody saved: it is still open.
      const closed = unknown.status === "dismissed" || unknown.status === "unsupported";
      const answered = !observed && stored?.status === "resolved-manual" && stored.contextHash === unknown.contextHash;
      plan.unknowns.set(unknown.id, { ...unknown, status: closed ? unknown.status : answered ? "resolved-manual" : "open" });
    }
  }

  private rememberDemo(plan: Plan): void {
    if (this.running?.plan !== plan) return;
    const { demo } = this.running.demo;
    this.remember(plan, demo.missing(), demo.fixtures.fixtureHash === plan.fixtures.fixtureHash);
  }

  private unknownViews(plan: Plan): UnknownView[] {
    this.rememberDemo(plan);
    const order = ["blocker", "degraded", "info"];
    return [...plan.unknowns.values()].map((u) => unknownView(u, this.answers.unknown(u.id))).sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  }

  private planView(plan: Plan): PlanView {
    const { revision, commands, inventory, diagnostics } = plan.prepared;
    const { fixtures } = plan;
    const scenarios = loadFixtureSets(this.projectDir).map((set) => ({ id: set.scenario.id, title: set.scenario.title }));
    const { id, title } = fixtures.scenario;
    return {
      plan: plan.id, ref: revision.ref ?? revision.commit.slice(0, 7), commit: revision.commit, framework: revision.framework, scenario: { id, title },
      scenarios: scenarios.some((s) => s.id === id) ? scenarios : [{ id, title }, ...scenarios], commands, recipeHash: revision.buildRecipeHash,
      counts: {
        routes: inventory.routes.filter((r) => !r.abstract && !r.redirectTo).length, actions: inventory.actions.length,
        calls: inventory.services.reduce((n, s) => n + s.calls.length, 0), handlers: fixtures.handlers.length,
      },
      unknowns: this.unknownViews(plan), diagnostics: diagnostics.map(diagnosticView),
    };
  }

  private demoView({ plan, demo }: { plan: Plan; demo: RevisionDemo }): DemoView {
    const info = demo.info();
    const { revision } = plan.prepared;
    const missing = demo.demo.missing();
    this.rememberDemo(plan);
    const events = demo.demo.mocks.events();
    return {
      plan: plan.id, ref: revision.ref ?? revision.commit.slice(0, 7), commit: revision.commit, scenario: demo.demo.fixtures.scenario.title,
      ...(info.baseUrl ? { baseUrl: info.baseUrl } : {}), isolation: info.isolation ?? "unknown", reusedBuild: info.reusedBuild,
      requests: { mocked: events.filter((e) => e.decision === "fulfill").length, blocked: events.filter((e) => e.decision === "blocked").length },
      missing: missing.map((u) => unknownView(plan.unknowns.get(u.id) ?? u, this.answers.unknown(u.id))),
    };
  }
}

const diagnosticView = ({ level, message, file }: { level: string; message: string; file?: string }) => ({ level, message, ...(file ? { file } : {}) });

export const snapshotView = ({ status, finishedAt, coverage, diagnostics }: RevisionSnapshot): SnapshotView => ({ status, finishedAt, coverage, diagnostics: diagnostics.map(diagnosticView) });

/** Solved with one simulated answer. */
const answerable = (u: Unknown): boolean => ["missing-fixture", "response-shape", "dynamic-endpoint"].includes(u.category);

/** Whether a handler without more conditions answers the request that a question of the demo names. */
function covers({ match }: MockHandler, unknown: Unknown): boolean {
  if (unknown.category !== "missing-fixture" || Object.keys(match).some((key) => key !== "method" && key !== "urlPattern")) return false;
  const { method, urlPattern } = handlerDraft(unknown).match;
  return urlPattern.startsWith("/") && method === match.method && matchUrl(match.urlPattern, urlPattern);
}

/** Without a source fragment (the question only names the scenario file) there is nothing to show to a model. */
const askable = (u: Unknown): boolean => answerable(u) && canAskAi(u.category) && u.fragments.length > 0 && u.fragments.every((f) => !f.file.startsWith(".chipchop/"));

function unknownView(unknown: Unknown, stored?: Unknown): UnknownView {
  return {
    id: unknown.id, category: unknown.category, summary: unknown.summary, severity: unknown.severity, status: unknown.status,
    places: unknown.fragments.filter((f) => !f.file.startsWith(".chipchop/")).map((f) => `${f.file}${f.range ? `:${f.range.startLine}` : ""}`),
    attempts: stored?.attempts.length ?? unknown.attempts.length, answerable: answerable(unknown), canAskAi: askable(unknown),
  };
}

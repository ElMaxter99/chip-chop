import { DEFAULT_RESOLUTION_BUDGET, assertContract, mayAttempt, resolutionCacheKey, validateRef } from "../contracts/index.js";
import type {
  AiConsent, AttemptOutcome, PipelineEvent, ResolutionAttempt, ResolutionBudget, ResolutionOutcome, ResolutionTask, Unknown, UnknownId,
  UnknownResolver, UsageReport,
} from "../contracts/index.js";
import { taskHash } from "./prompt.js";
import { ResolutionStore, type AnswerKey } from "./store.js";
import { addUsage, measured, noCalls } from "./usage.js";

export type SkipReason =
  | "not-open" // resolved by hand, dismissed or unsupported
  | "already-attempted" // same evidence: needs new evidence or `authorized`
  | "consent-missing"
  | "consent-mismatch" // the consent is for another provider or model
  | "soft-budget-not-accepted" // the provider cannot guarantee a limit and nobody accepted it
  | "cost-limit-unverifiable"; // a limit in dollars on a provider that does not report cost

export type ResolutionResult =
  | { unknown: Unknown; outcome: ResolutionOutcome }
  /** No call was made. The person can still resolve it by hand. */
  | { unknown: Unknown; skipped: SkipReason };

export interface ResolutionSessionOptions {
  resolver: UnknownResolver & { readonly model?: string | undefined };
  store: ResolutionStore;
  /** Without it only cached answers are used. Its limits cover every call of this session, repairs included. */
  consent?: AiConsent;
  budget?: ResolutionBudget;
  /** Tasks at the same time, 1 to 4. Default 1; always 1 with a cost limit. */
  concurrency?: number;
  /** The person was told that this provider can exceed its limits (`capabilities.enforcesHardBudget`). */
  acceptSoftBudget?: boolean;
  onEvent?: (event: PipelineEvent) => void;
}

export interface RunOptions {
  signal?: AbortSignal;
  /** Unknowns the person explicitly asked to try again with the same evidence. */
  authorized?: readonly UnknownId[];
}

/**
 * Applies the rules of the contracts around a resolver: consent, one attempt per evidence, cache,
 * call and cost limits, concurrency and cancellation. The main flow never needs it.
 */
export class ResolutionSession {
  private readonly budget: ResolutionBudget;
  private readonly inFlight = new Set<Promise<unknown>>();
  private queue: Promise<unknown> = Promise.resolve();
  private usage = noCalls();
  private calls = 0;
  private reserved = 0;
  private spentUsd = 0;
  /** A call did not report its cost: with a cost limit nothing else can be sent. */
  private costUnknown = false;

  constructor(private readonly options: ResolutionSessionOptions) {
    this.budget = options.budget ?? DEFAULT_RESOLUTION_BUDGET;
  }

  /** For `MetricsRecorder.setAi`. */
  totals(): { invocations: number; usage: UsageReport } {
    return { invocations: this.calls, usage: structuredClone(this.usage) };
  }

  /** One result per task, in order. Equal questions are asked once. Calls to `run` are queued. */
  async run(tasks: readonly ResolutionTask[], options: RunOptions = {}): Promise<ResolutionResult[]> {
    for (const task of tasks) assertContract("unknown", task.unknown);
    const turn = this.queue.then(() => this.runAll(tasks, options));
    this.queue = turn.catch(() => {});
    return turn;
  }

  /** The person discards an answer: it leaves the cache and the unknown is open again. */
  reject(task: ResolutionTask): Unknown {
    this.options.store.dropAnswer(this.answerKey(task).key);
    const unknown = this.merge(task.unknown);
    const last = unknown.attempts.filter((a) => a.resolver === "ai" && a.contextHash === unknown.contextHash).pop();
    if (last) last.outcome = "rejected-user";
    else unknown.attempts.push(this.attempt(unknown, "ai", "rejected-user"));
    return this.save({ ...unknown, status: "open" });
  }

  /** Manual alternative to the AI. Throws if the answer does not match the expected schema. */
  resolveManually(task: ResolutionTask, output: unknown): Unknown {
    const errors = validateRef(task.expectedSchema, output);
    if (errors.length) throw new Error(`invalid manual resolution: ${errors.slice(0, 5).join("; ")}`);
    const unknown = this.merge(task.unknown);
    unknown.attempts.push(this.attempt(unknown, "manual", "accepted"));
    return this.save({ ...unknown, status: "resolved-manual" });
  }

  private async runAll(tasks: readonly ResolutionTask[], options: RunOptions): Promise<ResolutionResult[]> {
    const groups = new Map<string, number[]>();
    tasks.forEach((task, i) => {
      const { key, task: question } = this.answerKey(task);
      const id = `${task.unknown.id} ${key} ${question}`;
      groups.set(id, [...(groups.get(id) ?? []), i]);
    });
    const results = new Array<ResolutionResult>(tasks.length);
    const pending = [...groups.values()];
    const worker = async (): Promise<void> => {
      for (let group = pending.shift(); group; group = pending.shift()) {
        const [first, ...equal] = group as [number, ...number[]];
        const result = (results[first] = await this.resolveOne(tasks[first]!, options));
        for (const i of equal) results[i] = this.share(result, tasks[i]!.unknown);
      }
    };
    const workers = this.costLimit() !== undefined ? 1 : Math.min(4, Math.max(1, Math.floor(this.options.concurrency ?? 1) || 1));
    await Promise.all(Array.from({ length: Math.min(workers, pending.length) }, worker));
    return results;
  }

  private async resolveOne(task: ResolutionTask, { signal, authorized = [] }: RunOptions): Promise<ResolutionResult> {
    const { resolver, store, consent } = this.options;
    const unknown = this.merge(task.unknown);
    const allowed = authorized.includes(unknown.id);
    if (signal?.aborted) return { unknown, outcome: { kind: "cancelled", usage: noCalls() } };
    if (unknown.status !== "open") return { unknown, skipped: "not-open" };

    const key = this.answerKey(task);
    const retry = allowed && !mayAttempt(unknown);
    const cached = retry ? undefined : store.answer(key);
    if (cached) {
      const resolved: Unknown = { ...unknown, status: "resolved-ai" };
      this.emit(resolved);
      return { unknown: resolved, outcome: { kind: "resolved", output: cached.output, usage: noCalls(), cached: true } };
    }
    if (!mayAttempt(unknown, { authorized: allowed })) return { unknown, skipped: "already-attempted" };
    if (consent?.scope !== "ai") return { unknown, skipped: "consent-missing" };
    if (consent.provider !== resolver.id || (consent.model !== undefined && consent.model !== resolver.model)) return { unknown, skipped: "consent-mismatch" };
    if (!resolver.capabilities.enforcesHardBudget && !this.options.acceptSoftBudget) return { unknown, skipped: "soft-budget-not-accepted" };
    const costLimit = this.costLimit();
    if (costLimit !== undefined && !resolver.capabilities.reportsCost) return { unknown, skipped: "cost-limit-unverifiable" };

    // A task in flight may give back the repair it reserved.
    while (consent.maxCalls - this.calls - this.reserved < 1 && this.inFlight.size) await Promise.race(this.inFlight);
    if (signal?.aborted) return { unknown, outcome: { kind: "cancelled", usage: noCalls() } };
    const callsLeft = Math.floor(consent.maxCalls - this.calls - this.reserved);
    const runUsdLeft = consent.maxCostUsd === undefined ? undefined : consent.maxCostUsd - this.spentUsd;
    if (!(callsLeft >= 1) || this.budget.maxCalls < 1 || (costLimit !== undefined && this.costUnknown) || (runUsdLeft !== undefined && runUsdLeft <= 0)) {
      return { unknown, outcome: { kind: "budget-exceeded", usage: noCalls() } };
    }
    const maxRepairs = Math.min(Math.max(0, Math.floor(this.budget.maxRepairs) || 0), callsLeft - 1);
    const usd = [this.budget.maxCostUsd, runUsdLeft].filter((n) => n !== undefined);
    const budget: ResolutionBudget = { maxCalls: 1, maxRepairs, timeoutMs: this.budget.timeoutMs, ...(usd.length ? { maxCostUsd: Math.min(...usd) } : {}) };
    const outcome = await this.call({ ...task, unknown }, budget, signal);
    if (outcome.kind === "resolved") store.saveAnswer(key, outcome.output);

    if (measured(outcome.usage.calls) === 0) return { unknown, outcome };
    const next = this.merge(task.unknown);
    next.attempts.push(this.attempt(next, "ai", ATTEMPT_OUTCOME[outcome.kind], outcome.usage));
    // `merge` already brings a decision that a person made while the call was running: it wins.
    if (next.status === "open" && outcome.kind === "resolved") next.status = "resolved-ai";
    return { unknown: this.save(next), outcome };
  }

  private async call(task: ResolutionTask, budget: ResolutionBudget, signal?: AbortSignal): Promise<ResolutionOutcome> {
    const reserved = 1 + budget.maxRepairs;
    this.reserved += reserved;
    const running = this.options.resolver.resolve(task, budget, signal).catch((): ResolutionOutcome => {
      // Nobody knows whether it reached the provider: count it as made.
      const usage = noCalls();
      return { kind: "failed", error: "the resolver ended unexpectedly", usage: { ...usage, calls: { status: "measured", value: reserved, unit: "count", source: "chip-chop reservation" } } };
    }).then((outcome) => {
      const calls = measured(outcome.usage.calls) ?? reserved;
      this.reserved -= reserved;
      this.calls += calls;
      if (calls > 0) {
        this.usage = addUsage(this.usage, outcome.usage);
        const cost = measured(outcome.usage.costUsd);
        if (cost === undefined) this.costUnknown = true;
        else this.spentUsd += cost;
      }
      return outcome;
    });
    this.inFlight.add(running);
    try {
      const outcome = await running;
      if (outcome.kind !== "resolved") return outcome;
      const errors = validateRef(task.expectedSchema, outcome.output);
      return errors.length ? { kind: "invalid", errors, usage: outcome.usage } : outcome;
    } finally {
      this.inFlight.delete(running);
    }
  }

  private costLimit(): number | undefined {
    return this.options.consent?.maxCostUsd ?? this.budget.maxCostUsd;
  }

  private answerKey(task: ResolutionTask): AnswerKey {
    const { id, model } = this.options.resolver;
    const { category, contextHash } = task.unknown;
    return {
      key: resolutionCacheKey({ category, contextHash, schema: task.expectedSchema, provider: id, ...(model ? { model } : {}) }),
      task: taskHash(task),
      schema: task.expectedSchema,
    };
  }

  /**
   * Producers raise an unknown again with no memory of earlier runs: its attempts come from the
   * store, and so does a decision by a person while the evidence is the same.
   */
  private merge(raised: Unknown): Unknown {
    const unknown = structuredClone(raised);
    const stored = this.options.store.unknown(raised.id);
    if (!stored) return unknown;
    const known = new Set(stored.attempts.map((a) => `${a.at} ${a.resolver}`));
    unknown.attempts = [...stored.attempts, ...unknown.attempts.filter((a) => !known.has(`${a.at} ${a.resolver}`))];
    if (unknown.status === "open" && stored.contextHash === unknown.contextHash && ["resolved-manual", "dismissed", "unsupported"].includes(stored.status)) unknown.status = stored.status;
    return unknown;
  }

  private attempt(unknown: Unknown, resolver: "ai" | "manual", outcome: AttemptOutcome, usage?: UsageReport): ResolutionAttempt {
    const { id, model } = this.options.resolver;
    return {
      at: new Date().toISOString(), resolver, ...(resolver === "ai" ? { provider: id, ...(model ? { model } : {}) } : {}),
      outcome, contextHash: unknown.contextHash, ...(usage ? { usage } : {}),
    };
  }

  private save(unknown: Unknown): Unknown {
    this.options.store.saveUnknown(unknown);
    this.emit(unknown);
    return unknown;
  }

  private emit(unknown: Unknown): void {
    this.options.onEvent?.({ type: "unknown", at: new Date().toISOString(), unknown: structuredClone(unknown) });
  }

  /** Same question asked twice in a run: same answer, and its cost is counted only once. */
  private share(result: ResolutionResult, raised: Unknown): ResolutionResult {
    const unknown: Unknown = { ...structuredClone(raised), status: result.unknown.status, attempts: structuredClone(result.unknown.attempts) };
    if ("skipped" in result) return { unknown, skipped: result.skipped };
    const outcome = structuredClone(result.outcome);
    return { unknown, outcome: { ...outcome, usage: noCalls(), ...(outcome.kind === "resolved" ? { cached: true } : {}) } as ResolutionOutcome };
  }
}

const ATTEMPT_OUTCOME: Record<ResolutionOutcome["kind"], AttemptOutcome> = {
  resolved: "accepted", invalid: "rejected-invalid", failed: "failed", "budget-exceeded": "budget-exceeded", cancelled: "cancelled",
};

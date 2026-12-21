import { parseOutput } from "../aiUsage.js";
import type { ResolutionBudget, ResolutionOutcome, ResolutionTask, ResolverCapabilities, UnknownResolver } from "../contracts/index.js";
import type { ProviderConfig } from "../types.js";
import { buildPrompt, buildRepairPrompt, parseAnswer, redact, taskProblems } from "./prompt.js";
import { runCli, type CliResult } from "./process.js";
import { locateProvider, PROVIDER_PROFILES, type ProviderCli } from "./providers.js";
import { addUsage, measured, noCalls, usageOfCall } from "./usage.js";

/** Whatever the budget says, an answer is never repaired more than this. */
export const MAX_REPAIRS = 3;

export interface CliResolverOptions {
  /** Provider as configured in ai.yaml. Only `type`, `command` and `env` are used. */
  config: ProviderConfig;
  /** Name in ai.yaml. Default: the provider type. It is the `provider` of consents and attempts. */
  id?: string;
  model?: string;
  /** Copilot only: soft limit per call, in AI credits. */
  maxAiCredits?: number;
  signal?: AbortSignal;
}

/** Resolver over an installed AI CLI, with no tools, no repository and no write access. */
export class CliResolver implements UnknownResolver {
  readonly capabilities: ResolverCapabilities;
  readonly notes: readonly string[];

  private constructor(readonly id: string, readonly model: string | undefined, private readonly cli: ProviderCli, private readonly maxAiCredits: number | undefined) {
    const profile = PROVIDER_PROFILES[cli.provider];
    this.capabilities = { ...profile.capabilities };
    this.notes = profile.notes;
  }

  /** Throws ResolverUnavailableError if the CLI is missing or cannot run without tools. */
  static async create(options: CliResolverOptions): Promise<CliResolver> {
    const cli = await locateProvider(options.config, options.signal);
    return new CliResolver(options.id ?? cli.provider, options.model, cli, options.maxAiCredits);
  }

  /**
   * One call plus at most `budget.maxRepairs` repairs of an invalid answer. `timeoutMs` covers the
   * whole task. A provider error is never repaired: asking again would not fix it.
   */
  async resolve(task: ResolutionTask, budget: ResolutionBudget, signal?: AbortSignal): Promise<ResolutionOutcome> {
    let usage = noCalls();
    if (signal?.aborted) return { kind: "cancelled", usage };
    if (!(budget.maxCalls >= 1) || !(budget.timeoutMs > 0) || (budget.maxCostUsd !== undefined && !(budget.maxCostUsd > 0))) return { kind: "budget-exceeded", usage };
    const problems = taskProblems(task);
    if (problems.length) return { kind: "failed", error: problems.join("; "), usage };

    const repairs = Math.min(MAX_REPAIRS, Math.max(0, Math.floor(budget.maxRepairs) || 0));
    const deadline = performance.now() + budget.timeoutMs;
    let prompt = buildPrompt(task);
    for (let repair = 0; ; repair++) {
      const spent = measured(usage.costUsd) ?? 0;
      const startedAt = performance.now();
      const timeoutMs = Math.min(2 ** 31 - 1, Math.floor(deadline - startedAt));
      if (timeoutMs < 1) return { kind: "budget-exceeded", usage };
      const args = this.cli.args({
        ...(this.model ? { model: this.model } : {}),
        ...(budget.maxCostUsd !== undefined ? { maxCostUsd: budget.maxCostUsd - spent } : {}),
        ...(this.maxAiCredits !== undefined ? { maxAiCredits: this.maxAiCredits } : {}),
      });
      const result = await runCli({ path: this.cli.path, args, stdin: prompt, env: this.cli.env, timeoutMs }, signal);
      if (result.end === "not-started") return { kind: "failed", error: `could not start ${this.id}`, usage };
      const answer = parseOutput(this.cli.provider, result.stdout);
      usage = addUsage(usage, usageOfCall(answer.usage, this.id, performance.now() - startedAt));
      if (result.end === "cancelled") return { kind: "cancelled", usage };
      if (result.end === "timeout" || stoppedByCost(result.stdout)) return { kind: "budget-exceeded", usage };
      if (result.end === "output-too-large") return { kind: "failed", error: `${this.id} returned too much output`, usage };
      if (result.code !== 0 || answer.isError) return { kind: "failed", error: this.failure(result, answer.error, task), usage };

      const parsed = parseAnswer(answer.text, task);
      if (parsed.kind === "valid") return { kind: "resolved", output: parsed.output, usage, cached: false };
      if (parsed.kind === "unresolved") return { kind: "failed", error: "the fragments are not enough to answer", usage };
      if (repair >= repairs) return { kind: "invalid", errors: parsed.errors, usage };
      if (budget.maxCostUsd !== undefined) {
        const cost = measured(usage.costUsd);
        if (cost === undefined || cost >= budget.maxCostUsd) return { kind: "budget-exceeded", usage };
      }
      if (signal?.aborted) return { kind: "cancelled", usage };
      prompt = buildRepairPrompt(task, answer.text, parsed.errors);
    }
  }

  /** Short reason without source code: a CLI may echo its input when it fails. */
  private failure(result: CliResult, reported: string | undefined, task: ResolutionTask): string {
    let detail = reported ?? result.stderr.split(/\r?\n/).find((l) => /\berror\b/i.test(l)) ?? "";
    for (const line of [task.instructions, ...task.fragments.map((f) => f.text)].flatMap((t) => t.split("\n"))) {
      const text = line.trim();
      if (text.length >= 8) detail = detail.replaceAll(text, "<context>");
    }
    detail = redact(detail).trim().slice(0, 200);
    return `${this.id} failed (exit ${result.code ?? "?"})${detail ? `: ${detail}` : ""}`;
  }
}

/** Claude Code ends with this result when it notices that `--max-budget-usd` was passed. */
const stoppedByCost = (stdout: string): boolean =>
  stdout.split("\n").some((line) => {
    if (!line.includes("error_max_budget_usd")) return false;
    try {
      const event = JSON.parse(line) as { type?: string; subtype?: string };
      return event.type === "result" && event.subtype === "error_max_budget_usd";
    } catch {
      return false;
    }
  });

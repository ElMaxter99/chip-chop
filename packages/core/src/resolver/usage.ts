import type { AiUsage } from "../aiUsage.js";
import type { Measurement, UsageReport } from "../contracts/index.js";
import { unmeasuredUsage, usageFromLegacy } from "../metrics/recorder.js";

/** No call was made: the only measured number is that zero. */
export const noCalls = (): UsageReport => ({ ...unmeasuredUsage(), calls: { status: "measured", value: 0, unit: "count", source: "chip-chop" } });

/** One CLI invocation. Tokens the CLI left at zero are not-reported: a real answer always costs tokens. */
export function usageOfCall(usage: AiUsage | null, provider: string, durationMs: number): UsageReport {
  const report = usageFromLegacy(usage, provider, 1);
  report.durationMs = { status: "measured", value: Math.max(0, Math.round(durationMs)), unit: "ms", source: "performance.now" };
  if (usage && usage.input + usage.output + usage.cacheRead + usage.cacheWrite === 0) {
    const missing: Measurement = { status: "not-reported", reason: `${provider} did not report usage` };
    report.inputTokens = missing;
    report.outputTokens = missing;
  }
  return report;
}

export const measured = (m: Measurement): number | undefined => (m.status === "measured" ? m.value : undefined);

/** Adds two reports. A total with a missing part is not-reported, never a partial sum. */
export function addUsage(a: UsageReport, b: UsageReport): UsageReport {
  if (measured(a.calls) === 0) return b;
  if (measured(b.calls) === 0) return a;
  const add = (x: Measurement, y: Measurement): Measurement => {
    if (x.status === "measured" && y.status === "measured") return { ...x, value: x.value + y.value };
    if (x.status === "not-measured" && y.status === "not-measured") return x;
    if (x.status !== "measured" && y.status !== "measured") return x.status === "not-reported" ? x : y;
    return { status: "not-reported", reason: "only some of the calls reported it" };
  };
  return {
    calls: add(a.calls, b.calls), inputTokens: add(a.inputTokens, b.inputTokens), outputTokens: add(a.outputTokens, b.outputTokens),
    costUsd: add(a.costUsd, b.costUsd), aiCredits: add(a.aiCredits, b.aiCredits), durationMs: add(a.durationMs, b.durationMs),
  };
}

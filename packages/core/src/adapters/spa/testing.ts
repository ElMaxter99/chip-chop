// What an analysis says, in words that a test can compare. Test support only.
import type { AnalyzeOutput, FrameworkAdapter, RelPath } from "../../contracts/index.js";
import { memoryTree } from "../../contracts/testing/fakes.js";
import { sampleRevision } from "../../contracts/testing/fixtures.js";

export const analyzeFiles = (adapter: FrameworkAdapter, files: Record<RelPath, string>): Promise<AnalyzeOutput> => adapter.analyze({ revision: sampleRevision(), tree: memoryTree("1".repeat(40), files) });

/** The name of the parameters is not part of the truth, except in the addresses of the app. */
const shape = (url: string): string => url.replace(/:\w+/g, ":id");

export function summary({ inventory }: AnalyzeOutput) {
  const names = new Map(inventory.components.map((c) => [c.id, c.name]));
  const paths = new Map(inventory.routes.map((r) => [r.id, r.path]));
  const calls = new Map(inventory.services.flatMap((s) => s.calls.map((c) => [c.id, `${c.method} ${shape(c.urlPattern)}`])));
  return {
    routes: inventory.routes.filter((r) => !r.abstract).map((r) => (r.redirectTo ? `${r.path} → ${r.redirectTo}` : `${r.path}: ${r.componentIds.map((id) => names.get(id)).sort().join(", ")}`)).sort(),
    calls: [...new Set(calls.values())].sort(),
    actions: inventory.actions.map((a) => ({
      component: names.get(a.componentId), event: a.event, handler: a.handler, ...a.locator, destructive: a.destructive,
      targets: a.candidateTargets.map((t) => (t.kind === "route" ? paths.get(t.routeId)! : t.kind === "request" ? calls.get(t.serviceCallId)! : t.kind === "modal" ? `modal ${names.get(t.componentId)}` : "?")).sort(),
    })),
  };
}

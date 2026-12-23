import type { AdapterDetection, Confidence, FrameworkAdapter, SourceTree } from "../contracts/index.js";
import { AngularAdapter } from "./angular/angular-adapter.js";
import { AngularJsAdapter } from "./angularjs/angularjs-adapter.js";
import { ReactAdapter } from "./react/react-adapter.js";

/** Adapters by order of preference. */
export function createAdapters(): FrameworkAdapter[] {
  return [new AngularJsAdapter(), new AngularAdapter(), new ReactAdapter()];
}

export interface AdapterMatch {
  adapter: FrameworkAdapter;
  detection: AdapterDetection;
}

const WEIGHT: Record<Confidence, number> = { high: 3, medium: 2, low: 1 };

/** Best adapter for a revision; undefined when none applies. A tie keeps the order of the list. */
export async function selectAdapter(tree: SourceTree, adapters: FrameworkAdapter[] = createAdapters()): Promise<AdapterMatch | undefined> {
  let best: AdapterMatch | undefined;
  for (const adapter of adapters) {
    const detection = await adapter.detect(tree);
    if (detection && (!best || WEIGHT[detection.confidence] > WEIGHT[best.detection.confidence])) best = { adapter, detection };
  }
  return best;
}

export const adapterById = (id: string, adapters: FrameworkAdapter[] = createAdapters()): FrameworkAdapter | undefined => adapters.find((a) => a.id === id);

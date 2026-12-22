// The W8 acceptance suite with this explorer and the real modules around it: runtime (W2), mocks (W3), snapshot store and comparator (W5).
import { RevisionComparator } from "../compare-v2/index.js";
import { StatefulMockEngine, demoNetworkPolicy } from "../mocks/index.js";
import { v2Acceptance } from "../qa/acceptance.js";
import { qaDoubles } from "../qa/harness.js";
import { GitRuntimeProvider } from "../runtime/index.js";
import { DiskSnapshotStore } from "../snapshots/index.js";
import { PlaywrightExplorer } from "./index.js";

v2Acceptance("w2 + w3 + w4 + w5", (projectDir) => ({
  ...qaDoubles(), runtime: new GitRuntimeProvider(), mocks: new StatefulMockEngine(), policy: (staticFiles) => demoNetworkPolicy({ staticFiles }),
  explorer: new PlaywrightExplorer(), store: new DiskSnapshotStore(projectDir), comparator: new RevisionComparator(), comparesPixels: true,
}));

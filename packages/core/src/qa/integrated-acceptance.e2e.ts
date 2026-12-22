// The acceptance suite with the real modules that are already merged: runtime (W2), mocks and policy (W3), explorer (W4), snapshot store and comparator (W5).
import { RevisionComparator } from "../compare-v2/index.js";
import { PlaywrightExplorer } from "../explorer/index.js";
import { StatefulMockEngine, demoNetworkPolicy } from "../mocks/index.js";
import { GitRuntimeProvider } from "../runtime/index.js";
import { DiskSnapshotStore } from "../snapshots/index.js";
import { v2Acceptance } from "./acceptance.js";
import { qaDoubles } from "./harness.js";

v2Acceptance("w2 + w3 + w4 + w5", (projectDir) => ({
  ...qaDoubles(), runtime: new GitRuntimeProvider(), mocks: new StatefulMockEngine(), policy: (staticFiles) => demoNetworkPolicy({ staticFiles }), explorer: new PlaywrightExplorer(),
  store: new DiskSnapshotStore(projectDir), comparator: new RevisionComparator(), comparesPixels: true,
}));

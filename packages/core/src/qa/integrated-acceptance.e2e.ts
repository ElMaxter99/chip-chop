// The acceptance suite with the real modules that are already merged: mocks and policy (W3), snapshot store and comparator (W5).
// Runtime (W2) and explorer (W4) are still the QA doubles: replace them here as they land.
import { RevisionComparator } from "../compare-v2/index.js";
import { StatefulMockEngine, demoNetworkPolicy } from "../mocks/index.js";
import { DiskSnapshotStore } from "../snapshots/index.js";
import { v2Acceptance } from "./acceptance.js";
import { qaDoubles } from "./harness.js";

v2Acceptance("w3 + w5", (projectDir) => ({
  ...qaDoubles(), mocks: new StatefulMockEngine(), policy: (staticFiles) => demoNetworkPolicy({ staticFiles }),
  store: new DiskSnapshotStore(projectDir), comparator: new RevisionComparator(), comparesPixels: true,
}));

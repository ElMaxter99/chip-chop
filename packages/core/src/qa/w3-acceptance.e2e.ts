// The acceptance suite with the real mock engine and policy (W3). Runtime, explorer, store and comparator are still the QA doubles.
import { StatefulMockEngine, demoNetworkPolicy } from "../mocks/index.js";
import { v2Acceptance } from "./acceptance.js";
import { qaDoubles } from "./harness.js";

v2Acceptance("w3 mocks", () => ({ ...qaDoubles(), mocks: new StatefulMockEngine(), policy: (staticFiles) => demoNetworkPolicy({ staticFiles }) }));

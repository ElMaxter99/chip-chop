// The acceptance suite over the QA doubles. When W2–W5 are integrated, add a call with the real ports:
//   v2Acceptance("engine v2", () => ({ runtime: …, mocks: …, policy: (staticFiles) => …, explorer: …, store: …, comparator: …, comparesPixels: true, aiCalls: … }));
import { v2Acceptance } from "./acceptance.js";
import { qaDoubles } from "./harness.js";

v2Acceptance("doubles", qaDoubles);

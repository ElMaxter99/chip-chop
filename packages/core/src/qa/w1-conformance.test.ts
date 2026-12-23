// The real AngularJS analyzer (W1) against the hand-written truth of the QA fixture, one case per revision.
import { createAdapters } from "../adapters/registry.js";
import { adapterConformance } from "../contracts/testing/conformance.js";
import { qaAdapterCases } from "./fixture.js";

adapterConformance(() => createAdapters().find((a) => a.id === "angularjs")!, qaAdapterCases());

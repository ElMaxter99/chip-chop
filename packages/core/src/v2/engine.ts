import type {
  BuildRecipe, Diagnostic, ExecutionConsent, ExplorationLimits, FixtureSet, AppInventory, PipelineEvent, ProjectRevision, PublishOutcome,
  RevisionSnapshot, RuntimeSessionInfo, UnisolatedConsent, Unknown, UnknownId, ResolutionTask,
} from "../contracts/index.js";
import type { DemoSession } from "../demo/index.js";
import type { ResolutionResult, ResolutionSession } from "../resolver/index.js";

// What W7 needs from the v2 engine: the part of `pipeline-v2.ts` (W0) that the commands and the local app call.
// It is a port: `create.ts` connects the real one and the tests replace it.

export interface PreparedRevision {
  revision: ProjectRevision;
  recipe: BuildRecipe;
  commands: string[];
  inventory: AppInventory;
  fixtures: FixtureSet;
  unknowns: Unknown[];
  diagnostics: Diagnostic[];
}
interface Run {
  projectDir: string;
  prepared: PreparedRevision;
  fixtures?: FixtureSet;
  unisolatedConsent?: UnisolatedConsent;
  signal?: AbortSignal;
  onEvent?: (event: PipelineEvent) => void;
  log?: (line: string) => void;
}
export interface RevisionDemo { info(): RuntimeSessionInfo; demo: DemoSession; close(): Promise<void> }
export interface CaptureResult { snapshot: RevisionSnapshot; published?: PublishOutcome; reused: boolean; unknowns: Unknown[]; runtime?: RuntimeSessionInfo }
/** The only step that may call AI, and only when `askAi` asks. It applies nothing. */
export interface ResolveResult { results: ResolutionResult[]; tasks: ResolutionTask[] }
export interface V2Engine {
  prepareRevision(input: { projectDir: string; ref: string; scenario?: string; signal?: AbortSignal; onEvent?: (event: PipelineEvent) => void }): Promise<PreparedRevision>;
  openRevisionDemo(input: Run & { consent: ExecutionConsent; headed?: boolean }): Promise<RevisionDemo>;
  captureRevision(input: Run & { consent?: ExecutionConsent; limits?: Partial<ExplorationLimits>; reuse?: boolean }): Promise<CaptureResult>;
  resolveUnknowns(input: {
    projectDir: string; revision: ProjectRevision; unknowns: readonly Unknown[]; session: ResolutionSession; authorized?: readonly UnknownId[]; signal?: AbortSignal;
  }): Promise<ResolveResult>;
}

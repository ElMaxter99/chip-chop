import { CONTRACTS_VERSION, contentHash, transitionId, unknownId } from "../contracts/index.js";
import type {
  CanonicalAction, Coverage, CoverageCount, Diagnostic, FragmentRef, InventoryRoute, MockEvent, ObservationStatus, ObservedState, ObservedTransition, RouteId,
  StateId, TransitionOutcome, Unknown, UnknownCategory,
} from "../contracts/index.js";

/** From less to more known: a state never goes back. */
const RANK: Record<ObservationStatus, number> = { discovered: 0, unsupported: 1, unreachable: 2, blocked: 3, verified: 4 };

/** What the run has observed so far. Knows nothing about browsers. */
export class ObservedGraph {
  private readonly states = new Map<StateId, ObservedState>();
  private readonly transitions = new Map<string, ObservedTransition>();
  private readonly questions = new Map<string, Unknown>();
  private readonly notes = new Map<string, Diagnostic>();

  constructor(private readonly routes: readonly InventoryRoute[]) {}

  state(id: StateId): ObservedState | undefined { return this.states.get(id); }
  transition(id: string): ObservedTransition | undefined { return this.transitions.get(id); }
  get size(): number { return this.states.size; }
  allStates(): ObservedState[] { return [...this.states.values()]; }
  allTransitions(): ObservedTransition[] { return [...this.transitions.values()]; }
  unknowns(): Unknown[] { return [...this.questions.values()]; }
  diagnostics(): Diagnostic[] { return [...this.notes.values()]; }

  /** True when the state is new or is now better known. */
  observe(state: ObservedState): boolean {
    const known = this.states.get(state.id);
    if (known && RANK[known.status] >= RANK[state.status]) return false;
    const { blockedBy: _old, ...rest } = known ?? state;
    this.states.set(state.id, { ...rest, ...state, evidence: [...new Set([...(known?.evidence ?? []), ...state.evidence])] });
    return true;
  }

  /** One more execution of an action. The result is reproducible while every execution ends the same way. */
  record(step: { from: StateId; action: CanonicalAction; outcome: TransitionOutcome; to?: StateId; preconditions: string[]; origin: "runtime" | "manual"; evidence: string[] }): ObservedTransition {
    const id = transitionId(step.from, step.action);
    const before = this.transitions.get(id);
    const { to, ...rest } = step;
    if (!before || before.origin === "static") {
      const made: ObservedTransition = { id, ...rest, ...(to ? { to } : {}), reproducible: "untested", attempts: 1 };
      this.transitions.set(id, made);
      return made;
    }
    before.attempts++;
    const same = before.to === to && before.outcome.kind === step.outcome.kind;
    if (!same) before.reproducible = "no";
    else if (before.reproducible === "untested") before.reproducible = "yes";
    // A result is worth more than a failure, but the disagreement stays written down.
    if (isFailure(before) && step.outcome.kind !== "failed" && step.outcome.kind !== "blocked") {
      before.outcome = step.outcome;
      if (to) before.to = to;
    }
    return before;
  }

  /** The replay of a known path went through this transition again. */
  replayed(id: string, same: boolean): void {
    const known = this.transitions.get(id);
    if (!known) return;
    known.attempts++;
    if (!same) known.reproducible = "no";
    else if (known.reproducible === "untested") known.reproducible = "yes";
  }

  /** Only what the code says: nobody has done it. */
  predict(from: StateId, action: CanonicalAction, to: StateId | undefined, evidence: string[]): void {
    const id = transitionId(from, action);
    if (this.transitions.has(id)) return;
    this.transitions.set(id, { id, from, ...(to ? { to } : {}), action, preconditions: [], outcome: { kind: to ? "navigated" : "no-change" }, origin: "static", reproducible: "untested", attempts: 0, evidence });
  }

  /** Same question, one entry: it gathers everything it blocks and keeps the worst severity. */
  ask(unknown: Unknown, blocks: { state?: StateId; route?: RouteId } = {}): boolean {
    const known = this.questions.get(unknown.id);
    const merged = structuredClone(known ?? unknown);
    if (known && unknown.severity === "blocker") merged.severity = "blocker";
    const add = (list: string[] | undefined, item: string | undefined): string[] | undefined => (item ? [...new Set([...(list ?? []), item])] : list);
    const [states, routes] = [add(merged.blocks.states, blocks.state), add(merged.blocks.routes, blocks.route)];
    merged.blocks = { ...merged.blocks, ...(states ? { states } : {}), ...(routes ? { routes } : {}) };
    this.questions.set(unknown.id, merged);
    return !known;
  }

  note(level: Diagnostic["level"], code: string, message: string, evidence: string[] = []): void {
    const key = `${code} ${message}`;
    if (!this.notes.has(key)) this.notes.set(key, { level, code, message: message.slice(0, 500), ...(evidence.length ? { evidence } : {}) });
  }

  /** The best that is known of a route, looking at every state that shows it. */
  routeStatus(route: RouteId): ObservationStatus {
    return this.allStates().filter((s) => s.routeId === route).map((s) => s.status).sort((a, b) => RANK[b] - RANK[a])[0] ?? "discovered";
  }

  coverage(events: readonly MockEvent[], extraBlocked: number): Coverage {
    const all = this.allTransitions();
    const count = (kind: MockEvent["decision"]): number => events.filter((e) => e.decision === kind).length;
    return {
      routes: tally(this.routes.map((r) => this.routeStatus(r.id))),
      states: tally(this.allStates().map((s) => s.status)),
      transitions: {
        total: all.length,
        replayed: all.filter((t) => t.origin !== "static" && !isFailure(t)).length,
        failed: all.filter((t) => t.outcome.kind === "failed").length,
        blocked: all.filter((t) => t.outcome.kind === "blocked").length,
        staticOnly: all.filter((t) => t.origin === "static").length,
      },
      requests: { mocked: count("fulfill"), blocked: count("blocked") - extraBlocked, passthrough: count("passthrough") },
    };
  }
}

const isFailure = (t: ObservedTransition): boolean => t.outcome.kind === "failed" || t.outcome.kind === "blocked";

function tally(statuses: ObservationStatus[]): CoverageCount {
  const count: CoverageCount = { total: statuses.length, discovered: 0, verified: 0, blocked: 0, unreachable: 0, unsupported: 0 };
  for (const s of statuses) count[s]++;
  return count;
}

/** A question for a person: the explorer has no source code to show, only where to look. */
export function openQuestion(category: UnknownCategory, summary: string, fragments: FragmentRef[], severity: Unknown["severity"], evidence: string[] = []): Unknown {
  return {
    schemaVersion: CONTRACTS_VERSION, id: unknownId(category, fragments), category, summary: summary.slice(0, 300), producer: "w4:explorer", fragments, evidence,
    blocks: {}, severity, status: "open", contextHash: contentHash(fragments), attempts: [],
  };
}

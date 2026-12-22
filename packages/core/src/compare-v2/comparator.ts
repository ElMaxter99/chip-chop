import { CONTRACTS_VERSION, assertContract, canonicalJson, contentHash } from "../contracts/index.js";
import type {
  AppInventory, CaptureRef, ComparisonOptions, ComparisonReport, Diagnostic, NonComparableCode, ObservedState, ObservedTransition,
  RenameCandidate, RevisionSnapshot, SnapshotComparator, StateDiff, StateId, StatePair,
} from "../contracts/index.js";
import { diffPngs } from "../imagediff.js";
import { expandAliases } from "./aliases.js";
import { loadConsoleErrors, loadPng, loadRequests, loadText, type Loaded, type Reader } from "./evidence.js";
import { absenceDoubt, actionWithdrawn, makeSide, twinTransitionId, wasObserved, type Side } from "./observation.js";
import { checkScenario, type FixturePair, type ScenarioCheck } from "./scenario.js";

export interface ComparatorDeps {
  /** Fixture sets of both snapshots. With them, a changed endpoint only affects the states that call it. */
  fixtures?: FixturePair;
  now?: () => Date;
}

/** Same defaults as config.yaml `compare`. */
const PIXEL_THRESHOLD = 0.1;
const MIN_RENAME_SCORE = 0.5;

type Report = ComparisonReport;
type SideName = "base" | "head";

/** Compares two snapshots by state, viewport and observed transition. No AI, no network, no capture. */
export class RevisionComparator implements SnapshotComparator {
  readonly id = "revision-comparator";
  readonly version = "1.0.0";

  constructor(private readonly deps: ComparatorDeps = {}) {}

  async compare(base: RevisionSnapshot, head: RevisionSnapshot, options: ComparisonOptions): Promise<ComparisonReport> {
    if (base.revision.repoId !== head.revision.repoId) throw new Error("the snapshots belong to different repositories");
    const run = new ComparisonRun(base, head, options, this.deps);
    return assertContract("comparison", await run.execute());
  }
}

export function comparisonId(base: RevisionSnapshot, head: RevisionSnapshot): string {
  const scenario = base.scenario.id.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
  const keys = contentHash({ base: base.key, head: head.key }).slice(7, 15);
  return `${base.key.commit.slice(0, 7)}__${head.key.commit.slice(0, 7)}__${scenario}__${keys}`;
}

class ComparisonRun {
  private readonly report: Report;
  private readonly scenario: ScenarioCheck;
  private readonly reasons = new Map<string, { code: NonComparableCode; detail: string; states: Set<StateId> }>();
  private base!: Side;
  private head!: Side;

  constructor(private readonly b: RevisionSnapshot, private readonly h: RevisionSnapshot, private readonly options: ComparisonOptions, deps: ComparatorDeps) {
    this.scenario = checkScenario(b, h, deps.fixtures);
    this.report = {
      schemaVersion: CONTRACTS_VERSION,
      id: comparisonId(b, h),
      base: b.key, head: h.key,
      generatedAt: (deps.now?.() ?? new Date()).toISOString(),
      status: b.status === "complete" && h.status === "complete" ? "complete" : "partial",
      comparable: true, nonComparable: [], pairs: [], added: [], removed: [], renamed: [], notObserved: [], blocked: [], diffs: [],
      transitions: { added: [], removed: [], changed: [] },
      summary: { identical: 0, visualOnly: 0, structural: 0, behavioral: 0, added: 0, removed: 0, renamed: 0, notObserved: 0, blocked: 0, incomparable: 0 },
      diagnostics: [],
    };
  }

  async execute(): Promise<Report> {
    this.base = makeSide(this.b, await this.loadInventory(this.b, "base"));
    this.head = makeSide(this.h, await this.loadInventory(this.h, "head"));
    this.checkConditions();
    await this.findOtherData();
    this.matchStates();
    await this.compareMatched();
    this.classifyUnmatched();
    this.proposeRenames();
    this.compareTransitions();
    return this.finish();
  }

  private warn(code: string, message: string, level: Diagnostic["level"] = "warning"): void {
    this.report.diagnostics.push({ level, code, message });
  }

  /** Reason that applies to the whole comparison. */
  private rejectAll(code: NonComparableCode, detail: string): void {
    this.report.comparable = false;
    this.report.nonComparable.push({ code, detail });
  }

  private rejectStates(code: NonComparableCode, detail: string, ids: StateId[]): void {
    const key = `${code}|${detail}`;
    const reason = this.reasons.get(key) ?? { code, detail, states: new Set() };
    for (const id of ids) reason.states.add(id);
    this.reasons.set(key, reason);
  }

  private async loadInventory(snapshot: RevisionSnapshot, side: SideName): Promise<AppInventory | undefined> {
    try {
      const data = await this.options.readArtifact(snapshot, snapshot.inventory.path);
      const inventory = assertContract("inventory", JSON.parse(Buffer.from(data).toString("utf8")));
      if (inventory.commit !== snapshot.key.commit) throw new Error("belongs to another commit");
      return inventory;
    } catch {
      this.warn("inventory-unavailable", `No se pudo leer el inventario de ${side}: las altas y retiradas se deducen solo de la cobertura.`);
      return undefined;
    }
  }

  private checkConditions(): void {
    // The recipe and the viewports are not here: a revision may build differently (that is a
    // change of the app), and viewports are checked one by one.
    const conditions = (s: RevisionSnapshot): Record<string, unknown> => {
      const { browser, os, locale, timezone, fixedTime, seed, configHash } = s.environment;
      return { navegador: `${browser.name} ${browser.version}`, sistema: `${os.platform} ${os.release ?? ""}`.trim(), idioma: locale, "zona horaria": timezone, "hora fija": fixedTime, semilla: seed, "configuración de captura": configHash };
    };
    const [b, h] = [conditions(this.b), conditions(this.h)];
    const changed = Object.keys(b).filter((k) => b[k] !== h[k]);
    if (changed.length) this.rejectAll("environment-mismatch", `Condiciones de captura distintas: ${changed.map((k) => `${k} (${String(b[k])} → ${String(h[k])})`).join(", ")}.`);
    if (this.b.environment.buildRecipeHash !== this.h.environment.buildRecipeHash) {
      this.warn("build-recipe-changed", "Las revisiones se construyen con recetas distintas (dependencias, Node u órdenes); puede explicar parte de los cambios.", "info");
    }
    if (this.scenario.kind === "different") this.rejectAll(this.scenario.code, this.scenario.detail);
    for (const [side, s] of [["base", this.b], ["head", this.h]] as const) {
      if (s.status === "failed") this.rejectAll("snapshot-incomplete", `La captura de ${side} falló.`);
      else if (s.status !== "complete") this.warn("snapshot-partial", `La captura de ${side} está incompleta (${s.status}): el informe es parcial.`);
    }
  }

  private async findOtherData(): Promise<void> {
    if (this.scenario.kind !== "adapted") return;
    const { answersDiffer } = this.scenario;
    for (const side of [this.base, this.head]) {
      for (const state of side.states.values()) {
        const requests = await Promise.all(state.captures.map((c) => loadRequests(this.options.readArtifact, side.snapshot, c.requests)));
        if (!requests.length || requests.some((r) => r.status !== "ok" || answersDiffer(r.value))) side.otherData.add(state.id);
      }
    }
  }

  private matchStates(): void {
    const { base, head } = this;
    const pair = (b: StateId, h: StateId): void => { base.twin.set(b, h); head.twin.set(h, b); };
    for (const id of base.states.keys()) if (head.states.has(id)) pair(id, id);
    const aliases = expandAliases({ routes: {}, states: this.options.aliases ?? {} }, this.b, this.h);
    for (const [from, to] of Object.entries(aliases)) {
      if (from === to || !base.states.has(from)) continue;
      if (!head.states.has(to)) this.warn("alias-target-missing", `El alias ${from} → ${to} apunta a un estado que no está en head.`);
      else if (base.twin.has(from) || head.twin.has(to)) this.warn("alias-ignored", `El alias ${from} → ${to} choca con otra pareja y se ignora.`);
      else {
        pair(from, to);
        this.report.renamed.push({ baseId: from, headId: to, status: "confirmed", source: "alias" });
      }
    }
  }

  private async compareMatched(): Promise<void> {
    for (const b of this.b.states) {
      const h = this.head.states.get(this.base.twin.get(b.id) ?? "");
      if (!h) continue;
      const usable = [this.noteUnverified(b, "base"), this.noteUnverified(h, "head")];
      if (usable.includes(false)) continue;
      const viewports = new Set([
        ...this.b.environment.viewports.filter((v) => this.h.environment.viewports.some((o) => o.name === v.name)).map((v) => v.name),
        ...b.captures.map((c) => c.viewport), ...h.captures.map((c) => c.viewport),
      ]);
      for (const viewport of viewports) await this.comparePair(b, h, viewport);
    }
  }

  /** Records a state that was not verified; true when it was. */
  private noteUnverified(state: ObservedState, side: SideName): boolean {
    if (state.status === "verified") return true;
    if (state.status === "blocked") this.report.blocked.push({ stateId: state.id, side, unknownIds: state.blockedBy ?? [] });
    else this.report.notObserved.push({ stateId: state.id, side, reason: `sin verificar (${state.status})` });
    return false;
  }

  private async comparePair(b: ObservedState, h: ObservedState, viewport: string): Promise<void> {
    const pair: StatePair = { baseId: b.id, headId: h.id, viewport, matchedBy: b.id === h.id ? "id" : "alias", classification: "incomparable" };
    this.report.pairs.push(pair);
    const reject = (code: NonComparableCode, detail: string): void => this.rejectStates(code, detail, [b.id, h.id]);
    const find = (s: ObservedState): CaptureRef | undefined => s.captures.find((c) => c.viewport === viewport);
    const [bc, hc] = [find(b), find(h)];
    const both = <T>(fn: (read: Reader, s: RevisionSnapshot, path?: string) => Promise<Loaded<T>>, kind: Exclude<keyof CaptureRef, "viewport">) =>
      Promise.all([fn(this.options.readArtifact, this.b, bc?.[kind]), fn(this.options.readArtifact, this.h, hc?.[kind])]);

    // Requests do not depend on pixels: they stay as evidence even when the pair is incomparable.
    const requests = await both(loadRequests, "requests");
    const diff: StateDiff = { baseId: b.id, headId: h.id, viewport };
    if (requests[0].status === "ok" && requests[1].status === "ok") {
      const [before, after] = [requests[0].value, requests[1].value];
      const services = { requestsAdded: after.filter((r) => !before.includes(r)), requestsRemoved: before.filter((r) => !after.includes(r)) };
      if (services.requestsAdded.length || services.requestsRemoved.length) diff.services = services;
    }
    const comparable = this.report.comparable && this.sameViewport(viewport, reject) && this.sameBackend(requests, reject);
    if (comparable) pair.classification = await this.classify(diff, b, h, both, requests, reject);
    if (diff.visual || diff.structure || diff.behavior || diff.services) this.report.diffs.push(diff);
  }

  private sameViewport(name: string, reject: (code: NonComparableCode, detail: string) => void): boolean {
    const [b, h] = [this.b, this.h].map((s) => s.environment.viewports.find((v) => v.name === name));
    if (b && h && canonicalJson(b) === canonicalJson(h)) return true;
    reject("viewport-mismatch", b && h
      ? `La ventana «${name}» mide ${b.width}×${b.height}@${b.deviceScaleFactor} en base y ${h.width}×${h.height}@${h.deviceScaleFactor} en head.`
      : `La ventana «${name}» solo se capturó en ${b ? "base" : "head"}.`);
    return false;
  }

  private sameBackend(requests: Loaded<string[]>[], reject: (code: NonComparableCode, detail: string) => void): boolean {
    if (this.scenario.kind !== "adapted") return true;
    const { code, detail, touches } = this.scenario;
    // Without the list of requests nobody can say that the state is unaffected.
    if (requests.every((r) => r.status === "ok" && !touches(r.value))) return true;
    reject(code, detail);
    return false;
  }

  private async classify(
    diff: StateDiff, b: ObservedState, h: ObservedState,
    both: <T>(fn: (read: Reader, s: RevisionSnapshot, path?: string) => Promise<Loaded<T>>, kind: "png" | "aria" | "dom" | "console") => Promise<[Loaded<T>, Loaded<T>]>,
    requests: Loaded<string[]>[], reject: (code: NonComparableCode, detail: string) => void,
  ): Promise<StatePair["classification"]> {
    const png = await both(loadPng, "png");
    if (png[0].status !== "ok" || png[1].status !== "ok") {
      png.forEach((p, i) => {
        if (p.status !== "ok") reject("snapshot-incomplete", `Sin captura válida en ${i ? "head" : "base"} (${diff.viewport})${p.status === "unreadable" ? `: ${p.reason}` : ""}.`);
      });
      return "incomparable";
    }
    const visualChanged = await this.comparePixels(diff, png[0].value, png[1].value);

    const aria = await both(loadText, "aria");
    const dom = await both(loadText, "dom");
    const consoleErrors = await both(loadConsoleErrors, "console");
    const differs = ([x, y]: Loaded<string>[]): boolean | undefined => (x?.status === "ok" && y?.status === "ok" ? x.value !== y.value : undefined);
    const [ariaChanged, domChanged] = [differs(aria), differs(dom)];
    if (ariaChanged || domChanged) diff.structure = { ariaChanged: ariaChanged ?? false, ...(domChanged === undefined ? {} : { domChanged }) };
    if (consoleErrors[0].status === "ok" && consoleErrors[1].status === "ok") {
      const before = consoleErrors[0].value;
      const consoleErrorsAdded = consoleErrors[1].value.filter((e) => !before.includes(e));
      if (consoleErrorsAdded.length) diff.behavior = { consoleErrorsAdded };
    }

    if (diff.behavior || diff.services) return "behavioral";
    if (diff.structure) return "structural";
    // "Only visual" and "identical" claim that nothing else changed: that needs the other evidence.
    const kinds = { ARIA: aria, DOM: dom, peticiones: requests, consola: consoleErrors };
    const missing = Object.entries(kinds).filter(([, [x, y]]) => !(x!.status === y!.status && x!.status !== "unreadable")).map(([name]) => name);
    if (missing.length) {
      reject("snapshot-incomplete", `Falta evidencia en una de las revisiones (${missing.join(", ")}; ${diff.viewport}).`);
      return "incomparable";
    }
    return visualChanged ? "visual-only" : "identical";
  }

  private async comparePixels(diff: StateDiff, base: Buffer, head: Buffer): Promise<boolean> {
    if (base.equals(head)) return false;
    const { pixelThreshold = PIXEL_THRESHOLD, maxDiffPixelRatio = 0, ignoreAntialiasing = true, writeArtifact } = this.options;
    const result = diffPngs(base, head, { threshold: pixelThreshold, ignoreAntialiasing });
    if (!result.diffPixels) return false;
    const changed = result.ratio > maxDiffPixelRatio;
    diff.visual = { diffPixels: result.diffPixels, diffRatio: result.ratio };
    if (changed && writeArtifact) {
      const path = `diffs/${diff.baseId}/${diff.viewport}.png`;
      await writeArtifact(path, result.diffPng);
      diff.visual.diffImage = path;
    }
    return changed;
  }

  private classifyUnmatched(): void {
    // With "adapted" fixtures, `otherData` says which states can be missing because of the data.
    const sameScenario = this.scenario.kind !== "different";
    const { report } = this;
    for (const s of this.b.states) {
      if (this.base.twin.has(s.id) || !this.noteUnverified(s, "base")) continue;
      const doubt = absenceDoubt(s, this.base, this.head, sameScenario);
      if (doubt) report.notObserved.push({ stateId: s.id, side: "head", reason: doubt });
      else report.removed.push(s.id);
    }
    for (const s of this.h.states) {
      if (this.head.twin.has(s.id) || !this.noteUnverified(s, "head")) continue;
      const doubt = absenceDoubt(s, this.head, this.base, sameScenario);
      if (doubt) report.notObserved.push({ stateId: s.id, side: "base", reason: doubt });
      else report.added.push(s.id);
    }
  }

  /**
   * A removed and an added screen that render the same components may be a rename. It is only a
   * hint to review: both stay as removed and added until someone writes the alias.
   */
  private proposeRenames(): void {
    const components = (side: Side, id: StateId): { state: ObservedState; ids: string[] } => {
      const state = side.states.get(id)!;
      return { state, ids: side.inventory?.routes.find((r) => r.id === state.routeId)?.componentIds ?? [] };
    };
    const candidates: (RenameCandidate & { score: number })[] = [];
    for (const baseId of this.report.removed) {
      const b = components(this.base, baseId);
      for (const headId of this.report.added) {
        const h = components(this.head, headId);
        if (b.state.kind !== h.state.kind || b.state.variant !== h.state.variant) continue;
        const shared = b.ids.filter((id) => h.ids.includes(id)).length;
        const score = shared / (new Set([...b.ids, ...h.ids]).size || 1);
        if (score >= MIN_RENAME_SCORE) candidates.push({ baseId, headId, status: "candidate", source: "heuristic", score });
      }
    }
    const taken = new Set<StateId>();
    for (const c of candidates.sort((x, y) => y.score - x.score)) {
      if (taken.has(c.baseId) || taken.has(c.headId)) continue;
      taken.add(c.baseId).add(c.headId);
      this.report.renamed.push(c);
    }
  }

  private compareTransitions(): void {
    if (this.scenario.kind === "different") {
      this.warn("flows-not-compared", "Los flujos no se comparan porque los escenarios no son equivalentes.");
      return;
    }
    const { added, removed, changed } = this.report.transitions;
    const otherData = (t: ObservedTransition, side: Side): boolean => side.otherData.has(t.from) || (t.to !== undefined && side.otherData.has(t.to));
    const unverified = (t: ObservedTransition): string =>
      t.origin === "static" ? "no ejecutada" : t.outcome.kind === "failed" ? "fallida" : "bloqueada";
    for (const t of this.b.transitions) {
      const twin = this.head.transitions.get(twinTransitionId(t, this.base));
      if (!twin) {
        if (wasObserved(t)) this.missingTransition(t, this.base, this.head, removed, "head");
        else this.warnTransition(t.id, `base: ${unverified(t)}; head: sin registro`);
      } else if (wasObserved(t) && wasObserved(twin)) {
        const to = t.to && (this.base.twin.get(t.to) ?? t.to);
        if (t.outcome.kind === twin.outcome.kind && to === twin.to) continue;
        if (otherData(t, this.base) || otherData(twin, this.head)) this.warnTransition(twin.id, "cambiaron los datos simulados");
        else changed.push(twin.id);
      } else if (wasObserved(t) && twin.outcome.kind === "failed" && twin.reproducible === "yes") {
        changed.push(twin.id); // It fails every time: the flow broke, it was not a timeout.
      } else {
        this.warnTransition(twin.id, `base: ${wasObserved(t) ? "verificada" : unverified(t)}; head: ${wasObserved(twin) ? "verificada" : unverified(twin)}`);
      }
    }
    for (const t of this.h.transitions) {
      if (this.base.transitions.has(twinTransitionId(t, this.head))) continue;
      if (wasObserved(t)) this.missingTransition(t, this.head, this.base, added, "base");
      else this.warnTransition(t.id, `base: sin registro; head: ${unverified(t)}`);
    }
  }

  private missingTransition(t: ObservedTransition, from: Side, other: Side, list: string[], side: SideName): void {
    if (from.otherData.has(t.from) || (t.to && from.otherData.has(t.to))) return this.warnTransition(t.id, "cambiaron los datos simulados");
    const gone = side === "head" ? this.report.removed : this.report.added;
    // It cannot exist without its origin, its destination or the action itself.
    const origin = other.states.get(from.twin.get(t.from) ?? "");
    if (gone.includes(t.from) || (t.to && gone.includes(t.to)) || (origin?.status === "verified" && actionWithdrawn(t, from, other))) list.push(t.id);
    else this.warnTransition(t.id, `no consta que se ejecutara en ${side}`);
  }

  private warnTransition(id: string, why: string): void {
    this.warn("transition-not-observed", `La transición ${id} no se pudo comprobar: ${why}.`);
  }

  private finish(): Report {
    const { report } = this;
    for (const { code, detail, states } of this.reasons.values()) report.nonComparable.push({ code, detail, states: [...states] });
    const count = (c: StatePair["classification"]): number => report.pairs.filter((p) => p.classification === c).length;
    report.summary = {
      identical: count("identical"), visualOnly: count("visual-only"), structural: count("structural"), behavioral: count("behavioral"),
      incomparable: count("incomparable"), added: report.added.length, removed: report.removed.length, renamed: report.renamed.length,
      notObserved: report.notObserved.length, blocked: report.blocked.length,
    };
    return report;
  }
}

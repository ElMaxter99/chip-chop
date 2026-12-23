import { join } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { readFileSync } from "node:fs";
import type { GateMode } from "../compare-v2/index.js";
import type { PipelineEvent, ReportFormat, UnknownResolver, V2Command } from "../contracts/index.js";
import { describeCoverage, describeEvent, describeIsolation } from "./events.js";
import { V2Error, type PermissionRequest, type V2Failure } from "./failure.js";
import type { Permissions, PlanView, RunControls, UnknownView, V2Service } from "./service.js";

export const V2_COMMANDS: Record<V2Command["name"], string> = {
  analyze: "Read the code of a git ref: routes, actions, calls. Runs nothing of the project",
  demo: "Open the real app of a git ref with a simulated backend",
  discover: "Explore the app of a git ref within limits and record what it finds",
  snapshot: "Capture a git ref, reusing a complete capture of the same commit and data",
  compare: "Compare two git refs (captures what is missing)",
};
export const isV2Command = (name: string): name is V2Command["name"] => Object.hasOwn(V2_COMMANDS, name);

type Options = Record<string, string | boolean>;

/** Input, output and signals, so the commands can be tested without a process. */
export interface CliIo {
  /** The result. With --json, one JSON document and nothing else. */
  out(line: string): void;
  /** Progress, questions and errors. */
  err(line: string): void;
  /** Absent when nobody can answer. */
  ask?: (question: string) => Promise<string>;
  signal: AbortSignal;
}

export class UsageError extends Error {}

/** Progress of the engine. The questions are left out: each command lists them at the end, once and with their id. */
const progress = (io: CliIo) => (event: PipelineEvent): void => { if (event.type !== "unknown") io.err(describeEvent(event)); };

const text = (o: Options, key: string): string | undefined => (typeof o[key] === "string" && o[key] !== "" ? (o[key] as string) : undefined);
function required(o: Options, key: string, command: string): string {
  const value = text(o, key);
  if (!value) throw new UsageError(`${command} necesita --${key} <ref de git>`);
  return value;
}
function positive(o: Options, key: string): number | undefined {
  if (o[key] === undefined) return undefined;
  const value = Number(o[key]);
  if (!Number.isSafeInteger(value) || value < 1) throw new UsageError(`--${key} debe ser un número entero mayor que 0`);
  return value;
}

/** Turns the arguments into the command of the contracts. */
export function parseV2Command(name: V2Command["name"], app: string, o: Options): V2Command {
  const common = { app, ...(o.json ? { json: true } : {}) };
  const scenario = text(o, "scenario");
  const scene = scenario ? { scenario } : {};
  switch (name) {
    case "analyze": return { name, ...common, ref: required(o, "ref", name) };
    case "demo": return { name, ...common, ...scene, ref: required(o, "ref", name), open: !o["no-open"] };
    case "discover": {
      const [maxDurationMs, maxStates] = [positive(o, "max-duration-ms"), positive(o, "max-states")];
      return { name, ...common, ...scene, ref: required(o, "ref", name), ...(maxDurationMs ? { maxDurationMs } : {}), ...(maxStates ? { maxStates } : {}) };
    }
    case "snapshot": return { name, ...common, ...scene, ref: required(o, "ref", name), reuse: !o["no-reuse"] };
    case "compare": {
      const format = text(o, "format")?.split(",");
      if (format?.some((f) => !["json", "html", "markdown"].includes(f))) throw new UsageError("--format admite json, html y markdown, separados por comas");
      const mode = text(o, "mode");
      if (mode && mode !== "restyle" && mode !== "flow-audit") throw new UsageError("--mode debe ser restyle o flow-audit");
      return { name, ...common, ...scene, base: required(o, "base", name), head: required(o, "head", name), ...(format ? { format: format as ReportFormat[] } : {}) };
    }
  }
}

/** Permissions given on the command line. They apply to the commands of this run only, and each one is a separate flag. */
class Permits {
  private readonly given = new Map<string, Permissions>();
  constructor(private readonly o: Options, private readonly io: CliIo) {}

  of(plan: string): Permissions {
    return this.given.get(plan) ?? {};
  }

  /** Repeats `action` after each permission the person gives. A refusal ends the command. */
  async run<T>(action: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await action();
      } catch (error) {
        if (!(error instanceof V2Error) || !error.failure.permissions?.length) throw error;
        await this.request(error.failure, error.failure.permissions);
      }
    }
  }

  private async request(failure: V2Failure, permissions: PermissionRequest[]): Promise<void> {
    const unisolated = failure.code === "isolation-unavailable";
    const kind = unisolated ? "unisolated" : "execute";
    // Asked for this same recipe and still refused: asking again would never end.
    if (permissions.some((p) => this.of(p.plan)[kind] === p.recipeHash)) throw new V2Error({ ...failure, permissions: [] });
    for (const { ref, commit, commands } of permissions) {
      this.io.err(`${ref} (${commit.slice(0, 7)}) ejecutará:`);
      for (const command of commands) this.io.err(`  $ ${command}`);
    }
    if (unisolated) this.io.err("AVISO: este sistema no puede aislar esos comandos. Se ejecutarán con tu usuario y podrán usar la red y escribir en tu carpeta.");
    const flag = unisolated ? "authorize-unisolated" : "authorize";
    await confirm(this.o, this.io, flag, unisolated ? "¿Ejecutarlos SIN aislar?" : "¿Autorizas la ejecución?", failure);
    for (const p of permissions) this.given.set(p.plan, { ...this.of(p.plan), [kind]: p.recipeHash });
  }
}

async function confirm(o: Options, io: CliIo, flag: string, question: string, failure: V2Failure): Promise<void> {
  if (o[flag]) return;
  if (!io.ask) throw new V2Error({ ...failure, permissions: [], hint: `Revisa lo anterior y repite la orden con --${flag}.` });
  if (!/^(s|si|sí|y|yes)$/i.test((await io.ask(`${question} [s/N] `)).trim())) throw new V2Error({ code: failure.code, message: "No se ha autorizado. No se ha ejecutado nada más." });
}

const summary = (plan: PlanView): string =>
  `${plan.ref} (${plan.commit.slice(0, 7)}) · ${plan.framework} · escenario «${plan.scenario.title}»\n` +
  `${plan.counts.routes} rutas · ${plan.counts.actions} acciones · ${plan.counts.calls} llamadas · ${plan.counts.handlers} respuestas simuladas`;

function unknownLines(unknowns: UnknownView[]): string[] {
  const open = unknowns.filter((u) => u.status === "open");
  return open.length ? [`Falta por resolver (${open.length}):`, ...open.map((u) => `  ${u.id}  ${u.severity === "blocker" ? "[bloquea] " : ""}${u.summary}${u.places[0] ? `  (${u.places[0]})` : ""}`)] : [];
}

/** Runs one command. The result is the exit code: 0 correct, 1 incomplete or with changes the mode does not accept. */
export async function runV2Command(command: V2Command, service: V2Service, o: Options, io: CliIo): Promise<number> {
  const permits = new Permits(o, io);
  const controls: RunControls = { signal: io.signal, onEvent: progress(io), log: (line) => io.err(`  ${line}`) };
  const print = (data: unknown, lines: string[]): void => (command.json ? io.out(JSON.stringify(data, null, 2)) : lines.forEach((line) => io.out(line)));
  const scene = "scenario" in command && command.scenario ? { scenario: command.scenario } : {};

  if (command.name === "analyze") {
    const plan = await service.analyze({ ref: command.ref, ...controls });
    const { plan: _, ...data } = plan;
    const { states } = await service.catalogue(plan.plan);
    print({ ...data, routes: states.map(({ name, source, status }) => ({ name, source, status })) }, [
      summary(plan), ...states.map((s) => `  ${s.name}${s.source ? `  (${s.source})` : ""}`), ...unknownLines(plan.unknowns),
      ...plan.diagnostics.map((d) => `Aviso: ${d.message}${d.file ? ` (${d.file})` : ""}`),
    ]);
    return 0;
  }

  if (command.name === "demo") {
    const plan = await service.analyze({ ref: command.ref, ...scene, ...controls });
    const demo = await permits.run(() => service.openDemo(plan.plan, permits.of(plan.plan), { ...controls, headed: command.open !== false }));
    const { title, detail } = describeIsolation(demo.isolation);
    print(demo, [`Demo de ${demo.ref} (${demo.commit.slice(0, 7)}) abierta en ${demo.baseUrl}`, `${title}. ${detail}`, "Escribe «r» para volver a los datos iniciales. Ctrl+C o cerrar la ventana termina la demo."]);
    await untilClosed(service, io);
    return 0;
  }

  if (command.name === "discover" || command.name === "snapshot") {
    const plan = await service.analyze({ ref: command.ref, ...scene, ...controls });
    const options = command.name === "snapshot" ? { reuse: command.reuse !== false } : {
      reuse: false, limits: { ...(command.maxDurationMs ? { maxDurationMs: command.maxDurationMs } : {}), ...(command.maxStates ? { maxStates: command.maxStates } : {}) },
    };
    const { snapshot, reused, published } = await permits.run(() => service.capture(plan.plan, permits.of(plan.plan), { ...controls, ...options }));
    const unknowns = service.unknowns(plan.plan);
    print({ snapshot, reused, published, unknowns }, [
      summary(plan), `Capturas ${snapshot.status}${reused ? " (reutilizadas)" : ""}: ${describeCoverage(snapshot.coverage)}`,
      ...(published?.published === false ? ["Se conservan las capturas completas que ya había de este commit."] : []),
      ...snapshot.diagnostics.filter((d) => d.level !== "info").map((d) => `Aviso: ${d.message}`), ...unknownLines(unknowns),
    ]);
    // Exploring stops at its limits by design; a snapshot is expected to be whole.
    if (command.name === "snapshot" && command.reuse === false && published?.published === false) return 1;
    return snapshot.status === "complete" || (command.name === "discover" && snapshot.status === "partial") ? 0 : 1;
  }

  const [base, head] = [await service.analyze({ ref: command.base, ...scene, ...controls }), await service.analyze({ ref: command.head, ...scene, ...controls })];
  const { report, dir, files, reasons } = await permits.run(() => service.compare(
    { base: { plan: base.plan, permissions: permits.of(base.plan) }, head: { plan: head.plan, permissions: permits.of(head.plan) } },
    { ...controls, reuse: !o["no-reuse"], mode: (text(o, "mode") ?? "restyle") as GateMode, ...(command.format ? { formats: command.format } : {}) },
  ));
  const s = report.summary;
  print({ report, dir, files, reasons }, [
    `${base.ref} → ${head.ref}: iguales ${s.identical} · solo visual ${s.visualOnly} · estructura ${s.structural} · comportamiento ${s.behavioral} · nuevas ${s.added} · retiradas ${s.removed}` +
    ` · sin observar ${s.notObserved} · bloqueadas ${s.blocked} · sin comparar ${s.incomparable}`,
    ...report.nonComparable.map((n) => `No comparable: ${n.detail}`), `Informe: ${files.html ?? files.markdown ?? join(dir, "report.json")}`, ...reasons.map((reason) => `Revisar: ${reason}`),
  ]);
  return reasons.length ? 1 : 0;
}

/** The demo lives until the person closes its window or interrupts the command. */
async function untilClosed(service: V2Service, io: CliIo): Promise<void> {
  const closed = new AbortController();
  const stop = AbortSignal.any([io.signal, closed.signal]);
  const listen = async (): Promise<void> => {
    while (io.ask && !stop.aborted) {
      const line = await Promise.race([io.ask(""), new Promise<undefined>((done) => stop.addEventListener("abort", () => done(undefined), { once: true }))]);
      if (line?.trim().toLowerCase() !== "r") continue;
      try {
        await service.resetDemo();
        io.err("Datos iniciales restaurados.");
      } catch (error) {
        io.err((error as Error).message);
      }
    }
  };
  void listen().catch(() => {});
  const seen = new Set<string>();
  while (!io.signal.aborted) {
    const demo = await service.demo();
    if (!demo) break;
    for (const u of demo.missing) if (!seen.has(u.id) && seen.add(u.id)) io.err(`Petición bloqueada: ${u.summary}  (${u.id})`);
    await new Promise<void>((done) => {
      const timer = setTimeout(done, 500);
      io.signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
    });
  }
  closed.abort();
  await service.closeDemo();
}

/**
 * `ai resolve <unknown> --ref <ref>`: one question to one provider, after showing exactly what would be sent.
 * `--answer file.json` is the manual alternative and never uses AI.
 */
export async function resolveUnknown(id: string, service: V2Service, o: Options, io: CliIo): Promise<number> {
  const scenario = text(o, "scenario");
  const controls: RunControls = { signal: io.signal, onEvent: progress(io) };
  const { plan } = await service.analyze({ ref: required(o, "ref", "ai resolve"), ...(scenario ? { scenario } : {}), ...controls });
  const manual = text(o, "answer");
  if (manual) {
    const { file } = await service.answer(plan, id, JSON.parse(readFileSync(manual, "utf8")));
    io.out(`Respuesta guardada en ${file}`);
    return 0;
  }
  const provider = text(o, "provider");
  if (!provider) throw new UsageError("ai resolve necesita --provider <nombre>, o --answer <archivo.json> para responder a mano");
  const [model, maxCalls, usd] = [text(o, "model"), positive(o, "max-calls") ?? 1, text(o, "max-cost-usd")];
  const maxCostUsd = usd === undefined ? undefined : Number(usd);
  if (maxCostUsd !== undefined && !(maxCostUsd > 0)) throw new UsageError("--max-cost-usd debe ser mayor que 0");
  const question = await service.previewAi(plan, id, { provider, ...(model ? { model } : {}) }, io.signal);
  io.err(`Se enviará a ${question.provider}${question.model ? ` (${question.model})` : ""}, como máximo ${maxCalls} ${maxCalls === 1 ? "vez" : "veces"}:\n\n${question.prompt}\n`);
  for (const note of [...question.notes, ...limits(question.capabilities)]) io.err(`Aviso: ${note}`);
  const failure: V2Failure = { code: "consent-missing", message: "Falta tu permiso para enviar esos fragmentos a la IA." };
  await confirm(o, io, "authorize-ai", "¿Enviarlo?", failure);
  if (!question.capabilities.enforcesHardBudget) await confirm(o, io, "accept-soft-limits", "El proveedor puede superar el límite. ¿Lo aceptas?", failure);
  const answer = await service.askAi(plan, id, { provider, ...(model ? { model } : {}), maxCalls, ...(maxCostUsd !== undefined ? { maxCostUsd } : {}), acceptSoftBudget: true, retry: !!o.retry }, controls);
  if (answer.result !== "proposal") {
    io.err(answer.reason ?? "Sin respuesta.");
    return 1;
  }
  io.out(JSON.stringify(answer.handler, null, 2));
  if (!o.save && !io.ask) {
    io.err("Propuesta sin guardar. Revísala y guárdala con --answer <archivo.json>, o repite con --save.");
    return 0;
  }
  if (o.save || /^(s|si|sí|y|yes)$/i.test((await io.ask!("¿Guardar esta respuesta simulada? [s/N] ")).trim())) io.err(`Guardada en ${(await service.answer(plan, id, answer.handler)).file}`);
  else service.discard(plan, id);
  return 0;
}

export const limits = ({ enforcesHardBudget, reportsCost }: UnknownResolver["capabilities"]): string[] => [
  ...(enforcesHardBudget ? [] : ["El proveedor no puede garantizar que se detenga en el límite."]), ...(reportsCost ? [] : ["El proveedor no informa del coste."]),
];

export function printFailure(failure: V2Failure, io: Pick<CliIo, "err">): void {
  io.err(`chip-chop: ${failure.message}`);
  if (failure.logTail?.length) io.err(failure.logTail.map((line) => `  | ${line}`).join("\n"));
  if (failure.hint) io.err(failure.hint);
}

/** Terminal of the process. Questions go to stderr, so `--json` stays clean. */
export function terminal(signal: AbortSignal): { io: CliIo; close(): void } {
  let line: Interface | undefined;
  return {
    io: {
      out: (l) => console.log(l), err: (l) => console.error(l), signal,
      ...(process.stdin.isTTY ? { ask: (q: string) => (line ??= createInterface({ input: process.stdin, output: process.stderr })).question(q, { signal }) } : {}),
    },
    close: () => line?.close(),
  };
}

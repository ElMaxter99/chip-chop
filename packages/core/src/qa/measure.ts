// Turns the log of the legacy `prepareTarget` into measured phases (checkout, install, build, boot).
import type { MetricsRecorder } from "../metrics/recorder.js";
import type { PhaseName } from "../contracts/index.js";

export interface PhaseTracker {
  /** Pass every log line of `prepareTarget`. */
  line(text: string): void;
  current(): PhaseName | undefined;
  /** Closes the open phase. `error` marks it as failed, or cancelled for an AbortError. */
  end(error?: unknown): Promise<void>;
}

export function trackPreparation(rec: MetricsRecorder, installCommand?: string): PhaseTracker {
  let open: { name: PhaseName; settle: (error?: unknown) => void; closed: Promise<void> } | undefined;
  const pending: Promise<void>[] = [];
  const close = (error?: unknown): void => {
    open?.settle(error);
    open = undefined;
  };
  const enter = (name: PhaseName): void => {
    if (open?.name === name) return;
    close();
    let settle!: (error?: unknown) => void;
    const work = new Promise<void>((resolve, reject) => { settle = (error) => (error === undefined ? resolve() : reject(error)); });
    const closed = rec.phase(name, () => work).catch(() => {});
    pending.push(closed);
    open = { name, settle, closed };
  };
  // `prepareTarget` retries a failed `npm ci` with `npm install`: that is still installing.
  const isInstall = (command: string): boolean => !!installCommand
    && (command === installCommand || (open?.name === "install" && command === installCommand.replace(/\bnpm\s+ci\b/, "npm install")));
  return {
    line(text) {
      if (text.startsWith("checking out ")) enter("checkout");
      else if (text.startsWith("$ ")) enter(isInstall(text.slice(2)) ? "install" : "build");
      else if (/^(Sirviendo |serving: )/.test(text)) enter("boot");
      else if (text.startsWith("ready at ")) close();
    },
    current: () => open?.name,
    async end(error) {
      close(error);
      await Promise.all(pending);
    },
  };
}

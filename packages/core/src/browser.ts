import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { chromium } from "playwright";

/** The CLI of the Playwright this install uses: a plain `npx playwright` could download the browser of another version. */
const playwrightCli = (): string => join(dirname(createRequire(import.meta.url).resolve("playwright")), "cli.js");

export const installBrowserCommand = (): string => `node "${playwrightCli()}" install chromium`;

export function chromiumInstalled(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

function download(): Promise<void> {
  return new Promise((resolve, reject) => {
    // ELECTRON_RUN_AS_NODE: in the desktop app execPath is the app itself. stdout stays free for `--json`.
    const child = spawn(process.execPath, [playwrightCli(), "install", "chromium"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    const keep = (chunk: Buffer): void => { output = (output + chunk.toString()).slice(-2000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(output.split("\n").filter((line) => /^\s*(?:Error:|Failed)/.test(line)).at(-1)?.trim() || `código ${code}`)));
  });
}

const aborted = (signal: AbortSignal): Promise<never> => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

let pending: Promise<void> | undefined;

/** An update can bring a Playwright that needs a newer Chromium. Downloads it once, before the first page is opened. */
export async function ensureChromium(log: (line: string) => void = (line) => console.error(line), signal?: AbortSignal, deps = { installed: chromiumInstalled, download }): Promise<void> {
  if (deps.installed()) return;
  pending ??= (async () => {
    log("Falta el navegador de capturas (Chromium). Se descarga una sola vez…");
    await deps.download();
  })().finally(() => { pending = undefined; });
  try {
    // Cancelling only stops this wait: the download goes on for the other captures and for the next one.
    await (signal ? Promise.race([pending, aborted(signal)]) : pending);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`No se pudo descargar el navegador de capturas. Instálalo con: ${installBrowserCommand()}\n${error instanceof Error ? error.message : String(error)}`);
  }
}

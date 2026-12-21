import type { RelPath } from "../../contracts/index.js";
import type { Manifest } from "./project.js";

/**
 * Servers whose port is set from the command line, with the package that installs them and the
 * options that say the port. The runtime replaces `{port}` in the command with a free one, so two
 * commits can run at the same time.
 */
const SERVERS: { command: RegExp; packages: string[]; port: RegExp; add: string }[] = [
  { command: /^http-server\b/, packages: ["http-server"], port: /(^|\s)(-p|--port)(\s+|=)?\d+(?=\s|$)/g, add: "-p {port}" },
  { command: /^live-server\b/, packages: ["live-server"], port: /(^|\s)--port=\d+(?=\s|$)/g, add: "--port={port} --no-browser" },
  { command: /^webpack-dev-server\b/, packages: ["webpack-dev-server"], port: /(^|\s)--port(\s+|=)\d+(?=\s|$)/g, add: "--port {port}" },
  { command: /^webpack\s+(serve|server|s)\b/, packages: ["webpack-cli", "webpack-dev-server"], port: /(^|\s)--port(\s+|=)\d+(?=\s|$)/g, add: "--port {port}" },
  { command: /^vite(\s+(dev|serve|preview))?(?=\s+-|$)/, packages: ["vite"], port: /(^|\s)--port(\s+|=)\d+(?=\s|$)/g, add: "--port {port} --strictPort" },
];

export type ServeCommand = { command: string } | { script: string; reason: string };

/**
 * Command that starts the app on the port it is given, or why the scripts of the manifest cannot.
 * A fixed port is never passed on: the runtime could not run two revisions, nor know it is free.
 */
export async function serveCommand(manifest: Manifest, packageManager: string, read: (path: RelPath) => Promise<string | undefined>): Promise<ServeCommand | undefined> {
  let failed: ServeCommand | undefined;
  for (const name of ["start", "serve", "dev"]) {
    const script = manifest.scripts[name]?.trim();
    if (!script) continue;
    const fail = (reason: string): void => { failed ??= { script: name, reason }; };
    if (/[&|;<>`$\r\n]/.test(script)) {
      fail("it runs several commands or uses the shell");
      continue;
    }
    // `PORT=3000 node server.js`: the server takes the port from the environment, where the runtime sets it.
    const plain = script.replace(/^(cross-env\s+)?((?:\w+=\S*\s+)*)/, (_, cross: string | undefined, vars: string) => {
      const others = vars.replace(/\bPORT=\S*\s+/g, "");
      return others ? `${cross ?? ""}${others}` : "";
    });
    const env = /^(cross-env\s+)?(?:\w+=\S*\s+)*/.exec(plain)!;
    const main = plain.slice(env[0].length);
    if (env[0] && !env[1]) {
      fail("it sets variables in a way that not every system understands");
      continue;
    }
    if (env[1] && !Object.hasOwn(manifest.dependencies, "cross-env")) {
      fail("cross-env is not among its dependencies");
      continue;
    }
    const hooks = !!(manifest.scripts[`pre${name}`] || manifest.scripts[`post${name}`]);
    const file = /^node\s+(?:\.\/)?([\w./-]+?)(\.[cm]?js)?$/.exec(main);
    if (file && !file[1]!.split("/").includes("..")) {
      const folder = manifest.path.split("/").slice(0, -1);
      const path = [...folder, `${file[1]}${file[2] ?? ".js"}`].join("/");
      if (!/\bprocess\.env\.PORT\b|\bprocess\.env\[["']PORT["']\]/.test((await read(path)) ?? "")) fail("its server does not take the port from the PORT variable");
      else if (plain === script) return { command: `${packageManager} run ${name}` };
      else if (hooks) fail("it fixes the port and has a pre or post script");
      else return { command: env[1] ? `npx --no-install ${plain}` : plain };
      continue;
    }
    const server = SERVERS.find((s) => s.command.test(main));
    if (!server) fail("it is not known how to give it a port");
    else if (hooks) fail("it has a pre or post script");
    else if (!server.packages.every((p) => Object.hasOwn(manifest.dependencies, p))) fail(`${server.packages.join(" and ")} is not among its dependencies`);
    // The script is not used as it is: with the option repeated, some servers keep the first port.
    else return { command: `npx --no-install ${plain.replace(server.port, "")} ${server.add}` };
  }
  return failed;
}

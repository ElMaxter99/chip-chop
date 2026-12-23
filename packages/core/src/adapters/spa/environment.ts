import type { RelPath } from "../../contracts/index.js";
import type { Reader } from "../angularjs/sources.js";
import { under } from "./project.js";

/** Values that the bundler writes into the app, from the versioned `.env` files. Only the public ones, by prefix. */
export async function readEnvironment(reader: Reader, paths: RelPath[], root: string, visible: RegExp): Promise<Map<string, string | boolean>> {
  const all = new Set(paths);
  const out = new Map<string, string | boolean>([["NODE_ENV", "production"], ["MODE", "production"], ["PROD", true], ["DEV", false], ["SSR", false], ["BASE_URL", "/"], ["PUBLIC_URL", ""]]);
  for (const name of [".env", ".env.production"]) {
    const path = under(root, name);
    if (!all.has(path)) continue;
    for (const line of ((await reader.read(path)) ?? "").split(/\r?\n/)) {
      const [, key, raw] = /^\s*(?:export\s+)?(\w+)\s*=\s*(.*?)\s*$/.exec(line) ?? [];
      if (key && raw !== undefined && visible.test(key)) out.set(key, /^(["'`])(.*)\1/.exec(raw)?.[2] ?? raw.replace(/\s+#.*$/, ""));
    }
  }
  return out;
}

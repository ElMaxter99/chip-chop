import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const skipped = new Set(["node_modules", "bower_components"]);

/** Files of the revision by path, without dependencies, hidden folders or symbolic links. */
async function listFiles(root: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(root + prefix, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = `${prefix}/${entry.name}`;
    if (entry.isFile()) found.push(path);
    else if (entry.isDirectory() && !skipped.has(entry.name)) found.push(...await listFiles(root, path));
  }
  return found;
}

/**
 * Which of these URL paths are static files answered by the project's own server. A path is confirmed
 * only if the revision has a file with that path (below any folder the server may use as root) and the
 * server answers exactly its content. Everything else is left out: an extension proves nothing, and
 * a path without a file is not even requested, because it could be an API.
 */
export async function confirmStaticFiles(root: string, baseUrl: string, candidates: readonly string[], signal: AbortSignal): Promise<string[]> {
  const { origin } = new URL(baseUrl);
  const files = await listFiles(root);
  const confirmed = new Set<string>();
  const paths = new Set(candidates.flatMap((candidate) => {
    const url = URL.parse(candidate, origin);
    return candidate.startsWith("/") && url?.origin === origin && !url.search && !url.hash ? [url.pathname] : [];
  }));
  const confirm = async (path: string): Promise<void> => {
    let decoded: string;
    try { decoded = decodeURIComponent(path); } catch { return; }
    const matches = files.filter((file) => file.endsWith(decoded));
    if (!matches.length) return;
    const response = await fetch(origin + path, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    if (response.status !== 200) return void await response.body?.cancel();
    const body = Buffer.from(await response.arrayBuffer());
    for (const file of matches) {
      if ((await stat(join(root, file))).size === body.length && body.equals(await readFile(join(root, file)))) {
        confirmed.add(path);
        return;
      }
    }
  };
  const queue = [...paths];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
      await confirm(path).catch(() => signal.throwIfAborted());
    }
  }));
  return [...confirmed].sort();
}

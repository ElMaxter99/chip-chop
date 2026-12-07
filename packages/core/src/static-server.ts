import { createReadStream } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".xml": "application/xml", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".otf": "font/otf", ".wasm": "application/wasm", ".mp4": "video/mp4", ".webm": "video/webm",
  ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".txt": "text/plain; charset=utf-8",
  ".map": "application/json", ".webmanifest": "application/manifest+json",
};

function inside(root: string, file: string): boolean {
  const sub = relative(root, file);
  return sub !== ".." && !sub.startsWith(".." + sep) && !isAbsolute(sub);
}

export async function serveStatic(appDir: string, staticDir: string, port: number, entryFile = "index.html", historyFallback = false): Promise<() => Promise<void>> {
  const app = await realpath(appDir);
  const root = await realpath(resolve(app, staticDir)).catch(() => undefined);
  if (!root || !inside(app, root) || !(await stat(root)).isDirectory()) {
    throw new Error(`No se puede servir «${staticDir}». Debe ser una carpeta generada por el build dentro del proyecto.`);
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.headers.host !== `localhost:${port}` && req.headers.host !== `127.0.0.1:${port}`) {
        res.writeHead(403).end();
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { Allow: "GET, HEAD" }).end();
        return;
      }
      const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
      if (pathname.includes("\\") || pathname.split("/").some((part) => part.startsWith("."))) {
        res.writeHead(404).end();
        return;
      }
      let file = await realpath(resolve(root, "." + pathname)).catch(() => undefined);
      if (!file && historyFallback && !extname(pathname) && req.headers.accept?.includes("text/html")) {
        file = await realpath(resolve(root, entryFile)).catch(() => undefined);
      }
      if (!file) {
        res.writeHead(404).end();
        return;
      }
      if (!inside(root, file)) {
        res.writeHead(404).end();
        return;
      }
      if ((await stat(file)).isDirectory()) {
        if (!pathname.endsWith("/")) {
          const location = new URL(req.url ?? "/", "http://localhost");
          location.pathname += "/";
          res.writeHead(308, { Location: location.pathname + location.search }).end();
          return;
        }
        file = await realpath(resolve(file, pathname === "/" ? entryFile : "index.html"));
      }
      const fileStat = await stat(file);
      if (!inside(root, file) || relative(root, file).split(sep).some((part) => part.startsWith(".")) || !fileStat.isFile()) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": mime[extname(file).toLowerCase()] ?? "application/octet-stream",
        "Content-Length": fileStat.size,
      });
      if (req.method === "HEAD") res.end();
      else createReadStream(file).on("error", () => res.destroy()).pipe(res);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", ready);
  });
  return () => new Promise((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}

/** Compatibility with configurations generated before the built-in server. */
export function legacyStaticDir(command: string | undefined, url: string): string | undefined {
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1):\{port\}\/?$/.test(url)) return;
  return /^npx\s+--yes\s+http-server\s+([\w./-]+)\s+-p\s+\{port\}\s+-s$/.exec(command?.trim() ?? "")?.[1];
}

const outputDirectories = ["build", "deploy", "dist", "out", "output", "public", "www"];
const nestedDirectoriesToSkip = new Set(["assets", "bower_components", "node_modules", "vendor"]);
const diagnosticDirectoriesToSkip = new Set([...nestedDirectoriesToSkip, "coverage", "fixtures", "test", "tests", "__tests__"]);

export class StaticEntryError extends Error {
  constructor(message: string, readonly entries: string[], readonly changed: string[]) {
    super(message);
  }
}

interface StaticEntries {
  files: Map<string, string>;
  complete: boolean;
}

/** Search a bounded part of the checkout. Never follow symlinks or enter dependency trees. */
export async function inspectStaticEntries(appDir: string, signal?: AbortSignal): Promise<StaticEntries> {
  const files = new Map<string, string>();
  const queue = [{ dir: appDir, depth: 0 }];
  const limit = 350;
  let htmlBudget = 100;
  for (let i = 0; i < Math.min(queue.length, limit); i++) {
    signal?.throwIfAborted();
    const { dir, depth } = queue[i]!;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch { return { files, complete: false }; }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = resolve(dir, entry.name);
      if (entry.isDirectory() && depth < 6 && queue.length <= limit && !diagnosticDirectoriesToSkip.has(entry.name.toLowerCase())) {
        queue.push({ dir: path, depth: depth + 1 });
      } else if (entry.isFile() && /\.html?$/i.test(entry.name)) {
        if (!/^(?:index[\w.-]*|main|default|app)\.html?$/i.test(entry.name)) {
          if (htmlBudget-- <= 0 || !await isHtmlDocument(path)) continue;
        }
        const info = await stat(path).catch(() => undefined);
        if (info) files.set(relative(appDir, path).split(sep).join("/"), `${info.ctimeMs}:${info.mtimeMs}:${info.size}`);
      }
    }
  }
  return { files, complete: queue.length <= limit };
}

async function isHtmlDocument(path: string): Promise<boolean> {
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return false;
  try {
    const prefix = Buffer.alloc(4096);
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    return /<!doctype\s+html\b|<html(?:\s|>)/i.test(prefix.toString("utf8", 0, bytesRead));
  } catch {
    return false;
  } finally {
    await file.close();
  }
}
/** Resolve the old default root only after the build has produced its files. */
export async function resolveLegacyRoot(appDir: string, beforeBuild?: StaticEntries, signal?: AbortSignal, preferBuildOutput = false): Promise<string> {
  const root = await realpath(appDir);
  const hasIndex = async (directory: string): Promise<boolean> => {
    const file = await realpath(resolve(directory, "index.html")).catch(() => undefined);
    return !!file && inside(directory, file) && (await stat(file).catch(() => undefined))?.isFile() === true;
  };
  const rootIndex = await hasIndex(root);
  if (rootIndex && !preferBuildOutput) return ".";

  const candidates: string[] = [];
  async function findIndex(directory: string, depth: number): Promise<void> {
    if (await hasIndex(directory)) {
      candidates.push(relative(root, directory).split(sep).join("/"));
      return;
    }
    if (depth === 0) return;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".") && !nestedDirectoriesToSkip.has(entry.name)) {
        await findIndex(resolve(directory, entry.name), depth - 1);
      }
    }
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && outputDirectories.includes(entry.name)) {
      await findIndex(resolve(root, entry.name), 2);
    }
  }
  if (candidates.length === 1) return candidates[0]!;
  const afterBuild = await inspectStaticEntries(root, signal);
  const changed = beforeBuild?.complete && afterBuild.complete
    ? [...afterBuild.files].filter(([file, info]) => beforeBuild.files.get(file) !== info).map(([file]) => file)
    : [];
  const indexes = changed.filter((file) => file.split("/").at(-1) === "index.html");
  if (!candidates.length && indexes.length === 1) return indexes[0]!.split("/").slice(0, -1).join("/") || ".";
  if (rootIndex && !candidates.length && changed.length === 0) return ".";
  const detail = candidates.length
    ? `Hay varias carpetas con index.html: ${candidates.sort().join(", ")}.`
    : rootIndex ? "La raíz contiene index.html, pero la compilación dejó otras páginas posibles."
      : "No se encontró index.html en la raíz ni en las carpetas habituales de compilación.";
  const files = [...afterBuild.files.keys()].sort();
  const evidence = files.length
    ? `\nPáginas candidatas dentro de la rama: ${files.slice(0, 10).join(", ")}${files.length > 10 ? ` (+${files.length - 10} más)` : ""}.`
    : "\nLa búsqueda acotada tampoco encontró páginas de entrada. Revisa qué carpeta o archivo deja el comando de compilación dentro de la rama.";
  throw new StaticEntryError(`${detail}${evidence}\nEn Proyecto → Configuración de ejecución, comprueba el comando de compilación y el servidor. Para una salida estática, selecciona su carpeta (serve.staticDir) y, si la página tiene otro nombre, indica su URL en la ruta de comprobación (serve.readyPath) y en los estados que la abren.`, files, changed);
}

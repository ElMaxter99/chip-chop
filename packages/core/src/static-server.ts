import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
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

export async function serveStatic(appDir: string, staticDir: string, port: number): Promise<() => Promise<void>> {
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
      let file = await realpath(resolve(root, "." + pathname));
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
        file = await realpath(resolve(file, "index.html"));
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
const nestedDirectoriesToSkip = new Set(["assets", "node_modules", "vendor"]);

/** Resolve the old default root only after the build has produced its files. */
export async function resolveLegacyRoot(appDir: string): Promise<string> {
  const root = await realpath(appDir);
  const hasIndex = async (directory: string): Promise<boolean> => {
    const file = await realpath(resolve(directory, "index.html")).catch(() => undefined);
    return !!file && inside(directory, file) && (await stat(file).catch(() => undefined))?.isFile() === true;
  };
  if (await hasIndex(root)) return ".";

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
  const detail = candidates.length
    ? `Hay varias carpetas con index.html: ${candidates.sort().join(", ")}.`
    : "No se encontró index.html en la raíz ni en las carpetas habituales de compilación.";
  throw new Error(`${detail} En .chipchop/config.yaml configura serve.staticDir con la carpeta de la aplicación y, si usas otra página de entrada, indica su ruta en serve.readyPath y en los estados que la abren.`);
}

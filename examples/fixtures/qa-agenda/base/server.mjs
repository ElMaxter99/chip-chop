// The project's own server, for recipes with `serve.kind: "command"`: node server.mjs <port>
// Like many real ones, it serves dist/ and also a backend: everything under /api/ answers 200. ChipChop must never reach it,
// so it counts those requests (GET /__backend-requests).
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";

const root = resolve("dist");
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };
const backend = [];

createServer(async (request, response) => {
  const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  if (path === "/__backend-requests") return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(backend));
  if (path.startsWith("/api/")) {
    backend.push(`${request.method} ${path}`);
    return void response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<p>real backend</p>");
  }
  const file = resolve(root, `.${path === "/" ? "/index.html" : path}`);
  const body = file.startsWith(root + sep) ? await readFile(file).catch(() => undefined) : undefined;
  if (body === undefined) return void response.writeHead(404, { "content-type": "text/plain" }).end("not found");
  response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(body);
}).listen(Number(process.argv[2]), "127.0.0.1");

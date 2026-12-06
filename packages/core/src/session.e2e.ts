import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { capture } from "./capture.js";
import { resolveConfig } from "./catalog.js";
import type { State } from "./types.js";

test("capture scopes cookies, isolates storage and records blocked API calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-session-"));
  let apiHits = 0;
  const server = createServer((request, response) => {
    if (request.url === "/api/unmocked") {
      apiHits++;
      response.end("unexpected real backend response");
      return;
    }
    const scoped = request.url === "/scope/first";
    const cookies = request.headers.cookie?.split(/;\s*/) ?? [];
    const scopeMatches = cookies.includes("scoped=fixture") === scoped;
    response.setHeader("Content-Type", "text/html");
    response.end(`<!doctype html><h1>Loading</h1><script>
      const initial = localStorage.getItem('local') === 'fixture' &&
        sessionStorage.getItem('session') === 'fixture' &&
        localStorage.getItem('modified') === null &&
        sessionStorage.getItem('modified') === null;
      localStorage.setItem('modified', 'yes');
      sessionStorage.setItem('modified', 'yes');
      const valid = initial && ${cookies.includes("root=fixture") && scopeMatches} &&
        new Date().toISOString() === '2026-01-15T10:00:00.000Z' && innerWidth === 480;
      fetch('/api/unmocked').then(
        () => { document.querySelector('h1').textContent = 'Unexpected API response'; },
        () => { document.querySelector('h1').textContent = valid ? 'Verified state' : 'Invalid session'; }
      );
    </script>`);
  });
  const states: State[] = [
    { id: "first", title: "First", kind: "page", route: "/scope/first" },
    { id: "second", title: "Second", kind: "page", route: "/second" },
  ];
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = resolveConfig({
      app: "Session fixture",
      framework: "other",
      serve: { command: "", url: baseUrl },
      auth: { mode: "storage", storage: {
        localStorage: { local: "fixture" },
        sessionStorage: { session: "fixture" },
        cookies: [
          { name: "root", value: "fixture" },
          { name: "scoped", value: "fixture", path: "/scope" },
        ],
      } },
      viewports: [{ name: "phone", width: 480, height: 600 }],
      ready: { networkIdleMs: 100, settleMs: 0 },
    });
    const run = await capture({
      target: {
        label: "session",
        baseUrl,
        catalogSource: "cwd",
        catalog: { appDir: dir, config, states, flows: [], mocks: [] },
        cleanup: async () => {},
      },
      outDir: dir,
      assetsDir: join(dir, "assets"),
      log: () => {},
    });
    assert.equal(apiHits, 0);
    assert.deepEqual(run.results, states.map(({ id }) => ({ id, viewport: "phone", ok: true })));
    assert.deepEqual(run.unmocked, states.map(({ id }) => ({ state: id, method: "GET", url: "/api/unmocked" })));
    for (const { id } of states) {
      assert.match(readFileSync(join(dir, `${id}.phone.aria.yml`), "utf8"), /Verified state/);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

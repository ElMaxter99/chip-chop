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

test("cancelling while Chromium waits preserves the first capture and marks the manifest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-cancel-"));
  const controller = new AbortController();
  const server = createServer((request, response) => {
    if (request.url === "/pending") {
      controller.abort();
      return;
    }
    response.setHeader("Content-Type", "text/html");
    response.end("<h1>Captured before cancellation</h1>");
  });
  try {
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = resolveConfig({ app: "cancel", framework: "other", serve: { command: "", url: baseUrl }, ready: { networkIdleMs: 20, settleMs: 0 } });
    const run = await capture({
      target: {
        label: "cancel", baseUrl, catalogSource: "cwd", cleanup: async () => {},
        catalog: { appDir: dir, config, flows: [], mocks: [], states: [
          { id: "first", title: "First", kind: "page", route: "/" },
          { id: "second", title: "Second", kind: "page", route: "/pending" },
        ] },
      },
      outDir: dir, assetsDir: dir, signal: controller.signal, log() {},
    });
    assert.equal(run.cancelled, true);
    assert.deepEqual(run.results, [{ id: "first", viewport: "desktop", ok: true }]);
    assert.match(readFileSync(join(dir, "run.json"), "utf8"), /"cancelled": true/);
    assert.match(readFileSync(join(dir, "first.desktop.aria.yml"), "utf8"), /Captured before cancellation/);
  } finally {
    await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  }
});

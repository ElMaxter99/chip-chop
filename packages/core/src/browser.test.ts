import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureChromium, installBrowserCommand } from "./browser.js";

test("Chromium is only downloaded when it is missing, once for simultaneous captures", async () => {
  let installed = false;
  let downloads = 0;
  const logs: string[] = [];
  const deps = { installed: () => installed, download: async () => { downloads++; await new Promise((r) => setTimeout(r, 5)); installed = true; } };
  const ensure = (): Promise<void> => ensureChromium((line) => logs.push(line), undefined, deps);
  await Promise.all([ensure(), ensure()]);
  await ensure();
  assert.equal(downloads, 1);
  assert.equal(logs.length, 1);
});

test("a failed download gives the exact command of this install and can be tried again", async () => {
  let fail = true;
  const deps = { installed: () => false, download: async () => { if (fail) throw new Error("sin red"); } };
  await assert.rejects(ensureChromium(() => {}, undefined, deps), (error: Error) => error.message.includes(installBrowserCommand()) && error.message.includes("sin red"));
  fail = false;
  await ensureChromium(() => {}, undefined, deps);
  assert.match(installBrowserCommand(), /playwright.cli\.js" install chromium$/);
});

test("cancelling one capture does not stop the download the others wait for", async () => {
  let installed = false;
  let finish = (): void => {};
  const deps = { installed: () => installed, download: () => new Promise<void>((resolve) => { finish = () => { installed = true; resolve(); }; }) };
  const cancel = new AbortController();
  const first = ensureChromium(() => {}, cancel.signal, deps);
  const second = ensureChromium(() => {}, undefined, deps);
  cancel.abort();
  await assert.rejects(first, { name: "AbortError" });
  finish();
  await second;
});

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compareRuns, reportDir, runDir } from "./compare.js";
import { resolveConfig } from "./catalog.js";
import { captureCompatibility } from "./compatibility.js";
import { writeJson } from "./fsutil.js";
import type { RunInfo } from "./types.js";

test("incompatible runs are blocked unless explicitly accepted, and cancelled runs are never reused", () => {
  const appDir = mkdtempSync(join(tmpdir(), "chipchop-compat-"));
  const config = resolveConfig({ app: "fixture", framework: "other", serve: { command: "", url: "" } });
  const catalog = { appDir, config, states: [], flows: [], mocks: [] };
  const manifest: RunInfo = {
    label: "base", compatibility: captureCompatibility(catalog, config.viewports, "100", false, appDir), baseUrl: "",
    catalogSource: "cwd", states: [], viewports: [], results: [], graph: { nodes: [], edges: [] }, unmocked: [], assetFailures: [],
  };
  const base = join(runDir(appDir, "base"), "run.json");
  const head = join(runDir(appDir, "head"), "run.json");
  const opts = { appDir, baseLabel: "base", headLabel: "head", appName: config.app, compare: config.compare, mode: "restyle" as const };
  try {
    writeJson(base, manifest);
    writeJson(head, { ...manifest, label: "head", compatibility: { ...manifest.compatibility, browser: "chromium 101" } });
    assert.throws(() => compareRuns(opts), /Capturas incompatibles.*versión del navegador/);
    assert.equal(existsSync(reportDir(appDir, "base", "head")), false);
    assert.deepEqual(compareRuns({ ...opts, allowIncompatible: true }).compatibilityWarnings, ["Cambió la versión del navegador."]);
    writeJson(head, { ...manifest, label: "head", cancelled: true });
    assert.throws(() => compareRuns({ ...opts, allowIncompatible: true }), /cancelada/);
  } finally { rmSync(appDir, { recursive: true, force: true }); }
});

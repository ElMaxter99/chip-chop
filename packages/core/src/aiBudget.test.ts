import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildInvocation, planAi, runAi } from "./ai.js";
import { initProject } from "./init.js";
import { writeText } from "./fsutil.js";

const skip = process.platform === "win32" ? "el CLI falso es un script con shebang" : false;

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

/** App AngularJS mínima + un `claude` falso que anota cada llamada y se comporta según FAKE_MODE. */
function setup(mode: string, settings = "", maxRepairs = 3): { dir: string; log: () => { args: string[]; prompt: string }[] } {
  const dir = mkdtempSync(join(tmpdir(), "cc-budget-"));
  process.env.CHIPCHOP_HOME = join(dir, "home");
  put(dir, "package.json", JSON.stringify({ dependencies: { angular: "^1.8.0" } }));
  put(dir, "js/app.js", `angular.module('a').config(function($routeProvider){$routeProvider.when('/',{templateUrl:'h.html'}).when('/x',{templateUrl:'x.html'});});
angular.module('a').factory('S',function($http,$uibModal){return {l:function(){return $http.get('/api/l');},m:function(){return $uibModal.open({templateUrl:'m.html'});}};});`);
  initProject(dir, { framework: "angularjs", force: false });
  const log = join(dir, "calls.jsonl");
  const fake = join(dir, "fake-claude");
  writeFileSync(
    fake,
    `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "help" || args.includes("--help")) { console.log("Options:\\n  --model <m>\\n  --max-turns <n>\\n  --max-budget-usd <n>\\n  --strict-mcp-config"); process.exit(0); }
const prompt = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, prompt }) + "\\n");
const mode = process.env.FAKE_MODE;
if (mode === "untitled" && prompt.startsWith("Deterministic flows")) {
  writeFileSync(".chipchop/flows/delete-operation.flow.yaml", "# Keep this comment\\nid: delete-operation\\nsteps: [{ capture: x }]\\n");
}
const res = { type: "result", subtype: "success", is_error: mode === "iserr", result: mode === "iserr" ? "boom" : "ok", total_cost_usd: mode === "pricey" ? 10 : 0.01, num_turns: 2, modelUsage: {} };
console.log(JSON.stringify(res));
`,
  );
  chmodSync(fake, 0o755);
  writeText(join(dir, ".chipchop/ai.yaml"), `providers:\n  claude: { type: claude, command: ${JSON.stringify(fake)}, env: { FAKE_MODE: ${mode} } }\nsettings: { maxRepairs: ${maxRepairs}${settings} }\n`);
  return { dir, log: () => { try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } } };
}

test("los límites solo se pasan si el CLI los documenta", () => {
  const limits = { maxTurns: 30, maxBudgetUsd: 2, maxAiCredits: 60, lean: true, effort: "low" as const };
  const none = buildInvocation({ type: "claude" }, { provider: "c" }, "x", { flags: new Set(), limits });
  assert.ok(!none.args.includes("--max-turns") && !none.args.includes("--strict-mcp-config"));
  const some = buildInvocation({ type: "claude" }, { provider: "c" }, "x", { flags: new Set(["--max-turns", "--max-budget-usd", "--strict-mcp-config"]), limits });
  assert.deepEqual(some.args.slice(some.args.indexOf("--max-turns"), some.args.indexOf("--max-turns") + 4), ["--max-turns", "30", "--max-budget-usd", "2"]);
  assert.ok(some.args.includes("--strict-mcp-config"));
  const cp = buildInvocation({ type: "copilot" }, { provider: "c" }, "x", { flags: new Set(["--max-ai-credits", "--no-custom-instructions", "--disable-builtin-mcps", "--effort"]), limits });
  for (const f of ["--max-ai-credits", "--no-custom-instructions", "--disable-builtin-mcps", "--effort"]) assert.ok(cp.args.includes(f), f);
  assert.ok(!buildInvocation({ type: "copilot" }, { provider: "c" }, "x", { flags: new Set(["--max-ai-credits"]), limits: { ...limits, lean: false } }).args.includes("--no-custom-instructions"));
  assert.ok(!buildInvocation({ type: "copilot" }, { provider: "c" }, "x").args.includes("--max-ai-credits"));
});

test("pipeline: el código genera lo mecánico, la IA recibe el análisis, y la segunda vez no gasta nada", { skip, timeout: 60000 }, async () => {
  const { dir, log } = setup("ok");
  try {
    const r1 = await runAi({ appDir: dir });
    assert.equal(r1.ok, true, r1.issues);
    const calls = log();
    assert.equal(calls.length, 3, "discover + flows (hay un modal) + mocks");
    assert.match(calls[0]!.prompt, /scan\.json/);
    assert.match(calls[0]!.prompt, /never read node_modules/);
    assert.ok(calls[0]!.args.includes("--max-turns") && calls[0]!.args.includes("--strict-mcp-config"));
    assert.match(readFileSync(join(dir, ".chipchop/states.yaml"), "utf8"), /route: \/#!\/x/);
    assert.match(readFileSync(join(dir, ".chipchop/ai/scan.json"), "utf8"), /"\/api\/l|GET \/api\/l/);
    assert.ok(r1.warnings.some((w) => /no modificó/.test(w)), "la IA falsa no escribió nada: se avisa");

    const r2 = await runAi({ appDir: dir });
    assert.equal(r2.ok, true);
    assert.equal(log().length, 3, "sin cambios no hay nuevas llamadas");
    const plan = planAi(dir);
    assert.ok(plan.stages.every((s) => !s.willRun));

    await runAi({ appDir: dir, force: true });
    assert.equal(log().length, 6, "--force las repite");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pipeline: flows y mocks se omiten si el código no los necesita", { skip, timeout: 60000 }, async () => {
  const { dir, log } = setup("ok");
  try {
    put(dir, "js/app.js", `angular.module('a').config(function($routeProvider){$routeProvider.when('/',{templateUrl:'h.html'}).when('/x',{templateUrl:'x.html'});});`);
    const r = await runAi({ appDir: dir });
    assert.equal(r.ok, true, r.issues);
    assert.equal(log().length, 1, "solo discover");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pipeline: un error informado con exit 0 corta la generación", { skip, timeout: 60000 }, async () => {
  const { dir, log } = setup("iserr");
  try {
    await assert.rejects(runAi({ appDir: dir }), /reported an error/);
    assert.equal(log().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pipeline: un flujo sin título se completa antes de mocks sin recurrir a repair", { skip }, async () => {
  const { dir } = setup("untitled", "", 0);
  try {
    const result = await runAi({ appDir: dir });
    assert.equal(result.ok, true, result.issues);
    assert.deepEqual(result.runs.map((run) => run.stage), ["discover", "flows", "mocks"]);
    assert.match(readFileSync(join(dir, ".chipchop/flows/delete-operation.flow.yaml"), "utf8"), /# Keep this comment[\s\S]*title: Delete operation/);
    assert.deepEqual((await runAi({ appDir: dir })).runs, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pipeline: el tope de coste de la generación frena la siguiente etapa", { skip, timeout: 60000 }, async () => {
  const { dir, log } = setup("pricey", ", maxRunCostUsd: 5");
  try {
    const r = await runAi({ appDir: dir });
    assert.equal(r.ok, false);
    assert.match(r.issues, /detenida antes de flows/);
    assert.equal(log().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repair: si la reparación no cambia nada no se reintenta", { skip, timeout: 60000 }, async () => {
  const { dir, log } = setup("ok");
  try {
    writeFileSync(join(dir, ".chipchop/mocks-bad.txt"), "x");
    writeText(join(dir, ".chipchop/flows/bad.flow.yaml"), "id: bad\ntitle: Bad\nsteps:\n  - capture: no-existe\n");
    const r = await runAi({ appDir: dir, stages: ["repair"] });
    assert.equal(r.ok, false);
    assert.equal(log().length, 1, "una sola reparación aunque maxRepairs sea 3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

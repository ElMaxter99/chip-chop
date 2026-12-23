import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_RESOLUTION_BUDGET, validateRef } from "../contracts/index.js";
import type { ResolutionBudget, ResolutionTask } from "../contracts/index.js";
import { sampleUnknown } from "../contracts/testing/fixtures.js";
import { CliResolver } from "./cli-resolver.js";
import { buildPrompt, bundleSchema, redact } from "./prompt.js";
import { PROVIDER_PROFILES, type ProviderId } from "./providers.js";

const HANDLER = "urn:chip-chop:contract:v1:fixture-set#/$defs/handler";
const handler = { id: "contacts-report", match: { method: "GET", urlPattern: "/api/reports/:kind" }, behavior: { kind: "static", response: { status: 200, json: { total: 3 } } }, version: 1, origin: "manual", evidence: [] };
const task = (extra: Partial<ResolutionTask> = {}): ResolutionTask => ({
  unknown: sampleUnknown(), expectedSchema: HANDLER, instructions: "Write one mock handler.",
  fragments: [{ file: "app/contacts/contacts.service.js", range: { startLine: 31, endLine: 33 }, text: "return $http.get(base + kind)" }], ...extra,
});
const budget = (extra: Partial<ResolutionBudget> = {}): ResolutionBudget => ({ ...DEFAULT_RESOLUTION_BUDGET, timeoutMs: 30_000, ...extra });

const HELP: Record<ProviderId, string> = {
  claude: "--tools --strict-mcp-config --safe-mode --no-session-persistence --max-budget-usd --model",
  copilot: "--available-tools --deny-tool --disable-builtin-mcps --no-custom-instructions --max-ai-credits --model",
  codex: "--sandbox --ignore-user-config --ephemeral --disable --ignore-rules --model",
};
interface Reply { text?: string; cost?: number; tokens?: number; exit?: number; stderr?: string; hang?: boolean; subtype?: string }
interface Call { args: string[]; stdin: string; cwd: string; files: string[] }

/** A CLI that prints the events of the real one and writes down every call to the model. */
function fakeCli(type: ProviderId, replies: Reply[], options: { help?: string; features?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cc-resolver-"));
  const log = join(dir, "calls.jsonl");
  const script = join(dir, "fake.cjs");
  writeFileSync(script, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "help" || args[0] === "--help") { console.log(${JSON.stringify((options.help ?? HELP[type]).split(" ").join("\n"))}); process.exit(0); }
if (args[0] === "features") { console.log(${JSON.stringify(options.features ?? "shell_tool  stable  true\nview_image  stable  true\njs_repl  removed  false")}); process.exit(0); }
const log = ${JSON.stringify(log)};
const n = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\\n").length : 0;
fs.appendFileSync(log, JSON.stringify({ args, stdin: fs.readFileSync(0, "utf8"), cwd: process.cwd(), files: fs.readdirSync(".") }) + "\\n");
const r = ${JSON.stringify(replies)}[n] ?? {};
const say = (e) => console.log(JSON.stringify(e));
const t = r.tokens ?? 10;
if (r.stderr) console.error(r.stderr);
if (r.hang) setInterval(() => {}, 1000);
else {
  if (${JSON.stringify(type)} === "claude") say({ type: "result", subtype: r.subtype ?? "success", is_error: !!r.subtype, result: r.text ?? "", ...(r.cost === undefined ? {} : { total_cost_usd: r.cost }), usage: { input_tokens: t, output_tokens: t } });
  else if (${JSON.stringify(type)} === "copilot") {
    say({ type: "assistant.message", data: { content: r.text ?? "" } });
    say({ type: "session.usage_checkpoint", data: { totalNanoAiu: 2e9, accountingSnapshot: { tokenDetails: { input: { tokenCount: t }, output: { tokenCount: t } } } } });
    say({ type: "result", exitCode: r.exit ?? 0 });
  } else {
    say({ type: "item.completed", item: { type: "agent_message", text: r.text ?? "" } });
    say({ type: "turn.completed", usage: { input_tokens: t, output_tokens: t } });
  }
  process.exitCode = r.exit ?? 0;
}
`);
  chmodSync(script, 0o755);
  let command = script;
  if (process.platform === "win32") {
    command = join(dir, "fake.cmd");
    writeFileSync(command, `@"${process.execPath}" "${script}" %*\r\n`);
  }
  // Only whole lines: a test may look while the CLI is still writing one.
  const calls = (): Call[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l) as Call) : []);
  return { calls, create: (extra: { model?: string; maxAiCredits?: number } = {}) => CliResolver.create({ config: { type, command }, ...extra }) };
}
const valid = JSON.stringify(handler);

for (const type of ["claude", "copilot", "codex"] as const) {
  test(`${type}: closed context, no tools, validated answer and honest usage`, async () => {
    const cli = fakeCli(type, [{ text: valid, cost: 0.02 }]);
    const resolver = await cli.create({ model: "m1" });
    assert.equal(cli.calls().length, 0, "looking for the CLI never calls the model");
    assert.deepEqual(resolver.capabilities, PROVIDER_PROFILES[type].capabilities);
    assert.equal(resolver.capabilities.enforcesHardBudget, false);
    const outcome = await resolver.resolve(task(), budget());
    assert.equal(outcome.kind, "resolved");
    if (outcome.kind !== "resolved") return;
    assert.equal(outcome.cached, false);
    assert.deepEqual(outcome.output, { ...handler, origin: "ai", evidence: sampleUnknown().evidence });

    const [call] = cli.calls();
    assert.equal(cli.calls().length, 1);
    assert.deepEqual(call!.files, [], "it runs in an empty folder");
    assert.ok(!existsSync(call!.cwd), "the folder is removed");
    assert.ok(call!.stdin.includes("$http.get(base + kind)"));
    assert.ok(!call!.args.some((a) => a.includes("$http")), "source code never goes in the arguments");
    assert.equal(call!.args[call!.args.indexOf("--model") + 1], "m1");
    const expected = { claude: ["--tools", ""], copilot: ["--available-tools=", "--deny-tool=shell"], codex: ["--disable", "shell_tool"] }[type];
    assert.ok(call!.args.join(" ").includes(expected.join(" ")), call!.args.join(" "));

    assert.equal(outcome.usage.calls.status === "measured" && outcome.usage.calls.value, 1);
    assert.equal(outcome.usage.outputTokens.status === "measured" && outcome.usage.outputTokens.value, 10);
    assert.equal(outcome.usage.costUsd.status, type === "claude" ? "measured" : "not-reported");
    assert.equal(outcome.usage.aiCredits.status, type === "copilot" ? "measured" : "not-reported");
    assert.equal(outcome.usage.durationMs.status, "measured");
  });
}

test("codex turns off only the features it has, and custom commands are refused", async () => {
  const cli = fakeCli("codex", [{ text: valid }]);
  const resolver = await cli.create();
  await resolver.resolve(task(), budget());
  const args = cli.calls()[0]!.args;
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.ok(args.includes("view_image") && !args.includes("js_repl"), "only features that this version has");
  await assert.rejects(CliResolver.create({ config: { type: "custom", command: "anything" } }), { reason: "unsupported-provider" });
});

test("a CLI that cannot run without tools is refused instead of used", async () => {
  await assert.rejects(fakeCli("claude", [], { help: "--model --strict-mcp-config" }).create(), { reason: "isolation-unsupported" });
  await assert.rejects(fakeCli("copilot", [], { help: "--model --deny-tool" }).create(), { reason: "isolation-unsupported" });
  await assert.rejects(fakeCli("codex", [], { features: "view_image stable true" }).create(), { reason: "isolation-unsupported" });
  await assert.rejects(CliResolver.create({ config: { type: "claude", command: join(tmpdir(), "no-such-cli") } }), { reason: "not-installed" });
});

test("an invalid answer is repaired once and never more than the budget says", async () => {
  const fixed = fakeCli("claude", [{ text: "Sure! Here it is", cost: 0.01 }, { text: "```json\n" + valid + "\n```", cost: 0.02 }]);
  const outcome = await (await fixed.create()).resolve(task(), budget());
  assert.equal(outcome.kind, "resolved");
  assert.deepEqual(outcome.usage.costUsd, { status: "measured", value: 0.03, unit: "usd", source: "claude cli output" });
  assert.match(fixed.calls()[1]!.stdin, /PROBLEMS: .*not a single JSON value/);

  const bad = fakeCli("claude", [{ text: "{}" }, { text: "{}" }, { text: valid }]);
  const invalid = await (await bad.create()).resolve(task(), budget());
  assert.equal(invalid.kind, "invalid");
  assert.equal(bad.calls().length, 2);

  const none = fakeCli("claude", [{ text: "{}" }, { text: valid }]);
  assert.equal((await (await none.create()).resolve(task(), budget({ maxRepairs: 0 }))).kind, "invalid");
  assert.equal(none.calls().length, 1);

  const endless = fakeCli("claude", Array.from({ length: 9 }, () => ({ text: "{}" })));
  await (await endless.create()).resolve(task(), budget({ maxRepairs: Infinity }));
  assert.ok(endless.calls().length <= 4);
});

test("cost, time and call limits stop the task", async () => {
  const pricey = fakeCli("claude", [{ text: "{}", cost: 0.5 }, { text: valid }]);
  assert.equal((await (await pricey.create()).resolve(task(), budget({ maxCostUsd: 0.4 }))).kind, "budget-exceeded");
  assert.equal(pricey.calls().length, 1, "no repair once the limit is spent");
  const args = pricey.calls()[0]!.args;
  assert.equal(args[args.indexOf("--max-budget-usd") + 1], "0.4");

  const stopped = fakeCli("claude", [{ subtype: "error_max_budget_usd", cost: 0.5, exit: 1 }]);
  assert.equal((await (await stopped.create()).resolve(task(), budget({ maxCostUsd: 0.4 }))).kind, "budget-exceeded");

  const slow = fakeCli("claude", [{ hang: true }]);
  const late = await (await slow.create()).resolve(task(), budget({ timeoutMs: 1500 }));
  assert.equal(late.kind, "budget-exceeded");
  assert.equal(late.usage.costUsd.status, "not-reported");

  const unused = fakeCli("claude", []);
  const resolver = await unused.create();
  assert.equal((await resolver.resolve(task(), budget({ maxCalls: 0 }))).kind, "budget-exceeded");
  assert.equal((await resolver.resolve(task(), budget({ timeoutMs: 0 }))).kind, "budget-exceeded");
  assert.equal(unused.calls().length, 0);
});

test("cancelling before or during a call", async () => {
  const cli = fakeCli("claude", [{ hang: true }]);
  const resolver = await cli.create();
  const before = await resolver.resolve(task(), budget(), AbortSignal.abort());
  assert.equal(before.kind, "cancelled");
  assert.equal(cli.calls().length, 0);

  const stop = new AbortController();
  const running = resolver.resolve(task(), budget(), stop.signal);
  while (!cli.calls().length) await new Promise((r) => setTimeout(r, 25));
  stop.abort();
  const outcome = await running;
  assert.equal(outcome.kind, "cancelled");
  assert.equal(outcome.usage.calls.status === "measured" && outcome.usage.calls.value, 1, "a cancelled call may still be charged");
});

test("provider failures are not repaired and do not leak the context", async () => {
  const cli = fakeCli("claude", [{ exit: 1, stderr: "Error: rejected input return $http.get(base + kind) for ana@example.com" }]);
  const outcome = await (await cli.create()).resolve(task(), budget());
  assert.equal(outcome.kind, "failed");
  assert.equal(cli.calls().length, 1);
  if (outcome.kind !== "failed") return;
  assert.match(outcome.error, /rejected input/);
  assert.ok(!outcome.error.includes("$http") && !outcome.error.includes("ana@"), outcome.error);

  const unsure = fakeCli("claude", [{ text: '{"unresolved":true}' }]);
  assert.equal((await (await unsure.create()).resolve(task(), budget())).kind, "failed");
  assert.equal(unsure.calls().length, 1);
});

test("a task that is too large, unsafe or unknown never leaves the machine", async () => {
  const cli = fakeCli("claude", []);
  const resolver = await cli.create();
  const fragment = task().fragments[0]!;
  for (const bad of [
    { fragments: [{ ...fragment, text: "x".repeat(60_000) }] },
    { fragments: Array.from({ length: 21 }, () => fragment) },
    { fragments: [{ ...fragment, file: "../../etc/passwd" }] },
    { expectedSchema: "urn:chip-chop:contract:v1:nothing" },
  ]) assert.equal((await resolver.resolve(task(bad), budget())).kind, "failed");
  assert.equal(cli.calls().length, 0);
});

test("credentials and emails are removed from what is sent; endpoints stay", () => {
  const text = `password: "hunter22", apiKey = 'abcd1234', tokenUrl: '/api/token'
Authorization: Bearer abcdef123456
db = "https://user:pass@db.local/x"; to = "ana@example.com"; jwt = eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl`;
  const clean = redact(text);
  for (const secret of ["hunter22", "abcd1234", "abcdef123456", "user:pass", "ana@", "eyJ"]) assert.ok(!clean.includes(secret), secret);
  assert.ok(clean.includes("'/api/token'"));
  const prompt = buildPrompt(task({ fragments: [{ file: "a.js", text }] }));
  assert.ok(!prompt.includes("hunter22") && !prompt.includes("ana@example.com"));
});

test("the schema sent to the model is self-contained", () => {
  for (const ref of [HANDLER, "urn:chip-chop:contract:v1:inventory#/$defs/route", "urn:chip-chop:contract:v1:revision#/$defs/buildRecipe", "urn:chip-chop:contract:v1:unknown"]) {
    const bundle = bundleSchema(ref);
    const text = JSON.stringify(bundle);
    assert.ok(!text.includes("urn:"), ref);
    const defs = (bundle.$defs ?? {}) as Record<string, unknown>;
    for (const [, name] of text.matchAll(/"\$ref":"#\/\$defs\/([^"]+)"/g)) assert.ok(name! in defs, `${ref}: ${name}`);
  }
  assert.deepEqual(validateRef(HANDLER, { ...handler, origin: "ai" }), []);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { makeRepo } from "./demoRepo.js";
import { prepareTarget } from "./runner.js";

const config = { app: "Demo", framework: "other", executionMode: "auto", serve: { staticDir: ".", url: "http://localhost:{port}" } };

test("automatic builds read each branch's package script and serve a generated alternate entry at the root", async () => {
  const app = makeRepo();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: app, stdio: "ignore" });
  try {
    for (const [ref, file] of [["develop", "dist/index.html"], ["restyle", "paquete/inicio.html"]] as const) {
      git("checkout", ref);
      writeFileSync(join(app, "package.json"), JSON.stringify({ scripts: { build: "node build.cjs" } }));
      writeFileSync(join(app, "build.cjs"), `const fs = require("node:fs"); fs.mkdirSync(${JSON.stringify(file.split("/")[0])}); fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify("<!doctype html><html><body>" + ref + "</body></html>")});`);
      if (ref === "restyle") git("rm", "index.html");
      git("add", "package.json", "build.cjs");
      git("commit", "-m", "Build " + ref);
    }
    writeFileSync(join(app, ".chipchop", "config.yaml"), stringify(config));
    for (const ref of ["develop", "restyle"]) {
      const log: string[] = [];
      const prepared = await prepareTarget({ hostAppDir: app, target: { ref, label: ref }, catalog: "cwd", install: false, keepWorktree: false, log: (line) => log.push(line) });
      try {
        const response = await fetch(prepared.baseUrl.replace("localhost", "127.0.0.1"));
        assert.equal(response.status, 200);
        assert.match(await response.text(), new RegExp(ref));
        assert.ok(log.includes("$ npm run build"));
      } finally { await prepared.cleanup(); }
    }
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test("only an authorized AI consultation can pick a real candidate when automatic detection is ambiguous", { skip: process.platform === "win32" }, async () => {
  const app = makeRepo();
  const script = join(app, "fake-ai");
  const marker = join(app, "consulted");
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: app, stdio: "ignore" });
    git("rm", "index.html");
    writeFileSync(join(app, "indexDev.html"), "<!doctype html><html>dev</html>");
    writeFileSync(join(app, "indexProd.html"), "<!doctype html><html>prod</html>");
    git("add", "indexDev.html", "indexProd.html");
    git("commit", "-m", "Two entry points");
    writeFileSync(join(app, ".chipchop", "config.yaml"), stringify(config));
    const reply = (entry: string) => writeFileSync(script, `#!/bin/sh\nprintf called > "$CHIP_TEST_MARKER"\nprintf '%s\\n' '${JSON.stringify({ entry })}'\n`, { mode: 0o755 });
    writeFileSync(join(app, ".chipchop", "ai.yaml"), stringify({
      providers: { fixture: { type: "copilot", command: script, env: { CHIP_TEST_MARKER: marker } } },
      stages: { discover: { provider: "fixture" } },
    }));
    reply("indexDev.html");
    const options = { hostAppDir: app, target: { ref: "develop", label: "develop" }, catalog: "cwd" as const, install: false, keepWorktree: false, log: () => {} };
    await assert.rejects(prepareTarget(options), /indexDev\.html, indexProd\.html/);
    assert.equal(existsSync(marker), false);
    const prepared = await prepareTarget({ ...options, allowAiRuntime: true });
    try {
      assert.equal(readFileSync(marker, "utf8"), "called");
      assert.match(await (await fetch(prepared.baseUrl.replace("localhost", "127.0.0.1"))).text(), /<html>dev<\/html>/);
    } finally { await prepared.cleanup(); }
    reply("../outside.html");
    await assert.rejects(prepareTarget({ ...options, allowAiRuntime: true }), /Páginas candidatas/);
  } finally { rmSync(app, { recursive: true, force: true }); }
});

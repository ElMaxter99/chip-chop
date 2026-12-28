import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { makeRepo } from "./demoRepo.js";
import { prepareTarget, registryAuthHint } from "./runner.js";
import { inspectStaticEntries, resolveLegacyRoot } from "./static-server.js";
import type { Config } from "./types.js";

test("the legacy http-server configuration serves both branches without running npx", async () => {
  const app = makeRepo();
  const file = join(app, ".chipchop", "config.yaml");
  const config = parse(readFileSync(file, "utf8")) as Config;
  config.serve = { command: "npx --yes http-server . -p {port} -s", url: "http://localhost:{port}" };
  writeFileSync(file, stringify(config));
  try {
    for (const ref of ["develop", "restyle"]) {
      const logs: string[] = [];
      const target = await prepareTarget({ hostAppDir: app, target: { ref, label: ref }, catalog: "cwd", install: false, keepWorktree: false, log: (line) => logs.push(line) });
      try {
        const url = target.baseUrl.replace("localhost", "127.0.0.1");
        assert.ok(logs.some((line) => line.includes("servidor local de Chip Chop")));
        const home = await fetch(url);
        assert.equal(home.status, 200);
        assert.match(await home.text(), /<!doctype html>/i);
        const stylesheet = await fetch(url + "/style.css", { method: "HEAD" });
        assert.match(stylesheet.headers.get("content-type") ?? "", /^text\/css/);
        assert.equal((await fetch(url + "/.git")).status, 404);
        assert.equal((await fetch(url + "/missing.js")).status, 404);
      } finally {
        await target.cleanup();
      }
    }
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test("the legacy root finds conventional and custom build output on different branches", async () => {
  const app = makeRepo();
  const file = join(app, ".chipchop", "config.yaml");
  const config = parse(readFileSync(file, "utf8")) as Config;
  config.serve = { command: "npx --yes http-server . -p {port} -s", url: "http://localhost:{port}" };
  const outputs = [["develop", "dist/client/browser"], ["restyle", "entrega/frontend/browser"]] as const;
  config.branchOverrides = Object.fromEntries(outputs.map(([ref, directory]) => [ref, {
    build: { command: `node -e "const fs = require('node:fs'); fs.mkdirSync('${directory}', {recursive:true}); fs.renameSync('index.html', '${directory}/index.html'); fs.copyFileSync('style.css', '${directory}/style.css');"` },
  }]));
  writeFileSync(file, stringify(config));
  try {
    for (const [ref, directory] of outputs) {
      const logs: string[] = [];
      const target = await prepareTarget({ hostAppDir: app, target: { ref, label: ref }, catalog: "cwd", install: false, keepWorktree: false, log: (line) => logs.push(line) });
      try {
        assert.ok(logs.some((line) => line.includes(`Se encontró index.html en «${directory}» tras compilar ${ref}`)));
        const url = target.baseUrl.replace("localhost", "127.0.0.1");
        assert.match(await (await fetch(url)).text(), /<!doctype html>/i);
        assert.equal((await fetch(url + "/style.css")).status, 200);
      } finally {
        await target.cleanup();
      }
    }
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test("the legacy root names ambiguous outputs and ignores dependency indexes", async () => {
  const app = makeRepo();
  try {
    rmSync(join(app, "index.html"));
    for (const dir of ["dist/node_modules/sample", "src"]) {
      mkdirSync(join(app, dir), { recursive: true });
      writeFileSync(join(app, dir, "index.html"), "<!doctype html>");
    }
    writeFileSync(join(app, "src", "indexDev.html"), "<!doctype html>");
    await assert.rejects(resolveLegacyRoot(app), (error: Error) => {
      assert.match(error.message, /No se encontró index.html/);
      assert.match(error.message, /src\/index\.html, src\/indexDev\.html/);
      assert.match(error.message, /serve\.staticDir/);
      assert.doesNotMatch(error.message, /node_modules/);
      return true;
    });
    const before = await inspectStaticEntries(app);
    for (const dir of ["entrega/a", "entrega/b"]) {
      mkdirSync(join(app, dir), { recursive: true });
      writeFileSync(join(app, dir, "index.html"), "<!doctype html>");
    }
    await assert.rejects(resolveLegacyRoot(app, before), /entrega\/a\/index\.html, entrega\/b\/index\.html/);
    for (const dir of ["dist/browser", "www"]) {
      mkdirSync(join(app, dir), { recursive: true });
      writeFileSync(join(app, dir, "index.html"), "<!doctype html>");
    }
    await assert.rejects(resolveLegacyRoot(app), /dist\/browser, www.*serve\.staticDir/s);
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test("the project uses the npm that belongs to each branch's Node version", { skip: process.platform === "win32" }, async () => {
  const app = makeRepo();
  const fakeNvm = mkdtempSync(join(tmpdir(), "chipchop-nvm-"));
  const originalNvm = process.env.NVM_DIR;
  const originalPath = process.env.PATH;
  process.env.NVM_DIR = fakeNvm;
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: app, stdio: "ignore" });
  try {
    writeFileSync(join(fakeNvm, "nvm.sh"), 'nvm() { case "$2" in default) set -- "$1" 22 ;; esac; printf "%s/%s/bin/node\n" "$NVM_DIR" "$2"; }\n');
    for (const [ref, version] of [["develop", "14"], ["restyle", "22"]] as const) {
      git("checkout", ref);
      writeFileSync(join(app, ".nvmrc"), version + "\n");
      git("add", ".nvmrc");
      git("commit", "-m", "Pin Node");
      const bin = join(fakeNvm, version, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "node"), "", { mode: 0o755 });
      writeFileSync(join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' '${version}' > "$1.txt"\n`, { mode: 0o755 });
    }
    const file = join(app, ".chipchop", "config.yaml");
    const config = parse(readFileSync(file, "utf8")) as Config;
    config.build = { install: "npm install", command: "npm build" };
    config.serve = { staticDir: ".", url: "http://localhost:{port}" };
    writeFileSync(file, stringify(config));
    for (const [ref, version] of [["develop", "14"], ["restyle", "22"]] as const) {
      const target = await prepareTarget({ hostAppDir: app, target: { ref, label: ref }, catalog: "cwd", install: true, keepWorktree: false, log: () => {} });
      try {
        for (const phase of ["install", "build"]) {
          const response = await fetch(target.baseUrl.replace("localhost", "127.0.0.1") + "/" + phase + ".txt");
          assert.equal(await response.text(), version + "\n");
        }
      } finally {
        await target.cleanup();
      }
    }
    git("checkout", "feature");
    // The launcher can start Electron with Git and Bash in PATH but without Node/npm.
    const launcherBin = join(fakeNvm, "launcher-bin");
    mkdirSync(launcherBin);
    for (const tool of ["bash", "git"]) {
      const location = execFileSync("/bin/sh", ["-c", "command -v " + tool], { encoding: "utf8" }).trim();
      symlinkSync(location, join(launcherBin, tool));
    }
    process.env.PATH = launcherBin;
    writeFileSync(file, stringify(config));
    const target = await prepareTarget({ hostAppDir: app, target: { ref: "feature", label: "feature" }, catalog: "cwd", install: true, keepWorktree: false, log: () => {} });
    try {
      const response = await fetch(target.baseUrl.replace("localhost", "127.0.0.1") + "/install.txt");
      assert.equal(await response.text(), "22\n");
    } finally {
      await target.cleanup();
    }
    config.branchOverrides = {
      feature: {
        build: { nodeVersion: "14", command: "npm build static" },
        serve: { staticDir: "dist", url: "http://localhost:{port}", readyPath: "/build.txt" },
      },
    };
    writeFileSync(join(fakeNvm, "14", "bin", "npm"), '#!/bin/sh\nif [ "$2" = static ]; then /bin/mkdir -p dist; printf "14\\n" > dist/build.txt; else printf "14\\n" > "$1.txt"; fi\n', { mode: 0o755 });
    writeFileSync(file, stringify(config));
    const customized = await prepareTarget({ hostAppDir: app, target: { ref: "feature", label: "feature" }, catalog: "ref", install: true, keepWorktree: false, log: () => {} });
    try {
      const base = customized.baseUrl.replace("localhost", "127.0.0.1");
      assert.equal(await (await fetch(base + "/build.txt")).text(), "14\n");
      assert.equal((await fetch(base + "/index.html")).status, 404);
    } finally {
      await customized.cleanup();
    }
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalNvm === undefined) delete process.env.NVM_DIR;
    else process.env.NVM_DIR = originalNvm;
    rmSync(fakeNvm, { recursive: true, force: true });
    rmSync(app, { recursive: true, force: true });
  }
});

test("uses a pinned Node with its own npm from fnm when a newer Node is on PATH", { skip: process.platform === "win32" }, async () => {
  const app = makeRepo();
  const managers = mkdtempSync(join(tmpdir(), "chipchop-node-version-"));
  const previous = { NVM_DIR: process.env.NVM_DIR, FNM_DIR: process.env.FNM_DIR, VOLTA_HOME: process.env.VOLTA_HOME };
  process.env.NVM_DIR = join(managers, "nvm");
  process.env.FNM_DIR = join(managers, "fnm");
  process.env.VOLTA_HOME = join(managers, "volta");
  const bin = join(process.env.FNM_DIR, "node-versions", "v8.15.1", "installation", "bin");
  try {
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "node"), '#!/bin/sh\nprintf "v8.15.1\\n"\n', { mode: 0o755 });
    writeFileSync(join(bin, "npm"), '#!/bin/sh\nnode --version > node-used.txt\n', { mode: 0o755 });
    const file = join(app, ".chipchop", "config.yaml");
    const config = parse(readFileSync(file, "utf8")) as Config;
    config.build = { nodeVersion: "8.15.1", command: "npm run build" };
    config.serve = { staticDir: ".", url: "http://localhost:{port}" };
    writeFileSync(file, stringify(config));
    for (const ref of ["develop", "restyle"]) {
      const target = await prepareTarget({ hostAppDir: app, target: { ref, label: ref }, catalog: "cwd", install: false, keepWorktree: false, log: () => {} });
      try {
        const response = await fetch(target.baseUrl.replace("localhost", "127.0.0.1") + "/node-used.txt");
        assert.equal(await response.text(), "v8.15.1\n");
      } finally { await target.cleanup(); }
    }
    rmSync(bin, { recursive: true });
    await assert.rejects(prepareTarget({ hostAppDir: app, target: { ref: "develop", label: "develop" }, catalog: "cwd", install: false, keepWorktree: false, log: () => {} }), /requiere Node 8\.15\.1.*Instala la versión requerida/);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(app, { recursive: true, force: true });
    rmSync(managers, { recursive: true, force: true });
  }
});

test("the install uses the untracked .npmrc of the project, and only the install", async () => {
  const app = makeRepo();
  const out = mkdtempSync(join(tmpdir(), "chipchop-npmrc-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: app, stdio: "ignore" });
  const probe = (name: string, exit = 0) => {
    const file = join(out, name + ".cjs");
    writeFileSync(file, `const fs=require("fs");fs.writeFileSync(${JSON.stringify(join(out, name))},fs.existsSync(".npmrc")?fs.readFileSync(".npmrc","utf8"):"none");if(${exit}){console.error("npm ERR! code E401");process.exit(${exit})}`);
    return `node "${file}"`;
  };
  // Git for Windows may check the file of the branch out with CRLF.
  const seen = (name: string) => readFileSync(join(out, name), "utf8").replaceAll("\r\n", "\n");
  const file = join(app, ".chipchop", "config.yaml");
  const configure = (install: string) => {
    const config = parse(readFileSync(file, "utf8")) as Config;
    config.build = { install, command: probe("build") };
    config.serve = { staticDir: ".", url: "http://localhost:{port}" };
    writeFileSync(file, stringify(config));
  };
  const logs: string[] = [];
  const prepare = (ref: string) => prepareTarget({ hostAppDir: app, target: { ref, label: ref }, catalog: "cwd", install: true, keepWorktree: false, log: (line) => logs.push(line) });
  try {
    // One branch has its own .npmrc, which wins over the one in the folder.
    git("checkout", "restyle");
    writeFileSync(join(app, ".npmrc"), "from=branch\n");
    git("add", ".npmrc");
    git("commit", "-m", "npmrc");
    git("checkout", "develop");
    writeFileSync(join(app, ".npmrc"), "//registry.example/:_authToken=s3cret\n");
    configure(probe("install"));
    await (await prepare("develop")).cleanup();
    assert.equal(seen("install"), "//registry.example/:_authToken=s3cret\n");
    assert.equal(seen("build"), "none");
    await (await prepare("restyle")).cleanup();
    assert.equal(seen("install"), "from=branch\n");
    assert.equal(seen("build"), "from=branch\n");
    configure(probe("failed", 1));
    await assert.rejects(prepare("develop"), /command failed \(1\).*pide autenticación/);
    assert.equal(logs.filter((line) => line.includes(".npmrc de tu carpeta")).length, 2);
    assert.ok(!logs.join("\n").includes("s3cret"));
    assert.ok(existsSync(join(app, ".npmrc")));
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(app, { recursive: true, force: true });
  }
});

test("only a registry that refuses the credentials is explained as such", () => {
  assert.match(registryAuthHint('npm ERR! code\n E401\nnpm ERR! Unable to authenticate, need: Basic realm="https://npm.fontawesome.com/",service="npm.fontawesome.com"') ?? "", /npm\.fontawesome\.com pide autenticación/);
  assert.match(registryAuthHint("npm error 401 Unauthorized - GET https://npm.example.com/pkg") ?? "", /npm\.example\.com pide/);
  assert.equal(registryAuthHint("npm ERR! code ERESOLVE\nnpm WARN deprecated angular@1.8.0"), undefined);
});

test("a registry that refuses access falls back to the installed node_modules, and a branch they fit does not install", { skip: process.platform === "win32" }, async () => {
  const app = makeRepo();
  const bin = mkdtempSync(join(tmpdir(), "chipchop-npm-"));
  const originalPath = process.env.PATH;
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: app, stdio: "ignore" });
  const file = join(app, ".chipchop", "config.yaml");
  const configure = (install: string) => {
    const config = parse(readFileSync(file, "utf8")) as Config;
    config.build = { install };
    config.serve = { staticDir: ".", url: "http://localhost:{port}" };
    writeFileSync(file, stringify(config));
  };
  let logs: string[] = [];
  const prepare = () => {
    logs = [];
    return prepareTarget({ hostAppDir: app, target: { ref: "develop", label: "develop" }, catalog: "cwd", install: true, keepWorktree: false, log: (line) => logs.push(line) });
  };
  const runs = () => logs.filter((line) => line.startsWith("$ "));
  try {
    // Like npm: it only needs the registry when the private package is missing. It also writes, to detect a shared folder.
    const npm = '#!/bin/sh\n[ "$1" = ci ] && rm -rf node_modules\nif [ -f node_modules/pro/ok ]; then echo changed > node_modules/pro/ok; exit 0; fi\nmkdir -p node_modules/partial\necho "npm ERR! code E401" >&2\nexit 1\n';
    writeFileSync(join(bin, "npm"), npm, { mode: 0o755 });
    process.env.PATH = `${bin}:${originalPath}`;
    const branch = (manifest: object) => {
      writeFileSync(join(app, "package.json"), JSON.stringify(manifest));
      git("add", "package.json");
      git("commit", "-m", "Dependencies");
    };
    branch({ dependencies: { pro: "^1.0.0" } });
    configure("npm install");
    await assert.rejects(prepare(), /pide autenticación/);
    assert.deepEqual(runs(), ["$ npm install"]);
    mkdirSync(join(app, "node_modules", "pro"), { recursive: true });
    writeFileSync(join(app, "node_modules", "pro", "ok"), "original");
    for (const command of ["npm install", "npm ci"]) {
      configure(command);
      await (await prepare()).cleanup();
      assert.deepEqual(runs(), [`$ ${command}`, "$ npm install"]);
      assert.equal(readFileSync(join(app, "node_modules", "pro", "ok"), "utf8"), "original");
    }
    rmSync(join(app, "node_modules", "pro", "ok"));
    await assert.rejects(prepare(), /pide autenticación.*En tu node_modules, respecto a la rama: falta pro/);
    assert.equal(runs().length, 2);

    // What is installed is what the branch asks for: nothing to install.
    writeFileSync(join(app, "node_modules", "pro", "package.json"), '{"version":"1.2.0"}');
    writeFileSync(join(app, "node_modules", "pro", "ok"), "original");
    const reused = await prepare();
    await reused.cleanup();
    assert.deepEqual(runs(), []);
    assert.ok(logs.some((line) => line.includes("se copia su node_modules")));
    // The project's own install scripts still run, on the copy.
    branch({ dependencies: { pro: "^1.0.0" }, scripts: { postinstall: "bower install" } });
    await (await prepare()).cleanup();
    assert.deepEqual(runs(), ["$ npm run postinstall"]);
    // Compiled packages are built again when the installation is from another Node: npm 7 and later leave this file.
    writeFileSync(join(app, "node_modules", ".package-lock.json"), "{}");
    writeFileSync(join(app, "node_modules", "pro", "binding.gyp"), "");
    writeFileSync(join(app, ".nvmrc"), process.versions.node);
    await (await prepare()).cleanup();
    assert.deepEqual(runs(), ["$ npm rebuild pro", "$ npm run postinstall"]);
    // Those scripts can also need the private registry.
    writeFileSync(join(app, ".npmrc"), "from=folder\n");
    writeFileSync(join(bin, "npm"), `#!/bin/sh\n[ "$2" = postinstall ] && cp .npmrc '${join(bin, "seen")}'\nexit 0\n`, { mode: 0o755 });
    await (await prepare()).cleanup();
    assert.equal(readFileSync(join(bin, "seen"), "utf8"), "from=folder\n");
    rmSync(join(app, ".npmrc"));
    writeFileSync(join(bin, "npm"), npm, { mode: 0o755 });
    rmSync(join(app, ".nvmrc"));
    assert.equal(readFileSync(join(app, "node_modules", "pro", "ok"), "utf8"), "original");
    // Another version of the dependency is installed as usual.
    branch({ dependencies: { pro: "^2.0.0" } });
    await (await prepare()).cleanup();
    assert.ok(logs.some((line) => line.includes("pro es 1.2.0 y se necesita ^2.0.0")));
    assert.equal(runs()[0], "$ npm ci");
  } finally {
    process.env.PATH = originalPath;
    rmSync(bin, { recursive: true, force: true });
    rmSync(app, { recursive: true, force: true });
  }
});

test("a missing Node says that .nvmrc asks for it, and the version saved for the local branch", async () => {
  const app = makeRepo();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: app, stdio: "ignore" });
  try {
    writeFileSync(join(app, ".nvmrc"), "8.15.1");
    git("add", ".nvmrc");
    git("commit", "-m", "Node");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
    const file = join(app, ".chipchop", "config.yaml");
    const config = parse(readFileSync(file, "utf8")) as Config;
    config.build = { command: "npm run build" };
    config.serve = { staticDir: ".", url: "http://localhost:{port}" };
    config.branchOverrides = { develop: { build: { nodeVersion: "12" } } };
    writeFileSync(file, stringify(config));
    const prepare = (ref: string) => prepareTarget({ hostAppDir: app, target: { ref, label: ref }, catalog: "cwd", install: false, keepWorktree: false, log: () => {} });
    await assert.rejects(prepare("origin/develop"), /Node 8\.15\.1.*\.nvmrc de la rama.*como el Node 12 que ya tiene develop/);
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

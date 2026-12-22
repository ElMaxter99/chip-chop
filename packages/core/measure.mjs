import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
if (process.platform === "win32") {
  const ts = readFileSync("src/runtime/windows-job.ts", "utf8");
  const src = eval("`" + ts.match(/const source = `([\s\S]*?)`;/)[1] + "`");
  const dir = mkdtempSync(join(tmpdir(), "measure-"));
  const root = process.env.SystemRoot, ps = join(root, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const csc = join(root, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  const small = { SystemRoot: root, SystemDrive: process.env.SystemDrive, windir: root, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, TEMP: process.env.TEMP, TMP: process.env.TMP, PATH: process.env.PATH, USERPROFILE: dir, LOCALAPPDATA: join(dir, "l"), APPDATA: join(dir, "a") };
  const run = (name, file, args, env) => { for (let i = 0; i < 3; i++) { const t = performance.now(); const r = spawnSync(file, args, { env: { ...env, C: "exit 23" }, encoding: "utf8", input: "" }); console.log("MEASURE", name, i, Math.round(performance.now() - t), "ms", "code", r.status, (r.stderr || r.stdout || String(r.error ?? "")).slice(0, 300).replace(/\s+/g, " ")); } };
  const P = (s) => ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", s];
  const here = (s) => `@'\n${s}\n'@`;
  const dll = join(dir, "j.dll"), exe = join(dir, "j.exe");
  const provider = `$ErrorActionPreference='Stop'; $o=[System.CodeDom.Compiler.CompilerParameters]::new(); $o.GenerateInMemory=$true; [void]$o.ReferencedAssemblies.Add('System.dll'); $r=[Microsoft.CSharp.CSharpCodeProvider]::new().CompileAssemblyFromSource($o, ${here(src)}); $c=$env:C; $r.CompiledAssembly.GetType('ChipChopJob').GetMethod('Run').Invoke($null, @($env:ComSpec, $c)); exit 1`;
  writeFileSync(join(dir, "j.cs"), src);
  writeFileSync(join(dir, "m.cs"), src + "\npublic static class M { public static void Main() { ChipChopJob.Run(Environment.GetEnvironmentVariable(\"ComSpec\"), Environment.GetEnvironmentVariable(\"C\")); } }");
  console.log("MEASURE csc", existsSync(csc));
  run("csc-dll", csc, ["/nologo", "/t:library", "/out:" + dll, join(dir, "j.cs")], small);
  run("csc-exe", csc, ["/nologo", "/out:" + exe, join(dir, "m.cs")], small);
  for (const [n, env] of [["full", process.env], ["small", small]]) {
    run("empty-" + n, ps, P("exit 23"), env);
    run("provider-" + n, ps, P(provider), env);
    run("addtype-" + n, ps, P(`$ErrorActionPreference='Stop'; Add-Type -TypeDefinition ${here(src)}\n[ChipChopJob]::Run($env:ComSpec, $env:C); exit 1`), env);
    run("dll-" + n, ps, P(`$ErrorActionPreference='Stop'; [void][Reflection.Assembly]::LoadFile('${dll}'); [ChipChopJob]::Run($env:ComSpec, $env:C); exit 1`), env);
    run("exe-" + n, exe, [], env);
  }
}

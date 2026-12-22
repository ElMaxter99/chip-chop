import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Launch } from "./sandbox.js";

// Windows only. Once a command has ended its process tree can no longer be followed, so what it left
// in the background is only found if it was in a Job Object from the start. PowerShell creates the
// job, enters it and runs the command inside: every descendant is born in the job, detached or not.
// The job dies with the command, or when PowerShell is killed, because it holds the only handle.
// This is process cleanup, not isolation: network and files stay as open as without it.

const variable = "CHIPCHOP_JOB_COMMAND";

// C# 5: Windows PowerShell 5.1 compiles it with the .NET Framework compiler.
const source = `
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class ChipChopJob {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr security, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static void Run(string shell, string command) {
    IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
    Check(job != IntPtr.Zero);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION with only LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
    byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
    BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
    Check(SetInformationJobObject(job, 9, limits, limits.Length));
    Check(AssignProcessToJobObject(job, GetCurrentProcess()));
    // Nothing is redirected here, so the command writes straight to the pipes of ChipChop.
    ProcessStartInfo start = new ProcessStartInfo(shell, "/d /s /c \\"" + command + "\\"");
    start.UseShellExecute = false;
    using (Process process = Process.Start(start)) {
      process.WaitForExit();
      // Ends this process too, with the exit code of the command.
      TerminateJobObject(job, unchecked((uint)process.ExitCode));
    }
  }
}`;

// Only .NET calls, no cmdlets: with the empty profile of the commands, the first cmdlet (Add-Type
// included) makes PowerShell index every installed module, which took over 20 s; this takes 0.1 s.
// PowerShell adds PSModulePath to its own environment; the command must not see it.
const script = `$ErrorActionPreference = 'Stop'
$command = $env:${variable}
$options = [System.CodeDom.Compiler.CompilerParameters]::new()
$options.GenerateInMemory = $true
[void]$options.ReferencedAssemblies.Add('System.dll')
$built = [Microsoft.CSharp.CSharpCodeProvider]::new().CompileAssemblyFromSource($options, @'
${source}
'@)
[Environment]::SetEnvironmentVariable('${variable}', $null)
[Environment]::SetEnvironmentVariable('PSModulePath', $null)
[void]$built.CompiledAssembly.GetType('ChipChopJob').GetMethod('Run').Invoke($null, @($env:ComSpec, $command))
exit 1`;

function launch(command: string): Launch {
  return {
    file: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    env: { [variable]: command },
  };
}

export interface WindowsJob {
  launch(command: string): Launch;
}

/** Undefined outside Windows, or when a company policy does not let PowerShell do it. */
export async function openWindowsJob(signal: AbortSignal): Promise<WindowsJob | undefined> {
  if (process.platform !== "win32") return undefined;
  const expected = 23;
  const { file, args, env } = launch(`exit ${expected}`);
  if (!existsSync(file)) return undefined;
  const works = await new Promise<boolean>((done) => {
    const child = spawn(file, args, { env: { ...process.env, ...env }, stdio: "ignore", windowsHide: true, signal, timeout: 30_000 });
    child.once("error", () => done(false));
    child.once("close", (code) => done(code === expected));
  });
  signal.throwIfAborted();
  return works ? { launch } : undefined;
}

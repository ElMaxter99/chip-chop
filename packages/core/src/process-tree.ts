import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

export async function stopChildTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    await new Promise<void>((done) => {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.once("error", () => { child.kill(); done(); });
      killer.once("close", () => done());
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
    for (let attempt = 0; attempt < 10; attempt++) {
      await delay(50);
      process.kill(-pid, 0);
    }
    process.kill(-pid, "SIGKILL");
  } catch {
    // The process group has already exited.
  }
}

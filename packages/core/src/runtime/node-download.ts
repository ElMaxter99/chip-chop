import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { storageLayout } from "../contracts/index.js";
import { abandoned, ownedName, prepareCacheDir, removeDir } from "./git.js";

// cache/node/node-v<version>-<platform>-<arch>/ : versions a project asks for and this computer does not have.

const win = process.platform === "win32";

interface Release { version: string; files: string[]; lts: string | false }

const run = (command: string, args: string[], signal: AbortSignal): Promise<void> => new Promise((done, reject) => {
  execFile(command, args, { signal, windowsHide: true, timeout: 5 * 60_000 }, (error) => (error ? reject(error) : done()));
});

async function save(url: string, file: string, signal: AbortSignal): Promise<void> {
  const data = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]) })
    .then(async (response) => (response.ok ? Buffer.from(await response.arrayBuffer()) : undefined), () => undefined);
  signal.throwIfAborted();
  if (data) return writeFile(file, data);
  // Behind a proxy, fetch does not read the proxy variables and curl does.
  await run("curl", ["-fsSL", "--retry", "2", "-o", file, url], signal);
}

/** Newest release that satisfies `14`, `14.21`, `14.21.3`, `lts/fermium`, `lts/*`, `node` or `stable`. */
export function pickRelease(releases: readonly Release[], wanted: string): Release | undefined {
  const version = wanted.trim().replace(/^v/i, "").toLowerCase();
  if (version === "node" || version === "stable") return releases[0];
  const lts = /^lts\/(.+)$/.exec(version)?.[1];
  if (lts) return releases.find((r) => r.lts && (lts === "*" || r.lts.toLowerCase() === lts));
  return /^\d+(\.\d+){0,2}$/.test(version) ? releases.find((r) => r.version === `v${version}` || r.version.startsWith(`v${version}.`)) : undefined;
}

/** Official binary for this computer. An Apple silicon runs the Intel one of the versions that came before it. */
function binaryOf(release: Release): string | undefined {
  const archs = process.platform === "darwin" && process.arch === "arm64" ? ["arm64", "x64"] : [process.arch === "arm" ? "armv7l" : process.arch];
  for (const arch of archs) {
    if (win && release.files.includes(`win-${arch}-zip`)) return `node-${release.version}-win-${arch}`;
    if (process.platform === "darwin" && release.files.includes(`osx-${arch}-tar`)) return `node-${release.version}-darwin-${arch}`;
    if (process.platform === "linux" && release.files.includes(`linux-${arch}`)) return `node-${release.version}-linux-${arch}`;
  }
  return undefined;
}

/**
 * Folder with the `node` and `npm` of that version, downloaded from nodejs.org and checked against its published hashes.
 * It stays in the generated folder of the project: nothing is installed in the computer.
 */
export async function downloadNode(projectDir: string, wanted: string, log: (line: string) => void, signal: AbortSignal): Promise<string | undefined> {
  const root = join(storageLayout(projectDir).cache.root, "node");
  await prepareCacheDir(projectDir);
  await mkdir(root, { recursive: true });
  for (const left of await abandoned(root, "dl")) await removeDir(left);
  const work = join(root, ownedName("dl"));
  await mkdir(work);
  try {
    const origin = "https://nodejs.org/dist";
    const index = join(root, "index.json");
    const read = async (): Promise<Release[]> => JSON.parse(await readFile(index, "utf8")) as Release[];
    // What a version pointed to when it was downloaded stays: the same revision keeps its Node.
    let release = existsSync(index) ? pickRelease(await read().catch(() => []), wanted) : undefined;
    if (!release) {
      await save(`${origin}/index.json`, join(work, "index.json"), signal);
      await rename(join(work, "index.json"), index);
      release = pickRelease(await read(), wanted);
    }
    const name = release && binaryOf(release);
    if (!release || !name) return undefined;
    const target = join(root, name);
    const bin = win ? target : join(target, "bin");
    if (existsSync(target)) return bin;
    log(`El proyecto necesita Node ${wanted} y no está en este equipo: se descarga ${release.version} de nodejs.org en .chipchop/cache, solo para este proyecto.`);
    const file = `${name}.${win ? "zip" : "tar.gz"}`;
    await Promise.all([save(`${origin}/${release.version}/${file}`, join(work, file), signal), save(`${origin}/${release.version}/SHASUMS256.txt`, join(work, "sums"), signal)]);
    const expected = (await readFile(join(work, "sums"), "utf8")).split(/\r?\n/).map((line) => line.split(/\s+/)).find(([, path]) => path === file)?.[0];
    const actual = createHash("sha256").update(await readFile(join(work, file))).digest("hex");
    if (!expected || actual !== expected) throw new Error(`${file} no coincide con la suma publicada por nodejs.org.`);
    // The tar of Windows also opens zip files; the one of Git, which may come first in the PATH, does not.
    await run(win ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar", ["-xf", join(work, file), "-C", work], signal);
    // Two sessions (base and head) may download it at once: the first to finish stays.
    await rename(join(work, name), target).catch((error: unknown) => { if (!existsSync(target)) throw error; });
    return bin;
  } finally {
    await removeDir(work);
  }
}

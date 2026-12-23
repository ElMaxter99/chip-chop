import { spawn } from "node:child_process";
import { connect, createServer, type Socket } from "node:net";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

// Linux only: user, mount, PID and network namespaces through util-linux `unshare`, without root.
//  - The user's checkout and .git are mounted read-only; only the worktree is writable there.
//  - node_modules folders between the worktree and the checkout root are hidden, so the revision
//    does not resolve dependencies installed for another branch.
//  - Without network the command only has its own loopback.
//  - The command runs in a nested user namespace, so it cannot undo these mounts.

const setup = `set -e
net=$1 uid=$2 gid=$3 tree=$4 cwd=$5 socket=$6 port=$7 relay=$8 code=$9
shift 9
command=$1
shift
if [ "$net" = deny ]; then
  ip link set lo up 2>/dev/null || ifconfig lo up 2>/dev/null ||
  perl -e 'socket(S,2,2,0)||exit 1; $r=pack("a16s","lo",0x41); ioctl(S,0x8914,$r)||exit 1' 2>/dev/null ||
  python3 -c 'import socket,fcntl,struct; fcntl.ioctl(socket.socket(socket.AF_INET,socket.SOCK_DGRAM),0x8914,struct.pack("16sh14x",b"lo",0x41))'
fi
for item in "$@"; do
  path=\${item#?}
  case $item in
    r*) mount --rbind "$path" "$path"; mount -o remount,bind,ro "$path" ;;
    m*) mount -t tmpfs tmpfs "$path" ;;
  esac
done
mount --bind "$tree" "$tree"
mount -o remount,bind,rw "$tree"
cd "$cwd"
if [ -n "$socket" ]; then ELECTRON_RUN_AS_NODE=1 "$relay" -e "$code" "$socket" "$port" & fi
exec unshare --user --map-user="$uid" --map-group="$gid" -- /bin/sh -c "$command"
`;

/** Runs inside the network namespace: unix socket (shared filesystem) → the app's port. */
const relayCode = `
const net = require("node:net");
const [socket, port] = process.argv.slice(-2);
net.createServer((client) => {
  const open = (host, retry) => {
    let connected = false;
    const app = net.connect(Number(port), host);
    app.once("connect", () => { connected = true; client.pipe(app); app.pipe(client); });
    app.once("error", () => { if (retry && !connected) open("::1", false); else client.destroy(); });
    client.on("error", () => app.destroy());
    client.once("close", () => app.destroy());
  };
  open("127.0.0.1", true);
}).listen(socket);
`;

export interface Launch {
  file: string;
  args: string[];
  /** Added to the environment of the command. */
  env?: NodeJS.ProcessEnv;
}

export interface Sandbox {
  launch(command: string, cwd: string, options: { network: boolean; expose?: { socket: string; port: number } }): Launch;
}

/** Folders to hide: every node_modules from the worktree's parent up to the checkout root. */
function inheritedModules(root: string, worktree: string): string[] {
  const found: string[] = [];
  for (let dir = dirname(worktree); dir.startsWith(root); dir = dirname(dir)) {
    const modules = join(dir, "node_modules");
    if (existsSync(modules)) found.push(modules);
    if (dir === root || dir === dirname(dir)) break;
  }
  return found;
}

/** Undefined when this system does not allow it (Windows, macOS, or user namespaces disabled). */
export async function openSandbox(options: { root: string; commonDir: string; worktree: string; signal: AbortSignal }): Promise<Sandbox | undefined> {
  if (process.platform !== "linux") return undefined;
  const { root, commonDir, worktree, signal } = options;
  const outside = commonDir !== root && !commonDir.startsWith(root + "/");
  const mounts = [`r${root}`, ...(outside ? [`r${commonDir}`] : []), ...inheritedModules(root, worktree).map((dir) => `m${dir}`)];
  const sandbox: Sandbox = {
    launch: (command, cwd, { network, expose }) => ({
      file: "unshare",
      args: [
        "--user", "--map-root-user", "--mount", "--pid", "--fork", "--kill-child", "--mount-proc", ...(network ? [] : ["--net"]),
        "--", "/bin/sh", "-c", setup, "chip-chop",
        network ? "allow" : "deny", String(process.getuid!()), String(process.getgid!()), worktree, cwd,
        expose?.socket ?? "", String(expose?.port ?? ""), process.execPath, relayCode, command, ...mounts,
      ],
    }),
  };
  // The real mounts are tried, not just `unshare`: some systems allow one and refuse the other.
  const { file, args } = sandbox.launch("exit 0", worktree, { network: false });
  const works = await new Promise<boolean>((done) => {
    const child = spawn(file, args, { stdio: "ignore", signal, timeout: 10_000, killSignal: "SIGKILL" });
    child.once("error", () => done(false));
    child.once("close", (code) => done(code === 0));
  });
  signal.throwIfAborted();
  return works ? sandbox : undefined;
}

/** Host side of the relay: 127.0.0.1:<port> → unix socket. */
export async function exposePort(socket: string, port: number): Promise<() => Promise<void>> {
  const clients = new Set<Socket>();
  const server = createServer((client) => {
    const app = connect(socket);
    for (const side of [client, app]) {
      clients.add(side);
      side.once("close", () => clients.delete(side));
    }
    client.on("error", () => app.destroy());
    app.on("error", () => client.destroy());
    client.once("close", () => app.destroy());
    client.pipe(app);
    app.pipe(client);
  });
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", ready);
  });
  return () => new Promise((done) => {
    server.close(() => done());
    for (const client of clients) client.destroy();
  });
}

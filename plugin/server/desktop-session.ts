// Starting Windows programs in the user's desktop session.
//
// A Windows program started from WSL runs in the Windows session of the wsl.exe that owns the
// interop socket it went through. WSL takes that socket from WSL_INTEROP, or else from the nearest
// ancestor process that has one (/run/WSL/<pid>_interop). When WSL was started outside the desktop
// (a scheduled task at boot, a service, SSH), that socket belongs to Session 0. A driver started
// there finds no desktop and exits at once.
//
// The way in is an "anchor": one idle wsl.exe per Windows user and distro that runs inside the
// desktop session. A scheduled task with an Interactive logon starts it, and it writes its own
// interop socket to a state file. A program started with WSL_INTEROP set to that socket runs on the
// desktop, at medium integrity, with stdio connected as usual. The task has no trigger: a server
// starts it when it needs it, and Task Scheduler ignores a start while it is already running, so
// servers that start together share one anchor. It ends when the user signs out.
//
// A process that already reaches the desktop pays nothing for this. Its driver starts as before,
// and only a driver that exits saying it has no interactive session sends later launches through
// the anchor. That verdict is saved against the interop socket, so the next server skips the
// failed start.
//
// Env: SUPERUSE_ANCHOR  a tag ([A-Za-z0-9-]) that gives a check an anchor and a saved verdict of
//                       its own, apart from the user's

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** What a driver says on stderr when it starts outside an interactive session
 *  (DriverRuntime::create in driver/crates/superuse-sdk/src/runtime.rs). */
const NOT_INTERACTIVE = "requires an interactive Windows user session";

// Task Scheduler's "Last Result" for a task that is running, and for one that has never started.
const TASK_RUNNING = 0x41301;
const TASK_HAS_NOT_RUN = 0x41303;

// The socket shows up 250 ms to 1 s after the task starts. An anchor that Task Scheduler says is
// running gets longer. Two rounds of both must fit in the 20 s a driver start may take.
const FIRST_WAIT_MS = 1500;
const RUNNING_WAIT_MS = 4000;

let user: os.UserInfo<string> | undefined;
/** The Linux user from passwd, not $HOME or $USER: the anchor is a fresh login that never sees
 *  this process's environment, and both sides must agree on the files. */
const linuxUser = () => (user ??= os.userInfo());
const stateDir = () => path.join(linuxUser().homedir, ".local", "state", "superuse");

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The user isn't signed in to Windows, so no program can be started on a desktop. */
export class NoDesktopSession extends Error {}

/** An anchor's files. `tag` is SUPERUSE_ANCHOR; the user's own anchor has none. */
export type Anchor = {
  tag: string | undefined;
  /** Where the running anchor writes its interop socket path. */
  socketFile: string;
  /** The saved verdict: an interop socket whose programs start outside the desktop session. */
  verdictFile: string;
  /** The scheduled task's definition. */
  xmlFile: string;
};

export function anchorFor(tag = process.env.SUPERUSE_ANCHOR): Anchor {
  if (tag !== undefined && !/^[A-Za-z0-9-]+$/.test(tag)) throw new Error(`SUPERUSE_ANCHOR must be letters, digits and "-", not ${JSON.stringify(tag)}`);
  const suffix = tag ? `-${tag}` : "";
  const dir = stateDir();
  return {
    tag,
    socketFile: path.join(dir, `desktop-anchor${suffix}`),
    verdictFile: path.join(dir, `desktop-route${suffix}.json`),
    xmlFile: path.join(dir, `desktop-anchor${suffix}.xml`),
  };
}

const wslpath = (flag: "-w" | "-u", p: string) => execFileSync("wslpath", [flag, p], { encoding: "utf8", timeout: 5000 }).trim();

let distroRoot: string | undefined;

/** This distro's root as Windows sees it, \\wsl.localhost\<distro>\ (\\wsl$\<distro>\ on older WSL),
 *  and the distro's name from it. WSL_DISTRO_NAME isn't set for every process. */
function distro(): { root: string; name: string } {
  const root = (distroRoot ??= wslpath("-w", "/"));
  const name = root.split("\\")[3] ?? "";
  if (!/^[\w.-]+$/.test(name) || !/^[\w.-]+$/.test(linuxUser().username)) {
    throw new Error(`can't name this WSL distro and user for the desktop session task (${JSON.stringify(root)}, ${JSON.stringify(linuxUser().username)})`);
  }
  return { root, name };
}

/** The name of `a`'s scheduled task: one per Windows user and distro. */
export const taskName = (a: Anchor) => `Superuse desktop session (${distro().name}${a.tag ? ` ${a.tag}` : ""})`;

let own: Anchor | undefined;
const ownAnchor = () => (own ??= anchorFor());

// --- which interop socket this process launches through ----------------------------------------

type SocketId = { socket: string; ctimeMs: number };

/** The interop socket WSL uses for a program this process starts, found the way WSL finds it
 *  (UtilConnectToInteropServer in WSL's src/linux/init/util.cpp): WSL_INTEROP when that file
 *  exists, else the nearest ancestor's /run/WSL/<pid>_interop. The creation time tells a socket
 *  from a later one that got the same pid after WSL restarted. */
function defaultSocket(): SocketId | undefined {
  const named = process.env.WSL_INTEROP;
  let found = named && fs.existsSync(named) ? named : undefined;
  for (let pid = process.pid; !found && pid > 0;) {
    const candidate = `/run/WSL/${pid}_interop`;
    if (fs.existsSync(candidate)) found = candidate;
    else {
      // /proc/<pid>/stat is "pid (comm) state ppid ..."; comm may hold spaces and parentheses.
      let stat: string;
      try { stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); } catch { break; }
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    }
  }
  if (!found) return undefined;
  try {
    const socket = fs.realpathSync(found); // systemd distros link 1_interop to the real one
    return { socket, ctimeMs: fs.statSync(socket).ctimeMs };
  } catch { return undefined; }
}

function readVerdict(a: Anchor): SocketId | undefined {
  try { return JSON.parse(fs.readFileSync(a.verdictFile, "utf8")) as SocketId; } catch { return undefined; }
}

/** Whether this process is known to launch outside the desktop session. Undefined until asked. */
let routed: boolean | undefined;

function isRouted(): boolean {
  if (routed !== undefined) return routed;
  try {
    const saved = readVerdict(ownAnchor());
    // No saved verdict is the usual case, and it costs one failed file read.
    const mine = saved && defaultSocket();
    return (routed = !!mine && mine.socket === saved?.socket && mine.ctimeMs === saved.ctimeMs);
  } catch {
    return (routed = false); // no passwd entry to find the file by: start the driver as always
  }
}

/** Send this process's later launches through the anchor, and save why for the servers after it. */
function route() {
  if (routed) return;
  routed = true;
  const mine = defaultSocket();
  if (!mine) return;
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(ownAnchor().verdictFile, JSON.stringify(mine));
  } catch { /* the next server finds out the same way this one did */ }
}

// --- the anchor --------------------------------------------------------------------------------

/** Whether an interop socket still has its wsl.exe behind it. About 1 ms. */
export const socketAnswers = (socket: string) => new Promise<boolean>((resolve) => {
  const c = net.connect(socket);
  const done = (ok: boolean) => { c.destroy(); resolve(ok); };
  c.once("connect", () => done(true)).once("error", () => done(false)).setTimeout(1000, () => done(false));
});

/** The running anchor's socket, or undefined. The file outlives the anchor, so the socket has to
 *  answer, and it has to be older than the file: after WSL restarts, another wsl.exe can get the
 *  same socket path. */
async function liveSocket(a: Anchor): Promise<string | undefined> {
  try {
    const socket = fs.readFileSync(a.socketFile, "utf8").trim();
    if (!socket.startsWith("/run/WSL/")) return undefined;
    if (fs.statSync(socket).ctimeMs > fs.statSync(a.socketFile).mtimeMs) return undefined;
    return (await socketAnswers(socket)) ? socket : undefined;
  } catch { return undefined; }
}

async function waitForSocket(a: Anchor, ms: number): Promise<string | undefined> {
  for (const until = Date.now() + ms; ;) {
    const socket = await liveSocket(a);
    if (socket || Date.now() > until) return socket;
    await sleep(25);
  }
}

let schtasksExe: string | undefined;

/** Run schtasks.exe. It works from any session, so it goes through this process's own socket. */
function schtasks(...args: string[]): Promise<{ ok: boolean; out: string }> {
  schtasksExe ??= wslpath("-u", String.raw`C:\Windows\System32\schtasks.exe`);
  return new Promise((resolve) => {
    execFile(schtasksExe!, args, { timeout: 10_000, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      resolve({ ok: !error, out: `${stdout}${stderr}`.replaceAll("\r", "").trim() || (error?.message ?? "") });
    });
  });
}

const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The anchor's shell: write the socket this wsl.exe owns, then idle until the session ends. It
 *  runs inside double quotes on a Windows command line, so it uses none; with IFS empty and
 *  globbing off, unquoted paths are safe. */
const anchorScript = (a: Anchor) =>
  `IFS=; set -f; d=$HOME/.local/state/superuse; f=$d/${path.basename(a.socketFile)}; mkdir -p $d; echo $WSL_INTEROP > $f.$$ && mv $f.$$ $f; exec tail -f /dev/null`;

/** Interactive logon: the task runs in the desktop session of the user who registered it, and only
 *  while they are signed in. LeastPrivilege: medium integrity, like the apps it drives. No trigger
 *  and no time limit: servers start it, and it runs until sign-out. conhost --headless gives it a
 *  console without a window, which the programs started through it share. */
const taskXml = (a: Anchor) => `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Lets Superuse, which runs in WSL, start its driver in your desktop session. It holds one idle wsl.exe. Safe to delete: Superuse makes it again when it needs it.</Description>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
  </Settings>
  <Triggers />
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>${xml(`--headless wsl.exe -d ${distro().name} -u ${linuxUser().username} --exec sh -c "${anchorScript(a)}"`)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;

/** schtasks reads the definition from a file: UTF-16 with a byte order mark, at a path Windows can open. */
async function register(a: Anchor) {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(a.xmlFile, `\ufeff${taskXml(a)}`, "utf16le");
  const r = await schtasks("/create", "/tn", taskName(a), "/xml", distro().root + a.xmlFile.slice(1).replaceAll("/", "\\"), "/f");
  if (!r.ok) throw new Error(`couldn't register the scheduled task "${taskName(a)}" that starts Superuse's driver in the desktop session: ${r.out}`);
}

/** "Last Result" of the task: the seventh field of schtasks' verbose CSV, a number in every
 *  display language. Later fields hold the command line, whose quotes the CSV doesn't escape. */
async function lastResult(a: Anchor): Promise<number | undefined> {
  const r = await schtasks("/query", "/tn", taskName(a), "/v", "/fo", "csv", "/nh");
  const field = r.out.split('","')[6];
  return r.ok && field && /^-?\d+$/.test(field) ? Number(field) >>> 0 : undefined;
}

/** Start the anchor and return its socket.
 *
 *  A start that brings no socket gets one repair: the task is made again from this checkout's
 *  definition and started once more. That covers a task that is missing, one written by another
 *  version, and one for another Linux user. Making it again also clears its last result, which then
 *  tells an anchor that exited from a task Windows never started. */
async function startAnchor(a: Anchor): Promise<string> {
  const task = taskName(a);
  const start = () => schtasks("/run", "/tn", task);
  let repaired = !(await start()).ok; // not registered yet
  if (repaired) {
    await register(a);
    await start();
  }
  for (;;) {
    let socket = await waitForSocket(a, FIRST_WAIT_MS);
    let result = socket ? undefined : await lastResult(a);
    if (!socket && result === TASK_RUNNING) socket = await waitForSocket(a, RUNNING_WAIT_MS);
    if (socket) return socket;
    if (!repaired) {
      repaired = true;
      await schtasks("/end", "/tn", task);
      await schtasks("/delete", "/tn", task, "/f");
      await register(a);
      await start();
      continue;
    }
    result = await lastResult(a);
    // Task Scheduler accepts the start of an Interactive task whose user has no session, and then
    // never runs it.
    if (result === TASK_HAS_NOT_RUN) throw new NoDesktopSession("nobody is signed in to Windows as this user, so there is no desktop to control; sign in on the PC, then call again");
    throw new Error(`couldn't start Superuse's driver in the Windows desktop session: the scheduled task "${task}" ${
      result === TASK_RUNNING ? "is running but hasn't reported its WSL socket" : `ended with result ${result === undefined ? "unknown" : `0x${result.toString(16)}`}`
    }`);
  }
}

const starting = new Map<string, Promise<string>>();

/** The socket of `a`'s running anchor, starting the anchor first if there is none. */
export async function anchorSocket(a: Anchor): Promise<string> {
  const live = await liveSocket(a);
  if (live) return live;
  // One start at a time per anchor: a server's two drivers can ask together.
  let pending = starting.get(a.socketFile);
  if (!pending) {
    pending = startAnchor(a).finally(() => starting.delete(a.socketFile));
    starting.set(a.socketFile, pending);
  }
  return pending;
}

// --- what the driver client uses -----------------------------------------------------------------

export type DesktopEnv = { WSL_INTEROP?: string };

/** Environment to add when starting a Windows program that must run on the desktop: nothing while
 *  this process's own socket is used, else WSL_INTEROP naming the anchor's socket. The socket is
 *  checked every time, because it dies when the user signs out. */
export async function desktopEnv(): Promise<DesktopEnv> {
  return isRouted() ? { WSL_INTEROP: await anchorSocket(ownAnchor()) } : {};
}

/** Whether `stderr`, from a driver that exited while starting, says it had no interactive session.
 *  If so, later desktopEnv() calls go through the anchor: start the driver again. */
export function outsideDesktop(stderr: string): boolean {
  if (!stderr.includes(NOT_INTERACTIVE)) return false;
  route();
  return true;
}

// --- for doctor and checks ---------------------------------------------------------------------

/** The Windows session of a program started with `env` added. Starts PowerShell (about 200 ms). */
export function windowsSession(env: DesktopEnv = {}): Promise<number> {
  const powershell = wslpath("-u", String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
  return new Promise((resolve, reject) => {
    execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", "[Diagnostics.Process]::GetCurrentProcess().SessionId"],
      { timeout: 30_000, killSignal: "SIGKILL", env: { ...process.env, ...env } }, (error, stdout) => {
        const id = Number(stdout.trim());
        if (error || !/^\d+$/.test(stdout.trim())) reject(new Error(`couldn't ask Windows for the session of programs started from WSL: ${error?.message ?? JSON.stringify(stdout)}`));
        else resolve(id);
      });
  });
}

export type SessionReport =
  | { route: "direct"; session: number }
  | { route: "anchor"; session: number; ownSession: number; task: string };

/** Where Windows programs this process starts run, measured: its own session first, and through
 *  the anchor when that is Session 0. It starts the anchor if needed, as a server would, and throws
 *  what a server would throw when there is no desktop session. `env` is what to add to reach the
 *  desktop from this process. */
export async function reachDesktop(): Promise<SessionReport & { env: DesktopEnv }> {
  const ownSession = await windowsSession();
  if (ownSession !== 0) return { route: "direct", session: ownSession, env: {} };
  route();
  const env = await desktopEnv();
  return { route: "anchor", session: await windowsSession(env), ownSession, task: taskName(ownAnchor()), env };
}

// End-to-end check that a server started outside the Windows desktop session still drives the
// desktop (plugin/server/desktop-session.ts), through the real server and driver.
//
//   node bench/desktop-session.ts [case ...]   writes bench/out/desktop-session-<time>.json, exits 1 on any failure
//
// A client started by a service, a boot-time task or SSH starts the server without WSL_INTEROP, and
// the Windows programs it starts land in Session 0. The "outside" cases start servers that way.
// They only mean something from a shell whose own programs land there, and are skipped elsewhere.
// The "inside" case runs everywhere: a server that already reaches the desktop must start its
// driver as before and never touch the scheduled task.
//
// Servers under test get an anchor of their own (SUPERUSE_ANCHOR), which this run starts, kills
// and deletes. The user's own anchor is only used by this script's PowerShell, and never stopped.
// It opens one TestPad window and sends no input. Each case names the failure it guards against.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { anchorFor, reachDesktop, taskName, windowsSession, type Anchor } from "../plugin/server/desktop-session.ts";
import { McpClient, textOf } from "./mcp-client.ts";
import { editAppendSetup } from "./tasks.ts";
import { desktopSpawnEnv, killTestPad, listWindows, ps, timestamp, type Win } from "./win.ts";

const REPO = path.dirname(import.meta.dirname);
const SERVER = [path.join(REPO, "plugin/server/run.sh")];
const EXE = path.join(REPO, "plugin/driver/superuse-driver.exe");
const SCHTASKS = "/mnt/c/Windows/System32/schtasks.exe";
const TAG = `check-${process.pid}`;
const WINDOWS = "return (await desktop.windows()).length";
const MEDIUM_INTEGRITY = "S-1-16-8192";

type Result = { case: string; ok: boolean; detail: string };
const results: Result[] = [];
const timings: Record<string, number> = {};

function check(name: string, ok: boolean, detail: string) {
  results.push({ case: name, ok, detail: detail.slice(0, 600) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail.slice(0, 200)}`);
}

const work = mkdtempSync(path.join(tmpdir(), "superuse-session-"));
const policy = path.join(work, "policy.json");
writeFileSync(policy, JSON.stringify({ allow: ["TestPad"], foreground: "deny", browsers: "tab" }));

// --- servers under test ------------------------------------------------------------------------

/** One driver start, from the server's trace: which way it went and whether the handshake worked. */
type Start = { start: "driver" | "browser"; route: "direct" | "anchor"; ms: number; ok: boolean };
const show = (starts: Start[]) => starts.map((s) => `${s.start} ${s.route} ${s.ok ? "ok" : "failed"} ${s.ms} ms`).join(", ") || "none";

let servers = 0;

/** A plugin server as a client would start it, with its own trace. `env` adds to this process's
 *  environment; an undefined value removes that variable. */
async function server(env: Record<string, string | undefined>) {
  const trace = path.join(work, `trace-${++servers}.jsonl`);
  const client = await McpClient.start(SERVER, { env: { SUPERUSE_POLICY: policy, SUPERUSE_AUDIT: "off", SUPERUSE_TRACE: trace, ...env }, elicit: "unsupported" });
  const starts = (): Start[] => (existsSync(trace) ? readFileSync(trace, "utf8") : "").split("\n").filter(Boolean)
    .map((l) => JSON.parse(l) as Partial<Start>).filter((e): e is Start => e.start !== undefined);
  return { client, starts, [Symbol.asyncDispose]: () => client.close() };
}

async function js(c: McpClient, code: string) {
  const { result, ms } = await c.call("js", { code }, 90_000);
  return { text: textOf(result), error: !!result.isError, ms: Math.round(ms) };
}

/** As a client outside the desktop starts it: no WSL_INTEROP, so WSL picks the socket itself. */
const outside = (anchor: Anchor, extra: Record<string, string> = {}) => ({ WSL_INTEROP: undefined, SUPERUSE_ANCHOR: anchor.tag, ...extra });

// --- what Windows and WSL show -----------------------------------------------------------------

type Proc = { pid: number; session: number; args: string };

/** This checkout's driver processes, with their Windows session and arguments. */
async function drivers(): Promise<Proc[]> {
  const out = await ps(`Get-CimInstance Win32_Process -Filter "Name='superuse-driver.exe'" | Where-Object { $_.ExecutablePath -like '*${EXE.replaceAll("/", "\\")}' } | ForEach-Object { "$($_.ProcessId)\`t$($_.SessionId)\`t$($_.CommandLine)" }`);
  return out.split("\n").flatMap((line) => {
    const [pid, session, command = ""] = line.split("\t");
    return /^\d+$/.test(pid) ? [{ pid: Number(pid), session: Number(session), args: command.split("superuse-driver.exe").at(-1)!.replace(/^"/, "").trim() }] : [];
  });
}

const isService = (p: Proc) => p.args.startsWith("serve");
const isWindowDriver = (p: Proc) => p.args === "mcp";

async function stop(procs: Proc[]) {
  if (procs.length) await ps(`Stop-Process -Force -ErrorAction SilentlyContinue -Id ${procs.map((p) => p.pid).join(",")}`);
}

/** How many of `a`'s anchors run on Windows. Each one is a conhost.exe whose command line names its state file. */
async function anchorsRunning(a: Anchor): Promise<number> {
  const out = await ps(`@(Get-CimInstance Win32_Process -Filter "Name='conhost.exe'" | Where-Object { $_.CommandLine -like '*/${path.basename(a.socketFile)};*' }).Count`);
  return Number(out.trim()) || 0;
}

const schtasks = (...args: string[]) => {
  try { execFileSync(SCHTASKS, args, { stdio: "ignore", timeout: 30_000 }); return true; } catch { return false; }
};
const taskExists = (a: Anchor) => schtasks("/query", "/tn", taskName(a));

const socketOf = (a: Anchor) => { try { return readFileSync(a.socketFile, "utf8").trim(); } catch { return ""; } };

/** End the anchor that owns `socket` from the Linux side, as sign-out or `wsl --shutdown` would:
 *  its idle `tail` is the child of the process that owns the socket. Returns once the socket is gone. */
async function killAnchor(socket: string) {
  const owner = Number(/\/(\d+)_interop$/.exec(socket)?.[1]);
  if (!owner || !existsSync(socket)) return;
  for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      // "pid (comm) state ppid ...". Never cmdline: it can hang on a stuck process.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      if (comm === "tail" && Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === owner) process.kill(Number(pid));
    } catch { /* the process ended while we looked */ }
  }
  for (let i = 0; i < 100 && existsSync(socket); i++) await sleep(50);
  if (existsSync(socket)) throw new Error(`the test anchor's socket ${socket} outlived its anchor`);
}

/** Leave nothing of `a` behind: its anchor, its task and its files. */
async function remove(a: Anchor) {
  await killAnchor(socketOf(a));
  schtasks("/delete", "/tn", taskName(a), "/f");
  for (const f of [a.socketFile, a.verdictFile, a.xmlFile]) rmSync(f, { recursive: true, force: true });
}

const CONSOLE_CLASSES = new Set(["ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS", "PseudoConsoleWindow"]);
const CONSOLE_PROCS = new Set(["conhost", "OpenConsole", "WindowsTerminal", "wsl", "wslhost"]);
/** Visible windows in `after` that weren't in `before` and are a console or belong to one. */
const newConsoles = (before: Win[], after: Win[]) => {
  const had = new Set(before.map((w) => w.hwnd));
  return after.filter((w) => !had.has(w.hwnd) && (CONSOLE_CLASSES.has(w.cls) || CONSOLE_PROCS.has(w.proc))).map((w) => `${w.proc}:${w.cls}`);
};

// --- cases -------------------------------------------------------------------------------------

const anchor = anchorFor(TAG);
const untouched = anchorFor(`${TAG}-direct`);
/** The session of the user's desktop, as this script's own PowerShell reaches it. */
const desktop = await reachDesktop();
/** The session a server started without WSL_INTEROP launches into. */
const bare = await windowsSession({ WSL_INTEROP: undefined });

const OUTSIDE: Record<string, () => Promise<void>> = {
  // A server started by T3 Code, a service or SSH used to answer every call with "the driver
  // process exited": its driver started in Session 0. Nothing is set up for it here: no task, no
  // saved verdict.
  async cold_start() {
    await remove(anchor);
    const before = await listWindows();
    await using s = await server(outside(anchor));
    const first = await js(s.client, WINDOWS);
    timings.cold_first_call_ms = first.ms;
    check("outside the desktop, a fresh server's first call lists the desktop's windows", !first.error && Number(first.text) > 0, `${first.text} in ${first.ms} ms`);
    const starts = s.starts();
    check("its first driver start went direct and failed, the next went through the anchor",
      starts.length === 2 && starts[0].route === "direct" && !starts[0].ok && starts[1].route === "anchor" && starts[1].ok, show(starts));
    const mine = (await drivers()).filter(isWindowDriver);
    check("its driver runs in the desktop session", mine.length === 1 && mine[0].session === desktop.session, `driver sessions ${mine.map((p) => p.session).join(",")}; desktop is session ${desktop.session}`);
    const consoles = newConsoles(before, await listWindows());
    check("starting the anchor and the driver shows no console window", consoles.length === 0, consoles.join(", ") || "no new console window");
    const groups = execFileSync("/mnt/c/Windows/System32/whoami.exe", ["/groups"], { encoding: "utf8", env: { ...process.env, WSL_INTEROP: socketOf(anchor) } });
    check("programs started through the anchor run at medium integrity", groups.includes(MEDIUM_INTEGRITY), /S-1-16-\d+/.exec(groups)?.[0] ?? "no integrity label");
  },
  // The verdict is saved, so the servers after the first one don't each lose a failed start.
  async warm_start() {
    await using s = await server(outside(anchor));
    const first = await js(s.client, WINDOWS);
    timings.warm_first_call_ms = first.ms;
    const starts = s.starts();
    check("the next server goes through the anchor at once", !first.error && starts.length === 1 && starts[0].route === "anchor" && starts[0].ok, `${first.text} in ${first.ms} ms; ${show(starts)}`);
  },
  // The browser service is started detached and outlives its server. Started in Session 0 it exits
  // at once, unseen, and every page call fails. A TestPad window stands in for the browser: binding
  // it starts the service, and the user's browser is never touched.
  async browser_service() {
    await stop((await drivers()).filter(isService));
    await killTestPad();
    await editAppendSetup();
    try {
      await using s = await server(outside(anchor, { SUPERUSE_DRIVER_EXIT_UNUSED_SECS: "5" }));
      const r = await js(s.client, `const w = await desktop.window("TestPad"); try { await w.page(); return "bound" } catch (e) { return "refused: " + e.message }`);
      const services = (await drivers()).filter(isService);
      check("a server outside the desktop starts the browser service in the desktop session",
        services.length === 1 && services[0].session === desktop.session && !/driver process/.test(r.text),
        `service sessions ${services.map((p) => p.session).join(",") || "none"}; desktop is session ${desktop.session}; page call: ${r.text.slice(0, 160)}`);
      check("the browser client went through the anchor", s.starts().some((x) => x.start === "browser" && x.route === "anchor" && x.ok), show(s.starts()));
    } finally {
      await killTestPad();
    }
  },
  // Servers that start together must share one anchor, not race to start two.
  async two_servers() {
    await killAnchor(socketOf(anchor));
    await using a = await server(outside(anchor));
    await using b = await server(outside(anchor));
    const [ra, rb] = await Promise.all([js(a.client, WINDOWS), js(b.client, WINDOWS)]);
    const running = await anchorsRunning(anchor);
    check("two servers that need the anchor at the same moment start one", !ra.error && !rb.error && running === 1, `${ra.text} in ${ra.ms} ms, ${rb.text} in ${rb.ms} ms; ${running} anchor(s) running`);
  },
  // Sign-out ends every program in the session: the anchor and the driver. After sign-in the saved
  // socket is dead, and a server that kept using it would start its driver in Session 0 again.
  async anchor_gone() {
    await using s = await server(outside(anchor));
    const first = await js(s.client, WINDOWS);
    const old = socketOf(anchor);
    await killAnchor(old);
    await stop((await drivers()).filter(isWindowDriver));
    await sleep(1000); // the server sees its driver exit
    const next = await js(s.client, WINDOWS);
    timings.after_anchor_gone_ms = next.ms;
    check("after the anchor and the driver die, as at sign-out, the next call starts both again",
      !first.error && !next.error && Number(next.text) > 0 && socketOf(anchor) !== old, `${next.text} in ${next.ms} ms; ${show(s.starts())}`);
  },
  // An anchor that starts but never reports its socket must cost one clear error inside the 20 s a
  // driver start may take, not a hang. A folder where the anchor's file belongs does that: each
  // anchor's file lands inside it.
  async anchor_stuck() {
    await remove(anchor);
    mkdirSync(anchor.socketFile, { recursive: true });
    try {
      await using s = await server(outside(anchor));
      const r = await js(s.client, WINDOWS);
      timings.anchor_stuck_error_ms = r.ms;
      check("an anchor that never reports fails the call with the reason, in time", r.error && r.text.includes("hasn't reported its WSL socket") && r.ms < 20_000, `${r.text.slice(0, 220)} (${r.ms} ms)`);
    } finally {
      for (const f of readdirSync(anchor.socketFile)) await killAnchor(readFileSync(path.join(anchor.socketFile, f), "utf8").trim());
      await remove(anchor);
    }
  },
};

const ANYWHERE: Record<string, () => Promise<void>> = {
  // A server whose programs already land on the desktop must not pay for any of this: one direct
  // start, and no scheduled task.
  async inside() {
    await remove(untouched);
    const reach = (await desktopSpawnEnv()).WSL_INTEROP;
    await using s = await server({ SUPERUSE_ANCHOR: untouched.tag, ...(reach ? { WSL_INTEROP: reach } : {}) });
    const first = await js(s.client, WINDOWS);
    timings.inside_first_call_ms = first.ms;
    const starts = s.starts();
    check("inside the desktop, the driver starts directly, once", !first.error && Number(first.text) > 0 && starts.length === 1 && starts[0].route === "direct" && starts[0].ok, `${first.text} in ${first.ms} ms; ${show(starts)}`);
    const left = [untouched.socketFile, untouched.verdictFile, untouched.xmlFile].filter((f) => existsSync(f)).map((f) => path.basename(f));
    check("and no scheduled task or state is made", !taskExists(untouched) && left.length === 0, `task registered: ${taskExists(untouched)}; files: ${left.join(", ") || "none"}`);
  },
  // "the driver process exited" used to be all a failed start said. A stand-in driver exits with a
  // code and a reason; both must reach the caller.
  async exit_reason() {
    const fake = path.join(work, "exits.sh");
    writeFileSync(fake, "#!/bin/sh\necho 'starting up' >&2\necho 'fixture: no display adapter' >&2\nexit 3\n");
    chmodSync(fake, 0o755);
    await using s = await server({ SUPERUSE_DRIVER: fake, SUPERUSE_ANCHOR: untouched.tag });
    const r = await js(s.client, WINDOWS);
    check("a driver that exits reports its exit code and its last output", r.error && r.text.includes("exited with code 3") && r.text.includes("fixture: no display adapter"), r.text);
  },
};

const skipped = bare === 0 ? [] : Object.keys(OUTSIDE);
if (skipped.length) console.log(`SKIP  ${skipped.join(", ")}: programs started from this shell without WSL_INTEROP run in session ${bare}, on the desktop. Run this from a shell whose programs land in Session 0.`);
const CASES = { ...(bare === 0 ? OUTSIDE : {}), ...ANYWHERE };

const picked = process.argv.slice(2);
try {
  for (const name of picked.length ? picked : Object.keys(CASES)) {
    const run = CASES[name];
    if (!run) throw new Error(`unknown or skipped case ${name}; cases: ${Object.keys(CASES).join(", ")}`);
    try {
      await run();
    } catch (e) {
      check(name, false, `threw: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
} finally {
  await stop(await drivers());
  await remove(anchor);
  await remove(untouched);
  rmSync(work, { recursive: true, force: true });
}

const out = path.join(REPO, "bench", "out", `desktop-session-${timestamp()}.json`);
mkdirSync(path.dirname(out), { recursive: true });
const { env: _env, ...reach } = desktop;
writeFileSync(out, JSON.stringify({ shell: { ...reach, session_without_wsl_interop: bare }, skipped, timings, results }, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} passed; ${out}`);
process.exitCode = failed.length ? 1 : 0;

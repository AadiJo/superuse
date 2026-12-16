// End-to-end check that attaching to a running browser answers its "Allow remote debugging?"
// prompt wherever the browser shows it, with no person and without keeping the user's focus. It
// runs real plugin servers and the real driver against Edge in a throwaway profile whose
// remote-debugging toggle is preset, so it can arrange windows freely and never touches your own
// browser.
//
//   node bench/browser-prompt.ts [background] [minimized] [covered] [otherwindow] [typing] [parallel] [idle] [restart] [busy]
//
// The browser shows the prompt on the window its user activated last, for every new DevTools
// connection. Each case stops this checkout's browser service first, so its attach opens a new
// connection and the browser asks:
//   background   the browser window is open behind the window you are using
//   minimized    the browser window is minimized, and must end minimized
//   covered      an always-on-top window covers the whole screen
//   otherwindow  the browser has two windows; the one used last is minimized, and the attach
//                names the other. The prompt shows on the minimized one
//   typing       the browser has the foreground and keys are being typed into a page field
//   parallel     three sessions attach at the same moment: one prompt, three bound pages
//   idle         the driver ends the session while a page is bound (its 5 minute idle timeout,
//                shortened to 5 seconds); the same page handle must read again
//   restart      the browser is closed and started again while a page is bound; the same page
//                handle must read again, after one more prompt for the new browser
//   busy         the page's script never returns, so its renderer answers nothing. The read must
//                fail within 10 seconds and say the page is not responding
//
// A case passes when the page binds and reads, exactly one prompt showed and closed by itself,
// none is left open, the real cursor did not move, the foreground ends where it started, and
// minimized windows are minimized again. It sends keys only in `typing`, only while the test
// browser has the foreground. Writes bench/out/browser-prompt-<time>.json.

import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { driverCalls, EXE, foregroundAwayMs, OUT, PromptWatch, promptSummary, REPO, services, session, type Session } from "./browser-watch.ts";
import { textOf } from "./mcp-client.ts";
import { desktopSpawnEnv, encode, POWERSHELL, ps, Sampler, timestamp, WIN_TEMP, WSL_TEMP } from "./win.ts";

const EDGE = String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`;
const PROFILE = "attach-edge";
const CASES = ["background", "minimized", "covered", "otherwindow", "typing", "parallel", "idle", "restart", "busy"] as const;
type Case = (typeof CASES)[number];
const TYPED = 40; // letters the typing case sends, one every 50 ms
const IDLE_S = 5; // the driver's session idle timeout in the idle case
const IDLE_WAIT_MS = (IDLE_S + 30 + 10) * 1000; // that timeout, one sweep period, and slack
// Its title shows what the field received, so the check reads the window title and no page.
const TYPING_HTML = "<title>T:</title><textarea autofocus oninput=\"document.title='T:'+this.value\"></textarea>";
const TYPING_URL = `file:///${WIN_TEMP.replaceAll("\\", "/")}/${PROFILE}-typing.html`;
// Loads, shows its title, then blocks its renderer for good.
const BUSY_HTML = "<title>busy</title><script>setTimeout(() => { for (;;) {} }, 1000)</script>";
const BUSY_URL = `file:///${WIN_TEMP.replaceAll("\\", "/")}/${PROFILE}-busy.html`;

// Window helpers for the test browser. Titles are read only from its own windows.
const WINDOWS = String.raw`
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class SuperuseB {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  static uint PidOf(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return pid; }
  // "hwnd <tab> minimized <tab> title" for each titled, unowned, visible window of pid, front first.
  public static List<string> Windows(uint pid) {
    var rows = new List<string>();
    EnumWindows((h, l) => {
      if (PidOf(h) != pid || !IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      var t = new StringBuilder(512); GetWindowText(h, t, 512);
      if (t.Length > 0) rows.Add(h.ToInt64() + "\t" + IsIconic(h) + "\t" + t);
      return true;
    }, IntPtr.Zero);
    return rows;
  }
  // A no-name key press gives this process the right to set the foreground.
  public static void Activate(IntPtr h) {
    keybd_event(0xFC, 0, 0, UIntPtr.Zero); keybd_event(0xFC, 0, 2, UIntPtr.Zero);
    SetForegroundWindow(h);
  }
  // Presses count letter keys, one every gapMs, but only while a window of pid has the foreground,
  // so a key never reaches another app. Returns "sent skipped".
  public static string Type(uint pid, int count, int gapMs) {
    int sent = 0, skipped = 0;
    for (int i = 0; i < count; i++) {
      if (PidOf(GetForegroundWindow()) == pid) {
        byte vk = (byte)(0x41 + i % 26);
        keybd_event(vk, 0, 0, UIntPtr.Zero); keybd_event(vk, 0, 2, UIntPtr.Zero);
        sent++;
      } else skipped++;
      Thread.Sleep(gapMs);
    }
    return sent + " " + skipped;
  }
}
"@
`;

type BrowserWindow = { hwnd: number; minimized: boolean; title: string };

const edgeProcs = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*superuse\\${PROFILE}*' }`;

async function edgePid(): Promise<number> {
  return Number((await ps(`(${edgeProcs} | Where-Object { $_.CommandLine -notmatch '--type=' } | Select-Object -First 1).ProcessId`)).trim()) || 0;
}

/** The test browser's windows, front first. */
async function edgeWindows(pid: number): Promise<BrowserWindow[]> {
  const out = await ps(WINDOWS + `[SuperuseB]::Windows(${pid})`);
  return out.split("\n").flatMap((line) => {
    const [hwnd, minimized, title] = line.split("\t");
    return title === undefined ? [] : [{ hwnd: Number(hwnd), minimized: minimized === "True", title }];
  });
}

/** Open `url` in a new window of the test browser (starting it if needed) and return that window. */
async function openWindow(url: string): Promise<{ pid: number; win: BrowserWindow }> {
  const before = new Set((await edgeWindows(await edgePid())).map((w) => w.hwnd));
  await ps(`Start-Process -FilePath '${EDGE}' -ArgumentList '--user-data-dir="${WIN_TEMP}\\${PROFILE}"','--no-first-run','--no-default-browser-check','--hide-crash-restore-bubble','--disable-features=msEdgeWelcomePage,msImplicitSignin','--new-window','${url}'`);
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(500)) {
    const pid = await edgePid();
    const win = pid ? (await edgeWindows(pid)).find((w) => !before.has(w.hwnd)) : undefined;
    if (win) return { pid, win };
  }
  throw new Error("the test browser opened no window");
}

async function killEdge() {
  await ps(`${edgeProcs} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);
}

const SHOW = { minimized: 7, behind: 4 } as const; // SW_SHOWMINNOACTIVE, SW_SHOWNOACTIVATE
const show = (hwnd: number, how: keyof typeof SHOW) => ps(WINDOWS + `[void][SuperuseB]::ShowWindow([IntPtr]${hwnd}, ${SHOW[how]})`);
const activate = (hwnd: number) => ps(WINDOWS + `[SuperuseB]::Activate([IntPtr]${hwnd})`);
const foreground = async () => Number((await ps(WINDOWS + "[SuperuseB]::GetForegroundWindow().ToInt64()")).trim());

/** An always-on-top window over the whole screen that never takes the foreground. Kill it to close. */
async function coverScreen() {
  const script = String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition 'public class SuperuseCover : System.Windows.Forms.Form { protected override bool ShowWithoutActivation { get { return true; } } }'
$f = New-Object SuperuseCover
$f.Text = 'superuse cover'; $f.TopMost = $true; $f.ShowInTaskbar = $false; $f.WindowState = 'Maximized'
[System.Windows.Forms.Application]::Run($f)`;
  return spawn(POWERSHELL, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encode(script)], { stdio: "ignore", env: await desktopSpawnEnv() });
}

/** Bind the window's page, count its tabs and read it, in one `js` call. */
const bindCode = (pid: number, hwnd: number) => `globalThis.p = await (await desktop.window({pid: ${pid}, id: ${hwnd}})).page();
return JSON.stringify({ tabs: (await p.tabs()).length, read: (await p.read()).length });`;
/** Read through the page handle the bind left, after the binding under it was dropped. */
const READ_AGAIN = "return JSON.stringify({ tabs: 1, read: (await p.read()).length });";

async function bind(s: Session, code: string) {
  const before = driverCalls(s.trace).length;
  const { result, ms } = await s.client.call("js", { code }, 120_000);
  const text = textOf(result);
  // The first line is the code's own result; the server's notes follow it.
  const bound = result.isError ? undefined : JSON.parse(text.split("\n")[0]) as { tabs: number; read: number };
  const notes = text.split("\n").slice(1).join(" ").slice(0, 200);
  const attach = driverCalls(s.trace).slice(before).filter((c) => c.driver === "browser_prepare");
  return { ok: bound !== undefined && bound.tabs > 0 && bound.read > 0, ms: Math.round(ms), attach_ms: attach.map((c) => c.ms), notes, error: bound ? undefined : text.split("\n")[0].slice(0, 200) };
}

type Result = { case: Case; ok: boolean; detail: string; [more: string]: unknown };

async function run(name: Case, watch: PromptWatch): Promise<Result> {
  const home = await foreground(); // the window the user is in
  await killEdge(); // each case arranges its own windows
  const other = name === "otherwindow" ? (await openWindow("about:blank")).win : undefined;
  // The cases that bind a page twice find its tab again by URL, so they need a page with one.
  const url = name === "busy" ? BUSY_URL : name === "typing" || name === "idle" || name === "restart" ? TYPING_URL : "about:blank";
  const { pid, win } = await openWindow(url);
  let cover: Awaited<ReturnType<typeof coverScreen>> | undefined;
  // In otherwindow `win` is the window used last: minimize it without activating the other one,
  // and attach through that other one.
  if (name === "minimized" || name === "otherwindow") await show(win.hwnd, "minimized");
  const attachTo = other?.hwnd ?? win.hwnd;
  if (name === "covered") { cover = await coverScreen(); await sleep(1500); }
  if (name === "typing") await activate(win.hwnd); else await activate(home);
  await sleep(500);

  const minimizedBefore = (await edgeWindows(pid)).filter((w) => w.minimized).map((w) => w.hwnd);
  await services(true);
  const vars: Record<string, string> = name === "idle" ? { CUA_DRIVER_RS_SESSION_IDLE_TTL_SECS: String(IDLE_S) } : {};
  const sessions = await Promise.all((name === "parallel" ? ["a", "b", "c"] : ["a"]).map((s) => session(`${name}-${s}`, "msedge", vars)));
  const sampler = await Sampler.start(20);
  const mark = watch.mark();
  try {
    const typing = name === "typing" ? ps(WINDOWS + `[SuperuseB]::Type(${pid}, ${TYPED}, 50)`) : undefined;
    if (typing) await sleep(700); // the attach lands while keys are going in
    const binds = await Promise.all(sessions.map((s) => bind(s, bindCode(pid, attachTo))));
    if (name === "idle") await sleep(IDLE_WAIT_MS);
    if (name === "restart") {
      await killEdge();
      await openWindow(url);
      await activate(home);
      await sleep(500);
    }
    if (name === "idle" || name === "restart") binds.push(await bind(sessions[0], READ_AGAIN));
    const [sent = 0, skipped = 0] = (await typing)?.trim().split(" ").map(Number) ?? [];
    await sleep(500); // a prompt that opened at the very end still gets seen
    sampler.stop();
    const prompts = promptSummary(watch.prompts.slice(mark));
    const disturbance = sampler.summary();
    const windows = await edgeWindows(pid);
    const stillMinimized = minimizedBefore.every((h) => windows.find((w) => w.hwnd === h)?.minimized === true);
    const typed = windows.find((w) => w.hwnd === win.hwnd)?.title.match(/^T:([a-z]*)/)?.[1] ?? "";
    // The keys after the prompt must reach the field again: the page got its focus back.
    const tail = Array.from({ length: 5 }, (_, i) => String.fromCharCode(97 + (TYPED - 5 + i) % 26)).join("");
    const stuck = binds[0];
    const checks = name === "busy" ? {
      // The window binds (the browser answers for it) and the read of its page fails, fast and plainly.
      read_refused_as_not_responding: !stuck.ok && /not responding/.test(stuck.error ?? ""),
      refused_within_10s: stuck.ms < 10_000,
      none_left_open: prompts.left_open === 0,
    } : {
      bound: binds.every((b) => b.ok),
      // A restarted browser is a new connection, so it asks once more.
      prompts_as_expected: prompts.shown === (name === "restart" ? 2 : 1),
      none_left_open: prompts.left_open === 0,
      cursor_still: disturbance.cursor_max_displacement_px === 0,
      foreground_back: disturbance.foreground_restored === true,
      minimized_again: stillMinimized,
      ...(name === "typing" ? { keys_reach_the_field_after: typed.endsWith(tail), every_key_sent: skipped === 0 } : {}),
    };
    const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
    return {
      case: name, ok: failed.length === 0,
      detail: `${failed.length ? `FAILED ${failed.join(", ")}; ` : ""}attach ${binds.map((b) => b.attach_ms.join("+") || "none").join(" | ")} ms; prompt open ${prompts.open_ms.join(", ") || "-"} ms; foreground away ${foregroundAwayMs(sampler)} ms${name === "typing" ? `; ${sent - typed.length} of ${sent} keys lost` : ""}${binds.find((b) => b.error)?.error ? `; ${binds.find((b) => b.error)!.error}` : ""}`,
      binds, prompts, disturbance, foreground_away_ms: foregroundAwayMs(sampler), checks,
      ...(name === "typing" ? { keys: { sent, skipped, received: typed.length } } : {}),
    };
  } finally {
    sampler.stop();
    cover?.kill("SIGKILL");
    for (const s of sessions) await s.client.close();
    await activate(home);
  }
}

const { positionals } = parseArgs({ allowPositionals: true });
const wanted = positionals.length ? CASES.filter((c) => positionals.includes(c)) : [...CASES];
process.chdir(REPO);
mkdirSync(OUT, { recursive: true });
const results: Result[] = [];
await killEdge();
rmSync(path.join(WSL_TEMP, PROFILE), { recursive: true, force: true });
mkdirSync(path.join(WSL_TEMP, PROFILE), { recursive: true });
// The same switch as chrome://inspect/#remote-debugging, set before the browser starts.
writeFileSync(path.join(WSL_TEMP, PROFILE, "Local State"), JSON.stringify({ devtools: { remote_debugging: { "user-enabled": true } } }));
writeFileSync(path.join(WSL_TEMP, `${PROFILE}-typing.html`), TYPING_HTML);
writeFileSync(path.join(WSL_TEMP, `${PROFILE}-busy.html`), BUSY_HTML);
const watch = await PromptWatch.start();
try {
  for (const name of wanted) {
    const result = await run(name, watch).catch((e: unknown): Result => ({ case: name, ok: false, detail: e instanceof Error ? e.message : String(e) }));
    results.push(result);
    console.log(`${result.ok ? "PASS" : "FAIL"}  ${name}: ${result.detail}`);
  }
} finally {
  watch.stop();
  await services(true);
  await killEdge();
}
// A prompt nobody answered would have needed a person.
const leftOpen = watch.open().length;
console.log(`${leftOpen === 0 ? "PASS" : "FAIL"}  ${leftOpen} prompt(s) left open over the run`);
const out = path.join(OUT, `browser-prompt-${timestamp()}.json`);
writeFileSync(out, JSON.stringify({ driver: EXE, prompts_left_open: leftOpen, results }, null, 2));
console.log(out);
process.exitCode = results.every((r) => r.ok) && leftOpen === 0 ? 0 : 1;
